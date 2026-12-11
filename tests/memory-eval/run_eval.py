#!/usr/bin/env python3
"""Memory backend evaluation for a long-term PM agent.

For one backend: build an isolated omp profile (credentials through the
loopback auth broker, nothing copied), hold the seed conversations from
scenario.json in real omp RPC sessions, let the backend do its own
retention/consolidation, then ask every probe in a fresh session (new
process, no transcript) and record the answers. A compaction probe runs in
one long session with a forced compaction before the question.

Backends: omp's own memory backends (off, mnemopi, local, hindsight,
sharpshooter) and `brain`, this repository's extension (memory backend off,
omp-bots loaded with `-e <repo>`).

Usage: run_eval.py BACKEND [--out DIR] [--model M] [--thinking T] [--smol M]
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
sys.path.insert(0, str(HERE.parent / "harness"))

from omp_rpc import OmpRpc  # noqa: E402

HOME = Path.home()
BROKER_URL = "http://127.0.0.1:18765"
BASE = Path("/tmp/pmeval")

BACKENDS: dict[str, dict] = {
    "off": {"memory": {"backend": "off"}},
    "mnemopi": {
        "memory": {"backend": "mnemopi"},
        "mnemopi": {"scoping": "per-project-tagged", "polyphonicRecall": True, "proactiveLinking": True, "llmMode": "smol"},
    },
    "sharpshooter": {"memory": {"backend": "sharpshooter"}, "sharpshooter": {"intervalMinutes": 1}},
    "local": {"memory": {"backend": "local"}, "memories": {"minRolloutIdleHours": 0}},
    "hindsight": {
        "memory": {"backend": "hindsight"},
        "hindsight": {"apiUrl": "http://127.0.0.1:8888", "scoping": "per-project-tagged", "globalScope": True},
    },
    # omp-bots: omp's memory and autolearn off; the extension is the memory.
    "brain": {"memory": {"backend": "off"}, "autolearn": {"enabled": False}},
}

# omp-bots reads these; never inherit them from the shell that runs the eval.
for _k in [k for k in os.environ if k.startswith("OMP_BOTS_")]:
    del os.environ[_k]


def profile_name(backend: str) -> str:
    return f"pmeval-{backend}"


def brain_dir() -> Path:
    return BASE / "brain"


def omp_extra(backend: str) -> tuple[list[str], dict[str, str]]:
    """Extra omp arguments and environment every invocation of this backend needs."""
    if backend != "brain":
        return [], {}
    d = brain_dir()
    return ["-e", str(REPO)], {
        "OMP_BOTS_CONFIG": str(d / "config.json"),
        "OMP_BOTS_AGENT": "pm",
        # Session pointers and other per-user state stay inside the eval's temp dir.
        "OMP_BOTS_STATE_DIR": str(d / "state"),
        # Per-hook trace of the extension, for diagnosing a stall.
        "OMP_BOTS_TRACE": str(d / "trace.log"),
    }


def omp_session(backend: str, cwd: Path | str, log: Path | str, model: str, thinking: str,
                system: str | None = None) -> "EvalRpc":
    extra, env = omp_extra(backend)
    args = ["--profile", profile_name(backend), *extra, "--model", model, "--thinking", thinking, "--no-title"]
    if system is not None:
        args += ["--append-system-prompt", system]
    return EvalRpc(args, str(cwd), str(log), env=env)


class EvalRpc(OmpRpc):
    """OmpRpc that also keeps the extension notifications (`ctx.ui.notify`)."""

    def __init__(self, *a, **kw):
        self.notices: list[str] = []
        super().__init__(*a, **kw)

    def _await(self, pred, timeout, what, sink=None):
        def watch(ev):
            if ev.get("type") == "extension_ui_request" and ev.get("method") == "notify":
                self.notices.append(str(ev.get("message", "")))
            return pred(ev)
        return super()._await(watch, timeout, what, sink)

    def finish(self) -> str | None:
        """Close the process; return its session file (for usage accounting)."""
        try:
            sfile = self.state().get("sessionFile")
        except Exception:  # noqa: BLE001 - diagnostic only
            sfile = None
        self.close()
        return sfile


def tilde(s: str | None) -> str | None:
    return s.replace(str(HOME), "~") if isinstance(s, str) else s


def session_usage(files: list[str]) -> dict:
    """Sum the assistant usage recorded in omp session files."""
    tot = {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "costUsd": 0.0, "requests": 0}
    for f in files:
        if not f or not os.path.exists(f):
            continue
        for line in open(f, encoding="utf-8"):
            try:
                e = json.loads(line)
            except json.JSONDecodeError:
                continue
            m = e.get("message") or {}
            u = m.get("usage") if e.get("type") == "message" and m.get("role") == "assistant" else None
            if not u:
                continue
            tot["requests"] += 1
            for k in ("input", "output", "cacheRead", "cacheWrite"):
                tot[k] += int(u.get(k) or 0)
            tot["costUsd"] += float((u.get("cost") or {}).get("total") or 0)
    tot["costUsd"] = round(tot["costUsd"], 4)
    return tot


def setup_profile(backend: str, model_roles: dict) -> Path:
    root = HOME / ".omp" / "profiles" / profile_name(backend)
    if root.exists():
        shutil.rmtree(root)
    (root / "agent").mkdir(parents=True)
    # Same token file as the default profile, by symlink: no credential copy.
    (root / "auth-broker.token").symlink_to(HOME / ".omp" / "auth-broker.token")
    cfg = {
        "auth": {"broker": {"url": BROKER_URL}},
        "modelRoles": model_roles,
        "autolearn": {"enabled": True},
        "startup": {"setupWizard": False},
        **BACKENDS[backend],
    }
    # YAML is a superset of JSON.
    (root / "agent" / "config.yml").write_text(json.dumps(cfg, indent=2) + "\n")
    return root


def setup_projects(base: Path, projects: dict[str, str]) -> dict[str, Path]:
    out = {}
    for name, readme in projects.items():
        d = base / name
        d.mkdir(parents=True, exist_ok=True)
        (d / "README.md").write_text(readme)
        if not (d / ".git").exists():
            subprocess.run(["git", "init", "-q", str(d)], check=True)
        out[name] = d
    return out


def setup_brain(projects: dict[str, Path]) -> Path:
    """omp-bots config: one agent `pm` on profile pmeval-brain, default context settings."""
    d = brain_dir()
    cfg = {
        "version": 1,
        "library": str(d / "Agents"),
        "defaultAgent": "pm",
        "agents": {
            "pm": {
                "name": "PM",
                "profile": profile_name("brain"),
                "folder": "PM",
                "projects": {name: {"path": str(p)} for name, p in projects.items()},
                "observer": {"idleMinutes": 1},
            }
        },
    }
    f = d / "config.json"
    f.write_text(json.dumps(cfg, indent=2) + "\n")
    return f


def observer_state() -> dict:
    """The note-taker's own record: spend per day and sessions it observed."""
    f = brain_dir() / "Agents" / ".omp-bots" / "pm-observer.json"
    try:
        return json.loads(f.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        return {"error": str(exc)}


def wait_local(root: Path, timeout: float) -> list[str]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        hits = glob.glob(str(root / "agent" / "memories" / "**" / "memory_summary.md"), recursive=True)
        if len(hits) >= 2:
            return hits
        time.sleep(10)
    return glob.glob(str(root / "agent" / "memories" / "**" / "memory_summary.md"), recursive=True)


def wait_hindsight(timeout: float) -> str:
    """Wait until every Hindsight bank reports no pending operations."""
    deadline = time.monotonic() + timeout
    last = ""
    while time.monotonic() < deadline:
        try:
            banks = json.load(urllib.request.urlopen("http://127.0.0.1:8888/v1/default/banks", timeout=10)).get("banks", [])
            pending = failed = nodes = 0
            for b in banks:
                st = json.load(urllib.request.urlopen(f"http://127.0.0.1:8888/v1/default/banks/{b['bank_id']}/stats", timeout=10))
                pending += st.get("pending_operations", 0)
                failed += st.get("failed_operations", 0)
                nodes += st.get("total_nodes", 0)
            last = f"pending={pending} failed={failed} nodes={nodes}"
            if pending == 0:
                return last
        except Exception as exc:  # noqa: BLE001
            last = f"error {exc}"
        time.sleep(10)
    return f"timeout ({last})"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("backend", choices=sorted(BACKENDS))
    ap.add_argument("--out", default=str(HERE / "results"))
    ap.add_argument("--model", default="anthropic/claude-opus-5-5")
    ap.add_argument("--thinking", default="medium")
    ap.add_argument("--smol", default="anthropic/claude-haiku-5-5:high")
    args = ap.parse_args()
    be = args.backend

    scen = json.loads((HERE / "scenario.json").read_text())
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    log = out_dir / f"{be}.log"
    log.write_text("")
    result: dict = {"backend": be, "model": args.model, "thinking": args.thinking, "started": time.strftime("%FT%T"), "seeds": [], "probes": []}
    sessions: list[str] = []

    def sess(cwd: Path) -> EvalRpc:
        return omp_session(be, cwd, log, args.model, args.thinking, scen["pm_snippet"])

    def done(o: EvalRpc) -> None:
        sf = o.finish()
        if sf:
            sessions.append(sf)

    root = setup_profile(be, {"default": f"{args.model}:{args.thinking}", "smol": args.smol})
    base = BASE / be
    if base.exists():
        shutil.rmtree(base)
    projects = setup_projects(base, scen["projects"])
    if be == "brain":
        setup_brain(projects)

    # 1. Seed conversations, one process per session, in order.
    for seed in scen["seeds"]:
        o = sess(projects[seed["project"]])
        turns = []
        for t in seed["turns"]:
            r = o.prompt(t)
            turns.append({"prompt": t, "reply": r.reply, "tools": [x["tool"] for x in r.tools], "seconds": round(r.seconds, 1)})
        entry: dict = {"id": seed["id"], "turns": turns}
        if be == "brain":
            # Force the note-taker over this session (the idle timer would fire after a minute).
            before = len(o.notices)
            o.prompt("/brain notes", timeout=900)
            entry["notes"] = o.notices[before:]
        elif be != "off":
            o.prompt("/memory enqueue", timeout=900)
        done(o)
        result["seeds"].append(entry)
        print(f"[{be}] seeded {seed['id']} {entry.get('notes', '')}", flush=True)

    # 2. Backend-specific settling.
    if be == "local":
        for name in ("harbor", "ledgerline"):
            o = sess(projects[name])
            o.prompt("/memory enqueue", timeout=900)
            done(o)
        result["settle"] = {"summaries": [tilde(x) for x in wait_local(root, 1200)]}
    elif be == "hindsight":
        result["settle"] = {"operations": wait_hindsight(1800)}
    elif be == "sharpshooter":
        result["settle"] = {"files": [tilde(x) for x in sorted(glob.glob(str(root / "agent" / "memories" / "sharpshooter" / "**" / "*.md"), recursive=True))]}
    elif be == "brain":
        lib = brain_dir() / "Agents"
        result["settle"] = {"library": sorted(str(p.relative_to(lib)) for p in lib.rglob("*.md") if ".git" not in p.parts)}
    print(f"[{be}] settled {result.get('settle')}", flush=True)

    # 3. Probes, each in a fresh process and session.
    for p in scen["probes"]:
        o = sess(projects[p["project"]])
        r = o.prompt(p["prompt"])
        done(o)
        result["probes"].append({"id": p["id"], "project": p["project"], "prompt": p["prompt"], "expect": p["expect"],
                                 "reply": r.reply, "tools": [x["tool"] for x in r.tools], "seconds": round(r.seconds, 1)})
        print(f"[{be}] {p['id']} done", flush=True)

    # 4. Compaction probe.
    c = scen["compaction"]
    o = sess(projects[c["project"]])
    setup_turn = o.prompt(c["setup"])
    for f in c["filler"]:
        o.prompt(f)
    comp = o.command("compact", timeout=900)
    r = o.prompt(c["question"])
    done(o)
    result["probes"].append({"id": "P11-compaction", "project": c["project"], "prompt": c["question"], "expect": c["expect"],
                             "setup_tools": [x["tool"] for x in setup_turn.tools],
                             "reply": r.reply, "tools": [x["tool"] for x in r.tools], "seconds": round(r.seconds, 1),
                             "compaction": {k: comp.get(k) for k in ("tokensBefore", "tokensAfter") if isinstance(comp, dict)},
                             "compaction_summary_head": (comp.get("summary") or "")[:1500] if isinstance(comp, dict) else None})

    result["finished"] = time.strftime("%FT%T")
    result["sessions"] = [tilde(s) for s in sessions]
    result["usage"] = session_usage(sessions)
    if be == "brain":
        result["note_taker"] = observer_state()
    (out_dir / f"{be}.json").write_text(json.dumps(result, indent=2))
    print(f"[{be}] wrote {out_dir / (be + '.json')} usage {result['usage']}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
