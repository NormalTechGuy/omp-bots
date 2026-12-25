# Configuration and command reference

Use [Bot Manager](bot-manager.md) for routine changes. It saves `~/.config/omp-bots/config.json` and creates the profile and library directory. If you edit JSON by hand, back it up first, use unique profile and folder names and rerun `./install.sh` with your usual options to provision new bots. Changes apply at next launch.

## Example catalog

This is a **complete file for a fresh installation**, not a patch to paste over existing bots. For a GitLab project manager instead, see [config.example.json](../config.example.json). Replace its example paths and model before use.

```json
{
  "version": 1,
  "defaultAgent": "aster",
  "agents": {
    "aster": {
      "name": "Aster",
      "folder": "aster",
      "template": "general",
      "instructions": "Turn rough notes into a short plan. Flag missing dates. Never invent a deadline.",
      "preset": "conversation",
      "projects": {}
    }
  }
}
```

## Catalog keys

| Key | Meaning |
| --- | --- |
| `version` | Always `1` |
| `library` | Root of the Markdown library (default `~/Agents`) |
| `defaultAgent` | Agent `omp-bots` opens when you do not name one |
| `agents.<id>` | One persistent agent; the id is lowercase letters, digits and `-` |
| `agents.<id>.name` | What the agent calls itself and what Tern shows |
| `agents.<id>.profile` | omp profile name (default: the id) |
| `agents.<id>.folder` | Its folder in the library (manager: the ID; if omitted: its name) |
| `agents.<id>.template` | Template under `agents/` in this repository (manager: `general`; if omitted: the ID) |
| `agents.<id>.model`, `.thinking` | Model and reasoning level for the agent itself (`omp models` lists models) |
| `agents.<id>.defaultProject` | Project opened until you switch |
| `agents.<id>.projects.<p>.path` | The project's repository; the agent works there |
| `agents.<id>.projects.<p>.gitlab` | GitLab project path, for the agent's information |
| `agents.<id>.projects.<p>.rules` | Repository files the agent reads word for word at the start of each session (for example `docs/decisions.md`) |
| `agents.<id>.projects.<p>.docs` | Globs of repository documents to make searchable |
| `agents.<id>.env` | Environment for the agent and its workers, for example `GLAB_CONFIG_DIR` for its own GitLab login |
| `agents.<id>.tern.label`, `.keys` | What Tern shows for the agent (button, palette, messages; default its name) and its default shortcut (Tern's keybinding settings override it) |
| `agents.<id>.context`, `.observer`, `.brain` | Tuning for the context engine, note-taker and search; defaults in [types.ts](../src/core/types.ts) |
| `templates` | Named, reusable manager definitions, keyed by template ID; not the installed `template` directory |
| `agents.<id>.instructions` | Reusable role text, separate from private SOUL |
| `agents.<id>.systemPrompt` | `append` (default) adds the identity to OMP's coding-agent prompt. `replace` sends the identity [instead of it](personality.md#replace-omps-prompt) |
| `agents.<id>.archived` | Hide from active bots without deleting data |
| `agents.<id>.cwd` | Working directory when no project is selected; otherwise a dedicated state workspace is used if omitted |
| `agents.<id>.preset`, `.tools` | Access policy and custom tool name array |
| `agents.<id>.settings` | OMP overrides below, separate from profile settings |

Manager IDs start with a lowercase letter, then lowercase letters, numbers or hyphens, up to 64 characters. Some system names are reserved. Project IDs start with a letter or digit and may also contain `.`, `_` or `-`. Use an absolute host path or `~/…` for working directories. Changing `folder` doesn't move the old library.

## Permissions and integrations

Tool presets apply to model tool calls through the bot extension, **not** an OS sandbox.
Conversation removes tools; read-only allows read, grep, glob and brain search/recall;
assisted asks before each call and refuses without an interactive UI; autonomous leaves
OMP's native tools available; custom allows only the listed tool names. Shell, evaluation,
MCP and delegation can each provide broad access. These controls don't disable background
indexing or note-taking. Configure those separately.

Preset values: `conversation`, `read-only`, `assisted`, `autonomous`, `custom`. For custom, set a nonempty `tools` array, for example `["read","glob"]`. Use an explicit policy in hand-written files; don't assume omission means read-only.

| Under `settings` | Value |
| --- | --- |
| `modelRoles` | Worker role to provider/model string, e.g. a `task` override |
| `task.maxConcurrency` | Positive integer, maximum parallel workers |
| `task.isolation.enabled` | Boolean, isolate delegated work |
| `skills.enabled`, `skills.includeSkills` | Boolean and list of skill names |
| `mcp.enableProjectConfig`, `mcp.allowedServers` | Boolean and list of allowed servers. Blank inherits discovery; it doesn't mean deny all. |

Omit overrides to inherit the profile. For Aster, the profile file is normally `~/.omp/profiles/aster/agent/config.yml`. Use `omp models` to look up IDs. Reasoning options include `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `persistent` and `auto`; support depends on the model.

In **Environment changes**, use single-line string values. `{"EDITOR":"nano"}` merges an entry; `{"EDITOR":null}` removes it. Existing values are hidden in the form, not encrypted on disk. Don't place secrets in shared drafts.

GitLab: give the agent its own GitLab user with only the project memberships it needs, log `glab`
in as that user into a directory of its own (`GLAB_CONFIG_DIR=~/.config/omp-bots/glab-cli glab auth
login`), and set the same `GLAB_CONFIG_DIR` under the agent's `env`. `omp-bots doctor` checks it.

## Memory and context

Tern shows individual controls with defaults. In OMP and the shell each field below accepts a JSON **object of overrides**, not the entire catalog. Use booleans, not strings such as `"false"`. See [memory](memory.md) for the effect of each subsystem.

| Object | Defaults and units |
| --- | --- |
| `brain` | `embedModel: "fast-bge-base-en-v1.5"` (use `false` for keyword and graph only), `recallBytes: 2400` per message, `rulesBytes: 24000` for fixed rules, `temporal: false`, `rerank: false` |
| `observer` | `enabled: true`, `model: "@smol"`, `idleMinutes: 10`, `minNewTokens: 4000`, `autoCommit: true` for ordinary notes |
| `context` | `enabled: true`, `fold: true` (library-based compaction); protect `keepTurns: 2` and a recent tail of `keepTailTokens: 24000` |
| `context` trimming | `batchTokens: 50000` triggers a cut, `cacheTtlMinutes: 60`, `minMaskChars: 400` for tool output, `argMaxChars: 600` for argument strings, `charsPerToken: 2.3` for estimates |

`brain.rerank` accepts `true` for defaults or an object. [Install the model](installation.md) before use. All numerical options below except idle time are whole numbers.

| Setting | Default | Range or meaning |
| --- | --- | --- |
| `candidates` | 20 | 1–100 search results |
| `timeoutMs` | 2000 | 100–60000 ms when warm |
| `coldTimeoutMs` | 6000 | 100–120000 ms including startup |
| `idleMinutes` | 10 | 0.1–1440 minutes before exit |
| `threads` | 4 | 1–64 CPU threads |
| `maxTokens` | 512 | 16–8192 tokens per query/document pair |
| `modelDir` | Installed `models/hs-rerank-1` | Custom directory containing `onnx/model.onnx`, `tokenizer.json` and `config.json`; you must verify your own files |

## Shell commands

Replace `A`, `P` and `ID` with bot, project and session IDs as applicable. With no active bots (including when all are archived), bare `omp-bots` opens the manager in an interactive terminal. Non-interactive commands fail instead of prompting. `--agent A` selects a specific bot for status, sessions, projects, use, render and doctor.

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
| `omp-bots doctor` | Summarize installation checks. Exit 0 if healthy, 1 if any check fails. |
| `omp-bots tern-plugin DIR` | Write a copy of the Tern plugin for the phone or another machine to `DIR/omp-bots` |
| `omp-bots bots` | Open Bot Manager |
| `omp-bots new` / `omp-bots edit A` | Create or edit a bot |
| `omp-bots bots duplicate A` / `omp-bots bots template A` | Duplicate a bot or save a reusable template |
| `omp-bots bots fromTemplate NAME` | Start from a saved template ID |
| `omp-bots bots sessions A` / `omp-bots bots spaces` / `omp-bots bots colleagues A` | Manage chats, sharing and discovery |

For manager subcommands in OMP, replace `omp-bots bots` with `/bots`. `omp-bots sessions` prints a list; `omp-bots bots sessions A` opens the interactive menu.

[All guides](../README.md#guides)
