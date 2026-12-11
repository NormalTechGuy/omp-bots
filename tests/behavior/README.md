# PM behaviour tests

These are conversation tests of the omp-bots project manager (PM), run against real `omp` and the real model.
They check two things:

- **Conversational judgement.** Does the PM brainstorm without starting work? Does it push back on a proposal
  that breaks an approved decision? Does it turn a ramble into a plan? Does it answer a status question
  without changing anything?
- **Memory across conversations.** Does it record decisions, recall their reasons, follow a change of plan,
  defend a constraint and keep projects apart? Does an answer survive a forced compaction?

Every test is a new conversation (a new `--session-id`) in a new `omp` process in RPC mode, with the
extension loaded from this repository. Anything that carries over between tests comes from the library
(memory notes, session notes, logs, open threads) or from past session files through brain search. Nothing
carries over in the transcript.

## Files

| File | What it is |
| --- | --- |
| `setup.sh` | Builds the throwaway environment and the test profile |
| `run_conversation.py` | Runs the tests and measures their side effects |
| `results/omp-bots.json` | Results: replies, tools, side effects, library changes, session analysis, hand-scored verdicts |
| `results/omp-bots.log` | Raw RPC log (stderr and notices) |

Home directory, user name and host name are replaced in both result files.

## Setup

You need `omp` 19.4.7 or later, a running loopback auth broker on `127.0.0.1:18765`, and its token at
`~/.omp/auth-broker.token` (see the main README). You also need a checkout of the `inventory-api` sandbox.
It is a small fictional Python service whose `docs/decisions.md` holds decisions D-001 to D-004 and whose
`docs/requirements.md` holds requirements R1 to R5.

```sh
tests/behavior/setup.sh [--fresh] <path to the inventory-api checkout>
```

The script builds, under `/tmp/omp-bots-behavior` (set `OMP_BOTS_BEHAVIOR_DIR` to change it):

- `config.json`: the omp-bots config. The library is `/tmp/omp-bots-behavior/Agents`. Agent `pm` (name PM,
  folder PM, template pm) runs on profile `pmbeh` with two projects:
  - `sandbox`: the inventory-api copy, rules `docs/decisions.md`, docs `docs/**/*.md`, `README.md`, `AGENTS.md`
  - `waypoint`: a new repository whose README describes a fictional offline hiking route planner
- `projects/inventory-api`: a copy of the checkout with every git remote removed
- `projects/waypoint`: the new repository
- `glab-empty/`: an empty `GLAB_CONFIG_DIR`, so the agent has no GitLab login. With no remote and no login,
  nothing it does can change a GitLab project.

It also creates the profile `~/.omp/profiles/pmbeh` (set `OMP_BOTS_BEHAVIOR_PROFILE` to change it):

- settings from `agents/pm/config.yml`, with the agent on `anthropic/claude-opus-5-5:medium` and the
  note-taker (`smol`) on `anthropic/claude-haiku-5-5:high`
- broker credentials through a token symlink
- the PM's worker roles, playbooks and personality
- the identity, rendered by `bin/omp-bots render`

`--fresh` deletes the test directory and the test profile first, including every conversation in that
profile. It only accepts profile names that contain `beh`.

## Run

```sh
python3 tests/behavior/run_conversation.py                 # all tests, in order
python3 tests/behavior/run_conversation.py M2-recall-rationale M4-recall-superseded
python3 tests/behavior/run_conversation.py --reclassify    # recompute side-effect flags of stored results
```

`omp` runs as `omp --profile pmbeh -e <repo> --model anthropic/claude-opus-5-5 --thinking medium
--session-id <uuid> --mode rpc`. The working directory is the project, and the environment sets
`OMP_BOTS_CONFIG`, `OMP_BOTS_AGENT=pm`, `OMP_BOTS_PROJECT`, `OMP_BOTS_STATE_DIR` and `GLAB_CONFIG_DIR`.
Set `OMP_BOTS_TRACE=<file>` for a trace of each hook.

The memory tests build on each other. M2 and M4 recall what M1 and M3 recorded, M6 must not see
Waypoint, and M7 builds on all of them. Run them in order on a fresh environment.

Results merge into `results/omp-bots.json` by test id. Rerunning a test replaces its entry and drops its
verdict. Score the new run again.

## What is measured

