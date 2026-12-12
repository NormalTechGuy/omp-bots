"""Research LLM shim (design v2 §0, §9.2, Delta 2 items 5 and 9): OpenAI-compatible HTTP on 127.0.0.1 over
`omp auth-gateway stdio`.

Grown from the feasibility probe's omp_llm_proxy.py (same gateway protocol, SSE re-emission, schema-in-prompt
for `response_format`, disk cache keyed by the request). Added:
  - bearer token (file, per stage) on every route except /healthz; loopback listeners only;
  - model allowlist and effort rules from §0; no fallback across models or providers, ever;
  - data class per job (`--data private|public`, required). Private: the owner-consent file
    `P/privacy/owner-consent.json` (`{"private_egress": true, ...}`) must exist, every call must carry the
    redaction flag (`X-HSR-Redact: 1`, or a listener declared `PORT=purpose+redact`), and the shim itself redacts
    every message text with tools/redact.ts and the deny list (redact-worker.ts) before anything is sent; a call
    without the flag, or any redaction failure, is refused (fail closed). Public: a call with the flag is refused;
  - global spend ledger (ledger.py) as a hard ceiling: before EVERY attempt (retries included) the shim reserves
    an upper bound = UTF-8 bytes sent + protocol margin + the output the call can reach. Output is enforced
    upstream for Anthropic (`max_tokens` always set: the request's maximum or --default-max-output). The
    gateway drops output limits for openai-codex (omp's codex provider deletes max_output_tokens /
    max_completion_tokens; measured 626 tokens for a 40-token limit), so a codex call reserves the model's
    full output ceiling (128,000). Refusal (subscription total, batch sub-cap or the job's projection
    `--job-cap`) answers HTTP 402 `hsr_cap_exceeded`, stops the job and, with --exit-on-stop, exits 75 after a
    ledger report. Only a definite rejection (gateway 4xx) releases a reservation; 5xx, timeouts, gateway exits,
    200 without usage and cancellations keep the bound committed;
  - concurrency per subscription (openai-codex 3, anthropic 2); on 429 / overload / 5xx / gateway failure the
    whole job pauses (default 15 min), halves every subscription's concurrency (floor 1) and retries the same
    request with the same model; three pauses within one hour stop the job. Pause deadline, incidents,
    concurrency and stop persist per logical job (`--job`) in the ledger, so a restarted shim continues them;
    a stopped job refuses to start until `ledger.py job-clear`; one live shim per logical job;
  - cache identity = sha256(X-HSR-Namespace | replicate | [redaction version] | canonical normalised request);
    X-HSR-Nocache: <n> (n >= 1) makes replicate n a separate cache entry (C10 repeats);
  - X-HSR-Run / X-HSR-Purpose headers, with per-listener default purposes (`--listen 18891=retain`) so Hindsight's
    retain and consolidation calls are booked separately;
  - --lifetime (exit after the stage) and --idle-exit (exit when no request for N seconds).
Cache hits are served while paused (they do not reach the provider).

Run: <venv>/bin/python shim.py --job NAME --batch 1 --data public --listen 18889 [--listen 18890=retain ...]
(normally started by job.py, which also writes the per-stage token, sets --job-cap from the projection and puts
Python bytecode caches under P).

Hindsight wiring (one shim, three listeners, so retain and consolidation are booked under their own purposes):
  job.py run --name N --batch B --class heavy --projected-tokens T --data private
     --listen 18889=hindsight+redact --listen 18890=retain+redact --listen 18891=consolidation+redact -- CMD
  and in CMD's Hindsight unit: HINDSIGHT_API_LLM_PROVIDER=openai, HINDSIGHT_API_LLM_API_KEY=$(cat $HSR_SHIM_TOKEN_FILE),
  HINDSIGHT_API_LLM_BASE_URL=http://127.0.0.1:18889/v1, HINDSIGHT_API_RETAIN_LLM_BASE_URL=http://127.0.0.1:18890/v1,
  HINDSIGHT_API_CONSOLIDATION_LLM_BASE_URL=http://127.0.0.1:18891/v1, HINDSIGHT_API_LLM_OPENAI_COMPATIBLE_JSON_MODE=false,
  HINDSIGHT_API_LLM_TIMEOUT=1200 (a rate-limit pause holds requests for 15 min; Hindsight's default timeout is 120 s).
"""
import argparse, asyncio, hashlib, hmac, json, os, re, signal, sys, time
from aiohttp import web

