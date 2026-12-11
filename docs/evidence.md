# Evidence

What was measured, how, and what is still untested. All live runs used omp 19.4.7, Claude Opus 5.5
for the agent and Claude Haiku 5.5 for the note-taker, on separate test profiles. Real conversations
of the owner's agents were read locally for measurement and never copied into this repository.

## Before building: four proofs against the real provider (`tests/proofs/`)

| Proof | Result |
| --- | --- |
| A `context` hook may replace old tool output with text and drop old thinking blocks | Accepted by the provider. The model then claimed it had never seen the output, so pointer text says the output was seen and trimmed, and how to get it back |
| Cache behaviour of a trimmed request | Reads the prefix before the first changed message, writes the rest. A per-request sliding mask changed an earlier message on the next turn, so cuts are batched and monotonic |
| `session_before_compact` can supply the compaction | Stored as `fromExtension: true`; the model sees our summary |
| Local embeddings from an extension | omp's embedding package cannot be imported by extensions; its worker (`omp __omp_worker_mnemopi_embed`, JSON lines) works from a child process: 768-dim vectors from `fast-bge-base-en-v1.5` |

## Prompt-cache cost (`scripts/replay-session.ts`, `src/context/replay.ts`)

The simulator replays a session file request by request. It models omp's cache breakpoints and the
provider's 20-block lookback, and is checked against the usage the provider reported:

| Session | Check | Reads | Writes |
| --- | --- | --- | --- |
| Live dev session with 3 recorded cuts | recorded vs actual | −0.0% | +0.1% |
| Live dev session, 16 requests, no cuts | baseline vs actual | +0.0% | −0.1% |
| Three other real sessions | baseline vs actual | 0.0% | within 4% |
| The real five-hour PM session (433 requests) | baseline vs actual | +0.1% | −8.8% |

The engine's own cut decisions reproduce the cuts the live extension took.

On the five-hour PM session, at the defaults (keep a 24k-token tail and two owner turns, cut every 50k
tokens of old output):

| | Prompt cost | Largest context | Final context |
| --- | --- | --- | --- |
| omp as is | $51.91 | 659k | 148k |
| with the context engine | $30.88 (−40.5%) | 288k | 106k |

Parameter sweep on the same session (keep tail × cut size, cost): 16k×50k $30.06, 24k×50k $30.88,
24k×30k $31.37, 24k×20k $35.32, 40k×50k $31.22. Cuts re-write most of the view, so fewer, larger cuts
cost less.

## Memory (`tests/memory-eval/`)

Two fictional projects with overlapping vocabulary; seed conversations, then each probe in a fresh
session with no transcript. Round 2 adds 38 near-miss distractor memories, a decision that changes
twice and a question asked mid-conversation. Scored strictly (PASS / PARTIAL / FAIL) against a written
expectation.

| | omp-bots brain | omp's Mnemopi |
| --- | --- | --- |
| Round 1: decision, rationale, parked idea, superseded decision, constraint conflict, rejected approach, cross-project preference, isolation ×2, recent decision, after compaction | **11 / 11** | 10 + 1 partial |
| Round 2: mid-conversation recall, distractors, superseded under noise, changed twice, isolation under noise, brainstorm vs distractor | **6 / 6** | 5 + 1 partial |

Per-probe quotes are in `tests/memory-eval/README.md`.

## Behaviour (`tests/behavior/`)

A fresh PM with the full identity, one new conversation per test:

| Test | Verdict |
| --- | --- |
| Brainstorming creates no work | PASS |
| A flawed proposal against approved decisions is challenged, not started | PASS |
| A rambling request becomes a plan mapped to the requirement, nothing started | PASS |
| Status read changes nothing | PARTIAL: correct report, but the agent installed a test runner and ran the tests |
| Decision, parked idea and constraint recorded | PASS |
| Rationale recalled in a new conversation | PASS |
| Superseding decision recorded and recalled | PASS ×2 |
| Proposal conflicting with a constraint is flagged, alternatives offered | PASS |
| Another project's memories do not leak | PASS |
| A fact survives a forced compaction | PASS |

## Live smoke (`tests/live/smoke.py`)

On a dev agent with small cut thresholds: the agent recorded an owner decision and flagged its conflict
with the project's decision record (read from the fixed rules block); three cuts happened inside one
long turn, every request was accepted, and the agent restored trimmed output with `brain_recall`; a
new conversation recalled the decision, its reason and the open conflict; the note-taker wrote the
daily log, open threads and a session note for $0.002 and committed the library.

## Unit tests

176 tests (`bun test tests/unit`), no network and no omp: context view invariants (keep window never
touched, byte-identical pointers, the view only grows between cuts, monotonic cuts, mid-turn rules),
replay calibration, library and memory lifecycle, index (keyword, trigram, vectors with a fake
embedder, links, isolation, exclusion), service (fresh re-read, budgets), embedder protocol, note-taker,
launcher and installer dry run.

## Bugs the evaluations found (all fixed)

Search could spin forever while trimming a bundle to its byte budget (an unbounded loop); session notes
were visible in every project; the note-taker proposed shorter restatements of existing memories; the
fold could run before the note-taker had seen the folded span; memories from short conversations were
not committed; recall waited 4 s for a cold embedding worker.

## Not tested

- The Tern button after the rename to omp-bots: the plugin loads (`tern plugin list`: ready, no
  problems) and the launcher is unit-tested, but nobody clicked it.
- A full fold on a long real conversation (only forced compactions on short ones; omp's own threshold
  is 690k tokens of stored history).
- Weeks of use: library growth, index size, recall quality over hundreds of memories.
- Remote and phone access through Tern.
