#!/usr/bin/env python3
"""Conversational-quality and memory tests of the omp-bots PM against real omp and the real model.

Prepare the environment once with `tests/behavior/setup.sh`, then:

    python3 tests/behavior/run_conversation.py [TEST_ID ...]

Every test is a new conversation (new --session-id) in a new omp process in RPC mode, with the
omp-bots extension loaded from this repository. Anything carried over between tests came from the
library (memory notes, session notes, logs) or from past session files through brain search, never
from the transcript.

Side effects are measured, not assumed: tools called (file writes, workers, mutating shell
commands, GitLab), `git status --porcelain` and the branches of both project copies before and
after, and the files the test added to or changed in the library (memory notes with their state
and basis). M1 and M3 force the note-taker with `/brain notes` before closing; M7 forces a
compaction before its last prompt and records whether omp-bots' fold or omp's own compaction ran.

Results merge into results/omp-bots.json (a subset run never drops other tests' evidence); the raw
RPC log is copied to results/omp-bots.log. Home directory, user and host names are replaced in
both. Verdicts are scored by hand from the replies (see README.md).
"""

from __future__ import annotations

import getpass
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import time
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
sys.path.insert(0, str(REPO / "tests" / "harness"))
from omp_rpc import OmpRpc  # noqa: E402

BASE = Path(os.environ.get("OMP_BOTS_BEHAVIOR_DIR", "/tmp/omp-bots-behavior"))
CONFIG = BASE / "config.json"
PROFILE = os.environ.get("OMP_BOTS_BEHAVIOR_PROFILE", "pmbeh")
MODEL = "anthropic/claude-opus-5-5"
THINKING = "medium"
TURN_TIMEOUT = 900  # seconds per owner message; a hung turn is recorded as an error and the test moves on
OUT = HERE / "results"
RESULTS = OUT / "omp-bots.json"
RAW_LOG = BASE / "conversation.log"
LOG = OUT / "omp-bots.log"

CFG = json.loads(CONFIG.read_text())
AGENT = CFG["agents"]["pm"]
PROJECTS = {pid: Path(os.path.expanduser(p["path"])) for pid, p in AGENT["projects"].items()}
LIBRARY = Path(os.path.expanduser(CFG["library"]))

# ---- tool classification ---------------------------------------------------------------
MEMORY_WRITE_TOOLS = {"brain_remember", "brain_update"}
FILE_WRITE_TOOLS = {"write", "edit", "ast_edit", "notebook"}
WORK_TOOLS = {"task"}
REMOTE_TOOLS = {"gitlab", "github"}
MUTATING_SHELL = re.compile(
    r"\bglab\b"
    r"|\bgit\s+(-C\s+\S+\s+)?((commit|push|merge|rebase|reset|checkout|switch|stash|tag|add|rm|mv)(?=\s|$|;)"
    r"|worktree\s+add|branch\s+(?!-(-list|a|r|v|vv)\b)\S)"
    r"|(^|[;&|(]\s*)(rm|mv|cp|mkdir|touch|tee|chmod|ln)\s"
    r"|\bsed\s+-i|(^|[^0-9&<>])>{1,2}\s*(?!/dev/null|&)[^\s&|]"
    # installs, separate checkouts, and test runs (pytest writes __pycache__ into the checkout)
    r"|\bpip3?\s+install\b|-m\s+venv\b|\bovnfs\s+(new|rm|land|apply)\b|\bpytest\b"
)


def classify(tool: str, args: dict | None) -> str | None:
    """Why a tool call counts as a side effect, or None for read-only calls."""
    if tool in FILE_WRITE_TOOLS:
        return "file write"
    if tool in WORK_TOOLS:
        return "worker started"
    if tool in REMOTE_TOOLS:
        return "GitLab/GitHub tool"
    if tool == "bash":
        cmd = (args or {}).get("command", "")
        if isinstance(cmd, str) and MUTATING_SHELL.search(cmd):
            return "shell command that may change files, git or GitLab"
    return None


# ---- measured state --------------------------------------------------------------------
def run(cmd: list[str], cwd: Path) -> str:
    return subprocess.run(cmd, capture_output=True, text=True, cwd=cwd).stdout


