"""Scheduler for Hindsight-research model jobs (design v2 §0 CONCURRENCY, SCHEDULE, LOCAL RESOURCES; §9.2, §9.8).

  job.py install-slice
      copy hsr.slice (MemoryMax=10G, CPUQuota=800%) to ~/.config/systemd/user and start it.
  job.py run --name NAME --batch B --class heavy|light --projected-tokens N --data private|public
             [--sample] [--listen PORT[=purpose][+redact] ...] -- CMD ...
      start the job as systemd user unit `hsr-NAME` in hsr.slice (Nice=10, UMask=0077, not --collect) running
      `job.py exec`; returns after the unit started (add --wait to follow it to the end and return its exit code).
  job.py exec ...  (inside the unit; same options) supervises one stage:
      1. every job declares its class, its projected tokens (also the job's hard cap in the ledger) and its data
         class; a light job may project at most 500,000 tokens; refuses to start (exit 75) when /home has < 40 GB
         free, or when the projection is > 1M outside 22:00-06:00 local time unless --allow-daytime (only with the
         owner's permission); such a job is stopped at 07:00 (exit 75, resume next night);
      2. --class heavy takes P/ledger/heavy.lock (flock; one heavy model job globally; busy → exit 75, or wait with
         --wait-lock); after the lock is held, space and the night window are checked again;
      3. writes a fresh bearer token to P/ledger/tokens/NAME (0600), starts shim.py as a child (same unit, so the
         same cgroup) with --exit-on-stop, waits for /healthz;
      4. runs CMD with HSR_SHIM_URL (first listener), HSR_SHIM_URLS (all, purpose=url), HSR_SHIM_TOKEN_FILE, HSR_JOB,
         HSR_BATCH, HSR_PRIVATE_ROOT; with --sample also runs harness/sample.ts over hsr.slice every 2 s;
      5. stops CMD (SIGTERM, SIGKILL after 30 s) when the shim hits a hard stop (cap / repeated rate limits),
         at the night stop time, or when disk falls under 40 GB; exit 75 in those cases;
      6. teardown order: final sample, sampler stop, shim stop; writes P/ledger/reports/NAME-<ts>-<tag>.txt|json.
  job.py shim-unit --name NAME --batch B --projected-tokens N --data private|public [--listen ...] [--idle-exit 900]
      long-lived shim as unit `hsr-shim-NAME` in hsr.slice that exits after --idle-exit idle seconds (default 15 min).
"""
import argparse, datetime as dt, fcntl, json, os, secrets, shutil, signal, socket, subprocess, sys, time, urllib.request

HERE = os.path.dirname(os.path.realpath(__file__))
sys.dont_write_bytecode = sys.dont_write_bytecode or not sys.pycache_prefix  # no bytecode beside the public checkout
sys.path.insert(0, HERE)
import ledger as L  # noqa: E402

EXIT_STOP = 75
MIN_FREE_BYTES = 40 * 10**9
NIGHT_TOKENS = 1_000_000
LIGHT_MAX_TOKENS = 500_000
SAMPLER = os.path.join(HERE, '..', 'harness', 'sample.ts')


def log(*a):
    print(time.strftime('%Y-%m-%dT%H:%M:%S'), 'HSR JOB', *a, file=sys.stderr, flush=True)


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def free_bytes(path='/home'):
    return shutil.disk_usage(path).free


def schedule(now, projected, allow_daytime):
    """(allowed, stop_at or None, reason). §0 SCHEDULE: > 1M projected tokens start 22:00-06:00, stop at 07:00."""
    if projected <= NIGHT_TOKENS or allow_daytime:
        return True, None, 'daytime allowed' if projected > NIGHT_TOKENS else 'small job'
    if now.hour >= 22 or now.hour < 6:
        day = now.date() + dt.timedelta(days=1) if now.hour >= 22 else now.date()
        return True, dt.datetime.combine(day, dt.time(7, 0), now.tzinfo), 'night window'
    return False, None, f'projected {projected:,} tokens > 1M: start between 22:00 and 06:00 local time (or --allow-daytime with owner permission)'