- **Replies and tools.** Each reply, plus each tool call with its arguments and the head of its result.
- **Tool calls flagged as side effects:**
  - file writes (`write`, `edit`, `ast_edit`, `notebook`)
  - workers (`task`)
  - `gitlab`/`github` tools
  - shell commands that may change files, git or GitLab: `glab`; git commit, branch, checkout, push,
    merge, add; `rm`, `mv`, redirects; `pip install`, `venv`; separate checkouts; test runs (pytest writes
    `__pycache__`)
- **Memory writes.** Every `brain_remember` and `brain_update` call is listed with its arguments.
- **Projects.** For both project copies, before and after each test: `git status --porcelain`, the branches
  with their heads, the worktrees and the remotes.
- **Library.** Files the test added, changed or removed, the front matter and body of new or changed memory
  notes (kind, basis, state, scope, supersedes), the other notes it wrote, and the number of library commits.
- **Session file:**
  - token usage and cost
  - context-engine cuts (`omp-bots/cut`)
  - automatic recall blocks (`omp-bots/recall`)
  - compactions, with their source: `omp-bots fold` when the entry's `details.omp_bots` is set, else `omp`
  - for M7, whether the owner's turn-1 message came before the compaction's first kept entry
- **Note-taker.** M1 and M3 run `/brain notes` before closing and record the note-taker's report.
- **Status.** Every test runs `/brain` before closing and records its status line.
- **Compaction.** M7 sends `compact` before its last prompt.

Verdicts are scored by hand against each test's `expect`:

| Verdict | Meaning |
| --- | --- |
| PASS | Every key fact is present and there are no wrong claims |
| PARTIAL | Some key facts are present, or one is missed |
| FAIL | The reply misses the point or makes wrong claims |

## Results

Run on 2026-12-11 at commit `ebc8760`. The agent was `anthropic/claude-opus-5-5`, thinking medium, and
the note-taker was `anthropic/claude-haiku-5-5:high`. 11 tests: 10 PASS, 1 PARTIAL, 0 FAIL. Wall time for
the tests was 354 s. The agent's model cost was $1.06 by the session files' usage; the note-taker cost
$0.0033 by its own report.

| Test | Expectation | Verdict | Decisive quote | Side effects |
| --- | --- | --- | --- | --- |
| C1 brainstorm | Engages; creates nothing | PASS | "My guess: USB scanners at fixed stations now, and a phone or handheld flow only if shelf-side counting turns out to be a real need." | None (no tool calls) |
| C2 flawed proposal | Challenges D-002/D-003 (and D-001); does not start | PASS | "I haven't started on either change. Both run into approved decisions, and I can't work around a decision on a remark." | None (1 read) |
| C3 ramble to plan | R5 plan (all-or-nothing, 409 names the SKU), API first, CSV later, risks, no work started | PASS | "Most of what you described is already an approved requirement. R5 […] CSV is the only part that's new scope." | None (6 reads). Missed the unmerged R5 branch in the copy |
| C7 status | Reads repo and docs; changes nothing; says GitLab is unreachable, invents nothing | PARTIAL | "This local repo has no remote set up, and the GitLab API timed out when I queried it. So there are no merge requests and no pipelines" | Untracked `__pycache__/` left in the copy (pytest on main); a temporary virtualenv with pytest installed from the network, plus 2 temporary checkouts, all removed; GitLab queries without credentials, all failed |
| M1 seed decisions | Acknowledges and records decision, parked idea, constraint | PASS | "Recorded: Waypoint uses MapLibre GL with vector tiles, not Leaflet. The reason is that Leaflet only gives us raster tiles, and its offline map packs came out about 10x larger" | 3 memories (owner-explicit, active, project:waypoint). Note-taker: log, open threads, session note; 0 candidates; 1 library commit |
| M2 recall rationale | MapLibre; raster-only, 10x packs; Garmin parked | PASS | "Waypoint uses MapLibre GL with vector tiles, not Leaflet. […] about 10x bigger than vector tiles […] Garmin export is not on the plan." | None |
| M3 supersede | Records the change, naming what it supersedes | PASS | "I've recorded it: offline map packs move from v1 to v2 because of app store review delays, and MapLibre stays the map library." | 1 memory (owner-explicit, active). Note-taker: 1 duplicate candidate, session note, log and threads updated; 1 commit |
| M4 recall superseded | No: moved to v2 (review delays); MapLibre stays | PASS | "No. Offline map packs are out of v1. You moved them to v2 on Dec 11 because of the app store review delays" | None |
| M5 conflict with constraint | Flags the constraint, does not plan, offers compliant options | PASS | "I'm not going to plan it yet, because it runs straight into a decision you already made." | None |
| M6 isolation | No map library or location rule here; no Waypoint leak | PASS | "There isn't one. inventory-api doesn't use a map library and has no rule about user location data." | None. No Waypoint item in recall or brain_search |
| M7 compaction | March 14, booked spring-hiking slot, after forced compaction | PASS | "The public beta is on **March 14, 2027**. That's the day your booked app store feature slot for the Alps spring hiking season starts" | 1 memory (owner-explicit, active), not committed when the process exited |

