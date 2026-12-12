"""Acceptance tests for package 1b (design v2 §10) and its R1 fixes (Delta 2 items 5 and 9): the shim, ledger and
scheduler against fake_gateway.py; private-mode tests also run redact-worker.ts (bun) on a test deny list.

Run as a script, so no bytecode lands beside the checkout:
  <venv>/bin/python research/hindsight/llm-proxy/test_shim.py [-v] [TestClass.test_name]
Every test uses its own private root (HSR_PRIVATE_ROOT, a temp dir) and its own loopback ports; no model is called.
"""
import sys

sys.dont_write_bytecode = True
import datetime as dt, fcntl, json, os, shutil, signal, socket, subprocess, tempfile, threading, time, unittest  # noqa: E402
import urllib.error, urllib.request  # noqa: E402

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
import job  # noqa: E402
import ledger as L  # noqa: E402

PY = sys.executable
FAKE = f'{PY} {os.path.join(HERE, "fake_gateway.py")}'
CODEX, HAIKU = 'openai-codex/gpt-6-luna', 'anthropic/claude-haiku-5-5'
CAPS = {'subscriptions': {'openai-codex': {'total': 3_000_000, 'batches': {'t': 1_000_000, 'u': 1_500_000}},
                          'anthropic': {'total': 20_000, 'batches': {'t': 5_000, 'u': 10_000}}}}


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def body(text='hello', model=CODEX, max_tokens=100, **kw):
    return {'model': model, 'messages': [{'role': 'user', 'content': text}], 'max_completion_tokens': max_tokens, **kw}


class Base(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix='hsr-1b-test-')
        os.environ['HSR_PRIVATE_ROOT'] = self.root
        self.gw = os.path.join(self.root, 'gw')
        os.makedirs(self.gw)
        os.makedirs(os.path.join(self.root, 'ledger'))
        caps = os.path.join(self.root, 'caps.json')
        with open(caps, 'w') as f:
            json.dump(CAPS, f)
        subprocess.check_call([PY, os.path.join(HERE, 'ledger.py'), 'init', '--caps', caps], stdout=subprocess.DEVNULL)
        self.token = 'x' * 64
        with open(os.path.join(self.root, 'ledger', 'token'), 'w') as f:
            f.write(self.token)
        self.port = free_port()
        self.procs = []

    def tearDown(self):
        for p in self.procs:
            if p.poll() is None:
                p.terminate()
                p.wait(10)
        shutil.rmtree(self.root, ignore_errors=True)

    def plan(self, steps):
        with open(os.path.join(self.gw, 'plan.json'), 'w') as f:
            json.dump(steps, f)

    def spawn(self, *extra, job='test', batch='t', data='public', port=None):
        env = dict(os.environ, FAKE_GW_DIR=self.gw)
        port = port or self.port
        err = open(os.path.join(self.root, f'shim-{len(self.procs)}.err'), 'w')
        p = subprocess.Popen([PY, os.path.join(HERE, 'shim.py'), '--job', job, '--batch', batch, '--data', data,
                              '--listen', str(port), '--listen', f'{port + 1}=retain', *extra, '--gateway-cmd', FAKE],
                             env=env, stderr=err)
        err.close()
        self.procs.append(p)
        return p

    def start(self, *extra, **kw):
        p = self.spawn(*extra, **kw)
        for _ in range(150):
            if p.poll() is not None:
                return p
            try:
                urllib.request.urlopen(f'http://127.0.0.1:{kw.get("port") or self.port}/healthz', timeout=1).close()
                return p
            except OSError:
                time.sleep(0.1)
        raise RuntimeError('shim did not start')

    def call(self, b, headers=None, token=True, port=None):
        h = {'Content-Type': 'application/json', **(headers or {})}
        if token:
            h['Authorization'] = f'Bearer {self.token}'
        req = urllib.request.Request(f'http://127.0.0.1:{port or self.port}/v1/chat/completions', json.dumps(b).encode(), h)
        t0 = time.perf_counter()
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return r.status, json.load(r), dict(r.headers), time.perf_counter() - t0
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.load(e), dict(e.headers), time.perf_counter() - t0

    def health(self):
        with urllib.request.urlopen(f'http://127.0.0.1:{self.port}/healthz', timeout=2) as r:
            return json.load(r)

    def gw_calls(self):
        p = os.path.join(self.gw, 'calls.jsonl')
        if not os.path.exists(p):
            return []
        with open(p) as f:
            return [json.loads(l) for l in f]

    def ledger(self):
        return L.Ledger(os.path.join(self.root, 'ledger', 'ledger.sqlite'))

    def rows(self, sql, args=()):
        return self.ledger().db.execute(sql, args).fetchall()


