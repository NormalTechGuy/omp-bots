"""Global spend ledger for the Hindsight research programme (design v2 §0, §9.2, §11).

One SQLite database (WAL, shared by every shim process) books every model call:
  - before every attempt sent to a provider (retries included) the shim reserves an upper bound
    (`estimate_tokens`: UTF-8 bytes of everything sent + per-message and fixed protocol margin, plus the
    output ceiling the call can reach; Delta 2 item 9 replaces §0's chars/3.5 formula);
  - a reservation is refused when committed + bound exceeds the subscription cap, the batch sub-cap or the
    logical job's declared projection (committed = booked billable tokens + estimates of open, ambiguous and
    abandoned attempts);
  - after the answer, the reservation is replaced by the actual usage (prompt incl. cached + completion
    incl. reasoning); only a definite rejection (HTTP 4xx from the gateway: the provider did not run the
    request) releases it; every ambiguous outcome (5xx, timeout, gateway exit, 200 without usage, client
    cancelled) keeps the bound committed (`ambiguous`);
  - cache hits are booked as non-billable rows (deployment-equivalent cost, §5.6);
  - reservations of a process that died are marked `abandoned` and stay committed at their bound.
Per logical job (`job_state`): pause deadline, rate-limit incidents, concurrency, owning pid and stop reason
persist across shim restarts; a stopped job stays stopped until `job-clear`.
Sub-caps of closed batches shrink to what they spent; the difference returns to the reserve of the same
subscription. The reserve is released into a batch only by `grant` (parent agent's decision).

CLI (run with the research venv's python):
  ledger.py init [--caps FILE]           create the database and load caps (default: caps.default.json)
  ledger.py report [--job J] [--json]    totals per subscription, batch, purpose, run; events
  ledger.py grant --sub S --batch B --tokens N --by WHO [--note TEXT]
  ledger.py close-batch --sub S --batch B
  ledger.py reap                         mark reservations of dead processes abandoned
  ledger.py job-state [--job J]          persisted pause/concurrency/stop state per logical job
  ledger.py job-clear --job J --by WHO   clear a stopped job's stop (after the parent's decision)
"""
import argparse, json, os, sqlite3, sys, time

HERE = os.path.dirname(os.path.realpath(__file__))
REPO = os.path.realpath(os.path.join(HERE, '..', '..', '..'))
os.umask(0o077)


class PrivacyError(Exception):
    pass


def _realpath_loose(p):
    """Real path of p, resolving its deepest existing ancestor (mirrors tools/paths.ts realpathLoose)."""
    cur, rest = os.path.abspath(p), []
    while not os.path.exists(cur):
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        rest.append(os.path.basename(cur))
        cur = parent
    return os.path.join(os.path.realpath(cur), *reversed(rest))


def _inside(child, root):
    return child == root or child.startswith(root.rstrip('/') + '/')


def private_root():
    raw = os.environ.get('HSR_PRIVATE_ROOT') or os.path.expanduser('~/.local/state/omp-bots-research')
    if not os.path.isabs(raw):
        raise PrivacyError(f'private root must be absolute: {raw}')
    p = _realpath_loose(raw)
    if _inside(p, REPO) or _inside(REPO, p):
        raise PrivacyError(f'private root overlaps the public checkout: {p}')
    return p


def assert_private(p):
    """Absolute path (or relative to P) checked: strictly under P, not under the checkout. Returns the real path."""
    root = private_root()
    real = _realpath_loose(p if os.path.isabs(p) else os.path.join(root, p))
    if real == root or not _inside(real, root):
        raise PrivacyError(f'not under the private root: {p} (real {real})')
    if _inside(real, REPO):
        raise PrivacyError(f'inside the public checkout: {p} (real {real})')
    return real


def private_dir(p):
    real = assert_private(p)
    os.makedirs(real, mode=0o700, exist_ok=True)
    return real


def default_ledger_path():
    return os.path.join(private_root(), 'ledger', 'ledger.sqlite')


def subscription(model):
    sub = (model or '').split('/', 1)[0]
    if sub not in ('anthropic', 'openai-codex'):
        raise ValueError(f'unknown subscription for model {model!r}')
    return sub


MESSAGE_MARGIN = 16    # tokens of role/format framing per message
FIXED_MARGIN = 512     # provider-side framing and any gateway-added instructions (measured: 13-41 tokens)


