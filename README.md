# omp-bots

Persistent named agents for [oh-my-pi](https://github.com/can1357/oh-my-pi) (`omp`). Each agent is
an omp profile with its own identity, concurrent conversations that survive restarts,
and a Markdown library on disk that holds what it remembers. The first agent is a project manager
(PM) that plans with you, delegates to omp workers and works in GitLab.

You open an agent from a button, palette command or shortcut in [Tern](https://tern.so), or from
any shell with `omp-bots`. Clicking again never starts a second copy and never interrupts it.

## Requirements

- `omp` 19.4.7 or later, logged in under your default profile
- Bash, `jq`, `flock`, `uuidgen`, `git`, `rsync`, `curl`. A standalone Bun installation is optional if your OMP binary includes Bun.
- systemd user services, for the loopback auth broker (optional: `--no-broker`)
- Tern, for the button (optional)
- `glab`, for GitLab work (optional)

## Install

```sh
git clone https://github.com/NormalTechGuy/omp-bots ~/Projects/omp-bots && cd ~/Projects/omp-bots
./install.sh --dry-run    # print what it would do; changes nothing
./install.sh
```

A fresh install starts with **zero bots**. In a terminal, Bot Manager opens automatically.
Choose **New bot → AI interview** to describe what you want, or **Manual setup** to fill
in the details yourself. No project is required. Review the draft and choose **Save bot**
to create the profile. The first bot you save becomes the default.

You can also close the manager without creating anything. Run `~/.local/bin/omp-bots bots`
to return, or use `/bots` in a new OMP session. If `~/.local/bin` is on your `PATH`,
`omp-bots` alone opens the manager while the list is empty and launches your default
bot once you have one.

Use `./install.sh --no-setup` to skip the menu. Updates, dry runs and non-interactive
installs never prompt. Without systemd user services, use `--no-broker` and sign in
with `omp --profile ID` after saving your bot. Tern is optional (`--no-tern`).

`install.sh` is safe to rerun. It:

- copies the application to `~/.local/share/omp-bots` and links `~/.local/bin/omp-bots`, and
  installs its runtime dependencies there (with Bun, or omp's own Bun when `bun` is not on PATH);
- creates an empty `~/.config/omp-bots/config.json` only if you have none. `config.example.json`
  is a reference for configuring a project manager by hand, not an installed bot;
- for every agent in the config (or only those named with `--agent <id>`, repeatable), creates the
  omp profile `~/.omp/profiles/<profile>`, installs its personality, worker roles and playbooks
  from `agents/<template>/`, links the omp-bots extension into the profile
  (`agent/extensions/omp-bots`), renders its identity with its SOUL (see below) and creates its
  library folder;
- writes the profile's settings from `agents/<template>/config.yml` only when the profile has none.
  For an existing profile it only adds settings the profile does not have yet and never changes
  one it has: the agent may have tuned them, and a settings change mid-conversation re-sends its
  whole prompt;
- starts the loopback auth broker (`omp-bots-auth-broker.service` on `127.0.0.1:18765`), so the
  agent's profile uses the logins of your default profile without copying them. If an
  `omp-pm-auth-broker.service` from an earlier install is already running, it is reused;
- links the Tern plugin when `tern` is on your PATH (skip with `--no-tern`);
- with `--reranker`, or when an agent in the config turns on `brain.rerank`, also installs the
  reranker's ONNX runtime (~300 MB) and, unless every such agent names its own `modelDir`,
  downloads its model (~195 MB, checked against pinned hashes; a file that does not match is set
  aside in `.rejected/`) to `~/.local/share/omp-bots/models/hs-rerank-1`;
- runs `omp-bots doctor` for each configured bot it sets up.

Files it replaces are backed up under `~/.local/state/omp-bots/backups/<timestamp>/`.

To add a shortcut: Tern palette → **Edit widgets…** → add **Bots** or a bot you've created. Tern
lets plugins offer widgets, but only you place them.

## Create and manage bots

Open **`/bots`** in OMP, run **`omp-bots bots`** in a shell, or choose **New Bot Manager
block** in Tern on the connected host. To see **Bot Manager** in the New Block chooser,
select **Settings → General → Tabs and splits → Ask every time**. On desktop, add **Bots** in **Edit widgets…** for
one-click access. Existing individual bot buttons remain available. The manager reads the
host when opened or refreshed, including on iOS; reload the window plugin to refresh individual
shortcuts after changing the catalog. On iOS install the window plugin as described below for
launching bots from the block.

- Choose **New bot** (`/bots new` or `omp-bots new`). **AI interview** sends your answers to
  the host's default OMP model without tools or a saved session. **Manual setup** needs no
  model. Review the draft and edit any section before saving. Give the bot a permanent ID
  such as `editor` and a display name. A project is optional: without one, it uses its own
  workspace under the state directory unless you choose a working directory.
- Open a bot's settings (`/bots edit editor` or `omp-bots edit editor`) to change its
  personality, model, tools, worker models, integrations, memory and workspace. Advanced
  object fields accept JSON. Browse models from the host (the bot's profile when editing)
  or enter a provider/model ID. For a trusted new bot that needs custom providers, turn on
  **Models → Link host models.yml** before saving. This shares the default profile's live
  provider file, including any credentials in it. Copies and templates never inherit this link.
  Empty overrides inherit the profile. Environment changes are
  merged; `null` removes a key. Existing values aren't shown. Treat the host and everyone
  who can access the manager pane as trusted; don't enter secrets in a shared pane.
- **Duplicate** makes an independent draft. **Save as template** makes a reusable definition
  available under **New bot**. Put reusable personality and instructions in the role field,
  not private SOUL. Neither path copies private SOUL, projects, environment, credentials,
  conversations or memory. A new profile can use the host's existing login broker by link;
  otherwise log in with `omp --profile ID`. The library's `_shared` notes are still shared.
- **Launch / resume** opens the current conversation. **Archive** hides the bot without
  interrupting it or erasing history. Use **Archived bots** to restore it. Changes take
  effect on next launch. Conflicting saves require reopening the draft. Replaced files
  are backed up under the state directory's `backups/` folder.

Tool presets apply to model tool calls through the bot extension, **not** an OS sandbox.
Conversation removes tools; read-only allows read, grep, glob and brain search/recall;
assisted asks before each call and refuses without an interactive UI; autonomous leaves
OMP's native tools available; custom allows only the listed tool names. Shell, evaluation,
MCP and delegation can each provide broad access. These controls don't disable background
indexing or note-taking. Configure those separately.

## Sessions and shared spaces

Open **Sessions** on a bot in Tern, `/bots sessions ID` in OMP or `omp-bots bots sessions ID`
in a shell. Start another conversation even if the first is busy. Pick the project (if any),
a scope and a title. Open a chat to resume it, rename it or archive it without stopping it.
Archiving a chat hides it from the directory, not from its owner's history. Archiving a bot
is a separate action. Parallel sessions can still edit the same working files.

- **Unassigned** chats see the same bot's other unassigned conversations across projects.
- **Private** keeps the session's title, notes and transcript out of other chats' context.
- A **named space** limits the session to the same bot's chats in that space and permitted
  publications from other members. Start a new session to change scope. Forks keep their
  scope. The bot's baseline identity and owner preferences still apply.

Other conversations appear as a short directory, not a transcript dump. It includes recent
activity, source references and the note-taker's supported findings, marking missing or
outdated notes. The bot can use `brain_search` with `sessionId`, `project`, or `space` and
`brain_recall` for evidence. With the note-taker off, titles and activity still work.
Archived conversations are not private; use **Private** from the start for sensitive work.

Choose **Shared spaces** or `/bots spaces` to create a space. Add members and set **Read**
and **Contribute** independently. Both start off. You can share public topics and activity
(Awareness), add findings and summaries (Knowledge), or also share original messages you
explicitly select (Deep recall). The lowest of reader, contributor and item levels applies.
No space membership is inherited when copying a bot. Existing chats are not published.

**Curated** uses the note-taker's structured extracts. **Automatic** posts public activity
and owner-marked findings, not a transcript feed. **Approval** holds each item for review.
Override the space default per bot. Inspect sources, approve, reject or retract from the
space's publication list. Filters can miss sensitive prose; choose Approval for sensitive
spaces. Revocation stops future retrieval, not what a recipient already saw.

These controls govern managed context, not arbitrary shell or file access. The existing
`_shared` folder is still an all-bot channel; disabling spaces doesn't unshare it. Private
and space-specific notes are stored separately under the bot's state directory, not committed
to the ordinary Markdown library. Finish older launcher processes before using scoped chats;
their extensions cannot enforce the new boundaries.

### Contacting running colleagues

Choose **Colleagues** on a bot in Tern, `/bots colleagues ID` in OMP or
`omp-bots bots colleagues ID` in a shell. By default, sessions in the same named space
discover one another across projects, even with knowledge sharing off. Add a checkout
(to include other bots working there, regardless of local project name) or an individual
bot (all its projects). Exceptions apply only to the bot you're configuring, including
its unassigned chats. Removing one exception doesn't remove other matches.

The prompt lists a native `agent://PID` address per eligible session, with bot, project
and session ID, not its title or notes. Use `brain_search` with `sources: ["directory"]`
and an empty query to refresh or page through the list. Private and archived chats,
archived bots, stopped processes and unmanaged instances aren't advertised.
Discovery doesn't grant memory access or restrict OMP's own peer tools.

OMP addresses a process, not a saved chat. Check the PID and session ID against
`agent://peers?all&json` before using native `write`. The extension rechecks listed
addresses at write time, but a switch during delivery can still change the recipient.
Native messaging needs a connected OMP mesh and the appropriate tools enabled.
A restarted process can appear in the directory before it joins the mesh.
Check the receipt; there's no offline queue. Peer requests aren't owner approval.

## Configure

`~/.config/omp-bots/config.json` is yours; the installer never overwrites it.

| Key | Meaning |
| --- | --- |
| `version` | Always `1` |
| `library` | Root of the Markdown library (default `~/Agents`) |
| `defaultAgent` | Agent `omp-bots` opens when you do not name one |
| `agents.<id>` | One persistent agent; the id is lowercase letters, digits and `-` |
| `agents.<id>.name` | What the agent calls itself and what Tern shows |
| `agents.<id>.profile` | omp profile name (default: the id) |
| `agents.<id>.folder` | Its folder in the library (default: its name) |
| `agents.<id>.template` | Template under `agents/` in this repository (default: the id) |
| `agents.<id>.model`, `.thinking` | Model and reasoning level for the agent itself (`omp models` lists models) |
| `agents.<id>.defaultProject` | Project opened until you switch |
| `agents.<id>.projects.<p>.path` | The project's repository; the agent works there |
| `agents.<id>.projects.<p>.gitlab` | GitLab project path, for the agent's information |
| `agents.<id>.projects.<p>.rules` | Repository files the agent reads word for word at the start of each session (for example `docs/decisions.md`) |
| `agents.<id>.projects.<p>.docs` | Globs of repository documents to make searchable |
| `agents.<id>.env` | Environment for the agent and its workers, for example `GLAB_CONFIG_DIR` for its own GitLab login |
| `agents.<id>.tern.label`, `.keys` | What Tern shows for the agent (button, palette, messages; default its name) and its default shortcut (Tern's keybinding settings override it) |
| `agents.<id>.context`, `.observer`, `.brain` | Tuning for the context engine, note-taker and search; defaults in `src/core/types.ts` |

Other omp settings, such as the worker models, live in the profile:
`omp --profile pm config set …` or `~/.omp/profiles/pm/agent/config.yml`. After you change `name`
or `folder`, the next launch re-renders the identity (`omp-bots render` does it at once). Another
agent is another entry under `agents`, with its template under `agents/<template>/`.

### Search options

Two search options are off until you turn them on under the agent's `brain` (only the value
`true`, or for `rerank` an object of settings, turns one on; omp-bots refuses other values such as
`"true"` and says which):

```json
"agents": { "pm": { "brain": { "temporal": true, "rerank": true } } }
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
`OMP_BOTS_TRACE` (see Development) to see each reranked search (`rerank` lines: pairs scored, time,
cold start, fallback).

## The agent's SOUL

Each agent's character, values and way of working with you are in `~/Agents/<folder>/SOUL.md`.
The first launch copies it from the template (`agents/<template>/SOUL.md`); from then on it is
yours, and nothing overwrites it. When a conversation opens, the launcher renders it into the
agent's system prompt (comments and front matter are left out), so an edit applies from the next
conversation; `omp-bots render` applies it at once. How the agent uses its memory, projects and
workers is part of omp-bots (`agents/<template>/APPEND_SYSTEM.md.tpl`), so the SOUL need not
repeat it. Facts the agent should always know about your setup, such as your forge's address and
the agent's user there, can go in a section of their own.

GitLab: give the agent its own GitLab user with only the project memberships it needs, log `glab`
in as that user into a directory of its own (`GLAB_CONFIG_DIR=~/.config/omp-bots/glab-cli glab auth
login`), and set the same `GLAB_CONFIG_DIR` under the agent's `env`. `omp-bots doctor` checks it.

## Use

- **Open**: click the button, run the palette command **Open PM**, or press **Ctrl+Alt+P**. It
  focuses the agent if its pane is open, brings it back if it is parked, and otherwise reopens its
  saved conversation (or starts the first one).
- **New conversation**: palette **PM: new conversation**, or the button's card. Nothing is
  interrupted if the agent is busy. The previous conversation is kept: `omp-bots sessions` lists
  it and `/resume` reopens it.
- **Switch project**: palette **PM: switch project…**. Each project remembers the most
  recently selected non-archived conversation.
- Hover the button for status (● working, ? waiting for you, ○ not running) and actions.
- **On the phone** (or another machine attached to the host): run `omp-bots tern-plugin DIR` on the
  host. It writes a copy of the plugin to `DIR/omp-bots` with your agents' labels, shortcuts and
  project names (no paths) in `agents.luau`, since Tern there cannot read the host's config. Copy
  that folder into Tern's plugins folder there (iPhone: Files › On My iPhone › Tern › Plugins)
  and reload plugins. The plugin then opens the agent on the host.

From any shell:

| Command | What it does |
| --- | --- |
| `omp-bots [run] [--agent A] [--project P]` | Open the agent's conversation for the project in this terminal |
| `omp-bots run --new` | Start a separate unassigned conversation |
| `omp-bots run --agent A --session ID` | Open a specific conversation by its stable ID |
| `omp-bots run --restore FILE` / `--resume FILE` | Open a specific omp session file |
| `omp-bots run -- ARGS…` | Pass further arguments to omp |
| `omp-bots status [--json]` | Running or not, and the current session id |
| `omp-bots sessions [--json]` | This project's conversations, current one marked |
| `omp-bots projects [--json]` | Configured projects, current one marked |
| `omp-bots use PROJECT` | Make PROJECT the one that opens by default |
| `omp-bots render` | Rewrite the identity from the template now |
| `omp-bots doctor` | Check the installation |
| `omp-bots tern-plugin DIR` | Write a copy of the Tern plugin for the phone or another machine to `DIR/omp-bots` |

Only one writer can open a given session. A second launch of that session exits with status 3.

## The library and Obsidian

Each agent keeps its memory as plain Markdown with YAML front matter under the library, by
default `~/Agents/<agent folder>/`: one note per memory, daily logs, session notes, open threads
and the work in flight (`Active work.md`) per project, its SOUL, and `~/Agents/_shared/Owner.md`
for preferences that apply to every agent. The
library is a git repository the agent commits to; derived files (the search index) live in
`~/Agents/.omp-bots/` and are not committed.

The library is your view of the agent's memory. Edit any note and your edit wins over what the
agent wrote. Memories the note-taker proposes wait as candidates until you confirm them.

Obsidian is optional: open the library folder as a vault to browse it, follow `[[links]]` and see
the graph. No Obsidian plugin is needed, and Obsidian does not need to be running.

## Remove

```sh
./uninstall.sh            # remove the launcher, Tern plugin, extension links, broker unit and app copy
./uninstall.sh --purge    # also delete ~/.config/omp-bots and ~/.local/state/omp-bots
```

Neither removes the library or the omp profiles (settings and conversations); delete those
yourself if you want them gone. If you set up a GitLab user for an agent, revoke its token in
GitLab.

## How it works

```
Tern button / palette / omp-bots CLI
  └─ omp-bots run --agent A --project P        selected conversation, one writer per session
       └─ omp --profile A --session-id …       identity, worker roles, playbooks from agents/<template>/
            └─ omp-bots extension
                 ├─ context engine            old tool output → pointers at monotonic cuts (prompt-cache friendly)
                 ├─ brain                     one search over memories, notes, past conversations, project docs
                 ├─ memory                    brain_remember / brain_update → Markdown notes with a lifecycle
                 ├─ fixed block               owner preferences + project rule files, frozen per conversation
                 ├─ fold                      omp's compaction summary replaced by the library notes
                 └─ note-taker                daily log, open threads, active work, session notes, candidates (cheap model)
```

| Capability | Native in omp / Tern | Configured | New code here |
| --- | --- | --- | --- |
| Named profile, fixed session id, restore, session lease | omp | profile per agent | session selection and ownership |
| Identity and personality | `PERSONALITY.md`, `APPEND_SYSTEM.md` | `agents/<template>/`, the agent's `SOUL.md` | template render |
| Credentials | omp auth broker | loopback unit, token symlink | |
| Workers, isolation, async results | omp `task`, isolation, async jobs | worker roles, `pm-workers` skill | memory-write gate for workers |
| GitLab | `glab`, omp `gitlab` tool | agent's own GitLab user, `pm-gitlab` skill | |
| Conversation trimming | `context` hook | thresholds in config | `src/context` |
| Compaction | `session_before_compact` hook | | `src/context/fold.ts` |
| Long-term memory and search | | | `src/memory`, `src/library`, `src/brain` |
| Local embeddings | omp's embedding worker | model name | `src/embed` (client) |
| Note-taker | model registry, `completeSimple` | model, thresholds | `src/observer` |
| Button, palette, shortcut, status | Tern plugin SDK | label, keys | `tern-plugin/window.luau` |

Design and reasons: [docs/design.md](docs/design.md), [docs/decisions.md](docs/decisions.md).
Measurements: [docs/evidence.md](docs/evidence.md).

## Development

```sh
bun install          # type definitions, chrono-node, and the reranker's optional ONNX runtime
bun run check        # TypeScript
bun test tests/unit  # unit tests (no network, no omp)
bun scripts/replay-session.ts <session.jsonl>   # prompt-cache cost of a real session: omp as is vs the context engine
```

Live tests against a real model run on a separate profile: `tests/live/smoke.py`,
`tests/memory-eval/`, `tests/behavior/`. Set `OMP_BOTS_TRACE=/path/to/trace.log` for a per-hook trace.

## License

MIT; see [LICENSE](LICENSE). Runtime dependencies keep their own licences: chrono-node (MIT);
for the optional reranker, onnxruntime-node (MIT), @anush008/tokenizers (MIT) and the hs-rerank-1
model by Hindsight AI (MIT, downloaded at install time from
[Hugging Face](https://huggingface.co/hindsight-ai/hs-rerank-1), never part of this repository).