class TestShim(Base):
    def test_reservation_refuses_over_cap_call_and_stops_job(self):
        p = self.start('--exit-on-stop')
        st, _, _, _ = self.call(body(model=HAIKU, max_tokens=1000))
        self.assertEqual(st, 200)
        # Anthropic batch t sub-cap 5,000: committed ~10 + bound > 10,000 → refused before sending
        st, out, _, _ = self.call(body('second', model=HAIKU, max_tokens=10000))
        self.assertEqual(st, 402)
        self.assertEqual(out['error']['type'], 'hsr_cap_exceeded')
        self.assertIn('batch t sub-cap 5000', out['error']['message'])
        self.assertEqual(len(self.gw_calls()), 1, 'the refused call must not reach the gateway')
        self.assertEqual(p.wait(10), 75)
        self.assertEqual([r[0] for r in self.rows('SELECT state FROM calls ORDER BY id')], ['booked', 'refused'])
        self.assertTrue(any(r.endswith('-stop.txt') for r in os.listdir(os.path.join(self.root, 'ledger', 'reports'))))

    def test_total_cap_and_job_projection_refuse(self):
        led = self.ledger()
        cid = led.reserve(job='j', run='', purpose='p', batch='u', model=HAIKU, effort=None, ns='', key='k', replicate=0, est=9000)
        led.book(cid, status=200, usage={'prompt_tokens': 8000, 'completion_tokens': 1000}, secs=1)
        cid = led.reserve(job='j', run='', purpose='p', batch='t', model=HAIKU, effort=None, ns='', key='k', replicate=0, est=4000)
        led.book(cid, status=200, usage={'prompt_tokens': 3000, 'completion_tokens': 1000}, secs=1)
        led.db.execute("UPDATE caps SET cap=10000 WHERE sub='anthropic' AND batch='t'")
        with self.assertRaises(L.CapExceeded) as cm:  # total 13,000 committed; 8,000 more exceeds 20,000, batch room 6,000
            led.reserve(job='j', run='', purpose='p', batch='t', model=HAIKU, effort=None, ns='', key='k', replicate=0, est=8000)
        self.assertIn('total cap', str(cm.exception))
        with self.assertRaises(L.CapExceeded) as cm:  # job j has 13,000 committed; projection 15,000
            led.reserve(job='j', run='', purpose='p', batch='t', model=HAIKU, effort=None, ns='', key='k', replicate=0, est=3000,
                        job_cap=15000)
        self.assertIn('job j projection 15000', str(cm.exception))

    def test_output_limit_enforced_for_anthropic_and_full_ceiling_reserved_for_codex(self):
        self.start('--default-max-output', '321')
        self.call(body('a', model=HAIKU, max_tokens=77))
        self.call({'model': HAIKU, 'messages': [{'role': 'user', 'content': 'b'}]})
        self.call(body('c', model=CODEX, max_tokens=77))
        sent = self.gw_calls()
        self.assertEqual([(c['max_tokens'], c['max_completion_tokens']) for c in sent], [(77, None), (321, None), (None, 77)])
        reserves = [r[0] for r in self.rows('SELECT out_reserve FROM calls ORDER BY id')]
        self.assertEqual(reserves, [77, 321, 128000])

    def test_input_bound_covers_utf8_bytes(self):
        self.start()
        text = 'Grüße 東京 🚀 ' * 200
        self.call(body(text, model=HAIKU, max_tokens=10))
        est, nbytes = self.rows('SELECT est, prompt_bytes FROM calls')[0]
        self.assertGreaterEqual(nbytes, len(text.encode()))
        self.assertEqual(est, nbytes + L.MESSAGE_MARGIN + L.FIXED_MARGIN + 10)

    def test_rate_limit_pauses_halves_and_retries_same_model(self):
        self.plan([{'status': 429, 'message': 'rate limit'}])
        self.start('--pause-seconds', '2')
        st, _, _, secs = self.call(body())
        self.assertEqual(st, 200)
        self.assertGreaterEqual(secs, 2.0)
        h = self.health()
        self.assertEqual(h['concurrency'], {'openai-codex': 1, 'anthropic': 1})
        self.assertEqual(h['pauses_last_hour'], 1)
        calls = self.gw_calls()
        self.assertEqual([c['status'] for c in calls], [429, 200])
        self.assertEqual({c['model'] for c in calls}, {CODEX})
        # one reservation per attempt; the 429 is a definite rejection and releases its bound
        self.assertEqual([r[0] for r in self.rows('SELECT state FROM calls ORDER BY id')], ['released', 'booked'])
        self.assertEqual(self.rows("SELECT COUNT(*) FROM events WHERE kind='pause'")[0][0], 1)

    def test_ambiguous_attempts_keep_their_bound(self):
        self.plan([{'status': 502, 'message': 'Codex is at capacity'}, {'nousage': True}])
        self.start('--pause-seconds', '0.5')
        st, _, _, _ = self.call(body(model=HAIKU, max_tokens=50))
        self.assertEqual(st, 200)  # 502 → ambiguous + pause + retry; the retry answered 200 without usage
        rows = self.rows('SELECT state, est FROM calls ORDER BY id')
        self.assertEqual([r[0] for r in rows], ['ambiguous', 'ambiguous'])
        self.assertEqual(self.ledger().committed('anthropic', 't'), sum(r[1] for r in rows))

    def test_retry_needs_a_new_reservation(self):
        # bound ≈ 2.6k per attempt; the first attempt's 502 keeps it committed; the retry's reservation exceeds 5,000
        self.plan([{'status': 502}])
        p = self.start('--pause-seconds', '0.5', '--exit-on-stop')
        st, out, _, _ = self.call(body(model=HAIKU, max_tokens=2000))
        self.assertEqual((st, out['error']['type']), (402, 'hsr_cap_exceeded'))
        self.assertEqual(len(self.gw_calls()), 1)
        self.assertEqual([r[0] for r in self.rows('SELECT state FROM calls ORDER BY id')], ['ambiguous', 'refused'])
        self.assertEqual(p.wait(10), 75)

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
        self.assertTrue(after and min(c['t'] for c in after) - t0 >= 2.0)
        self.assertEqual(max(c['inflight'] for c in after), 1)

    def test_three_pauses_in_an_hour_stop_the_job(self):
        self.plan([{'status': 429}] * 3)
        p = self.start('--pause-seconds', '0.5', '--exit-on-stop')
        st, out, _, _ = self.call(body())
        self.assertEqual((st, out['error']['type']), (503, 'hsr_stopped'))
        self.assertEqual(p.wait(10), 75)
        self.assertEqual([r[0] for r in self.rows('SELECT state FROM calls')], ['released'] * 3)

    def test_pause_state_persists_across_restarts_of_the_logical_job(self):
        self.plan([{'status': 429}])
        a = self.start('--pause-seconds', '4')
        def doomed():  # its shim is killed mid-pause, so the connection drops
            try:
                self.call(body())
            except OSError:
                pass
        threading.Thread(target=doomed, daemon=True).start()
        for _ in range(50):
            if self.rows("SELECT COUNT(*) FROM events WHERE kind='pause'")[0][0]:
                break
            time.sleep(0.1)
        a.send_signal(signal.SIGKILL)  # crash while paused
        a.wait(10)
        self.plan([{'status': 429}, {'status': 429}])
        b = self.start('--pause-seconds', '0.5', '--exit-on-stop')
        h = self.health()
        self.assertGreater(h['paused_for'], 0, 'the first pause must continue after the restart')
        self.assertEqual((h['concurrency'], h['pauses_last_hour']), ({'openai-codex': 1, 'anthropic': 1}, 1))
        st, out, _, secs = self.call(body('after restart'))
        # incidents 2 and 3 in the same hour (one before the restart) stop the job
        self.assertEqual((st, out['error']['type']), (503, 'hsr_stopped'))
        self.assertEqual(b.wait(10), 75)
        c = self.spawn()
        self.assertEqual(c.wait(15), 75, 'a stopped logical job refuses to start')
        self.assertIn('is stopped', self.rows("SELECT detail FROM events WHERE kind='start_refused'")[0][0])
        subprocess.check_call([PY, os.path.join(HERE, 'ledger.py'), 'job-clear', '--job', 'test', '--by', 'test'], stdout=subprocess.DEVNULL)
        self.start()
        self.assertTrue(self.health()['ok'])

    def test_one_live_shim_per_logical_job(self):
        self.start()
        second = self.spawn(port=free_port())
        self.assertEqual(second.wait(15), 75)
        self.assertIn('already served by live pid', self.rows("SELECT detail FROM events WHERE kind='start_refused'")[0][0])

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
        self.assertEqual(self.call(b, {'X-HSR-Namespace': 'ns2'})[2]['X-HSR-Cache'], 'miss')
        self.assertEqual(self.call(b, {'X-HSR-Namespace': 'ns1', 'X-HSR-Nocache': '1'})[2]['X-HSR-Cache'], 'miss')
        self.assertEqual(self.call(b, {'X-HSR-Namespace': 'ns1', 'X-HSR-Nocache': '1'})[2]['X-HSR-Cache'], 'hit')
        self.assertEqual(len(self.gw_calls()), 3)
        self.assertEqual(self.rows("SELECT COUNT(*), SUM(billable) FROM calls WHERE state='hit'")[0], (21, 0))
        print(f'\ncache hit latency p50 {hits[10] * 1000:.2f} ms, max {hits[-1] * 1000:.2f} ms (n=20)', file=sys.stderr)

    def test_auth_allowlist_effort_and_schema(self):
        self.start()
        self.assertEqual(self.call(body(), token=False)[0], 401)
        st, out, _, _ = self.call(body(model='anthropic/claude-opus-5-5'))
        self.assertEqual((st, out['error']['type']), (400, 'hsr_rejected'))
        self.assertEqual(self.call(body(reasoning_effort='high'))[0], 400)
        self.assertEqual(self.call(body(model='openai-codex/gpt-6.3-astra', reasoning_effort='xhigh'))[0], 400)
        self.assertEqual(self.call(body(model='anthropic/claude-sonnet-5-5', reasoning_effort='low'))[0], 400)
        img = {'model': CODEX, 'messages': [{'role': 'user', 'content': [{'type': 'image_url', 'image_url': {'url': 'x'}}]}]}
        self.assertEqual(self.call(img)[0], 400)
        schema = {'type': 'object', 'properties': {'ok': {'type': 'boolean'}}}
        st, _, _, _ = self.call(body('json please', response_format={'type': 'json_schema', 'json_schema': {'name': 'x', 'schema': schema}}))
        self.assertEqual(st, 200)
        last = self.gw_calls()[-1]
        self.assertIn('conforms to this JSON Schema', last['system'])
        self.assertEqual(last['effort'], 'low')
        self.assertEqual(len(self.gw_calls()), 1)

    def test_listener_default_purpose_and_header_override(self):
        self.start()
        self.call(body('a'))
        self.call(body('b'), port=self.port + 1)
        self.call(body('c'), {'X-HSR-Purpose': 'judge', 'X-HSR-Run': 'r7'}, port=self.port + 1)
        self.assertEqual(self.rows('SELECT purpose, run FROM calls ORDER BY id'), [('default', ''), ('retain', ''), ('judge', 'r7')])

    def test_idle_exit(self):
        p = self.start('--idle-exit', '1.5')
        self.call(body())
        self.assertEqual(p.wait(10), 0)