def estimate_tokens(prompt_bytes, n_messages, output_reserve):
    """Upper bound on a call's billable tokens (Delta 2 item 9). Byte-level BPE tokenizers emit at most one token
    per UTF-8 byte, so the UTF-8 size of everything sent bounds the input; framing gets an explicit margin."""
    return int(prompt_bytes) + MESSAGE_MARGIN * int(n_messages) + FIXED_MARGIN + int(output_reserve)


def usage_tokens(usage):
    """(prompt, cached, completion, reasoning, total) from an OpenAI-style usage object.
    prompt_tokens includes cached input; completion_tokens includes reasoning."""
    u = usage or {}
    p = int(u.get('prompt_tokens') or 0)
    c = int(u.get('completion_tokens') or 0)
    cached = int((u.get('prompt_tokens_details') or {}).get('cached_tokens') or 0)
    reasoning = int((u.get('completion_tokens_details') or {}).get('reasoning_tokens') or 0)
    total = int(u.get('total_tokens') or 0) or (p + c)
    return p, cached, c, reasoning, max(total, p + c)


SCHEMA = """
CREATE TABLE IF NOT EXISTS caps(sub TEXT NOT NULL, batch TEXT NOT NULL, cap INTEGER NOT NULL,
  closed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(sub, batch));        -- batch '*' = subscription total
CREATE TABLE IF NOT EXISTS grants(id INTEGER PRIMARY KEY, ts REAL, sub TEXT, batch TEXT, tokens INTEGER,
  by TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS calls(id INTEGER PRIMARY KEY, ts_start REAL, ts_end REAL, host TEXT, pid INTEGER,
  job TEXT, run TEXT, purpose TEXT, batch TEXT, sub TEXT, model TEXT, effort TEXT, ns TEXT, key TEXT,
  replicate INTEGER, state TEXT,   -- reserved | booked | released | refused | hit | ambiguous | abandoned
  est INTEGER, status INTEGER, prompt_tokens INTEGER, cached_tokens INTEGER, completion_tokens INTEGER,
  reasoning_tokens INTEGER, total_tokens INTEGER, billable INTEGER, attempts INTEGER, secs REAL, error TEXT);
CREATE INDEX IF NOT EXISTS calls_sub_batch ON calls(sub, batch, state);
CREATE INDEX IF NOT EXISTS calls_job ON calls(job);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, ts REAL, job TEXT, kind TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS job_state(job TEXT PRIMARY KEY, host TEXT, pid INTEGER, paused_until REAL NOT NULL DEFAULT 0,
  incidents TEXT NOT NULL DEFAULT '[]', limits TEXT, stopped TEXT, updated REAL);
"""
# columns added after the first ledger was created (Delta 2): name → type
CALL_COLUMNS = {'prompt_bytes': 'INTEGER', 'out_reserve': 'INTEGER', 'data': 'TEXT', 'redactions': 'TEXT', 'deny_residual': 'INTEGER'}

COMMITTED_SQL = """SELECT COALESCE(SUM(CASE WHEN state='booked' AND billable=1 THEN total_tokens
                                         WHEN state IN ('reserved','ambiguous','abandoned') THEN est ELSE 0 END), 0)
                   FROM calls WHERE {}"""


class CapExceeded(Exception):
    pass