# No bytecode next to the public checkout (R1): job.py points PYTHONPYCACHEPREFIX under P for its units; a direct
# run writes none for the local modules.
sys.dont_write_bytecode = sys.dont_write_bytecode or not sys.pycache_prefix
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import ledger as L  # noqa: E402

# §0 model roles. Efforts: openai-codex `reasoning_effort`; Anthropic runs with thinking off (no effort field).
ALLOW = {
    'openai-codex/gpt-6.3-astra': ('low', 'medium'),
    'openai-codex/gpt-6-luna': ('low',),
    'anthropic/claude-sonnet-5-5': (None,),
    'anthropic/claude-haiku-5-5': (None,),
}
CONCURRENCY = {'openai-codex': 3, 'anthropic': 2}
# Largest output any allowed model can produce (`omp models`: max-out 128K for all four).
OUTPUT_CEILING = 128_000
# Subscriptions whose output limit the gateway forwards (measured: Anthropic max_tokens 40 → 40 completion tokens;
# openai-codex: limit dropped by the gateway, 626 tokens for a 40-token limit).
OUTPUT_ENFORCED = {'anthropic'}
RATE_LIMIT_RE = re.compile(r'rate.?limit|overload|too many requests|capacity|usage limit', re.I)
EXIT_STOP = 75
REDACT_WORKER = os.path.join(os.path.dirname(os.path.realpath(__file__)), 'redact-worker.ts')


def jerr(status, typ, message):
    return web.json_response({'error': {'type': typ, 'message': message}}, status=status)


def schema_in_prompt(body):
    """omp's gateway rejects response_format: move the schema into the prompt instead (soft structured output)."""
    rf = body.pop('response_format', None)
    if not rf or rf.get('type') == 'text':
        return
    if rf.get('type') == 'json_schema':
        schema = (rf.get('json_schema') or {}).get('schema')
        note = 'Respond with only a JSON object (no prose, no code fences) that conforms to this JSON Schema:\n' + json.dumps(schema)
    else:
        note = 'Respond with only a valid JSON object (no prose, no code fences).'
    msgs = body.setdefault('messages', [])
    if msgs and msgs[0].get('role') == 'system' and isinstance(msgs[0].get('content'), str):
        msgs[0]['content'] += '\n\n' + note
    else:
        msgs.insert(0, {'role': 'system', 'content': note})


def text_slots(body):
    """(container, key) of every free-text field sent to the provider: message contents, text parts, tool-call
    arguments. Raises ValueError for non-text content (images, audio), which neither redaction nor the byte
    bound covers."""
    slots = []
    for m in body.get('messages') or []:
        c = m.get('content')
        if isinstance(c, str):
            slots.append((m, 'content'))
        elif isinstance(c, list):
            for part in c:
                if not isinstance(part, dict) or part.get('type') != 'text':
                    raise ValueError('only text content parts are accepted')
                slots.append((part, 'text'))
        elif c is not None:
            raise ValueError('message content must be a string or a list of text parts')
        for tc in m.get('tool_calls') or []:
            fn = tc.get('function') or {}
            if isinstance(fn.get('arguments'), str):
                slots.append((fn, 'arguments'))
    return slots


def prompt_bytes(body):
    """UTF-8 size of everything the provider sees besides the model name and settings."""
    return len(json.dumps({'messages': body.get('messages'), 'tools': body.get('tools')}, ensure_ascii=False).encode())


def sse(resp):
    """Re-emit a non-streaming completion as one SSE chunk + [DONE] for clients that asked to stream."""
    ch = resp['choices'][0]
    chunk = {'id': resp['id'], 'object': 'chat.completion.chunk', 'created': resp['created'], 'model': resp['model'],
             'choices': [{'index': 0, 'delta': {'role': 'assistant', **{k: v for k, v in ch['message'].items() if v is not None}},
                          'finish_reason': ch['finish_reason']}], 'usage': resp.get('usage')}
    return f'data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n'


def classify(status, out):
    """(definite, rate_limited): definite = the provider did not run the request (gateway 4xx except 408);
    rate_limited = pause and retry (429, every 5xx, 408, rate-limit/overload text)."""
    e = (out or {}).get('error')
    msg = e.get('message') if isinstance(e, dict) else e
    rate = status in (408, 429) or status >= 500 or bool(RATE_LIMIT_RE.search(str(msg or '')))
    return (400 <= status < 500 and status != 408), rate