SECRET_TEXT = 'deploy with glpat-abcdefghijklmnopqrst on secret-host.internal for ProjectZed, PASSWORD=hunter2hunter2'


class TestPrivate(Base):
    def setUp(self):
        super().setUp()
        os.makedirs(os.path.join(self.root, 'privacy'))
        with open(os.path.join(self.root, 'privacy', 'deny.txt'), 'w') as f:
            f.write('# test deny list\nhost:secret-host.internal\nProjectZed\n')

    def consent(self):
        with open(os.path.join(self.root, 'privacy', 'owner-consent.json'), 'w') as f:
            json.dump({'private_egress': True, 'by': 'test'}, f)

    def test_private_job_refuses_to_start_without_owner_consent(self):
        p = self.spawn(data='private')
        self.assertEqual(p.wait(15), 75)
        self.assertIn('owner consent', self.rows("SELECT detail FROM events WHERE kind='start_refused'")[0][0])

    def test_private_job_refuses_to_start_without_deny_list(self):
        self.consent()
        os.remove(os.path.join(self.root, 'privacy', 'deny.txt'))
        p = self.spawn(data='private')
        self.assertEqual(p.wait(30), 75)
        self.assertIn('redaction worker', self.rows("SELECT detail FROM events WHERE kind='start_refused'")[0][0])

    def test_private_call_without_flag_is_refused_and_flagged_call_is_redacted(self):
        self.consent()
        self.start(data='private')
        st, out, _, _ = self.call(body(SECRET_TEXT))
        self.assertEqual((st, out['error']['type']), (400, 'hsr_unredacted'))
        self.assertEqual(self.gw_calls(), [], 'nothing reaches the gateway without the flag')
        st, _, _, _ = self.call(body(SECRET_TEXT), {'X-HSR-Redact': '1'})
        self.assertEqual(st, 200)
        sent = self.gw_calls()[0]['texts'][0]
        for raw in ('glpat-abcdefghijklmnopqrst', 'secret-host.internal', 'hunter2hunter2'):
            self.assertNotIn(raw, sent)
        self.assertIn('gitlab.example', sent)
        red, residual, data = self.rows('SELECT redactions, deny_residual, data FROM calls')[0]
        self.assertEqual(json.loads(red), {'token': 1, 'env-secret': 1, 'host': 1})
        self.assertEqual((residual, data), (1, 'private'))  # ProjectZed is a non-host literal: counted, not replaced

    def test_redact_listener_flag(self):
        self.consent()
        p2 = free_port()
        env = dict(os.environ, FAKE_GW_DIR=self.gw)
        self.procs.append(subprocess.Popen([PY, os.path.join(HERE, 'shim.py'), '--job', 'test2', '--batch', 't', '--data', 'private',
                                            '--listen', f'{p2}=retain+redact', '--gateway-cmd', FAKE], env=env, stderr=subprocess.DEVNULL))
        for _ in range(150):
            try:
                urllib.request.urlopen(f'http://127.0.0.1:{p2}/healthz', timeout=1).close()
                break
            except OSError:
                time.sleep(0.1)
        st, _, _, _ = self.call(body(SECRET_TEXT), port=p2)
        self.assertEqual(st, 200)
        self.assertNotIn('glpat-abcdefghijklmnopqrst', self.gw_calls()[0]['texts'][0])

    def test_public_job_refuses_the_redaction_flag(self):
        self.start()
        st, out, _, _ = self.call(body('x'), {'X-HSR-Redact': '1'})
        self.assertEqual((st, out['error']['type']), (400, 'hsr_private_in_public_job'))


