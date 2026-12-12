"""Global spend ledger for the Hindsight research programme (design v2 §0, §9.2, §11).

One SQLite database (WAL, shared by every shim process) books every model call:
  - before a cache miss is sent, the shim reserves ceil(ceil(prompt_chars / 3.5) * 1.1) + max_output_tokens;
  - a reservation is refused when committed + estimate exceeds the subscription cap or the batch sub-cap
    (committed = booked billable tokens + open reservations + abandoned reservations);
  - after the answer, the reservation is replaced by the actual usage (prompt incl. cached + completion
    incl. reasoning); a failed call without usage releases its reservation;
  - cache hits are booked as non-billable rows (deployment-equivalent cost, §5.6);
  - reservations of a process that died are marked `abandoned` and stay committed at their estimate
    (fail closed: the call may have been billed).
Sub-caps of closed batches shrink to what they spent; the difference returns to the reserve of the same
subscription. The reserve is released into a batch only by `grant` (parent agent's decision).

CLI (run with the research venv's python):
  ledger.py init [--caps FILE]           create the database and load caps (default: caps.default.json)
  ledger.py report [--job J] [--json]    totals per subscription, batch, purpose, run; events
  ledger.py grant --sub S --batch B --tokens N --by WHO [--note TEXT]
  ledger.py close-batch --sub S --batch B
  ledger.py reap                         mark reservations of dead processes abandoned
"""
import argparse, json, math, os, sqlite3, sys, time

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


def estimate_tokens(prompt_chars, max_output_tokens):
    """§0: ceil(prompt_chars / 3.5) * 1.1 + max_output_tokens, rounded up."""
    return math.ceil(math.ceil(prompt_chars / 3.5) * 1.1) + int(max_output_tokens)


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
  replicate INTEGER, state TEXT,   -- reserved | booked | released | refused | hit | abandoned
  est INTEGER, status INTEGER, prompt_tokens INTEGER, cached_tokens INTEGER, completion_tokens INTEGER,
  reasoning_tokens INTEGER, total_tokens INTEGER, billable INTEGER, attempts INTEGER, secs REAL, error TEXT);
CREATE INDEX IF NOT EXISTS calls_sub_batch ON calls(sub, batch, state);
CREATE INDEX IF NOT EXISTS calls_job ON calls(job);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, ts REAL, job TEXT, kind TEXT, detail TEXT);
"""

COMMITTED_SQL = """SELECT COALESCE(SUM(CASE WHEN state='booked' AND billable=1 THEN total_tokens
                                         WHEN state IN ('reserved','abandoned') THEN est ELSE 0 END), 0)
                   FROM calls WHERE sub=? {}"""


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
            return self.db.execute(COMMITTED_SQL.format(''), (sub,)).fetchone()[0]
        return self.db.execute(COMMITTED_SQL.format('AND batch=?'), (sub, batch)).fetchone()[0]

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
    def reserve(self, *, job, run, purpose, batch, model, effort, ns, key, replicate, est):
        """Returns the call id. Raises CapExceeded (after recording a `refused` row) when over a cap."""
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
                    reason = f'{sub} total cap {total[0]}: committed {spent_total} + estimate {est}'
                elif spent_batch + est > limit:
                    reason = f'{sub} batch {batch} sub-cap {limit}: committed {spent_batch} + estimate {est}'
            state = 'refused' if reason else 'reserved'
            cur = self.db.execute(
                'INSERT INTO calls(ts_start,host,pid,job,run,purpose,batch,sub,model,effort,ns,key,replicate,state,est,billable,attempts,error)'
                ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,0,?)',
                (now, self.host, os.getpid(), job, run, purpose, batch, sub, model, effort, ns, key, replicate, state, est, reason))
            if reason:
                self.db.execute('INSERT INTO events(ts,job,kind,detail) VALUES(?,?,?,?)', (now, job, 'cap_refusal', reason))
        if reason:
            raise CapExceeded(reason)
        return cur.lastrowid

    def book(self, call_id, *, status, usage, attempts, secs, error=None):
        p, cached, c, r, total = usage_tokens(usage)
        state = 'booked' if usage else 'released'
        with self._tx():
            self.db.execute('UPDATE calls SET ts_end=?, state=?, status=?, prompt_tokens=?, cached_tokens=?, completion_tokens=?,'
                            ' reasoning_tokens=?, total_tokens=?, attempts=?, secs=?, error=? WHERE id=? AND state=\'reserved\'',
                            (time.time(), state, status, p, cached, c, r, total if usage else 0, attempts, secs, error, call_id))

    def abandon(self, call_id, error):
        """A reserved call whose outcome is unknown (cancelled, crashed): its estimate stays committed."""
        with self._tx():
            self.db.execute("UPDATE calls SET state='abandoned', ts_end=?, error=? WHERE id=? AND state='reserved'",
                            (time.time(), error, call_id))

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
               " SUM(state='reserved') AS open_reservations, SUM(state='abandoned') AS abandoned,"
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
            out.append(f"  {label}: calls {r['calls']}, hits {r['cache_hits']}, refused {r['refused']}, billable {r['billable_tokens'] or 0:,}"
                       f" (in {r['billable_prompt'] or 0:,}, cached {r['billable_cached'] or 0:,}, out {r['billable_completion'] or 0:,},"
                       f" reasoning {r['billable_reasoning'] or 0:,}), deployment {r['deployment_tokens'] or 0:,}")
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


if __name__ == '__main__':
    sys.exit(main())