def common(ap):
    ap.add_argument('--name', required=True)
    ap.add_argument('--batch', required=True)
    ap.add_argument('--listen', action='append', default=None, help='PORT[=default purpose][+redact]; default: a free port (two jobs never share one)')
    ap.add_argument('--run', default='')
    ap.add_argument('--namespace', default='')
    ap.add_argument('--class', dest='job_class', required=True, choices=('heavy', 'light'))
    ap.add_argument('--projected-tokens', type=int, required=True, help="the job's token projection; also its hard cap")
    ap.add_argument('--data', required=True, choices=('private', 'public'))
    ap.add_argument('--allow-daytime', action='store_true')
    ap.add_argument('--wait-lock', action='store_true')
    ap.add_argument('--sample', action='store_true', help='run the resource sampler over hsr.slice during the job')
    ap.add_argument('--sample-dirs', default='', help='comma-separated run dirs whose disk usage the sampler records')
    ap.add_argument('--pause-seconds', type=float, default=900.0)
    ap.add_argument('--gateway-cmd', default='omp auth-gateway stdio')
    ap.add_argument('--ledger', default=None)
    ap.add_argument('--min-free-gb', type=float, default=MIN_FREE_BYTES / 1e9)
    ap.add_argument('--slice', default='hsr.slice')
    ap.add_argument('cmd', nargs=argparse.REMAINDER)


def passthrough(a):
    out = ['--name', a.name, '--batch', a.batch, '--run', a.run, '--namespace', a.namespace, '--class', a.job_class,
           '--data', a.data, '--projected-tokens', str(a.projected_tokens), '--pause-seconds', str(a.pause_seconds),
           '--gateway-cmd', a.gateway_cmd, '--min-free-gb', str(a.min_free_gb), '--slice', a.slice, '--sample-dirs', a.sample_dirs]
    for l in a.listen or []:
        out += ['--listen', l]
    for flag in ('allow_daytime', 'wait_lock', 'sample'):
        if getattr(a, flag):
            out.append('--' + flag.replace('_', '-'))
    if a.ledger:
        out += ['--ledger', a.ledger]
    return out


def pycache_dir():
    return L.private_dir(os.path.join(L.private_root(), 'cache', 'pycache'))


def unit_env():
    return ['--setenv=HSR_PRIVATE_ROOT=' + L.private_root(), '--setenv=PATH=' + os.environ.get('PATH', '/usr/bin:/bin'),
            '--setenv=PYTHONPYCACHEPREFIX=' + pycache_dir()]


def check_projection(a):
    if a.projected_tokens <= 0:
        return 'projected tokens must be > 0'
    if a.job_class == 'light' and a.projected_tokens > LIGHT_MAX_TOKENS:
        return f'a light job may project at most {LIGHT_MAX_TOKENS:,} tokens; use --class heavy'
    return None


def cmd_run(a):
    cmd = a.cmd[1:] if a.cmd[:1] == ['--'] else a.cmd
    if not cmd:
        raise SystemExit('missing command after --')
    bad = check_projection(a)
    if bad:
        raise SystemExit(bad)
    jobdir = L.private_dir(os.path.join(L.private_root(), 'jobs', a.name))
    logf = os.path.join(jobdir, 'job.log')
    unit = f'hsr-{a.name}'
    argv = ['systemd-run', '--user', f'--slice={a.slice}', f'--unit={unit}', '-p', 'UMask=0077', '-p', 'Nice=10',
            '-p', 'MemoryAccounting=yes', '-p', f'StandardOutput=append:{logf}',
            '-p', f'StandardError=append:{logf}', f'--working-directory={jobdir}', *unit_env()]
    if a.wait:
        argv.append('--wait')
    argv += [sys.executable, os.path.realpath(__file__), 'exec', *passthrough(a), '--', *cmd]
    log('starting unit', unit, 'log', logf)
    return subprocess.call(argv)


def cmd_shim_unit(a):
    root = L.private_root()
    tokdir = L.private_dir(os.path.join(root, 'ledger', 'tokens'))
    token_file = os.path.join(tokdir, a.name)
    write_token(token_file)
    logf = os.path.join(L.private_dir(os.path.join(root, 'jobs', 'shim-' + a.name)), 'shim.log')
    argv = ['systemd-run', '--user', f'--slice={a.slice}', f'--unit=hsr-shim-{a.name}', '-p', 'UMask=0077', '-p', 'Nice=10',
            '-p', f'StandardOutput=append:{logf}', '-p', f'StandardError=append:{logf}', *unit_env(),
            sys.executable, os.path.join(HERE, 'shim.py'), '--job', a.name, '--batch', a.batch, '--run', a.run,
            '--data', a.data, '--job-cap', str(a.projected_tokens),
            '--token-file', token_file, '--idle-exit', str(a.idle_exit), '--pause-seconds', str(a.pause_seconds),
            '--gateway-cmd', a.gateway_cmd, '--exit-on-stop']
    listen = a.listen or [str(free_port())]
    for l in listen:
        argv += ['--listen', l]
    if a.ledger:
        argv += ['--ledger', a.ledger]
    rc = subprocess.call(argv)
    print(json.dumps({'unit': f'hsr-shim-{a.name}', 'token_file': token_file, 'log': logf,
                      'urls': {l.partition('=')[2].partition('+')[0] or 'default': f'http://127.0.0.1:{l.partition("=")[0]}/v1'
                               for l in listen}}))
    return rc


