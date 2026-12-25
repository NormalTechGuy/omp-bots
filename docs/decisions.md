# Decisions

Short records of the choices that shaped omp-bots, with the evidence behind them. Newest last.

## D1. One omp profile and one extension per agent; no separate harness

omp already has named profiles, deterministic session ids (`--session-id`), session restore, a
session lease, subagents, async jobs, an auth broker and an extension API with hooks for every
request (`context`), every prompt (`before_agent_start`) and compaction (`session_before_compact`).
An agent is therefore a profile plus this extension. The launcher (`bin/omp-bots`) only adds what
omp lacks: a selected conversation per (agent, project) reopened by a button, and ownership
per conversation so different sessions can run in parallel.

## D2. The context window is a cache-aware view, not the memory

Measured on a real five-hour PM session: 425k tokens in context, of which the owner's own words
were 1.1k; tool output, the agent's scripts, worker reports and thinking were about 306k. Prompt
caching makes an unchanged prefix cheap to re-read ($0.20/M) and a change in the middle expensive
($8/M for everything after it). So the view sent to the model is rebuilt from omp's saved history
on every request (`context` hook) and only changes at **cuts**:

- old tool output, worker reports, long tool-call arguments and (in finished turns) thinking become
  deterministic pointers that `brain_recall` resolves word for word from the session journal;
- the owner's words and the agent's replies are never trimmed;
- a cut is taken when about 50k tokens of untrimmed old output have built up, or when the cache is
  cold anyway (no request within its lifetime); between cuts the view only grows at the end;
- inside the turn in progress only tool results and reports are trimmed, because the provider
  requires the ongoing assistant turn (thinking, tool calls) unchanged.

Proven against the real provider before building: the trimmed requests are accepted. Measured
afterwards on live sessions: after a cut the provider reads only up to the last saved cache entry
within its 20-block lookback (omp places entries at the system prompt, the newest messages and one
more point), so in practice a cut re-writes most of the view. Fewer, larger cuts are cheaper: the
replay simulator (`scripts/replay-session.ts`), which reproduces live usage to within 0.1% on
sessions with and without cuts, puts the real five-hour PM session at $51.91 of prompt cost as omp
runs it and $30.88 with the engine at the defaults (keep 24k tail, cut every 50k), −40%; largest
context 659k → 288k tokens.

Rejected: omp's experimental notes-backed context windows (depends on the model keeping a 16 KB
notebook; nothing recoverable by pointer), and per-request sliding masks (break the cache on every
request; observed in the first proof).

## D3. Memory is a Markdown library with a lifecycle in front matter

Mnemopi, the native backend the first PM used, captured none of the main decisions of a five-hour
session (7 stored memories, 23 extracted facts; model-extracted graph tables empty), and its
SQLite store is not something the owner can read or correct. The library keeps one note per memory
with kind, basis, state, scope, supersession and sources in front matter, adapted from an earlier
memory-lifecycle service (`MemoryServiceV1`): one writer, corrections supersede instead of
overwrite, memories drawn from documents go stale when the document changes, the owner's edits win,
and inferred memories wait as candidates. Plain Markdown means Obsidian (or any editor) can browse
and edit it, without anything depending on Obsidian.

## D4. One search over everything, from one rebuildable SQLite file

The agent has one query (`brain_search`) over memories, library notes, past conversations and
project docs, returning typed results with their source, each re-read and hash-checked before use
(the context-service pattern). The index is one SQLite file next to the library: contentless FTS5
(BM25) plus a trigram table for identifiers, vectors, and the link graph from wikilinks and front
matter. It never stores the text itself and can be deleted and rebuilt at any time.

SQLite over LanceDB/Raphtory/Neo4j: built into Bun (no native add-on, no service), one transaction
updates keywords, vectors and links together, and the scale is thousands of notes and ~100k
messages, where exhaustive vector search takes ~30 ms. The graph lives in the notes' links, which
the owner sees in Obsidian's graph view; a graph database would be a second copy of them. Graphiti
was rejected for the same reasons an earlier evaluation of it did: deletion leaves facts behind,
no confirmed/tentative lifecycle, model extraction on every write, and a service to run.

## D5. Embeddings through omp's own local worker

Extensions cannot import omp's embedding package, but omp ships its embedding worker as a hidden
subcommand (`omp __omp_worker_mnemopi_embed`, JSON lines). omp-bots spawns it on demand and stops
it when idle: no new dependency, no network, the same model files omp already caches. Default model
`fast-bge-base-en-v1.5` (768 dims), which was already on disk; `bge-small` would not download on
this network. When the worker is unavailable, search runs on keywords and links alone. The command
is internal to omp and may change; the fallback keeps search working if it does.

## D6. A note-taker writes the library; the agent decides what to remember

A cheap model (Haiku) reads the new part of the conversation in the background and writes the
daily log, open threads, the work in flight, a note per session and candidate memories. It runs
when the agent is idle, while it is busy once enough new conversation has built up, and before
every batch cut, so the handoff at a cut describes what was trimmed. No spending cap (the owner's
call, 2026-12-12; a run costs about $0.001–0.003 on Haiku). It never activates memories. The agent
records what the owner says with `brain_remember` (active at once). The fold that replaces omp's
compaction summary is built from these notes without a model call.

Measured first: on the live PM, a note-taker that ran only after ten idle minutes never ran in
six hours of busy work (1,112 requests, 35 cuts), so nothing in the library said what was in
flight when output was trimmed.

## D7. Never disturb a running agent

Installs add settings a profile lacks but never change ones it has (an agent may tune its own, and
a tool or settings change mid-conversation re-sends the whole prompt). The fixed system-prompt
block (owner additions, project rule files) is frozen per conversation. A live agent switches to a
new version only at its next start.

## D8. External applications use omp's RPC mode; omp-bots adds no server or protocol

An application starts `omp-bots run --agent ID --session SID -- --mode rpc` and speaks omp's own
RPC protocol, with omp's TypeScript, Python, Go or Rust client. Checked live on omp 19.8.9
(`tests/live/external-app.ts`): streaming, images both ways, host tools, cancellation, recovery
after SIGKILL, parallel users and messages between two headless bots all worked without a change
to omp-bots. An HTTP service, a tool bridge or a message broker would repeat what is there.

The one addition is `systemPrompt: "replace"`. omp's `SYSTEM.md` and `--system-prompt` swap only the
first prompt block: a footer with coding rules still follows, and a discovered `SYSTEM.md` also
becomes the prompt of the bot's workers. Only the SDK can replace everything, and using it would
mean hosting the agent loop here. So the launcher passes the identity with `--system-prompt` and the
extension drops omp's other blocks through `before_agent_start`, whose result omp treats as the
complete prompt. omp does not run that hook for a turn started by a peer message, so a fresh
process woken that way sends the footer until its first prompt.