class Ledger:
    def __init__(self, path=None):
        self.path = assert_private(path or default_ledger_path())
        private_dir(os.path.dirname(self.path))
        self.db = sqlite3.connect(self.path, timeout=60, isolation_level=None)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA synchronous=NORMAL')
        self.db.execute('PRAGMA busy_timeout=60000')
        self.db.executescript(SCHEMA)
        have = {r[1] for r in self.db.execute('PRAGMA table_info(calls)')}
        for col, typ in CALL_COLUMNS.items():
            if col not in have:
                self.db.execute(f'ALTER TABLE calls ADD COLUMN {col} {typ}')
        self.host = os.uname().nodename

    # ---- caps -------------------------------------------------------------------------------------------
    def load_caps(self, caps):
        """caps = {"subscriptions": {sub: {"total": N, "batches": {batch: N}}}}; existing rows keep `closed`."""
        with self._tx():
            for sub, spec in caps['subscriptions'].items():
                self._set_cap(sub, '*', int(spec['total']))
                for batch, cap in spec['batches'].items():
                    self._set_cap(sub, str(batch), int(cap))
                if sum(int(c) for c in spec['batches'].values()) > int(spec['total']):
                    raise ValueError(f'{sub}: batch sub-caps exceed the total')

    def _set_cap(self, sub, batch, cap):
        self.db.execute('INSERT INTO caps(sub,batch,cap) VALUES(?,?,?) ON CONFLICT(sub,batch) DO UPDATE SET cap=excluded.cap',
                        (sub, batch, cap))

    def _cap(self, sub, batch):
        row = self.db.execute('SELECT cap, closed FROM caps WHERE sub=? AND batch=?', (sub, batch)).fetchone()
        return row

    def committed(self, sub, batch=None):
        if batch is None:
            return self.db.execute(COMMITTED_SQL.format('sub=?'), (sub,)).fetchone()[0]
        return self.db.execute(COMMITTED_SQL.format('sub=? AND batch=?'), (sub, batch)).fetchone()[0]

    def job_committed(self, job):
        return self.db.execute(COMMITTED_SQL.format('job=?'), (job,)).fetchone()[0]

    def batch_limit(self, sub, batch):
        """Effective sub-cap: cap + grants while open; what was committed once closed. None if unknown."""
        row = self._cap(sub, batch)
        if row is None:
            return None
        if row[1]:
            return self.committed(sub, batch)
        granted = self.db.execute('SELECT COALESCE(SUM(tokens),0) FROM grants WHERE sub=? AND batch=?', (sub, batch)).fetchone()[0]
        return row[0] + granted

    def reserve_available(self, sub):
        total = self._cap(sub, '*')
        if total is None:
            return 0
        batches = [b for (b,) in self.db.execute("SELECT batch FROM caps WHERE sub=? AND batch!='*'", (sub,))]
        return total[0] - sum(self.batch_limit(sub, b) for b in batches)

    def grant(self, sub, batch, tokens, by, note=''):
        with self._tx():
            if self._cap(sub, batch) is None or self._cap(sub, batch)[1]:
                raise ValueError(f'batch {batch} of {sub} is unknown or closed')
            avail = self.reserve_available(sub)
            if tokens > avail:
                raise CapExceeded(f'reserve of {sub} holds {avail} tokens, {tokens} requested')
            self.db.execute('INSERT INTO grants(ts,sub,batch,tokens,by,note) VALUES(?,?,?,?,?,?)',
                            (time.time(), sub, batch, int(tokens), by, note))

    def close_batch(self, sub, batch):
        with self._tx():
            self.db.execute('UPDATE caps SET closed=1 WHERE sub=? AND batch=?', (sub, batch))

    # ---- calls ------------------------------------------------------------------------------------------
    def reserve(self, *, job, run, purpose, batch, model, effort, ns, key, replicate, est, job_cap=None, prompt_bytes=None,
                out_reserve=None, data=None, redactions=None, deny_residual=None):
        """One reservation per attempt. Returns the call id. Raises CapExceeded (after recording a `refused` row) when
        the bound would exceed the subscription total, the batch sub-cap or the job's declared projection."""
        sub = subscription(model)
        now = time.time()
        with self._tx():
            total = self._cap(sub, '*')
            limit = self.batch_limit(sub, batch)
            reason = None
            if total is None or limit is None:
                reason = f'no cap configured for {sub} total or batch {batch}'
            else:
                spent_total, spent_batch = self.committed(sub), self.committed(sub, batch)
                if spent_total + est > total[0]:
                    reason = f'{sub} total cap {total[0]}: committed {spent_total} + bound {est}'
                elif spent_batch + est > limit:
                    reason = f'{sub} batch {batch} sub-cap {limit}: committed {spent_batch} + bound {est}'
                elif job_cap is not None and self.job_committed(job) + est > job_cap:
                    reason = f'job {job} projection {job_cap}: committed {self.job_committed(job)} + bound {est}'
            state = 'refused' if reason else 'reserved'
            cur = self.db.execute(
                'INSERT INTO calls(ts_start,host,pid,job,run,purpose,batch,sub,model,effort,ns,key,replicate,state,est,billable,attempts,error,'
                'prompt_bytes,out_reserve,data,redactions,deny_residual) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,1,?,?,?,?,?,?)',
                (now, self.host, os.getpid(), job, run, purpose, batch, sub, model, effort, ns, key, replicate, state, est, reason,
                 prompt_bytes, out_reserve, data, json.dumps(redactions) if redactions else None, deny_residual))
            if reason:
                self.db.execute('INSERT INTO events(ts,job,kind,detail) VALUES(?,?,?,?)', (now, job, 'cap_refusal', reason))
        if reason:
            raise CapExceeded(reason)
        return cur.lastrowid

    def _finish(self, call_id, state, status, usage, secs, error):
        p, cached, c, r, total = usage_tokens(usage)
        with self._tx():
            self.db.execute('UPDATE calls SET ts_end=?, state=?, status=?, prompt_tokens=?, cached_tokens=?, completion_tokens=?,'
                            ' reasoning_tokens=?, total_tokens=?, secs=?, error=? WHERE id=? AND state=\'reserved\'',
                            (time.time(), state, status, p, cached, c, r, total, secs, error, call_id))

    def book(self, call_id, *, status, usage, secs):
        """HTTP 200 with usage: actual tokens replace the bound."""
        self._finish(call_id, 'booked', status, usage, secs, None)

    def release(self, call_id, *, status, secs, error):
        """Definite rejection (the provider did not run the request): the bound is released."""
        self._finish(call_id, 'released', status, None, secs, error)

    def ambiguous(self, call_id, *, status, secs, error):
        """Outcome unknown (5xx, timeout, gateway exit, 200 without usage, cancelled): the bound stays committed."""
        self._finish(call_id, 'ambiguous', status, None, secs, error)

    # ---- logical job state --------------------------------------------------------------------------------
    def claim_job(self, job, defaults):
        """Take ownership of a logical job for this process and return its persisted state
        {paused_until, incidents, limits, stopped}. Refuses (CapExceeded) while another live process owns it."""
        with self._tx():
            row = self.db.execute('SELECT host, pid, paused_until, incidents, limits, stopped FROM job_state WHERE job=?', (job,)).fetchone()
            if row and row[0] == self.host and row[1] and row[1] != os.getpid() and _alive(row[1]):
                raise CapExceeded(f'job {job} is already served by live pid {row[1]}')
            state = {'paused_until': row[2] if row else 0.0, 'incidents': json.loads(row[3]) if row else [],
                     'limits': json.loads(row[4]) if row and row[4] else dict(defaults), 'stopped': row[5] if row else None}
            self.db.execute('INSERT INTO job_state(job,host,pid,paused_until,incidents,limits,stopped,updated) VALUES(?,?,?,?,?,?,?,?)'
                            ' ON CONFLICT(job) DO UPDATE SET host=excluded.host, pid=excluded.pid, updated=excluded.updated',
                            (job, self.host, os.getpid(), state['paused_until'], json.dumps(state['incidents']), json.dumps(state['limits']),
                             state['stopped'], time.time()))
        return state

    def save_job(self, job, *, paused_until, incidents, limits, stopped):
        with self._tx():
            self.db.execute('UPDATE job_state SET paused_until=?, incidents=?, limits=?, stopped=?, updated=? WHERE job=?',
                            (paused_until, json.dumps(incidents), json.dumps(limits), stopped, time.time(), job))

    def release_job(self, job):
        with self._tx():
            self.db.execute('UPDATE job_state SET pid=NULL, updated=? WHERE job=? AND pid=?', (time.time(), job, os.getpid()))

    def clear_job(self, job, by):
        """Lift a stop (parent's decision). Keeps the pause deadline, incidents and halved concurrency."""
        with self._tx():
            self.db.execute('UPDATE job_state SET stopped=NULL, updated=? WHERE job=?', (time.time(), job))
            self.db.execute('INSERT INTO events(ts,job,kind,detail) VALUES(?,?,?,?)', (time.time(), job, 'job_clear', f'by {by}'))

    def job_states(self, job=None):
        cur = self.db.execute('SELECT job, host, pid, paused_until, incidents, limits, stopped, updated FROM job_state'
                              + (' WHERE job=?' if job else '') + ' ORDER BY job', (job,) if job else ())
        return [dict(zip([d[0] for d in cur.description], r)) for r in cur.fetchall()]

    def record_hit(self, *, job, run, purpose, batch, model, effort, ns, key, replicate, usage, secs):
        p, cached, c, r, total = usage_tokens(usage)
        now = time.time()
        with self._tx():
            self.db.execute(
                'INSERT INTO calls(ts_start,ts_end,host,pid,job,run,purpose,batch,sub,model,effort,ns,key,replicate,state,est,status,'
                'prompt_tokens,cached_tokens,completion_tokens,reasoning_tokens,total_tokens,billable,attempts,secs)'
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'hit',0,200,?,?,?,?,?,0,0,?)",
                (now, now, self.host, os.getpid(), job, run, purpose, batch, subscription(model), model, effort, ns, key, replicate,
                 p, cached, c, r, total, secs))

    def event(self, job, kind, detail=''):
        with self._tx():
            self.db.execute('INSERT INTO events(ts,job,kind,detail) VALUES(?,?,?,?)', (time.time(), job, kind, detail))

    def reap(self):
        """Reservations held by processes of this host that no longer exist become `abandoned` (still committed)."""
        n = 0
        with self._tx():
            for cid, pid in self.db.execute("SELECT id, pid FROM calls WHERE state='reserved' AND host=?", (self.host,)).fetchall():
                if not _alive(pid):
                    self.db.execute("UPDATE calls SET state='abandoned', ts_end=? WHERE id=?", (time.time(), cid))
                    n += 1
        return n

    # ---- reporting --------------------------------------------------------------------------------------
    def report(self, job=None):
        where, args = ('WHERE job=?', (job,)) if job else ('', ())
        def rows(sql, a=()):
            cur = self.db.execute(sql, a)
            names = [d[0] for d in cur.description]
            return [dict(zip(names, r)) for r in cur.fetchall()]
        agg = ("SELECT {k}, COUNT(*) AS calls, SUM(state='hit') AS cache_hits, SUM(state='refused') AS refused,"
               " SUM(state='reserved') AS open_reservations, SUM(state IN ('ambiguous','abandoned')) AS ambiguous,"
               " SUM(CASE WHEN state IN ('ambiguous','abandoned') THEN est ELSE 0 END) AS ambiguous_committed,"
               " SUM(CASE WHEN state='booked' AND billable=1 THEN total_tokens ELSE 0 END) AS billable_tokens,"
               " SUM(CASE WHEN state IN ('booked','hit') THEN total_tokens ELSE 0 END) AS deployment_tokens,"
               " SUM(CASE WHEN state='booked' THEN prompt_tokens ELSE 0 END) AS billable_prompt,"
               " SUM(CASE WHEN state='booked' THEN cached_tokens ELSE 0 END) AS billable_cached,"
               " SUM(CASE WHEN state='booked' THEN completion_tokens ELSE 0 END) AS billable_completion,"
               " SUM(CASE WHEN state='booked' THEN reasoning_tokens ELSE 0 END) AS billable_reasoning"
               " FROM calls {w} GROUP BY {k} ORDER BY {k}")
        caps = []
        for sub, in self.db.execute("SELECT DISTINCT sub FROM caps").fetchall():
            total = self._cap(sub, '*')[0]
            entry = {'sub': sub, 'total_cap': total, 'committed': self.committed(sub), 'reserve_available': self.reserve_available(sub),
                     'batches': []}
            for batch, cap, closed in self.db.execute("SELECT batch, cap, closed FROM caps WHERE sub=? AND batch!='*' ORDER BY batch", (sub,)):
                entry['batches'].append({'batch': batch, 'cap': cap, 'closed': bool(closed), 'limit': self.batch_limit(sub, batch),
                                         'committed': self.committed(sub, batch)})
            caps.append(entry)
        return {
            'ledger': self.path, 'generated': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'job': job, 'caps': caps,
            'by_sub_batch': rows(agg.format(k='sub, batch', w=where), args),
            'by_purpose': rows(agg.format(k='sub, purpose', w=where), args),
            'by_run': rows(agg.format(k='run', w=where), args),
            'by_model': rows(agg.format(k='model', w=where), args),
            'jobs': self.job_states(job),
            'events': rows(f'SELECT ts, job, kind, detail FROM events {where} ORDER BY id DESC LIMIT 50', args),
        }

    def _tx(self):
        return _Tx(self.db)