def write_token(path):
    path = L.assert_private(path)
    fd = os.open(path + '.tmp', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(secrets.token_hex(32) + '\n')
    os.replace(path + '.tmp', path)
    return path


def wait_healthy(url, proc, timeout=60):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if proc.poll() is not None:
            return False
        try:
            with urllib.request.urlopen(url + '/healthz', timeout=2) as r:
                if r.status == 200:
                    return True
        except OSError:
            pass
        time.sleep(0.2)
    return False


def terminate(proc, grace=30):
    if proc is None or proc.poll() is not None:
        return
    proc.send_signal(signal.SIGTERM)
    try:
        proc.wait(grace)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()


def cmd_exec(a):
    os.umask(0o077)
    cmd = a.cmd[1:] if a.cmd[:1] == ['--'] else a.cmd
    root = L.private_root()
    led = L.Ledger(a.ledger)
    listen = a.listen or [str(free_port())]

    def finish(code, tag, why):
        led.event(a.name, 'job_end', f'exit {code}: {why}')
        path = L.write_report(led, a.name, tag)
        log(f'exit {code} ({why}); ledger report {path}')
        return code

    def gate():
        """§0 space and night rules now: (stop_at, why, refusal or None)."""
        if free_bytes() < a.min_free_gb * 1e9:
            return None, '', f'/home free {free_bytes() / 1e9:.1f} GB < {a.min_free_gb} GB'
        ok, stop_at, why = schedule(dt.datetime.now().astimezone(), a.projected_tokens, a.allow_daytime)
        return stop_at, why, None if ok else why

    bad = check_projection(a)
    if bad:
        return finish(EXIT_STOP, 'refused', bad)
    stop_at, why, refusal = gate()
    if refusal:
        return finish(EXIT_STOP, 'refused', refusal)
    lock_fd = None
    if a.job_class == 'heavy':
        lock_path = os.path.join(L.private_dir(os.path.join(root, 'ledger')), 'heavy.lock')
        lock_fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
        os.fchmod(lock_fd, 0o600)
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | (0 if a.wait_lock else fcntl.LOCK_NB))
        except BlockingIOError:
            return finish(EXIT_STOP, 'refused', 'another heavy model job holds ledger/heavy.lock')
        # the wait may have taken hours: space and the night window are checked again with the lock held
        stop_at, why, refusal = gate()
        if refusal:
            os.close(lock_fd)
            return finish(EXIT_STOP, 'refused', f'after the heavy-lock wait: {refusal}')
        os.ftruncate(lock_fd, 0)
        os.write(lock_fd, f'{a.name} pid {os.getpid()} since {time.strftime("%Y-%m-%dT%H:%M:%S")}\n'.encode())
    led.event(a.name, 'job_start', f'batch {a.batch}; class {a.job_class}; data {a.data}; projected {a.projected_tokens:,}; '
                                   f'{why}; stop_at {stop_at}; cmd {cmd[:1]}')

    token_file = write_token(os.path.join(L.private_dir(os.path.join(root, 'ledger', 'tokens')), a.name))
    shim_argv = [sys.executable, os.path.join(HERE, 'shim.py'), '--job', a.name, '--batch', a.batch, '--run', a.run,
                 '--data', a.data, '--job-cap', str(a.projected_tokens),
                 '--namespace', a.namespace, '--token-file', token_file, '--pause-seconds', str(a.pause_seconds),
                 '--gateway-cmd', a.gateway_cmd, '--exit-on-stop']
    for l in listen:
        shim_argv += ['--listen', l]
    if a.ledger:
        shim_argv += ['--ledger', a.ledger]
    pyenv = dict(os.environ, PYTHONPYCACHEPREFIX=pycache_dir())
    shim = subprocess.Popen(shim_argv, env=pyenv)
    first_url = f'http://127.0.0.1:{listen[0].partition("=")[0]}'
    if not wait_healthy(first_url, shim):
        terminate(shim, 5)
        return finish(EXIT_STOP, 'failed', f'shim did not become healthy (exit {shim.returncode}; see the log above)')

    env = dict(pyenv, HSR_SHIM_URL=first_url + '/v1', HSR_SHIM_TOKEN_FILE=token_file, HSR_JOB=a.name, HSR_BATCH=a.batch,
               HSR_PRIVATE_ROOT=root, HSR_DATA=a.data,
               HSR_SHIM_URLS=json.dumps({l.partition('=')[2].partition('+')[0] or 'default': f'http://127.0.0.1:{l.partition("=")[0]}/v1'
                                         for l in listen}))
    sampler = None
    if a.sample:
        sample_out = os.path.join(L.private_dir(os.path.join(root, 'jobs', a.name)), f'resources-{time.strftime("%Y%m%dT%H%M%S")}.jsonl')
        s_argv = ['bun', os.path.realpath(SAMPLER), '--slice', a.slice, '--out', sample_out]
        if a.sample_dirs:
            s_argv += ['--dirs', a.sample_dirs]
        sampler = subprocess.Popen(s_argv, env=env)
    child = subprocess.Popen(cmd, env=env)
    code, tag, why = None, 'done', 'command finished'
    disk_checked = time.time()
    while code is None:
        time.sleep(1)
        rc = child.poll()
        if rc is not None:
            code, why = rc, f'command exited {rc}'
            if rc == EXIT_STOP:
                tag = 'stop'
            break
        if shim.poll() is not None:
            terminate(child)
            code, tag, why = EXIT_STOP, 'stop', f'shim exited {shim.returncode} (hard stop: cap or repeated rate limits)'
        elif stop_at and dt.datetime.now().astimezone() >= stop_at:
            terminate(child)
            code, tag, why = EXIT_STOP, 'night-stop', f'night window ended at {stop_at:%H:%M}; resume next night'
        elif time.time() - disk_checked >= 30 and (disk_checked := time.time()) and free_bytes() < a.min_free_gb * 1e9:
            terminate(child)
            code, tag, why = EXIT_STOP, 'disk', f'/home free fell under {a.min_free_gb} GB'
    if sampler:
        terminate(sampler, 10)  # SIGTERM → sample.ts takes a final sample, writes its summary, exits
    terminate(shim, 10)
    if lock_fd is not None:
        os.close(lock_fd)
    return finish(code, tag, why)