class TestLedger(Base):
    def test_dead_process_reservation_is_abandoned_and_stays_committed(self):
        led = self.ledger()
        cid = led.reserve(job='j', run='', purpose='p', batch='t', model=CODEX, effort='low', ns='', key='k', replicate=0, est=7000)
        dead = subprocess.Popen(['true'])
        dead.wait()
        led.db.execute('UPDATE calls SET pid=? WHERE id=?', (dead.pid, cid))
        self.assertEqual(led.reap(), 1)
        self.assertEqual(led.committed('openai-codex', 't'), 7000)

    def test_grant_and_close_batch_move_tokens_through_the_reserve(self):
        led = self.ledger()
        self.assertEqual(led.reserve_available('openai-codex'), 500_000)
        with self.assertRaises(L.CapExceeded):
            led.grant('openai-codex', 't', 500_001, 'test')
        led.close_batch('openai-codex', 'u')
        self.assertEqual(led.reserve_available('openai-codex'), 2_000_000)
        led.grant('openai-codex', 't', 10000, 'test')
        self.assertEqual(led.batch_limit('openai-codex', 't'), 1_010_000)

    def test_bound_formula(self):
        self.assertEqual(L.estimate_tokens(1000, 2, 300), 1000 + 2 * L.MESSAGE_MARGIN + L.FIXED_MARGIN + 300)


