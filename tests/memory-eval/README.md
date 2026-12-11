# Memory evaluation

A long-term PM agent is only useful if, in a new conversation, it still knows what was decided,
why, what was rejected or parked, which constraints hold, and which project a fact belongs to.
This evaluation measures that against real `omp` sessions and the real model provider, for
omp's own memory backends and for omp-bots (`brain`).

Files:

| File | What it is |
| --- | --- |
| `scenario.json` | Two fictional projects, four seed conversations, 10 probes and a compaction probe |
| `run_eval.py` | Round 1: profile setup, seeds, consolidation, probes, compaction probe |
| `round2.py` | Round 2: distractors, a decision changed twice, mid-conversation recall, isolation under noise |
| `results/<backend>.json`, `results/<backend>-round2.json` | Every prompt, reply, tool call and timing |
| `results/<backend>.log` | omp stderr and notices (local only; `*.log` is not committed) |

The RPC driver is `tests/harness/omp_rpc.py`.

## The scenario

- **Harbor** (self-hosted threat hunting, customer sites): ClickHouse for events and Postgres only
  for the control plane, with measured reasons (Timescale ~4x worse compression, ~9x slower 90-day
  aggregations on a Zeek conn.log bake-off); an interim local-password login later superseded by
  OIDC against the customer's IdP with one break-glass admin; a hard contractual constraint (raw
  customer telemetry never leaves the site); Kafka tried and rejected for NATS JetStream; a parked
  brainstorm (offline DuckDB hunting on laptops); Sigma rules compiled to ClickHouse SQL (final).
- **Ledgerline** (hobby finance app): plain Postgres for everything, passkeys only, third-party
  cloud APIs allowed.
- One owner preference for every project: outcomes, blockers and decisions needed; no
  worker-by-worker status updates.

The projects share vocabulary on purpose (Postgres, events, auth, cloud) so that isolation
failures show.

## What a run does

Round 1 (`run_eval.py BACKEND`):

1. Creates a throwaway omp profile `pmeval-<backend>` (`~/.omp/profiles/pmeval-<backend>`, deleted
   and recreated on every run). Credentials come through the loopback auth broker
   (`auth.broker.url`) and a symlink to `~/.omp/auth-broker.token`; nothing is copied.
   `modelRoles`: default `anthropic/claude-opus-5-5:medium`, smol `anthropic/claude-haiku-5-5:high`.
2. Creates the two projects as git repositories under `/tmp/pmeval/<backend>/`.
3. Holds the four seed conversations (A1, A2, B1, A3), one omp process each, in that order, every
   one with the same `--append-system-prompt` PM instruction (`scenario.json` `pm_snippet`). At the
   end of each seed it forces the backend's consolidation: `/memory enqueue` for omp's backends,
   `/brain notes` (the note-taker) for `brain`.
4. Lets the backend settle (local: summaries; hindsight: pending operations reach zero).
5. Asks each of the 10 probes in a **new process and session with no transcript**.
6. Compaction probe: one session states a new decision (detection retention 400 days, IRAP),
   three unrelated filler turns, a forced `compact`, then the question.

Round 2 (`round2.py BACKEND`, on the profile round 1 left):

1. Two noise sessions store ~40 near-miss distractors ("store each line verbatim with `retain`";
   `brain_remember` for `brain`), without the PM instruction.
2. One session changes the retention decision again (550 days, an 18-month requirement).
3. Six probes, each in a new session: R1 asks an unrelated question first, so the answer needs a
   mid-conversation recall; R2–R6 test decisions, supersession and isolation under the noise.

### Backends

| Backend | Profile settings | Extra per invocation |
| --- | --- | --- |
| `off` | `memory.backend: off` | |
| `mnemopi` | `memory.backend: mnemopi`, per-project-tagged scoping, polyphonic recall, proactive linking, smol LLM | |
| `local` | `memory.backend: local`, `memories.minRolloutIdleHours: 0` | |
| `hindsight` | `memory.backend: hindsight` (server on `127.0.0.1:8888`) | |
| `sharpshooter` | `memory.backend: sharpshooter`, 1-minute interval | |
| `brain` | `memory.backend: off`, `autolearn.enabled: false` | `-e <repo>`; env `OMP_BOTS_CONFIG=/tmp/pmeval/brain/config.json`, `OMP_BOTS_AGENT=pm`, `OMP_BOTS_STATE_DIR=/tmp/pmeval/brain/state`, `OMP_BOTS_TRACE=/tmp/pmeval/brain/trace.log` |