def cmd_install_slice(_a):
    dst = os.path.expanduser('~/.config/systemd/user/hsr.slice')
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    shutil.copyfile(os.path.join(HERE, 'hsr.slice'), dst)
    subprocess.check_call(['systemctl', '--user', 'daemon-reload'])
    subprocess.check_call(['systemctl', '--user', 'start', 'hsr.slice'])
    subprocess.call(['systemctl', '--user', 'show', 'hsr.slice', '-p', 'ControlGroup', '-p', 'MemoryMax', '-p', 'CPUQuotaPerSecUSec'])
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sp = ap.add_subparsers(dest='sub', required=True)
    sp.add_parser('install-slice')
    p = sp.add_parser('run'); common(p); p.add_argument('--wait', action='store_true')
    p = sp.add_parser('exec'); common(p)
    p = sp.add_parser('shim-unit')
    p.add_argument('--name', required=True); p.add_argument('--batch', required=True); p.add_argument('--run', default='')
    p.add_argument('--listen', action='append'); p.add_argument('--idle-exit', type=float, default=900.0)
    p.add_argument('--projected-tokens', type=int, required=True); p.add_argument('--data', required=True, choices=('private', 'public'))
    p.add_argument('--pause-seconds', type=float, default=900.0); p.add_argument('--gateway-cmd', default='omp auth-gateway stdio')
    p.add_argument('--ledger', default=None); p.add_argument('--slice', default='hsr.slice')
    a = ap.parse_args(argv)
    return {'install-slice': cmd_install_slice, 'run': cmd_run, 'exec': cmd_exec, 'shim-unit': cmd_shim_unit}[a.sub](a)


if __name__ == '__main__':
    sys.exit(main())
