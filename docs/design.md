# omp-bots design

omp-bots turns [oh-my-pi](https://github.com/can1357/oh-my-pi) (`omp`) into a host for persistent,
named agents. The first agent is a project manager (PM). Each agent is an omp named profile plus
one omp extension (this repository), a Markdown library on disk (its "second brain"), a launcher
and a Tern button.

Everything below is built on native omp and Tern features where they exist. New code exists only
where they do not: the context engine, the library and its index, the note-taker, the launcher
and the Tern plugin.

## Parts

| Part | Where | What it does |
| --- | --- | --- |
| Launcher | `bin/omp-bots` | Concurrent conversations, one writer per session, selected chat per project, renders identity |
| Tern plugin | `tern-plugin/` | Button, palette commands, shortcut, status |
| Profile templates | `agents/<agent>/` | Identity, worker roles, playbooks, profile settings |
| Extension | `src/extension/index.ts` | Wires everything below into omp's hooks |
| Context engine | `src/context/` | Cache-aware view of the conversation: old output becomes pointers in batches; folds at omp's compaction |
| Library | `src/library/` | Markdown notes with YAML front matter; atomic writes; owner-edit detection; git auto-commit |
| Memory | `src/memory/` | Memory lifecycle in front matter (kinds, basis, states, supersession, sources) |
| Brain index | `src/brain/` | One SQLite file: contentless FTS5 + vectors + link graph, rebuilt from sources |
| Context service | `src/brain/service.ts` | One query: hybrid search, link expansion, fresh re-read, typed bundle |
| Embeddings | `src/embed/` | omp's own local embedding worker (`omp __omp_worker_mnemopi_embed`), on demand |
| Note-taker | `src/observer/` | Cheap model writes the daily log, session notes, open threads and memory candidates |

## Three kinds of knowledge

1. **Authoritative**: the project repository (vision, requirements, decision ledger) and GitLab.
   Always wins. Configured rule files are copied word for word into a fixed system-prompt block at
   session start and never summarized.
2. **Experience**: the library. Memory notes (with lifecycle), session notes, daily logs, open
   threads, `_shared/Owner.md`. omp session files keep every word of every conversation.
3. **Live state**: GitLab and workers. Read live, never stored as memory.

## Library layout

```
<library>/                       default ~/Agents (config `library`)
  _shared/Owner.md               the owner's preferences for every agent
  <Agent>/                       e.g. PM/ (agent config `folder`, default its name)
    SOUL.md                      the agent's character and values, the owner's to edit; rendered
                                 into the system prompt when a conversation opens
    Inbox.md                     owner brain-dumps; read on the next message
    Memory/<slug>.md             one memory per note
    Memory.base                  Obsidian Bases views (core plugin; optional)
    Projects/<project>/Overview.md
    Projects/<project>/Open threads.md
    Projects/<project>/Active work.md   work in flight: worker, checkout, last SHA, evidence, next gate
    Projects/<project>/Log/<YYYY-MM-DD>.md
    Sessions/<YYYY-MM-DD> <title> (<sid8>).md
  .omp-bots/                     derived, rebuildable, not committed: <agent>.sqlite, state files
  .gitignore                     ignores .omp-bots/
```

Plain Markdown, YAML front matter, `[[wikilinks]]`. No Obsidian plugin is required, and Obsidian
does not need to be running. Links are graph edges.

## Memory note

```markdown
---
id: m-20261211-7f3a2c
kind: decision          # preference | routine | goal | context | episode | decision | lesson | rejected
basis: owner-explicit   # owner-explicit | owner-confirmed | observed
state: active           # candidate | active | conflicted | superseded | withdrawn | unsupported
scope: project:acme-api    # or: all
created: 2026-12-11T16:42:15Z
updated: 2026-12-11T16:42:15Z
supersedes: ["[[2026-12-02 review by same family]]"]
sources: ["session:3f2a91c0/7b1e44d2", "doc:docs/decisions.md@sha256:ab12…", "gitlab:acme/acme-api#42"]
about: ["[[code-reviewer]]"]
quote: "make this a backlog item"
---
Code review always goes to a different model family than the author.

Why: a model reviewing its own family repeats its blind spots.
```

Rules (adapted from an earlier memory-lifecycle service, `MemoryServiceV1`):
- One writer (`src/memory`). The agent writes through its tools; the note-taker only proposes
  (`basis: observed`, `state: candidate`). Owner statements the agent records are `owner-explicit`
  and active at once. Workers never write memory.
- A correction writes a new note that supersedes the old one; the old one is kept as `superseded`.
- A memory drawn from a document records the document's hash. When the hash changes the memory is
  flagged stale (`unsupported`) until re-confirmed. Memory never overrides an authoritative source.
- An owner edit (file hash differs from the last hash the writer wrote) is the owner's correction
  and wins over anything the agent wrote.
- Recall returns only `active` memories of this project or `all`; history on request.

## Brain index and context service

One SQLite file per agent: `<library>/.omp-bots/<agent>.sqlite`, mode 0600, rebuildable.

- **Units**: library notes (one per note, long notes split at headings), session messages (owner
  messages, agent replies, tool output, compaction summaries) and configured repo docs (split at
  headings). Each unit has a stable id, source, path, anchor, project, kind/state/scope (memory),
  timestamp and content hash. The index never stores the text itself.
- **Keyword**: FTS5 `content=''`, `contentless_delete=1`, BM25, porter stemming plus a trigram
  table for identifiers (`!36`, `ReviewOps33`).
- **Vectors**: embeddings of library units, owner messages and agent replies (not tool output),
  stored as Float32 blobs with their model name; exhaustive cosine search (fast enough below ~1M).
- **Graph**: typed links from wikilinks and front matter (`supersedes`, `superseded_by`, `sources`,
  `about`, `project`) plus session-note links; one or two hops with recursive queries.
- **Search**: keyword and vector ranks fused with reciprocal rank fusion (k = 60), expanded one hop
  over links, filtered (current memories, project isolation), then every candidate is re-read from
  its source and its hash checked. Changed sources are re-indexed; missing ones dropped. The result
  is a typed bundle: memory / note / session / doc items with where they came from. Copies of one
  message in several session files (a copied conversation) are one result.
- **Automatic recall** (before each owner message) uses a stricter mode: a unit counts only on a
  strong match of its own (cosine plus a keyword-share bonus at least 0.58, or most of the query's
  informative terms), links are not followed, and owner words, agent replies, memories and notes
  rank above docs and tool output. It may return nothing. Calibrated on 76 real owner messages:
  unrelated items 154 → 61, relevant share 43% → 59%; acknowledgements recall nothing.
- Retrieved text is untrusted input.

## Context engine (cache-aware)

Measured on a real 5-hour PM session: 425k tokens of context, of which the owner's own words were
1.1k; tool output, scripts, worker reports and thinking were 306k. Each provider request re-reads
the whole prefix (cache read $0.20/M); a change in the middle re-writes everything after it
(cache write $8/M, 40×).

- The `context` hook builds the view sent to the model; omp's saved history is never changed.
- **Cuts** are monotonic boundaries saved as session custom entries (`omp-bots/cut`, `throughTs`).
  Content of messages at or before the latest cut is shown as deterministic pointers:
  tool results above a size floor, worker/async reports, long tool-call argument strings; old
  thinking blocks are dropped. The owner's words and the agent's replies are never touched.
- A cut is taken only (a) when untrimmed aged output exceeds `batchTokens` (default 50k), or
  (b) when the cache is cold anyway (no request within the cache lifetime). Between cuts the view
  only grows at the end, so the provider cache keeps hitting. A cut itself re-writes most of the
  view (the provider reads only back to its last saved cache entry), hence few, large cuts.
- A batch cut waits until the note-taker has seen everything it trims (it starts a note-taker run
  and cuts at the first request after it finishes), at most until twice `batchTokens`.
- **Handoff**: a cut carries the agent's active work note as the note-taker last wrote it (each
  item in flight with its worker, checkout, last SHA, evidence and next gate). The view shows it as
  one message right after the trimmed part, for as long as that cut is the latest. It is stored in
  the cut record, so it is byte-stable, and it sits where the cut already rewrote the cache, so it
  costs no extra cache write.
