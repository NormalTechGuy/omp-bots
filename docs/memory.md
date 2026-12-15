# Memory, search and Obsidian

Reopening a session restores its conversation. Recall is different: it brings relevant material from permitted sources into a conversation without loading every past message.

## Find and correct a note

For ordinary unassigned conversations, each agent keeps its memory as plain Markdown with YAML front matter under the library, by
default `~/Agents/<agent folder>/`: one note per memory, daily logs, session notes, open threads
and the work in flight (`Active work.md`) per project, its SOUL, and `~/Agents/_shared/Owner.md`
for preferences that apply to every agent. The
library is a git repository the agent commits to; derived files (the search index) live in
`~/Agents/.omp-bots/` and are not committed.

The library is your view of the agent's memory. Edit any note and your edit wins over what the
agent wrote. Memories the note-taker proposes wait as candidates until you confirm them.

Obsidian is optional: open the library folder as a vault to browse it, follow `[[links]]` and see
the graph. No Obsidian plugin is needed, and Obsidian does not need to be running.

For example, add “Use ISO dates in plans” to `~/Agents/_shared/Owner.md` only if it applies to **every** bot. Start a new conversation and ask for tomorrow's date in your preferred format. For a single bot use [SOUL](personality.md). For a single project put the rule in a project file and list it in `rules`.

Private and named-space notes live under the state directory, outside this vault. Keep the [backup set](installation.md#back-up-and-remove) together. A Git commit is not a remote backup, and editing a note doesn't erase earlier copies.

## What the model sees

- **Fixed context:** owner preferences and project rules are loaded for the conversation. Keep rules short; list background reading under `docs` instead.
- **Automatic recall:** a small selection of relevant hits can accompany each message. A weak match may return nothing. For a source check, give a bot with search tools this request: “Search project notes for the print deadline and quote the original source. If there isn't one, say so.” `brain_search` finds candidates; `brain_recall` reads the evidence.
- **Note-taker:** after enough new activity and idle time, a separate model can record work and propose memories. This can cost model calls. Under **Memory and context → Note-taker**, turn off **Take notes** in Tern or enter `{"enabled":false}` in OMP or the shell. This doesn't disable session storage or search.
- **Long conversations:** the context engine can shorten older tool output in the model's view and use notes for compaction. Don't rely on the visible context as an exact archive.

See [configuration defaults](configuration.md#memory-and-context) and [scope boundaries](sessions.md).

## Search options

In Tern, open **Memory and context → Search and recall** and switch on **Date-aware search** or **Local reranking**. In OMP or the shell, enter only the overrides. For example, to enable both:

```json
{"temporal": true, "rerank": true}
```

- **`temporal`**: time-aware search. When a search, or the owner's message that automatic recall
  answers, names a period ("last week", "yesterday", "last Friday", "in March", "since May 20",
  "between May 1 and May 5"), what was said or written in that period is found even when its
  wording differs, and results closer to the period rank higher. Periods are your local calendar
  days (daylight saving included); a note dated only by day counts for that day. "Now",
  "currently", a clock time ("at 10:30"), a duration ("after 3 seconds"), "3/5 tests", a weekday
  ahead ("next Monday") or a question such as "how many days ago…" name no period. It needs no
  model; its cost grows with the query and with how much of the index is dated inside the period
  (it reads those units and compares them with the query).
- **`rerank`**: a local reranker model ([hs-rerank-1](https://huggingface.co/hindsight-ai/hs-rerank-1))
  reads the search query together with each of the top 20 results of `brain_search` and puts the most
  relevant first. It only changes the agent's own searches, never the recall added to your
  messages. It runs in a separate process that starts on the first search (about 2 seconds) and
  stops after 10 minutes without one, so it uses no memory between conversations (about 0.7 GB
  while it runs). Scoring gets at most 2 seconds (6 seconds when the process has to start; reading
  the result texts comes on top); a process that misses that limit is stopped and the reranker
  rests for 10 minutes. Whenever it is late, missing, unverified or fails, results come in their
  usual order. It needs `./install.sh --reranker` (or rerun `./install.sh` after turning it on),
  which downloads the model and uses it only once every file matched its pinned hash. Fine tuning:
  `"rerank": {"candidates": 20, "timeoutMs": 2000, "coldTimeoutMs": 6000, "idleMinutes": 10,
  "threads": 4, "maxTokens": 512, "modelDir": "~/…"}`; a `modelDir` of your own is used as it is.

Both take effect at the agent's next start; `omp-bots doctor` says whether each one can run. Set
`OMP_BOTS_TRACE` (see [troubleshooting](troubleshooting.md)) to see each reranked search (`rerank` lines: pairs scored, time,
cold start, fallback).

[All guides](../README.md#guides)
