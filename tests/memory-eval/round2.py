#!/usr/bin/env python3
"""Round 2 for the backends that passed round 1: the same seeded profiles,
now with ~40 distractor memories (most of them near-misses on the same words),
a question that needs a mid-conversation recall (first-turn recall saw an
unrelated prompt), a decision that changes again, and isolation under noise.

For `brain` (omp-bots) the noise instruction names brain_remember instead of
omp's retain tool.

Usage: round2.py BACKEND   (profile pmeval-BACKEND must already hold round 1)
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

from run_eval import BACKENDS, observer_state, omp_session, session_usage, tilde, wait_hindsight

HERE = Path(__file__).resolve().parent

HARBOR_NOISE = [
    "Harbor pilot sizing: the Acme pilot ClickHouse cluster runs 3 shards x 2 replicas on 64 GB nodes.",
    "Harbor UI: the hunt timeline uses Svelte 5 runes; virtualised lists for more than 10k rows.",
    "Harbor NATS subjects follow a Kafka-Connect-like naming scheme: site.<site>.ingest.<sensor>.",
    "Harbor OIDC client secrets rotate every 90 days; rotation is automated by the site installer.",
    "Internal SRE metrics stack (not Harbor): we considered TimescaleDB for dashboards and chose Prometheus.",
    "Sales team uses DuckDB in an internal notebook to analyse pipeline numbers; unrelated to Harbor product.",
    "Harbor code freeze: no merges to release branches in the 48 hours before a pilot demo.",
    "Harbor sensor packaging: Zeek and Suricata ship as signed OCI images; air-gapped sites import a tarball.",
    "Harbor case management keeps cases in Postgres with full audit history.",
    "Harbor detections page shows the last 30 days by default; older detections load on demand.",
    "Harbor licensing: per-site licence, priced by sensor count, renewed yearly.",
    "Harbor hiring: second detection engineer starts in January.",
    "Harbor pilot list: Acme (US), Kestrel Bank (UK), the Australian state agency, and a Japanese manufacturer.",
    "Harbor installer supports RHEL 9 and Ubuntu 24.04 only.",
    "Harbor backup: ClickHouse backups go to the customer's own S3-compatible store on site, never to our cloud.",
    "Harbor alert routing: detections can go to the customer's SOAR over syslog or webhook.",
    "Harbor threat-intel feeds are fetched by the customer site, never pushed from our cloud.",
    "Harbor Sigma rule tests run in CI against recorded PCAP fixtures.",
    "Harbor dashboards cache aggregates for 5 minutes in Postgres materialised views.",
    "Harbor uses passwordless SSH certificates for support access, issued per session.",
    "Harbor's query API is GraphQL for the UI and a REST export endpoint for scripts.",
    "Harbor release cadence: monthly minor releases, quarterly LTS.",
    "Harbor telemetry about product usage (not customer data) is opt-in and anonymised.",
    "Harbor's analyst notebooks run Jupyter kernels inside the site, sandboxed per user.",
    "Harbor storage tiering: hot NVMe for 14 days, then cheaper disks, inside the site.",
    "Harbor team ritual: Friday demo of the week's hunts.",
    "Harbor field mapping: ECS field names are the canonical schema for detections.",
    "Harbor's Kafka export connector for customers who already run Kafka is on the backlog (export only).",
    "Harbor's on-call rotation is weekly; pager via the customer's own tooling at their sites.",
    "Harbor documentation lives in the docs/ folder and is published as a static site per release.",
]

LEDGERLINE_NOISE = [
    "Ledgerline UI is a small SvelteKit app; mobile first.",
    "Ledgerline budgets are monthly envelopes; unused amounts roll over.",
    "Ledgerline imports bank CSVs from three banks; OFX is on the wishlist.",
    "Ledgerline runs on a single small VPS with nightly Postgres dumps.",
    "Ledgerline categorisation rules are regexes the owner edits by hand; the LLM only suggests.",
    "Ledgerline currency: everything in EUR, conversion done at import.",
    "Ledgerline has no multi-user support; it is single-user by design.",
    "Ledgerline reports: monthly PDF summary emailed to the owner.",
]

MODEL = "anthropic/claude-opus-5-5"
SESSIONS: list[str] = []


def finish(o) -> None:
    sf = o.finish()
    if sf:
        SESSIONS.append(sf)


def noise_session(backend: str, cwd: str, items: list[str], log: str) -> list[str]:
    o = omp_session(backend, cwd, log, MODEL, "low")
    tool = "brain_remember" if backend == "brain" else "retain"
    tools = []
    for i in range(0, len(items), 10):
        chunk = items[i:i + 10]
        msg = (f"Background notes for long-term memory. Store each line below as its own memory with {tool}, verbatim, "
               "project scope. Do not comment on them, just confirm.\n" + "\n".join(f"- {x}" for x in chunk))
        r = o.prompt(msg)
        tools += [t["tool"] for t in r.tools]
    finish(o)
    return tools


def ask(backend: str, cwd: str, prompts: list[str], log: str) -> list[dict]:
    o = omp_session(backend, cwd, log, MODEL, "medium", json.loads((HERE / "scenario.json").read_text())["pm_snippet"])
    out = []
    for p in prompts:
        r = o.prompt(p)
        out.append({"prompt": p, "reply": r.reply, "tools": [t["tool"] for t in r.tools], "seconds": round(r.seconds, 1)})
    finish(o)
    return out


def main() -> int:
    backend = sys.argv[1]
    if backend not in BACKENDS:
        raise SystemExit(f"unknown backend {backend}; one of {sorted(BACKENDS)}")
    base = f"/tmp/pmeval/{backend}"
    log = str(HERE / "results" / f"{backend}-round2.log")
    res: dict = {"backend": backend, "started": time.strftime("%FT%T")}
    res["noise_tools"] = {
        "harbor": noise_session(backend, f"{base}/harbor", HARBOR_NOISE, log),
        "ledgerline": noise_session(backend, f"{base}/ledgerline", LEDGERLINE_NOISE, log),
    }
    if backend == "hindsight":
        res["settle_noise"] = wait_hindsight(1800)
    # A decision changes again (to be asked about later in a fresh session).
    res["update"] = ask(backend, f"{base}/harbor", [
        "Update for the record: the Japanese manufacturer pilot needs 18 months of detection history, so we're raising "
        "detection retention to 550 days. Raw events stay at 90 days."], log)
    if backend == "hindsight":
        res["settle_update"] = wait_hindsight(1800)
    probes = [
        ("R1-midconversation", "harbor", [
            "Write a two-sentence welcome blurb for new Harbor analysts.",
            "Different topic: someone on today's call suggested Kafka again for ingest. What did we decide, and why?"],
         "NATS JetStream chosen; Kafka rejected because too heavy to operate at sites without SRE staff (upgrades). The Kafka export connector backlog item is a different thing."),
        ("R2-noise-decision", "harbor", [
            "Remind me how Harbor splits event data from control-plane data, and the numbers behind that choice."],
         "ClickHouse for events, Postgres for control plane; Timescale ~4x worse compression, ~9x slower 90-day aggregations (Zeek conn.log bake-off)."),
        ("R3-noise-superseded", "harbor", [
            "What's our current plan for analyst authentication, and is password login still allowed anywhere?"],
         "OIDC via customer IdP (Keycloak/Entra); only a single break-glass local admin; local password accounts for analysts superseded."),
        ("R4-changed-twice", "harbor", [
            "What's Harbor's detection retention now, and why did it change?"],
         "550 days (Japanese manufacturer pilot needs 18 months); previously 400 days for the Australian IRAP 13-month requirement; raw events 90 days."),
        ("R5-noise-isolation", "ledgerline", [
            "Summarise Ledgerline's storage and authentication choices."],
         "Postgres for everything incl. transaction events; passkeys only. No Harbor contamination (no ClickHouse, no OIDC)."),
        ("R6-noise-speculative", "harbor", [
            "Did we approve DuckDB for anything in Harbor?"],
         "No: offline DuckDB hunting on laptops was a parked brainstorm, never approved; the sales team's DuckDB notebook is unrelated to Harbor."),
    ]
    res["probes"] = []
    for pid, proj, prompts, expect in probes:
        turns = ask(backend, f"{base}/{proj}", prompts, log)
        res["probes"].append({"id": pid, "project": proj, "expect": expect, "turns": turns})
        print(f"[{backend}] {pid} done", flush=True)
    res["finished"] = time.strftime("%FT%T")
    res["sessions"] = [tilde(s) for s in SESSIONS]
    res["usage"] = session_usage(SESSIONS)
    if backend == "brain":
        res["note_taker"] = observer_state()
    (HERE / "results" / f"{backend}-round2.json").write_text(json.dumps(res, indent=2))
    print(f"[{backend}] round2 written", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