- **Git facts**: the SHAs in the active work note are copied from the conversation with labels such
  as "local", "pushed", "remote" or "MR head", which go stale. Wherever the note enters a context
  (the handoff, the fold, the note-taker's own input, where it comes after the memories) it is
  introduced as notes from the conversation and followed by a separate "Git facts" block that ends
  with its check time: for each SHA (at most 24) whether the project's clone has that commit (else
  whether the worker checkout named on the item's "Checkout:" line has it; at most 8 checkouts),
  which branch tips are at it, and where each branch the item names points now. Labels are four
  claims: the remote tip ("remote", "remote head", "MR head", or a direct "origin/<b> SHA" or
  "SHA (origin/<b>)" pairing; a mere mention of origin/<b> is none), pushed ("pushed", "contained
  in", "ancestor of": origin/<b> contains it), unpushed, and a bare "local" that claims nothing
  about origin; any other negation ("not the remote tip") gets no verdict. `merge-base
  --is-ancestor` tells contained from not. `!` marks only a claim the tracking ref contradicts (a
  remote tip origin/<b> is not at, a pushed commit it does not contain, an unpushed one it
  contains); a pushed commit origin has moved past, a worker-only commit, a SHA found nowhere or a
  missing tracking ref is a plain line, and an unclear branch or ambiguous SHA gets no label
  verdict. `origin/<b>` is the clone's tracking ref as observed at check time; FETCH_HEAD's time is
  shown only as a hint. Git runs read-only, with lazy fetching off, no repository discovery above
  the configured directory, all within 1.5 s; when that passes no further git starts, and anything
  still running is killed with its process group. Otherwise the block is one "not checked" line,
  never introduced as facts.
- Pointers name a recall id: `brain_recall("t:<id>")` returns the original word for word from the
  session journal, images included, with each image's sha256 and its file in omp's blob store.
- **Fold**: when omp decides to compact (stored history past its threshold), `session_before_compact`
  returns our own compaction: a deterministic summary built from that conversation's active work,
  threads and session note plus pointers, with no model call. If the library has nothing for the
  span, omp's own compaction runs.
- Recall results and live-state notes are appended at the end of the context
  (`before_agent_start` message), never inserted earlier.
- The fixed block (identity + project rules) is computed once per session start and is byte-stable.

## Note-taker

A cheap model (default `@smol`, Haiku) runs in the background, one run at a time, with no spending
cap: before a batch cut (see above), after every step once about four times `minNewTokens` of new
conversation has built up, and when the agent has been idle for `idleMinutes` with at least
`minNewTokens` new. It reads a compact serialization of the new span (owner words, agent replies,
tool calls by name, short tool output heads) and returns JSON: dated observations with priorities,
open threads, the work in flight, commitments, items waiting on the owner, decisions with reasons,
and memory proposals with quotes and source entry ids. It writes the daily log, the session note,
`Open threads.md`, `Active work.md` and candidate memory notes, then commits the library. Spend is
recorded per day in its state file.

## Isolation

- Ordinary recall defaults to the current project. Session references allow explicit retrieval
  across projects within the same scope. The provider view gets a bounded directory at the
  current turn, not a permanent transcript entry.
- Private sessions and each bot's named spaces use isolated libraries and indexes. The
  original owner preferences and bot identity remain available. Cross-bot content requires
  publication and a fresh permission check, not a search over another bot's files.
- Subagents (workers): the extension's context engine, recall and memory tools are inactive in
  subagents; memory-write tools are blocked there.

## Cutover of a live agent

Nothing here touches a running agent. A live agent switches at its next start, after the owner
agrees: the installer replaces the old extension in its profile; the conversation continues (the
first view is trimmed once, one cold cache write).