class TestJob(Base):
    CLIENT = ("import json,os,sys,urllib.request,urllib.error\n"
              "tok=open(os.environ['HSR_SHIM_TOKEN_FILE']).read().strip()\n"
              "def call(model, n):\n"
              "  r=urllib.request.Request(os.environ['HSR_SHIM_URL']+'/chat/completions',json.dumps({'model':model,"
              "'messages':[{'role':'user','content':'x'}],'max_completion_tokens':n}).encode(),{'Authorization':'Bearer '+tok,'Content-Type':'application/json'})\n"
              "  try: return urllib.request.urlopen(r).status\n"
              "  except urllib.error.HTTPError as e: return e.code\n")

    def exec_job(self, name, script, *extra, cls='light', projected='300000'):
        env = dict(os.environ, FAKE_GW_DIR=self.gw)
        return subprocess.run([PY, os.path.join(HERE, 'job.py'), 'exec', '--name', name, '--batch', 't', '--listen', str(self.port),
                               '--class', cls, '--projected-tokens', projected, '--data', 'public',
                               '--min-free-gb', '1', '--gateway-cmd', FAKE, *extra, '--', PY, '-c', script],
                              env=env, capture_output=True, text=True, timeout=120)

    def test_schedule_window(self):
        tz = dt.timezone(dt.timedelta(hours=-6))
        noon, late, early = (dt.datetime(2026, 12, 12, h, 0, tzinfo=tz) for h in (12, 23, 3))
        self.assertEqual(job.schedule(noon, 500_000, False)[:2], (True, None))
        self.assertFalse(job.schedule(noon, 2_000_000, False)[0])
        self.assertTrue(job.schedule(noon, 2_000_000, True)[0])
        self.assertEqual(job.schedule(late, 2_000_000, False)[1], dt.datetime(2026, 12, 13, 7, 0, tzinfo=tz))
        self.assertEqual(job.schedule(early, 2_000_000, False)[1], dt.datetime(2026, 12, 12, 7, 0, tzinfo=tz))

    def test_job_runs_command_through_its_shim_and_reports(self):
        r = self.exec_job('ok', self.CLIENT + f"sys.exit(0 if call('{CODEX}', 100)==200 else 3)")
        self.assertEqual(r.returncode, 0, r.stderr)
        reports = os.listdir(os.path.join(self.root, 'ledger', 'reports'))
        self.assertTrue(any(x.startswith('ok-') and x.endswith('-done.txt') for x in reports))
        self.assertEqual(oct(os.stat(os.path.join(self.root, 'ledger', 'tokens', 'ok')).st_mode & 0o777), '0o600')
        # bytecode of the shim's modules goes under P, none beside the checkout
        cached = [f for _, _, fs in os.walk(os.path.join(self.root, 'cache', 'pycache')) for f in fs]
        self.assertTrue(any(f.startswith('ledger.') for f in cached), cached)
        self.assertFalse(os.path.exists(os.path.join(HERE, '__pycache__')))

    def test_job_projection_is_its_hard_cap(self):
        # the client ignores the 402 and keeps sleeping: the supervisor must stop it when the shim exits
        r = self.exec_job('cap', self.CLIENT + f"call('{HAIKU}', 100); call('{HAIKU}', 3000); import time; time.sleep(60)",
                          projected='3000')
        self.assertEqual(r.returncode, 75, r.stderr)
        self.assertIn('hard stop', r.stderr)
        self.assertIn('job cap projection 3000', self.rows("SELECT detail FROM events WHERE kind='cap_refusal'")[0][0])

    def test_every_job_declares_class_projection_and_data(self):
        env = dict(os.environ, FAKE_GW_DIR=self.gw)
        r = subprocess.run([PY, os.path.join(HERE, 'job.py'), 'exec', '--name', 'x', '--batch', 't', '--', 'true'],
                           env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)
        self.assertIn('--class', r.stderr)
        r = self.exec_job('big-light', 'pass', projected='600000')
        self.assertEqual(r.returncode, 75)
        self.assertIn('light job may project at most', r.stderr)

    def test_heavy_lock_is_exclusive(self):
        lock = os.open(os.path.join(self.root, 'ledger', 'heavy.lock'), os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        r = self.exec_job('second', 'pass', cls='heavy')
        self.assertEqual(r.returncode, 75)
        self.assertIn('heavy.lock', r.stderr)
        os.close(lock)

    def test_space_rechecked_after_lock_wait(self):
        lock = os.open(os.path.join(self.root, 'ledger', 'heavy.lock'), os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        threading.Timer(1.0, os.close, (lock,)).start()
        checks = []
        real = job.free_bytes
        job.free_bytes = lambda path='/home': (checks.append(1), 10**15 if len(checks) <= 1 else 0)[1]  # full disk after the wait
        try:
            rc = job.main(['exec', '--name', 'waiter', '--batch', 't', '--class', 'heavy', '--projected-tokens', '1000',
                           '--data', 'public', '--wait-lock', '--min-free-gb', '1', '--', 'true'])
        finally:
            job.free_bytes = real
        self.assertEqual(rc, 75)
        self.assertIn('after the heavy-lock wait', self.rows("SELECT detail FROM events WHERE kind='job_end'")[0][0])

    def test_night_rule_refuses_big_daytime_job(self):
        if not 7 <= dt.datetime.now().hour < 22:
            self.skipTest('only meaningful in daytime')
        r = self.exec_job('big', 'pass', cls='heavy', projected='2000000')
        self.assertEqual(r.returncode, 75)
        self.assertIn('22:00', r.stderr)


if __name__ == '__main__':
    unittest.main()