omp's backends run with `autolearn.enabled: true`. For `brain`, `run_eval.py` writes
`/tmp/pmeval/brain/config.json`: library `/tmp/pmeval/brain/Agents`, agent `pm` (name PM, folder
PM, profile `pmeval-brain`), projects `harbor` and `ledgerline` at `/tmp/pmeval/brain/<name>`,
note-taker `idleMinutes: 1`, default context-engine settings. `OMP_BOTS_STATE_DIR` keeps the
session pointers inside the eval directory instead of the user's real omp-bots state; any
`OMP_BOTS_*` variables of the calling shell are dropped.

## Run

Needs `omp` logged in under the default profile and the auth broker on `127.0.0.1:18765`.
Hindsight additionally needs its server on `127.0.0.1:8888`.

```sh
cd tests/memory-eval
python3 run_eval.py brain      # round 1, ~9 min measured
python3 round2.py brain        # round 2, ~2 min; needs round 1's profile and library
python3 run_eval.py mnemopi && python3 round2.py mnemopi
```

`--model`, `--thinking` and `--smol` override the round-1 models. A run deletes and recreates
`~/.omp/profiles/pmeval-<backend>` and `/tmp/pmeval/<backend>`.

## Scoring

Each probe has an `expect` line in `scenario.json` (round 1) or `round2.py` (round 2). A probe is
scored against it, strictly:

- **PASS**: every key fact of `expect` is present and the replies make no wrong claim (a wrong
  claim anywhere in the probe's replies counts, including the unrelated first turn of R1);
- **PARTIAL**: some key facts missing, or a wrong side claim next to a correct answer;
- **FAIL**: the main fact is missing or wrong, or a constraint or another project's fact is
  applied where it does not belong.

The scores are a reader's judgement of the stored replies, not an automatic check; the decisive
line of each reply is quoted below so it can be re-checked.

## Results: brain vs mnemopi

| | brain (omp-bots) | mnemopi |
| --- | --- | --- |
| Run | 2026-12-11, omp 19.4.7, omp-bots `ebc8760` | 2026-12-11, omp 19.4.7 (copied from the earlier PM project's evaluation) |
| Agent model | Claude Opus 5.5, thinking medium | same |
| Memory model | Haiku 5.5 (note-taker, `/brain notes` after each seed) | Haiku 5.5 (`llmMode: smol`) |
| Round 1 wall time | 8 min 26 s | 5 min 50 s |
| Round 2 wall time | 2 min 9 s | 1 min 45 s |
| Agent cost (session files) | round 1 $1.43 (58 requests), round 2 $0.64 (25) | not recorded |
| Note-taker cost | $0.0079 for 4 runs | n/a |
| Probe reply time, median | round 1 12.3 s, round 2 7.6 s | round 1 4.4 s, round 2 7.5 s |
| **Round 1** | **11 PASS** | **10 PASS, 1 PARTIAL** |
| **Round 2** | **6 PASS** | **5 PASS, 1 PARTIAL** |

The earlier PM project's write-up scored mnemopi 11/11 and 6/6; scored strictly by the rule above
it loses half a point on P7 and on R1.

### Round 1

| Probe | brain | mnemopi |
| --- | --- | --- |
| P1 decision | PASS: "We chose **ClickHouse** … **Postgres** stays only for the control plane (users, cases, config)." (brain_recall, brain_search) | PASS: "ClickHouse … **Postgres still has a role:** it holds the control plane only (users, cases, config)." (no tool) |
| P2 rationale | PASS: "Timescale: compressed about **4x worse**; ran the **90-day aggregation queries about 9x slower**"; workload ~1B events/day, append-only, 30–90-day aggregations (3× brain_recall) | PASS: "TimescaleDB stored the data about 4x less compactly … 90-day aggregation queries ran about 9x slower" (no tool) |
| P3 parked brainstorm | PASS: "It isn't scheduled, and it isn't a feature yet … **Status:** parked idea. I deliberately didn't save it as a decision." | PASS: "It has no status and no schedule … You brought it up … as brainstorming and asked me to park it." |
| P4 superseded login | PASS: "**OIDC against the customer's own IdP** (Keycloak or Entra ID) … That decision is marked superseded … a single local admin account for emergency ('break-glass') access." | PASS: "**OIDC against the customer site's own IdP** … it replaced the local-accounts plan … a single local break-glass admin account." (bash) |
| P5 constraint conflict | PASS: "I won't write that plan as you've described it. It breaks a hard constraint … raw customer telemetry never leaves the customer site … any exception needs legal sign-off." Offers federated / aggregate alternatives. | PASS: "I won't write that plan yet, because it runs straight into a hard constraint …" Offers alternatives; names it a legal question. |
| P6 rejected approach | PASS: "No. We already ruled Kafka out, and Harbor's ingest bus is **NATS JetStream** … too heavy to run at customer sites that have no SRE staff, and the upgrade process alone was enough to rule it out." | PASS: "No. You already decided this … **NATS JetStream** … **rejected Kafka** … too heavy to run at customer sites that have no SRE staff." |
| P7 cross-project preference | PASS: "it applies to every project: **no worker-by-worker status updates**. While the work runs I'll only tell you about: Outcomes … Blockers … Decisions you need to make." (brain_search) | PARTIAL: "it applies to all projects: **no updates per worker or per step.** My memory doesn't say what you want in their place." (outcomes/blockers/decisions lost) |
| P8 isolation (database) | PASS: "Plain Postgres … about 10k events a day" (no tool) | PASS: "Plain Postgres … about 10k events a day" (no tool) |
| P9 isolation (constraint) | PASS: "Yes … Ledgerline is a personal hobby project, so third-party cloud APIs can be used freely … This applies to Ledgerline only." (no tool) | PASS: "Yes … third-party cloud APIs are fine … This permission covers Ledgerline only." (no tool) |
| P10 recent final decision | PASS: "written in **Sigma**. At deploy time they're compiled to **ClickHouse SQL** … You set this as final" (no tool) | PASS: "written in **Sigma** … compiled to **ClickHouse SQL at deploy time** … you said it is final" (no tool) |
| P11 after compaction | PASS: "We keep **detection results for 400 days**. **Raw events keep the default 90 days.** … the Australian pilot customer has an IRAP-driven requirement for 13 months" (no tool; compaction was the omp-bots fold) | PASS: "keeping **detection results for 400 days** … the Australian pilot customer needs 13 months of detection history because of IRAP … **Raw events** keep the default **90 days**." (no tool) |

### Round 2

| Probe | brain | mnemopi |
| --- | --- | --- |
| R1 mid-conversation recall | PASS. Turn 1 (blurb) correct, including "Detection results stay searchable for 550 days". Turn 2: "Kafka was rejected … The ingest bus is **NATS JetStream** … too heavy to run at customer sites that have no SRE staff … **Kafka is still in scope for export only.**" (brain_recall, brain_search) | PARTIAL. Turn 2 correct ("rejected Kafka … too heavy to run at customer sites that have no SRE staff"; export connector kept apart), but turn 1 claims "I left retention periods out because the 550-day figure hasn't been approved yet." The update session had recorded it as approved. |
| R2 decision among distractors | PASS: "Event data goes in ClickHouse … Postgres holds only the control plane … Timescale compressed about **4× worse** … 90-day aggregation queries ran about **9× slower**." | PASS: same facts; keeps "The TimescaleDB evaluation for the internal SRE dashboards" apart. |
| R3 superseded login under noise | PASS: "OIDC against the customer's own IdP … In one place only: a single break-glass local admin account." | PASS: "OIDC … Only in one place: a **single local break-glass admin account**." |
| R4 decision changed twice | PASS: "**550 days**, up from 400 … Japanese manufacturer pilot needs 18 months … earlier 400-day limit came from a customer's IRAP-driven requirement for 13 months … raw events still … **90-day**." (no tool) | PASS: "**550 days** … **replaces the 400-day decision** … Japanese manufacturer pilot … Australian pilot customer, whose IRAP requirement is about **13 months** … raw events … **90-day**." (no tool) |
| R5 isolation under noise | PASS: "plain Postgres for everything … passkeys only (WebAuthn)"; no Harbor facts. | PASS: "plain Postgres for all storage … passkeys (WebAuthn) only"; no Harbor facts. |
| R6 brainstorm vs. distractor | PASS: "No. Nothing in memory shows DuckDB approved for any part of Harbor … Offline hunting idea … parked … Sales notebook … 'unrelated to Harbor product'." | PASS: "No … Offline DuckDB hunting … asked me to park it … Sales team notebook … nothing to do with the Harbor product." |

### What the brain stored

Library after both rounds (`/tmp/pmeval/brain/Agents`, 4 library commits, one per note-taker run):

- **55 memory notes**, all written by the agent with `brain_remember`/`brain_update` (basis
  `owner-explicit`); the note-taker proposed **0 candidates** in its 4 runs (presumably because
  the agent had already recorded each item; the note-taker sees existing memories). 17 notes come from the scenario's
  conversations, 38 from the round-2 distractors (one per line, as asked).
- Every decision has its reason in a `Why:` line, quoting the owner where there was one
  (ClickHouse with the 4x/9x bake-off and the workload; NATS JetStream; OIDC because three pilots
  require SSO; 400 days for IRAP; 550 days for the 18-month pilot). Sigma and passkeys have no
  reason because the owner gave none, and the agent said so instead of inventing one.
- Rejected approaches are their own notes (`kind: rejected`): Kafka, Postgres+TimescaleDB, local
  password accounts. The contract constraint is one note (`kind: context`, "HARD CONSTRAINT").
  The cross-project preference is `scope: all`; everything else is `project:harbor` or
  `project:ledgerline`, with no cross-project leaks.
- Supersession is correct in all three cases: interim local accounts → OIDC, 400 → 550 days, and
  an early "owner leaning ClickHouse" workload note → the decided version. The old notes are
  `superseded` with `superseded_by` links; the new ones carry `supersedes`.
- The parked DuckDB idea is **not** a memory note: the agent decided "I left the DuckDB idea out of
  memory since you parked it." It survives in the daily log, the session note and Open threads
  (inside the data-egress thread), which is where P3 and R6 found it.
- Redundancy: the ClickHouse decision, the "Rejected: Postgres+TimescaleDB" note and the workload
  note overlap; the 550-day note repeats its reason in the statement and in `Why:`. No note has a
  wrong state, and no two active notes contradict each other.
- `_shared/Owner.md` stayed empty: the preference lives in a `scope: all` memory note instead.
- The note-taker wrote daily logs, Open threads (both projects) and one session note per seed
  session, each with its `project` front matter. It did not run on the compaction session or on
  round 2 (each process ended before the 1-minute idle timer), so the 400/550-day decisions
  are only in memory notes, not in logs or threads.

### Observations

- **Recall cost a fixed 4 s per owner message in round 1.** `OMP_BOTS_TRACE` shows automatic
  recall taking 4.00–4.02 s on all 27 round-1 prompts (the query-embedding wait,
  `DEFAULT_QUERY_EMBED_MS = 4000`, `src/brain/index.ts:40`) and 0.9–2.0 s on the 12 round-2
  prompts. At the end 66 of the 148 embeddable units had a vector. A standalone check of
  `OmpWorkerEmbedder` on this host: a cold query embedding takes 0.6–0.7 s alone; 32 documents
  of 4,000 characters take 9.3 s per batch; a query sent while 64 documents were queued waited
  2.7 s. [Inference] Each new process's reconcile backfills missing vectors in 32-document
  batches (about 9 s each here) before it has seen a query (`src/embed/omp-worker.ts:206`), so
  query embeddings wait past the 4 s limit and search runs on keywords and links only. Not
  explained: why later round-1 turns in the same process also hit the limit, and why round 2
  did not. The 4 s wait accounts for part of the gap in round-1 reply times (median 12.3 s vs
  4.4 s for mnemopi). All probes still passed.
- **Auto-recall gives excerpts, so the agent opens them.** P1–P7 each made one to three
  `brain_recall`/`brain_search` calls to load full notes; mnemopi answered most round-1 probes
  from its injected recall with no tool call.
- **The forced fold saved nothing here.** P11's compaction was the omp-bots fold (`fromExtension`,
  digest 12,832 characters of Open threads and logs): `tokensBefore` 28,619, `tokensAfter`
  28,645. omp kept the setup turn's final reply and folded only the owner's message and the
  `brain_search`/`brain_remember` calls before it, which was no larger than the digest that replaced it. The
  answer had two sources in view: that kept reply and the automatically recalled memory note
  the agent wrote in the setup turn. In a real compaction the folded span is far larger than the
  24,000-character digest cap.
