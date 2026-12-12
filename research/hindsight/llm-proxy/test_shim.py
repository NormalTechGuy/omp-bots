"""Acceptance tests for package 1b (design v2 §10): the shim, ledger and scheduler against fake_gateway.py.

Run: <venv>/bin/python -m unittest research/hindsight/llm-proxy/test_shim.py -v
Every test uses its own private root (HSR_PRIVATE_ROOT, a temp dir) and its own loopback port; no model is called.
"""
import datetime as dt, json, os, shutil, socket, subprocess, sys, tempfile, threading, time, unittest, urllib.error, urllib.request

HERE = os.path.dirname(os.path.realpath(__file__))
PY = sys.executable
CAPS = {'subscriptions': {'openai-codex': {'total': 100000, 'batches': {'t': 20000, 'u': 50000}},
                          'anthropic': {'total': 10000, 'batches': {'t': 5000}}}}


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


class Base(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix='hsr-1b-test-')
        os.environ['HSR_PRIVATE_ROOT'] = self.root
        self.gw = os.path.join(self.root, 'gw')
        os.makedirs(self.gw)
        os.makedirs(os.path.join(self.root, 'ledger'))
        self.caps = os.path.join(self.root, 'caps.json')
        json.dump(CAPS, open(self.caps, 'w'))
        subprocess.check_call([PY, os.path.join(HERE, 'ledger.py'), 'init', '--caps', self.caps], stdout=subprocess.DEVNULL)
        self.token = 'x' * 64
        with open(os.path.join(self.root, 'ledger', 'token'), 'w') as f:
            f.write(self.token)
        self.port = free_port()
        self.proc = None

    def tearDown(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(10)
        shutil.rmtree(self.root, ignore_errors=True)

    def plan(self, steps):
        json.dump(steps, open(os.path.join(self.gw, 'plan.json'), 'w'))

    def start(self, *extra, batch='t'):
        env = dict(os.environ, FAKE_GW_DIR=self.gw)
        self.proc = subprocess.Popen([PY, os.path.join(HERE, 'shim.py'), '--job', 'test', '--batch', batch, '--listen', str(self.port),
                                      '--listen', f'{self.port + 1}=retain', *extra,
                                      '--gateway-cmd', f'{PY} {os.path.join(HERE, "fake_gateway.py")}'],
                                     env=env, stderr=open(os.path.join(self.root, 'shim.err'), 'w'))
        for _ in range(100):
            try:
                urllib.request.urlopen(f'http://127.0.0.1:{self.port}/healthz', timeout=1)
                return
            except OSError:
                time.sleep(0.1)
        raise RuntimeError(open(os.path.join(self.root, 'shim.err')).read())

    def call(self, body, headers=None, token=True):
        h = {'Content-Type': 'application/json', **(headers or {})}
        if token:
            h['Authorization'] = f'Bearer {self.token}'
        req = urllib.request.Request(f'http://127.0.0.1:{self.port}/v1/chat/completions', json.dumps(body).encode(), h)
        t0 = time.perf_counter()
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return r.status, json.load(r), dict(r.headers), time.perf_counter() - t0
        except urllib.error.HTTPError as e:
            return e.code, json.load(e), dict(e.headers), time.perf_counter() - t0

    def health(self):
        with urllib.request.urlopen(f'http://127.0.0.1:{self.port}/healthz', timeout=2) as r:
            return json.load(r)

    def gw_calls(self):
        p = os.path.join(self.gw, 'calls.jsonl')
        return [json.loads(l) for l in open(p)] if os.path.exists(p) else []

    def ledger(self):
        sys.path.insert(0, HERE)
        import ledger as L
        return L.Ledger(os.path.join(self.root, 'ledger', 'ledger.sqlite'))


def body(text='hello', model='openai-codex/gpt-6-luna', max_tokens=100, **kw):
    return {'model': model, 'messages': [{'role': 'user', 'content': text}], 'max_completion_tokens': max_tokens, **kw}


class TestShim(Base):
    def test_reservation_refuses_over_cap_call_and_stops_job(self):
        self.start('--exit-on-stop')
        st, out, _, _ = self.call(body(max_tokens=1000))
        self.assertEqual(st, 200)
        # batch t sub-cap 20,000: committed ~1,008 + estimate 30,000 > 20,000 → refused before sending
        st, out, _, _ = self.call(body('second', max_tokens=30000))
        self.assertEqual(st, 402)
        self.assertEqual(out['error']['type'], 'hsr_cap_exceeded')
        self.assertIn('batch t sub-cap 20000', out['error']['message'])
        self.assertEqual(len(self.gw_calls()), 1, 'the refused call must not reach the gateway')
        self.assertEqual(self.proc.wait(10), 75)
        led = self.ledger()
        states = [r[0] for r in led.db.execute('SELECT state FROM calls ORDER BY id')]
        self.assertEqual(states, ['booked', 'refused'])
        reports = os.listdir(os.path.join(self.root, 'ledger', 'reports'))
        self.assertTrue(any(r.endswith('-stop.txt') for r in reports))

    def test_total_cap_refuses_even_with_batch_room(self):
        led = self.ledger()
        led.db.execute("UPDATE caps SET cap=60000 WHERE sub='openai-codex' AND batch='u'")  # 20k + 60k > 100k total is fine
        cid = led.reserve(job='j', run='', purpose='p', batch='u', model='openai-codex/gpt-6-luna', effort='low', ns='', key='k',
                          replicate=0, est=59000)
        led.book(cid, status=200, usage={'prompt_tokens': 50000, 'completion_tokens': 9000}, attempts=1, secs=1)
        cid = led.reserve(job='j', run='', purpose='p', batch='t', model='openai-codex/gpt-6-luna', effort='low', ns='', key='k',
                          replicate=0, est=19000)
        led.book(cid, status=200, usage={'prompt_tokens': 18000, 'completion_tokens': 1000}, attempts=1, secs=1)
        import ledger as L
        with self.assertRaises(L.CapExceeded) as cm:  # total 78,000 committed; 23,000 more would exceed 100,000
            led.reserve(job='j', run='', purpose='p', batch='u', model='openai-codex/gpt-6-luna', effort='low', ns='', key='k',
                        replicate=0, est=23000)
        self.assertIn('total cap', str(cm.exception))

    def test_rate_limit_pauses_halves_and_retries_same_model(self):
        self.plan([{'status': 429, 'message': 'rate limit'}])
        self.start('--pause-seconds', '2')
        st, out, _, secs = self.call(body())
        self.assertEqual(st, 200)
        self.assertGreaterEqual(secs, 2.0)
        h = self.health()
        self.assertEqual(h['concurrency'], {'openai-codex': 1, 'anthropic': 1})
        self.assertEqual(h['pauses_last_hour'], 1)
        calls = self.gw_calls()
        self.assertEqual([c['status'] for c in calls], [429, 200])
        self.assertEqual({c['model'] for c in calls}, {'openai-codex/gpt-6-luna'})
        led = self.ledger()
        self.assertEqual(led.db.execute("SELECT attempts, state FROM calls").fetchone(), (2, 'booked'))
        self.assertEqual(led.db.execute("SELECT COUNT(*) FROM events WHERE kind='pause'").fetchone()[0], 1)

    def test_pause_holds_concurrent_requests_and_5xx_counts(self):
        self.plan([{'status': 529, 'message': 'overloaded', 'delay': 0.2}] + [{'delay': 0.3}] * 10)
        self.start('--pause-seconds', '2')
        results = []
        threads = [threading.Thread(target=lambda i=i: results.append(self.call(body(f'q{i}')))) for i in range(4)]
        t0 = time.perf_counter()
        for t in threads:
            t.start()
            time.sleep(0.02)
        for t in threads:
            t.join()
        self.assertTrue(all(r[0] == 200 for r in results))
        calls = self.gw_calls()
        after = [c for c in calls if c['t'] > calls[0]['t'] + 0.2]
        # every call sent after the 529 waited for the pause, and ran with the halved concurrency (3 → 1)
        self.assertTrue(after and min(c['t'] for c in after) - t0 >= 2.0)
        self.assertEqual(max(c['inflight'] for c in after), 1)

    def test_three_pauses_in_an_hour_stop_the_job(self):
        self.plan([{'status': 429}] * 3)
        self.start('--pause-seconds', '0.5', '--exit-on-stop')
        st, out, _, _ = self.call(body())
        self.assertEqual(st, 503)
        self.assertEqual(out['error']['type'], 'hsr_stopped')
        self.assertEqual(self.proc.wait(10), 75)
        led = self.ledger()
        self.assertEqual(led.db.execute("SELECT state FROM calls").fetchone()[0], 'released')

    def test_concurrency_limit_per_subscription(self):
        self.plan([{'delay': 0.5}] * 8)
        self.start()
        threads = [threading.Thread(target=self.call, args=(body(f'c{i}'),)) for i in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(max(c['inflight'] for c in self.gw_calls()), 3)

    def test_cache_hit_under_50ms_non_billable_and_replicates(self):
        self.start()
        b = body('cache me')
        st, _, h, _ = self.call(b, {'X-HSR-Namespace': 'ns1'})
        self.assertEqual((st, h['X-HSR-Cache']), (200, 'miss'))
        hits = []
        for _ in range(20):
            st, _, h, secs = self.call(b, {'X-HSR-Namespace': 'ns1'})
            self.assertEqual(h['X-HSR-Cache'], 'hit')
            hits.append(secs)
        hits.sort()
        self.assertLess(hits[-1], 0.050, f'cache hit latencies {hits}')
        self.assertEqual(self.call(b, {'X-HSR-Namespace': 'ns2'})[2]['X-HSR-Cache'], 'miss')  # namespace is part of identity
        self.assertEqual(self.call(b, {'X-HSR-Namespace': 'ns1', 'X-HSR-Nocache': '1'})[2]['X-HSR-Cache'], 'miss')
        self.assertEqual(self.call(b, {'X-HSR-Namespace': 'ns1', 'X-HSR-Nocache': '1'})[2]['X-HSR-Cache'], 'hit')
        self.assertEqual(len(self.gw_calls()), 3)
        led = self.ledger()
        self.assertEqual(led.db.execute("SELECT COUNT(*), SUM(billable) FROM calls WHERE state='hit'").fetchone(), (21, 0))
        print(f'\ncache hit latency p50 {hits[10] * 1000:.2f} ms, max {hits[-1] * 1000:.2f} ms (n=20)', file=sys.stderr)

    def test_auth_allowlist_effort_and_schema(self):
        self.start()
        self.assertEqual(self.call(body(), token=False)[0], 401)
        st, out, _, _ = self.call(body(model='anthropic/claude-opus-5-5'))
        self.assertEqual((st, out['error']['type']), (400, 'hsr_rejected'))
        self.assertEqual(self.call(body(reasoning_effort='high'))[0], 400)
        self.assertEqual(self.call(body(model='openai-codex/gpt-6.3-astra', reasoning_effort='xhigh'))[0], 400)
        self.assertEqual(self.call(body(model='anthropic/claude-sonnet-5-5', reasoning_effort='low'))[0], 400)
        schema = {'type': 'object', 'properties': {'ok': {'type': 'boolean'}}}
        st, _, _, _ = self.call(body('json please', response_format={'type': 'json_schema', 'json_schema': {'name': 'x', 'schema': schema}}))
        self.assertEqual(st, 200)
        last = self.gw_calls()[-1]
        self.assertIn('conforms to this JSON Schema', last['system'])
        self.assertEqual(last['effort'], 'low')  # default effort set explicitly
        self.assertEqual(len(self.gw_calls()), 1)

    def test_listener_default_purpose_and_header_override(self):
        self.start()
        self.call(body('a'))
        port, self.port = self.port, self.port + 1  # the `=retain` listener
        self.call(body('b'))
        self.call(body('c'), {'X-HSR-Purpose': 'judge', 'X-HSR-Run': 'r7'})
        self.port = port
        led = self.ledger()
        self.assertEqual(led.db.execute('SELECT purpose, run FROM calls ORDER BY id').fetchall(),
                         [('default', ''), ('retain', ''), ('judge', 'r7')])

    def test_idle_exit(self):
        self.start('--idle-exit', '1.5')
        self.call(body())
        self.assertEqual(self.proc.wait(10), 0)


class TestLedger(Base):
    def test_dead_process_reservation_is_abandoned_and_stays_committed(self):
        led = self.ledger()
        cid = led.reserve(job='j', run='', purpose='p', batch='t', model='openai-codex/gpt-6-luna', effort='low', ns='', key='k',
                          replicate=0, est=7000)
        dead = subprocess.Popen(['true']); dead.wait()
        led.db.execute('UPDATE calls SET pid=? WHERE id=?', (dead.pid, cid))
        self.assertEqual(led.reap(), 1)
        self.assertEqual(led.committed('openai-codex', 't'), 7000)

    def test_grant_and_close_batch_move_tokens_through_the_reserve(self):
        led = self.ledger()
        self.assertEqual(led.reserve_available('openai-codex'), 30000)
        import ledger as L
        with self.assertRaises(L.CapExceeded):
            led.grant('openai-codex', 't', 30001, 'test')
        led.close_batch('openai-codex', 'u')  # nothing spent: its 50,000 return to the reserve
        self.assertEqual(led.reserve_available('openai-codex'), 80000)
        led.grant('openai-codex', 't', 10000, 'test')
        self.assertEqual(led.batch_limit('openai-codex', 't'), 30000)

    def test_estimate_formula(self):
        import ledger as L
        self.assertEqual(L.estimate_tokens(3500, 100), 1100 + 100)
        self.assertEqual(L.estimate_tokens(1, 0), 2)  # ceil(ceil(1/3.5) * 1.1) = ceil(1.1)


class TestJob(Base):
    def test_schedule_window(self):
        sys.path.insert(0, HERE)
        import job
        tz = dt.timezone(dt.timedelta(hours=-6))
        noon, late, early = (dt.datetime(2026, 12, 12, h, 0, tzinfo=tz) for h in (12, 23, 3))
        self.assertEqual(job.schedule(noon, 500_000, False)[:2], (True, None))
        self.assertFalse(job.schedule(noon, 2_000_000, False)[0])
        self.assertTrue(job.schedule(noon, 2_000_000, True)[0])
        self.assertEqual(job.schedule(late, 2_000_000, False)[1], dt.datetime(2026, 12, 13, 7, 0, tzinfo=tz))
        self.assertEqual(job.schedule(early, 2_000_000, False)[1], dt.datetime(2026, 12, 12, 7, 0, tzinfo=tz))

    def exec_job(self, name, script, *extra):
        env = dict(os.environ, FAKE_GW_DIR=self.gw)
        return subprocess.run([PY, os.path.join(HERE, 'job.py'), 'exec', '--name', name, '--batch', 't', '--listen', str(self.port),
                               '--min-free-gb', '1', '--gateway-cmd', f'{PY} {os.path.join(HERE, "fake_gateway.py")}', *extra,
                               '--', PY, '-c', script], env=env, capture_output=True, text=True, timeout=120)

    CLIENT = ("import json,os,sys,urllib.request,urllib.error\n"
              "tok=open(os.environ['HSR_SHIM_TOKEN_FILE']).read().strip()\n"
              "def call(n):\n"
              "  r=urllib.request.Request(os.environ['HSR_SHIM_URL']+'/chat/completions',json.dumps({'model':'openai-codex/gpt-6-luna',"
              "'messages':[{'role':'user','content':'x'}],'max_completion_tokens':n}).encode(),{'Authorization':'Bearer '+tok,'Content-Type':'application/json'})\n"
              "  try: return urllib.request.urlopen(r).status\n"
              "  except urllib.error.HTTPError as e: return e.code\n")

    def test_job_runs_command_through_its_shim_and_reports(self):
        r = self.exec_job('ok', self.CLIENT + "sys.exit(0 if call(100)==200 else 3)")
        self.assertEqual(r.returncode, 0, r.stderr)
        reports = os.listdir(os.path.join(self.root, 'ledger', 'reports'))
        self.assertTrue(any(x.startswith('ok-') and x.endswith('-done.txt') for x in reports))
        self.assertEqual(oct(os.stat(os.path.join(self.root, 'ledger', 'tokens', 'ok')).st_mode & 0o777), '0o600')

    def test_job_cap_hit_exits_75(self):
        # the client ignores the 402 and keeps sleeping: the supervisor must stop it when the shim exits
        r = self.exec_job('cap', self.CLIENT + "call(100); call(50000); import time; time.sleep(60)")
        self.assertEqual(r.returncode, 75, r.stderr)
        self.assertIn('hard stop', r.stderr)

    def test_heavy_lock_is_exclusive(self):
        import fcntl
        lock = os.open(os.path.join(self.root, 'ledger', 'heavy.lock'), os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        r = self.exec_job('second', 'pass', '--heavy')
        self.assertEqual(r.returncode, 75)
        self.assertIn('heavy.lock', r.stderr)
        os.close(lock)

    def test_night_rule_refuses_big_daytime_job(self):
        if not 7 <= dt.datetime.now().hour < 22:
            self.skipTest('only meaningful in daytime')
        r = self.exec_job('big', 'pass', '--projected-tokens', '2000000')
        self.assertEqual(r.returncode, 75)
        self.assertIn('22:00', r.stderr)


if __name__ == '__main__':
    unittest.main()