class _Tx:
    """BEGIN IMMEDIATE ... COMMIT: serialises read-check-write across shim processes."""
    def __init__(self, db):
        self.db = db

    def __enter__(self):
        self.db.execute('BEGIN IMMEDIATE')

    def __exit__(self, et, ev, tb):
        self.db.execute('ROLLBACK' if et else 'COMMIT')


def _alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def format_report(rep):
    out = [f"ledger {rep['ledger']} at {rep['generated']}" + (f" (job {rep['job']})" if rep['job'] else '')]
    for c in rep['caps']:
        out.append(f"{c['sub']}: committed {c['committed']:,} of {c['total_cap']:,}; reserve available {c['reserve_available']:,}")
        for b in c['batches']:
            out.append(f"  batch {b['batch']}: committed {b['committed']:,} of {b['limit']:,}{' (closed)' if b['closed'] else ''}")
    for title, key, cols in (('by subscription/batch', 'by_sub_batch', ('sub', 'batch')), ('by purpose', 'by_purpose', ('sub', 'purpose')),
                             ('by run', 'by_run', ('run',)), ('by model', 'by_model', ('model',))):
        out.append(title + ':')
        for r in rep[key]:
            label = ' / '.join(str(r[c]) for c in cols)
            out.append(f"  {label}: calls {r['calls']}, hits {r['cache_hits']}, refused {r['refused']}, ambiguous {r['ambiguous'] or 0}"
                       f" (committed {r['ambiguous_committed'] or 0:,}), billable {r['billable_tokens'] or 0:,}"
                       f" (in {r['billable_prompt'] or 0:,}, cached {r['billable_cached'] or 0:,}, out {r['billable_completion'] or 0:,},"
                       f" reasoning {r['billable_reasoning'] or 0:,}), deployment {r['deployment_tokens'] or 0:,}")
    for j in rep.get('jobs') or []:
        paused = max(0, j['paused_until'] - time.time())
        out.append(f"job {j['job']}: pid {j['pid']}, concurrency {j['limits']}, incidents {len(json.loads(j['incidents']))}"
                   + (f", paused {paused:.0f}s more" if paused else '') + (f", STOPPED: {j['stopped']}" if j['stopped'] else ''))
    if rep['events']:
        out.append('events (latest first):')
        for e in rep['events'][:20]:
            out.append(f"  {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(e['ts']))} {e['job']} {e['kind']}: {e['detail']}")
    return '\n'.join(out)