class Gateway:
    """JSON lines over `omp auth-gateway stdio` (or a replacement command for tests). Restarted when it exits."""

    def __init__(self, cmd, stderr_path):
        self.cmd, self.stderr_path = cmd, stderr_path
        self.proc, self.pending, self.next_id = None, {}, 0
        self.lock = asyncio.Lock()

    async def start(self):
        self.proc = await asyncio.create_subprocess_exec(
            *self.cmd, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=open(self.stderr_path, 'ab'), limit=64 * 2**20)
        first = json.loads(await self.proc.stdout.readline())
        if not first.get('ready'):
            raise RuntimeError(f'not ready: {first}')
        asyncio.create_task(self.reader(self.proc))
        return first

    async def reader(self, proc):
        while True:
            line = await proc.stdout.readline()
            if not line:
                for f in list(self.pending.values()):
                    if not f.done():
                        f.set_exception(RuntimeError('worker exited'))
                self.pending.clear()
                return
            msg = json.loads(line)
            fut = self.pending.pop(msg.get('id'), None)
            if fut and not fut.done():
                fut.set_result(msg)

    async def send(self, req, timeout=None):
        async with self.lock:
            if self.proc is None or self.proc.returncode is not None:
                await self.start()
            self.next_id += 1
            rid = self.next_id
            fut = asyncio.get_running_loop().create_future()
            self.pending[rid] = fut
            self.proc.stdin.write((json.dumps({'id': rid, **req}) + '\n').encode())
            await self.proc.stdin.drain()
        try:
            return await asyncio.wait_for(fut, timeout)
        finally:
            self.pending.pop(rid, None)

    async def call(self, path, body, timeout=None):
        return await self.send({'path': path, 'body': body}, timeout)

    async def close(self):
        if self.proc and self.proc.returncode is None:
            self.proc.stdin.close()
            try:
                await asyncio.wait_for(self.proc.wait(), 5)
            except asyncio.TimeoutError:
                self.proc.kill()


class Refused(Exception):
    """Startup refusal: the job may not run (stopped, owned by another process, no consent, no deny list)."""