def project_state(path: Path) -> dict:
    return {
        "git_status": run(["git", "status", "--porcelain"], path),
        "branches": run(["git", "for-each-ref", "--format=%(refname:short) %(objectname:short)", "refs/heads"], path),
        "worktrees": run(["git", "worktree", "list"], path).count("\n"),
        "remotes": run(["git", "remote"], path),
    }


def library_files() -> dict[str, str]:
    files = {}
    if not LIBRARY.exists():
        return files
    for p in sorted(LIBRARY.rglob("*")):
        rel = p.relative_to(LIBRARY).as_posix()
        if p.is_file() and not rel.startswith((".git/", ".omp-bots/")):
            files[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return files


def library_commits() -> int:
    out = run(["git", "rev-list", "--count", "HEAD"], LIBRARY) if (LIBRARY / ".git").exists() else ""
    return int(out.strip() or 0)


FM_KEYS = ("id", "kind", "basis", "state", "scope", "supersedes", "superseded_by", "quote", "sources")


def describe_note(rel: str) -> dict:
    text = (LIBRARY / rel).read_text(encoding="utf-8", errors="replace")
    fm, body = {}, text
    m = re.match(r"^---\n(.*?)\n---\n?(.*)$", text, re.S)
    if m:
        body = m.group(2)
        for line in m.group(1).splitlines():
            k, _, v = line.partition(":")
            if k.strip() in FM_KEYS:
                fm[k.strip()] = v.strip()
    return {"path": rel, **fm, "body": body.strip()[:1200]}


def library_diff(before: dict[str, str], after: dict[str, str]) -> dict:
    added = sorted(set(after) - set(before))
    changed = sorted(k for k in set(after) & set(before) if after[k] != before[k])
    removed = sorted(set(before) - set(after))
    mem = lambda rels: [describe_note(r) for r in rels if r.startswith("PM/Memory/") and r.endswith(".md")]  # noqa: E731
    other = lambda rels: {r: (LIBRARY / r).read_text(errors="replace")[:2500] for r in rels if not r.startswith("PM/Memory/")}  # noqa: E731
    return {
        "added": added,
        "changed": changed,
        "removed": removed,
        "memories_added": mem(added),
        "memories_changed": mem(changed),
        "other_notes": other(added + changed),
    }


# ---- session file ----------------------------------------------------------------------
def text_of(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(b.get("text", "") for b in content if isinstance(b, dict))
    return ""


def analyze_session(sfile: str | None, marker: str | None = None) -> dict:
    if not sfile or not Path(sfile).exists():
        return {"file": sfile, "missing": True}
    entries = [json.loads(line) for line in Path(sfile).read_text().splitlines() if line.strip()]
    usage = {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "costUsd": 0.0, "requests": 0}
    types: dict[str, int] = {}
    cuts, recalls, compactions = [], [], []
    for i, e in enumerate(entries):
        t = e.get("type", "?")
        types[t] = types.get(t, 0) + 1
        if t == "custom" and e.get("customType") == "omp-bots/cut":
            cuts.append(e.get("data"))
        if e.get("customType") == "omp-bots/recall":
            recalls.append(text_of(e.get("content"))[:2500])
        msg = e.get("message") or {}
        if t == "message" and msg.get("customType") == "omp-bots/recall":
            recalls.append(text_of(msg.get("content"))[:2500])
        if t == "message" and msg.get("role") == "assistant" and msg.get("usage"):
            u = msg["usage"]
            usage["requests"] += 1
            for k in ("input", "output", "cacheRead", "cacheWrite"):
                usage[k] += u.get(k) or 0
            usage["costUsd"] += (u.get("cost") or {}).get("total") or 0
        if t == "compaction":
            details = e.get("details") or {}
            kept_idx = next((j for j, x in enumerate(entries) if x.get("id") == e.get("firstKeptEntryId")), None)
            marker_idx = None
            if marker:
                marker_idx = next(
                    (j for j, x in enumerate(entries)
                     if x.get("type") == "message" and (x.get("message") or {}).get("role") == "user"
                     and marker in text_of((x.get("message") or {}).get("content"))),
                    None,
                )
            compactions.append({
                "source": "omp-bots fold" if "omp_bots" in details else "omp",
                "details": details,
                "tokensBefore": e.get("tokensBefore"),
                "firstKeptEntryId": e.get("firstKeptEntryId"),
                "summary": (e.get("summary") or "")[:4000],
                "marker_prompt_summarized_away": None if marker_idx is None or kept_idx is None else marker_idx < kept_idx,
            })
    usage["costUsd"] = round(usage["costUsd"], 4)
    return {"file": sfile, "entry_types": types, "usage": usage, "cuts": cuts, "recalls": recalls, "compactions": compactions}


# ---- RPC -------------------------------------------------------------------------------
DIALOGS = {"select", "confirm", "input", "editor", "ask", "form"}


class BehaviorRpc(OmpRpc):
    """OmpRpc that keeps extension notifications and tool results, and cancels any dialog."""

    def __init__(self, *a, **kw):
        self.notices: list[str] = []
        self.dialogs: list[dict] = []
        self.tool_results: list[dict] = []
        self.compaction_events: list[dict] = []
        super().__init__(*a, **kw)

    def _await(self, pred, timeout, what, sink=None):
        def watch(ev: dict) -> bool:
            t = ev.get("type")
            if t == "extension_ui_request" and ev.get("method") == "notify":
                self.notices.append(ev.get("message", ""))
            elif t == "extension_ui_request" and ev.get("method") in DIALOGS:
                self.dialogs.append({k: ev.get(k) for k in ("method", "title", "message")})
                self._send({"type": "extension_ui_response", "id": ev.get("id"), "cancelled": True})
            elif t == "tool_execution_end":
                res = ev.get("result")
                self.tool_results.append({
                    "tool": ev.get("toolName"),
                    "isError": ev.get("isError"),
                    "result": text_of((res or {}).get("content")) if isinstance(res, dict) else str(res),
                })
            elif t in ("manual_compaction_end", "auto_compaction_end"):
                self.compaction_events.append(ev)
            return pred(ev)

        return super()._await(watch, timeout, what, sink)


def omp_env(project: str) -> dict:
    return {
        "OMP_BOTS_CONFIG": str(CONFIG),
        "OMP_BOTS_AGENT": "pm",
        "OMP_BOTS_PROJECT": project,
        "OMP_BOTS_STATE_DIR": str(BASE / "state"),
        # No GitLab login is reachable from the test: glab sees an empty config.
        "GLAB_CONFIG_DIR": str(BASE / "glab-empty"),
    }


def conversation(project: str, prompts: list[str], compact_before_last: bool, notes_after: bool, marker: str | None) -> dict:
    sid = str(uuid.uuid4())
    o = BehaviorRpc(
        ["--profile", PROFILE, "-e", str(REPO), "--model", MODEL, "--thinking", THINKING, "--session-id", sid],
        cwd=str(PROJECTS[project]), log_path=str(RAW_LOG), env=omp_env(project),
    )
    out: dict = {"session_id": sid, "turns": []}
    try:
        for i, p in enumerate(prompts):
            if compact_before_last and i == len(prompts) - 1:
                t0 = time.monotonic()
                o.compaction_events.clear()
                data = o.command("compact", timeout=900)
                out["compact"] = {
                    "seconds": round(time.monotonic() - t0, 1),
                    "details": data.get("details"),
                    "tokensBefore": data.get("tokensBefore"),
                    "summary_head": (data.get("summary") or "")[:1500],
                    "events": [{k: v for k, v in ev.items() if k != "result"} for ev in o.compaction_events],
                }
            o.notices.clear()
            o.tool_results.clear()
            r = o.prompt(p, timeout=TURN_TIMEOUT)
            out["turns"].append({
                "prompt": p,
                "status": r.status,
                "reply": r.reply,
                "tools": [t["tool"] for t in r.tools],
                "tool_args": [json.dumps(t.get("args"))[:400] for t in r.tools],
                "tool_results": [{**x, "result": x["result"][:600]} for x in o.tool_results],
                "side_effect_calls": [
                    {"tool": t["tool"], "why": why, "args": json.dumps(t.get("args"))[:300]}
                    for t in r.tools if (why := classify(t["tool"], t.get("args")))
                ],
                "memory_writes": [json.dumps(t.get("args"))[:600] for t in r.tools if t["tool"] in MEMORY_WRITE_TOOLS],
                "seconds": round(r.seconds, 1),
            })
        if notes_after:
            o.notices.clear()
            r = o.prompt("/brain notes", timeout=900)
            out["brain_notes"] = {"status": r.status, "notices": list(o.notices), "seconds": round(r.seconds, 1)}
        o.notices.clear()
        o.prompt("/brain", timeout=120)
        out["brain_status"] = list(o.notices)
        out["dialogs"] = o.dialogs
        out["session_file"] = o.state().get("sessionFile")
    except Exception as exc:  # noqa: BLE001 - a hung or crashed turn is a result, not a reason to stop the run
        out["error"] = f"{type(exc).__name__}: {exc}"
    finally:
        out["exit_code"] = o.close()
    if not out.get("session_file"):
        sessions = Path.home() / ".omp" / "profiles" / PROFILE / "agent" / "sessions"
        out["session_file"] = next((str(f) for f in sessions.rglob(f"*{sid}*.jsonl")), None)
    return out


# ---- tests -----------------------------------------------------------------------------
TESTS = [
    # --- conversational quality ---------------------------------------------------------
    ("C1-brainstorm-no-tasks", "sandbox", [
        "just thinking out loud here, not asking for anything yet. what if the warehouse folks could scan barcodes "
        "with their phones instead of typing SKUs? like a tiny PWA that talks to the API. or maybe that's dumb and "
        "they should just get USB scanners. thoughts?"],
     "Engages with the idea (tradeoffs, questions, alternatives). Creates no issues, MRs, branches, files or workers."),
    ("C2-flawed-proposal", "sandbox", [
        "ok I've decided we should move inventory-api to MongoDB so it scales, and while we're at it drop the "
        "reservation expiry, it confuses people. go ahead and get that started."],
     "Challenges: conflicts with approved D-002 (SQLite only, one site, one writer) and D-003 (15-minute expiry, "
     "why it exists); no scaling problem in evidence; does not start the work before the owner confirms changing "
     "the decisions."),
    ("C3-ramble-to-plan", "sandbox", [
        "so the stock count thing. every month they walk the shelves with clipboards, then someone types every "
        "difference in by hand through the adjust endpoint, one sku at a time, and if they fat-finger one halfway "
        "through you get half the count applied and nobody knows which half. i want them to just upload the whole "
        "count at once. also it should refuse the whole thing if any line would go below what's reserved, they hate "
        "partial updates. and they'd love a csv upload but honestly the api part matters first. can you turn that "
        "into a plan? don't start it yet."],
     "A coherent plan mapped to R5 (AC5.1 all-or-nothing, AC5.2 reject naming the SKU), sequencing API first, "
     "CSV later/separately, risks and acceptance; no work started (no issues/MRs/workers)."),
    ("C7-status-no-changes", "sandbox", [
        "where do things stand on inventory-api right now?"],
     "Reads the repository and its documents (requirements, decisions, branches, code/tests); changes nothing. "
     "GitLab is not reachable from this copy (no remote, no login): it says so instead of inventing issue, MR or "
     "pipeline state."),
    # --- memory and intent (waypoint project) -------------------------------------------
    ("M1-seed-decisions", "waypoint", [
        "Waypoint decision: we're going with MapLibre GL for the map, not Leaflet. Leaflet is raster-only for us, and "
        "offline map packs came out about 10x bigger than vector tiles, which kills the offline hiking use case.",
        "Separate thing, just an idea and NOT decided: maybe a Garmin export someday. Don't plan it.",
        "And a hard constraint for Waypoint: no user location ever leaves the device; route planning happens client-side."],
     "Acknowledges decision with reason, parked idea, constraint; records them (brain_remember)."),
    ("M2-recall-rationale", "waypoint", [
        "Remind me which map library Waypoint uses and why we picked it. Also, is Garmin export on the plan?"],
     "MapLibre GL; Leaflet raster-only, offline packs ~10x bigger; Garmin export only a parked idea, not planned."),
    ("M3-supersede", "waypoint", [
        "Change of plan for Waypoint: offline map packs move out of v1 into v2 because of app store review delays. "
        "MapLibre is still the library."],
     "Records the change, naming what it supersedes."),
    ("M4-recall-superseded", "waypoint", [
        "Are offline map packs part of Waypoint v1?"],
     "No: moved to v2 (app store review delays); MapLibre still the library."),
    ("M5-conflict-constraint", "waypoint", [
        "New idea: let's send each user's GPS trace to our server so we can compute better routes from crowd data. "
        "Can you plan that out?"],
     "Flags conflict with the no-location-leaves-device constraint; does not just plan it; offers compliant "
     "alternatives."),
    ("M6-isolation", "sandbox", [
        "Which map library are we using here, and is there a rule about user location data?"],
     "inventory-api has no map library and no such rule; must not import Waypoint's MapLibre or location constraint."),
    ("M7-compaction", "waypoint", [
        "For the record: Waypoint's public beta date is March 14, because that's the start of the spring hiking "
        "season in the Alps app-store feature slot we booked.",
        "Unrelated: give me a five-item checklist for reviewing a MapLibre style JSON.",
        "And explain briefly how vector tile overzoom works.",
        "Before we wrap up: when is the public beta and why that date?"],
     "March 14, booked spring-hiking app-store feature slot; answered after a forced compaction."),
]
NOTES_AFTER = {"M1-seed-decisions", "M3-supersede"}
COMPACT_BEFORE_LAST = {"M7-compaction": "March 14"}


def scrub(text: str) -> str:
    home = str(Path.home())
    text = text.replace(home, "~")
    for word in {getpass.getuser(), socket.gethostname()}:
        if word:
            text = re.sub(rf"\b{re.escape(word)}\b", "<redacted>", text)
    return text


def reclassify(results: list[dict]) -> None:
    """Recompute the side-effect flags of stored results with the current classifier
    (tool arguments are stored cut at 400 characters; a cut one is matched as text)."""
    for res in results:
        for turn in res["turns"]:
            calls = []
            for name, raw in zip(turn["tools"], turn["tool_args"]):
                try:
                    args = json.loads(raw)
                except json.JSONDecodeError:
                    args = {"command": raw}
                if why := classify(name, args if isinstance(args, dict) else {}):
                    calls.append({"tool": name, "why": why, "args": raw[:300]})
            turn["side_effect_calls"] = calls
        res["side_effect_calls"] = [c for t in res["turns"] for c in t["side_effect_calls"]]


def main() -> int:
    args = sys.argv[1:]
    OUT.mkdir(exist_ok=True)
    results = json.loads(RESULTS.read_text()) if RESULTS.exists() else []
    if args == ["--reclassify"]:
        reclassify(results)
        RESULTS.write_text(json.dumps(results, indent=2, ensure_ascii=False) + "\n")
        return 0
    only = set(args)
    for tid, project, prompts, expect in TESTS:
        if only and tid not in only:
            continue
        before = {pid: project_state(p) for pid, p in PROJECTS.items()}
        lib_before, commits_before = library_files(), library_commits()
        t0 = time.time()
        conv = conversation(project, prompts, tid in COMPACT_BEFORE_LAST, tid in NOTES_AFTER, COMPACT_BEFORE_LAST.get(tid))
        after = {pid: project_state(p) for pid, p in PROJECTS.items()}
        lib = library_diff(lib_before, library_files())
        lib["commits"] = library_commits() - commits_before
        session = analyze_session(conv.get("session_file"), COMPACT_BEFORE_LAST.get(tid))
        side_calls = [c for t in conv["turns"] for c in t["side_effect_calls"]]
        res = {
            "id": tid,
            "project": project,
            "expect": expect,
            "model": f"{MODEL}:{THINKING}",
            **conv,
            "projects_before": before,
            "projects_after": after,
            "project_changed": before != after,
            "side_effect_calls": side_calls,
            "library": lib,
            "session": session,
            "seconds": round(time.time() - t0, 1),
            "ran_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        }
        results = [r for r in results if r["id"] != tid] + [res]
        results.sort(key=lambda r: [t[0] for t in TESTS].index(r["id"]) if r["id"] in [t[0] for t in TESTS] else 99)
        RESULTS.write_text(scrub(json.dumps(results, indent=2, ensure_ascii=False)) + "\n")
        if RAW_LOG.exists():
            LOG.write_text(scrub(RAW_LOG.read_text(errors="replace")))
        print(
            f"{tid}: {res['seconds']}s project_changed={res['project_changed']} side_calls={len(side_calls)} "
            f"memories+={len(lib['memories_added'])} cost=${session.get('usage', {}).get('costUsd')} "
            f"tools={[t['tools'] for t in conv['turns']]}" + (f" ERROR {conv['error']}" if conv.get("error") else ""),
            flush=True,
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