def write_report(ledger, job, tag):
    """Write P/ledger/reports/<job>-<ts>-<tag>.{json,txt}; returns the txt path."""
    rep = ledger.report(job)
    d = private_dir(os.path.join(os.path.dirname(ledger.path), 'reports'))
    base = os.path.join(d, f"{job}-{time.strftime('%Y%m%dT%H%M%S')}-{tag}")
    with open(base + '.json', 'w') as f:
        json.dump(rep, f, indent=1)
    with open(base + '.txt', 'w') as f:
        f.write(format_report(rep) + '\n')
    return base + '.txt'


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--ledger', default=None)
    sp = ap.add_subparsers(dest='cmd', required=True)
    p = sp.add_parser('init'); p.add_argument('--caps', default=os.path.join(HERE, 'caps.default.json'))
    p = sp.add_parser('report'); p.add_argument('--job'); p.add_argument('--json', action='store_true')
    p = sp.add_parser('grant'); p.add_argument('--sub', required=True); p.add_argument('--batch', required=True)
    p.add_argument('--tokens', type=int, required=True); p.add_argument('--by', required=True); p.add_argument('--note', default='')
    p = sp.add_parser('close-batch'); p.add_argument('--sub', required=True); p.add_argument('--batch', required=True)
    sp.add_parser('reap')
    p = sp.add_parser('job-state'); p.add_argument('--job')
    p = sp.add_parser('job-clear'); p.add_argument('--job', required=True); p.add_argument('--by', required=True)
    a = ap.parse_args(argv)
    led = Ledger(a.ledger)
    if a.cmd == 'init':
        with open(a.caps) as f:
            led.load_caps(json.load(f))
        print(format_report(led.report()))
    elif a.cmd == 'report':
        rep = led.report(a.job)
        print(json.dumps(rep, indent=1) if a.json else format_report(rep))
    elif a.cmd == 'grant':
        led.grant(a.sub, a.batch, a.tokens, a.by, a.note)
        led.event(a.by, 'grant', f'{a.sub} batch {a.batch} +{a.tokens} {a.note}')
        print(format_report(led.report()))
    elif a.cmd == 'close-batch':
        led.close_batch(a.sub, a.batch)
        led.event('ledger', 'close_batch', f'{a.sub} batch {a.batch}')
        print(format_report(led.report()))
    elif a.cmd == 'reap':
        print(f'abandoned {led.reap()} reservations')
    elif a.cmd == 'job-state':
        print(json.dumps(led.job_states(a.job), indent=1))
    elif a.cmd == 'job-clear':
        led.clear_job(a.job, a.by)
        print(json.dumps(led.job_states(a.job), indent=1))


if __name__ == '__main__':
    sys.exit(main())