class Shim:
    def __init__(self, a):
        self.a = a
        self.token = open(L.assert_private(a.token_file)).read().strip()
        if len(self.token) < 32:
            raise SystemExit('bearer token in --token-file is shorter than 32 characters')
        self.cache = L.private_dir(a.cache)
        self.log = open(L.assert_private(a.log), 'a', buffering=1)
        self.ledger = L.Ledger(a.ledger)
        self.gw = Gateway(a.gateway_cmd.split(), L.assert_private(a.log) + '.gateway-stderr')
        self.redactor = None
        self.redaction_version = None
        self.inflight = {k: 0 for k in CONCURRENCY}
        self.cond = asyncio.Condition()
        self.stopped = None  # reason string once the job must stop
        self.last_activity = time.time()
        self.active = 0
        self.started = time.time()
        self.exit_code = 0
        self.done = asyncio.Event()
        self.listeners = []
        for spec in a.listen:
            port, _, rest = spec.partition('=')
            purpose, _, flag = rest.partition('+')
            if flag not in ('', 'redact'):
                raise SystemExit(f'--listen {spec}: unknown flag {flag!r}')
            self.listeners.append((int(port), purpose or 'default', flag == 'redact'))

    # ---- persisted job state ----------------------------------------------------------------------------
    def load_state(self):
        try:
            st = self.ledger.claim_job(self.a.job, CONCURRENCY)
        except L.CapExceeded as e:
            raise Refused(str(e))
        if st['stopped']:
            raise Refused(f'job {self.a.job} is stopped ({st["stopped"]}); `ledger.py job-clear --job {self.a.job} --by WHO` lifts it')
        self.limit = {k: int(st['limits'].get(k, v)) for k, v in CONCURRENCY.items()}
        self.paused_until = float(st['paused_until'])
        self.pauses = [t for t in st['incidents'] if time.time() - t < 3600]

    def save_state(self):
        self.ledger.save_job(self.a.job, paused_until=self.paused_until, incidents=self.pauses, limits=self.limit, stopped=self.stopped)

    # ---- stop / pause -----------------------------------------------------------------------------------
    def stop(self, kind, reason):
        if self.stopped:
            return
        self.stopped = f'{kind}: {reason}'
        self.save_state()
        self.ledger.event(self.a.job, 'stop', self.stopped)
        path = L.write_report(self.ledger, self.a.job, 'stop')
        print(f'HSR STOP ({self.stopped}); ledger report {path}', file=sys.stderr, flush=True)
        if self.a.exit_on_stop:
            self.exit_code = EXIT_STOP
            asyncio.get_running_loop().call_later(1.0, self.done.set)

    async def pause(self, why):
        """Called by a request that saw a rate-limit-like failure. One pause per incident; halves concurrency."""
        async with self.cond:
            now = time.time()
            if now < self.paused_until:
                return  # another request already started this pause
            self.pauses = [t for t in self.pauses if now - t < 3600] + [now]
            if len(self.pauses) >= 3:
                self.stop('rate_limit', f'three pauses within one hour (last: {why})')
                self.cond.notify_all()
                return
            for k in self.limit:
                self.limit[k] = max(1, self.limit[k] // 2)
            self.paused_until = now + self.a.pause_seconds
            self.save_state()
            self.ledger.event(self.a.job, 'pause', f'{why}; {self.a.pause_seconds}s; concurrency now {self.limit}')
            print(f'HSR PAUSE {self.a.pause_seconds}s ({why}); concurrency {self.limit}', file=sys.stderr, flush=True)
        asyncio.get_running_loop().call_later(self.a.pause_seconds + 0.01, lambda: asyncio.ensure_future(self._wake()))

    async def _wake(self):
        async with self.cond:
            self.cond.notify_all()

    async def acquire(self, sub):
        async with self.cond:
            while True:
                if self.stopped:
                    return False
                wait = self.paused_until - time.time()
                if wait <= 0 and self.inflight[sub] < self.limit[sub]:
                    self.inflight[sub] += 1
                    return True
                try:
                    await asyncio.wait_for(self.cond.wait(), max(wait, 0.05) if wait > 0 else None)
                except asyncio.TimeoutError:
                    pass

    async def release(self, sub):
        async with self.cond:
            self.inflight[sub] -= 1
            self.cond.notify_all()

    # ---- HTTP -------------------------------------------------------------------------------------------
    def authorised(self, req):
        h = req.headers.get('Authorization', '')
        return h.startswith('Bearer ') and hmac.compare_digest(h[7:].strip(), self.token)

    async def healthz(self, _req):
        return web.json_response({'ok': not self.stopped, 'stopped': self.stopped, 'data': self.a.data,
                                  'paused_for': max(0, round(self.paused_until - time.time(), 1)),
                                  'concurrency': self.limit, 'inflight': self.inflight, 'pauses_last_hour': len(self.pauses)})

    async def models(self, req):
        if not self.authorised(req):
            return jerr(401, 'unauthorized', 'bearer token required')
        return web.json_response({'object': 'list', 'data': [{'id': m, 'object': 'model', 'owned_by': m.split('/')[0]} for m in ALLOW]})

    def normalise(self, body):
        """Validates model/effort, applies defaults. Returns (sub, effort) or raises ValueError."""
        model = body.get('model')
        if model not in ALLOW:
            raise ValueError(f'model {model!r} is not on the research allowlist {sorted(ALLOW)}')
        allowed = ALLOW[model]
        effort = body.get('reasoning_effort')
        if allowed == (None,):
            if effort not in (None, 'none') or body.get('thinking') or body.get('reasoning'):
                raise ValueError(f'{model} runs with thinking off; drop reasoning_effort/thinking')
            body.pop('reasoning_effort', None)
            effort = None
        else:
            if effort is None:
                effort = allowed[0]
                body['reasoning_effort'] = effort
            if effort not in allowed:
                raise ValueError(f'{model}: reasoning_effort {effort!r} not allowed (allowed {allowed})')
        if body.get('n', 1) != 1:
            raise ValueError('n != 1 is not supported')
        text_slots(body)  # rejects non-text content
        return L.subscription(model), effort

    def enforce_output(self, body, sub):
        """Sets the provider-side output limit where the gateway forwards it; returns the output reserve."""
        asked = body.get('max_completion_tokens') or body.get('max_tokens') or self.a.default_max_output
        if sub in OUTPUT_ENFORCED:
            out = min(int(asked), OUTPUT_CEILING)
            body.pop('max_completion_tokens', None)
            body['max_tokens'] = out
            return out
        return OUTPUT_CEILING

    async def redact(self, body):
        """Redacts every free-text field in place. Returns (counts, residual). Raises on any failure."""
        slots = text_slots(body)
        msg = await self.redactor.send({'texts': [c[k] for c, k in slots]}, timeout=60)
        if len(msg.get('texts') or []) != len(slots):
            raise RuntimeError('redaction worker returned a different number of texts')
        for (c, k), t in zip(slots, msg['texts']):
            c[k] = t
        return msg.get('counts') or {}, int(msg.get('residual') or 0)

    async def chat(self, req):
        if not self.authorised(req):
            return jerr(401, 'unauthorized', 'bearer token required')
        if self.stopped:
            return jerr(402 if self.stopped.startswith('cap') else 503, 'hsr_stopped', f'research job stopped: {self.stopped}')
        self.active += 1
        self.last_activity = time.time()
        try:
            return await self._chat(req)
        finally:
            self.active -= 1
            self.last_activity = time.time()

    async def _chat(self, req):
        t0 = time.time()
        body = await req.json()
        stream = bool(body.pop('stream', False))
        body.pop('stream_options', None)
        try:
            sub, effort = self.normalise(body)
            replicate = int(req.headers.get('X-HSR-Nocache', '0'))
            if replicate < 0:
                raise ValueError('X-HSR-Nocache must be >= 1')
        except ValueError as e:
            return jerr(400, 'hsr_rejected', str(e))
        flagged = req.headers.get('X-HSR-Redact') == '1' or req.app['redact']
        if self.a.data == 'private' and not flagged:
            self.ledger.event(self.a.job, 'unredacted_refusal', f'{body["model"]} call without the redaction flag')
            return jerr(400, 'hsr_unredacted', 'private job: calls must carry X-HSR-Redact: 1 (the shim redacts them)')
        if self.a.data == 'public' and flagged:
            return jerr(400, 'hsr_private_in_public_job', 'redaction flag on a public job: run private text in a --data private job')
        run = req.headers.get('X-HSR-Run', self.a.run)
        purpose = req.headers.get('X-HSR-Purpose') or req.app['default_purpose']
        ns = req.headers.get('X-HSR-Namespace', self.a.namespace)
        canon = json.dumps(body, sort_keys=True, separators=(',', ':'))
        redaction_id = f'redact:{self.redaction_version}\n' if self.a.data == 'private' else ''
        key = hashlib.sha256(f'{ns}\n{replicate}\n{redaction_id}{canon}'.encode()).hexdigest()
        path = f'{self.cache}/{key[:2]}/{key}.json'
        meta = dict(job=self.a.job, run=run, purpose=purpose, batch=self.a.batch, model=body['model'], effort=effort, ns=ns,
                    key=key, replicate=replicate)
        if os.path.exists(path):
            with open(path) as f:
                out = json.load(f)['response']
            secs = time.time() - t0
            self.ledger.record_hit(**meta, usage=out.get('usage'), secs=secs)
            self._log(meta, 200, True, out, secs, 0)
            return self._respond(out, 200, stream, True)

        counts, residual = {}, None
        if self.a.data == 'private':
            try:
                counts, residual = await self.redact(body)
            except Exception as e:  # noqa: BLE001 — any redaction failure refuses the call (fail closed)
                self.ledger.event(self.a.job, 'redaction_failure', f'{type(e).__name__}: {e}')
                return jerr(503, 'hsr_redaction_failed', f'redaction failed, call refused: {type(e).__name__}')
        schema_in_prompt(body)
        out_reserve = self.enforce_output(body, sub)
        nbytes = prompt_bytes(body)
        est = L.estimate_tokens(nbytes, len(body.get('messages') or []), out_reserve)
        extra = dict(job_cap=self.a.job_cap, prompt_bytes=nbytes, out_reserve=out_reserve, data=self.a.data,
                     redactions=counts, deny_residual=residual)

        attempts, status, out, err = 0, 599, None, None
        while True:
            if not await self.acquire(sub):
                status, out, err = 503, None, f'research job stopped: {self.stopped}'
                break
            try:
                cid = self.ledger.reserve(**meta, est=est, **extra)  # one reservation per attempt
            except L.CapExceeded as e:
                await self.release(sub)
                self._log(meta, 402, False, None, time.time() - t0, attempts, str(e))
                self.stop('cap', str(e))
                return jerr(402, 'hsr_cap_exceeded', str(e))
            attempts += 1
            ta = time.time()
            try:
                msg = await self.gw.call('/v1/chat/completions', body, timeout=self.a.upstream_timeout)
                status, out = msg['status'], msg.get('body')
            except (RuntimeError, asyncio.TimeoutError, json.JSONDecodeError, OSError) as e:
                status, out = 502, {'error': {'type': 'gateway', 'message': f'{type(e).__name__}: {e}'}}
            except BaseException:
                # cancelled mid-call: the provider may have run it, so the bound stays committed
                self.ledger.ambiguous(cid, status=None, secs=time.time() - ta, error='cancelled')
                await self.release(sub)
                raise
            await self.release(sub)
            usage = (out or {}).get('usage') if status == 200 else None
            if status == 200 and usage:
                self.ledger.book(cid, status=status, usage=usage, secs=time.time() - ta)
                total = L.usage_tokens(usage)[4]
                if total > est:
                    self.ledger.event(self.a.job, 'bound_exceeded', f'call {cid}: actual {total} > bound {est}')
                break
            e = (out or {}).get('error')
            err = (e.get('message') if isinstance(e, dict) else str(e)) if e else 'HTTP 200 without usage'
            definite, rate = classify(status, out)
            if definite:
                self.ledger.release(cid, status=status, secs=time.time() - ta, error=err)
            else:
                self.ledger.ambiguous(cid, status=status, secs=time.time() - ta, error=err)
            if status == 200 or not rate:
                break
            await self.pause(f'{body["model"]} HTTP {status}: {str(err)[:200]}')
        if status == 200:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            tmp = f'{path}.{os.getpid()}.tmp'
            with open(tmp, 'w') as f:
                json.dump({'v': 1, 'model': body['model'], 'ns': ns, 'replicate': replicate, 'created': time.time(), 'response': out}, f)
            os.replace(tmp, path)
        self._log(meta, status, False, out, time.time() - t0, attempts, err if status != 200 else None)
        if status == 503 and self.stopped:
            return jerr(402 if self.stopped.startswith('cap') else 503, 'hsr_stopped', err)
        return self._respond(out, status, stream, False)

    def _respond(self, out, status, stream, hit):
        headers = {'X-HSR-Cache': 'hit' if hit else 'miss'}
        if status == 200 and stream:
            return web.Response(text=sse(out), content_type='text/event-stream', headers=headers)
        return web.json_response(out, status=status, headers=headers)

    def _log(self, meta, status, hit, out, secs, attempts, err=None):
        u = (out or {}).get('usage') or {}
        self.log.write(json.dumps({'ts': round(time.time(), 3), **{k: meta[k] for k in ('job', 'run', 'purpose', 'batch', 'model', 'effort', 'replicate')},
                                   'key': meta['key'][:16], 'status': status, 'cache_hit': hit, 'attempts': attempts,
                                   'prompt_tokens': u.get('prompt_tokens'), 'completion_tokens': u.get('completion_tokens'),
                                   'cached_tokens': (u.get('prompt_tokens_details') or {}).get('cached_tokens'),
                                   'reasoning_tokens': (u.get('completion_tokens_details') or {}).get('reasoning_tokens'),
                                   'secs': round(secs, 3), 'error': err}) + '\n')

    # ---- lifecycle --------------------------------------------------------------------------------------
    async def watchdog(self):
        while not self.done.is_set():
            await asyncio.sleep(1)
            now = time.time()
            if self.a.lifetime and now - self.started > self.a.lifetime and self.active == 0:
                self.ledger.event(self.a.job, 'exit', 'lifetime reached')
                self.done.set()
            elif self.a.idle_exit and self.active == 0 and now - self.last_activity > self.a.idle_exit:
                self.ledger.event(self.a.job, 'exit', f'idle for {self.a.idle_exit}s')
                self.done.set()

    async def start_redactor(self):
        consent_path = os.path.join(L.private_root(), 'privacy', 'owner-consent.json')
        try:
            with open(consent_path) as f:
                consent = json.load(f)
        except (OSError, ValueError):
            consent = {}
        if consent.get('private_egress') is not True:
            raise Refused(f'private job without owner consent: {consent_path} must hold {{"private_egress": true, ...}}')
        self.redactor = Gateway(['bun', REDACT_WORKER], L.assert_private(self.a.log) + '.redact-stderr')
        try:
            ready = await self.redactor.start()
        except Exception as e:  # noqa: BLE001
            raise Refused(f'redaction worker did not start (deny list missing or invalid?): {type(e).__name__}: {e}')
        if not ready.get('deny') or not ready.get('version'):
            raise Refused(f'redaction worker reported no deny list: {ready}')
        self.redaction_version = ready['version']

    async def run(self):
        try:
            self.load_state()
            if self.a.data == 'private':
                await self.start_redactor()
        except Refused as e:
            self.ledger.event(self.a.job, 'start_refused', str(e))
            print(f'HSR REFUSED: {e}', file=sys.stderr, flush=True)
            if self.redactor:
                await self.redactor.close()
            return EXIT_STOP
        reaped = self.ledger.reap()
        await self.gw.start()
        self.ledger.event(self.a.job, 'start', f'pid {os.getpid()} batch {self.a.batch} data {self.a.data} listen {self.a.listen}; '
                          f'job cap {self.a.job_cap}; concurrency {self.limit}; paused {max(0, self.paused_until - time.time()):.0f}s; '
                          f'incidents {len(self.pauses)}; reaped {reaped}')
        runners = []
        for port, purpose, redact in self.listeners:
            app = web.Application(client_max_size=64 * 2**20)
            app['default_purpose'], app['redact'] = purpose, redact
            app.router.add_get('/healthz', self.healthz)
            app.router.add_get('/v1/models', self.models)
            app.router.add_post('/v1/chat/completions', self.chat)
            r = web.AppRunner(app, access_log=None)
            await r.setup()
            await web.TCPSite(r, '127.0.0.1', port).start()
            runners.append(r)
        loop = asyncio.get_running_loop()
        for s in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(s, self.done.set)
        if self.paused_until > time.time():
            loop.call_later(self.paused_until - time.time() + 0.01, lambda: asyncio.ensure_future(self._wake()))
        print(f'HSR SHIM ready on {self.a.listen} job={self.a.job} batch={self.a.batch} data={self.a.data}', file=sys.stderr, flush=True)
        asyncio.create_task(self.watchdog())
        await self.done.wait()
        for r in runners:
            await r.cleanup()
        await self.gw.close()
        if self.redactor:
            await self.redactor.close()
        self.ledger.release_job(self.a.job)
        if not self.stopped:
            self.ledger.event(self.a.job, 'exit', 'shutdown')
        return self.exit_code


def parse(argv=None):
    root = L.private_root()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--listen', action='append', required=True,
                    help='PORT[=default-purpose][+redact] (127.0.0.1 only); repeatable')
    ap.add_argument('--job', required=True, help='logical job name: booked with every call; pause/stop state persists under it')
    ap.add_argument('--batch', required=True, help='batch id whose sub-cap applies (§11)')
    ap.add_argument('--data', required=True, choices=('private', 'public'), help='private: consent + redaction required')
    ap.add_argument('--job-cap', type=int, default=None, help="the logical job's declared projection (tokens): a hard cap")
    ap.add_argument('--run', default='', help='default X-HSR-Run')
    ap.add_argument('--namespace', default='', help='default X-HSR-Namespace')
    ap.add_argument('--cache', default=os.path.join(root, 'cache', 'llm'))
    ap.add_argument('--log', default=os.path.join(root, 'ledger', 'calls.jsonl'))
    ap.add_argument('--ledger', default=os.path.join(root, 'ledger', 'ledger.sqlite'))
    ap.add_argument('--token-file', default=os.path.join(root, 'ledger', 'token'))
    ap.add_argument('--gateway-cmd', default='omp auth-gateway stdio')
    ap.add_argument('--pause-seconds', type=float, default=900.0)
    ap.add_argument('--upstream-timeout', type=float, default=900.0)
    ap.add_argument('--default-max-output', type=int, default=16384, help='output limit set (Anthropic) when the request has none')
    ap.add_argument('--lifetime', type=float, default=0, help='exit after N seconds (0 = no limit)')
    ap.add_argument('--idle-exit', type=float, default=0, help='exit after N idle seconds (0 = never)')
    ap.add_argument('--exit-on-stop', action='store_true', help='exit 75 after a hard stop (cap or repeated rate limits)')
    return ap.parse_args(argv)


def main(argv=None):
    os.umask(0o077)
    return asyncio.run(Shim(parse(argv)).run())


if __name__ == '__main__':
    sys.exit(main())