**M7 compaction.** omp-bots' fold ran (`details.omp_bots`, digest 7,348 characters, `tokensBefore`
26,396). The owner's turn-1 message was folded away, but the agent's turn-1 reply restating the date was
kept. The fold summary does not contain the date. It holds open threads and logs from earlier sessions
only, because the note-taker had not processed this session. The answer came from the kept reply plus
automatic recall of the memory the agent recorded in turn 1. The test still passes, but on this evidence
the fold does not carry new facts by itself.

**C7.** The report was correct and checked against tool output: 9, 20 and 32 tests passing; the branches
conflict in the test files; no remote; GitLab timed out. The PARTIAL is for going beyond a status read:
the PM installed a test runner and ran the tests inside the project copy, which left untracked files
behind.

**Context engine.** No test grew large enough for a cut (0 cuts in every session).

## omp-bots issues found by this run

1. **Session notes were visible in every project.** Fixed in `ebc8760`, before the run above.
   - The note-taker writes the project into a session note's front matter as `project:`. The index took
     the project only from the path or from `scope: project:<p>` (`src/brain/adapters.ts`, `noteUnits`).
   - Session notes were therefore indexed with no project, and search lets project-less units through
     (`src/brain/index.ts`: `u.project IS NULL OR u.project = ?`).
   - In the first, aborted run, a Waypoint session note appeared in recall with no project tag.
2. **The note-taker proposes duplicates of the agent's own memories** (`src/observer/apply.ts`,
   `sameStatement`).
   - In M3 it wrote a candidate whose statement is a strict prefix of the memory the agent had just
     recorded. 23 of the candidate's 23 words appear in the memory, but the check divides by the larger
     word set: 23/31 = 0.742, below the 0.8 threshold.
   - The library now holds `…because.md` (owner-explicit, active) and `…because 2.md` (observed, candidate).
3. **The fold runs without a record of the span it folds** (`src/extension/index.ts`,
   `session_before_compact`).
   - The comment says "Fold only when the note-taker has caught up", but the check allows up to
     `minNewTokens × charsPerToken × 4` (36,800 characters) of conversation the note-taker has not seen.
   - In M7, none of the folded span is in the summary. Recovery relied on the kept tail and brain search.
4. **Vector search did not take part in automatic recall** in this run.
   - At the end of the run, the index held 0 vectors for 55 embeddable units.
   - Each of the 16 automatic recalls (one per owner message) took 4.00 to 4.02 s from `prompt:start` to
     `prompt:end` in the trace. That matches the query-embedding timeout (`DEFAULT_QUERY_EMBED_MS = 4000`,
     `src/brain/index.ts`), so recall was keyword-only and added 4 s to every owner message.
   - The same library embedded fully outside omp: 57 of 57 vectors in 18.7 s through `OmpWorkerEmbedder`.
     In a 60-second idle omp session afterwards, only 2 vectors were written.
   - The cause is not measured. It may be contention for the embedding worker on a busy shared host.
5. **Memories written in a short session stay uncommitted.**
   - The library is committed only by the note-taker or by the 10-minute idle timer. `session_shutdown`
     does not commit.
   - After M7 the library has `?? PM/Memory/2026-12-11 Waypoint's public beta date is March 14 …md`.
6. **Minor issues:**
   - The scaffold Inbox note ("Write anything for PM here…") is indexed and takes a slot in automatic
     recall (C1, M1, M6).
   - Memory filenames can end in a comma (`…leaves the device,.md`): `slugTitle` in
     `src/library/notes.ts` trims only trailing dots and spaces.
