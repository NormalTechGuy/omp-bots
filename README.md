# omp-bots

Give [oh-my-pi](https://github.com/can1357/oh-my-pi) (OMP) a set of named bots you can come back to. Each has its own profile, instructions, saved conversations and searchable Markdown notes. Use a shell, open `/bots` in OMP, or add the optional [Tern](https://tern.so) Bot Manager.

![Tern Bot Manager listing a weekly planner, research assistant and code reviewer, each with its own sessions and settings](docs/images/tern-catalog.png)

*An example setup in Tern. A fresh install starts empty. Create the bots you need, run their chats in parallel and use Shared spaces to share selected findings instead of entire transcripts.*

## Quick start

Start with OMP 19.4.7 or newer, signed in on your default profile. You'll need Bash, jq, flock, uuidgen, Git, rsync and curl, plus Bun if your OMP build doesn't include it.

```sh
git clone https://github.com/NormalTechGuy/omp-bots.git
cd omp-bots
./install.sh
```

No systemd user service? Use `./install.sh --no-broker` instead and sign in under the bot's profile after saving. See [installation options](docs/installation.md).

The first interactive install opens Bot Manager with **zero bots**. Choose **New bot → Manual setup**, **AI interview**, or **From template → [Project Manager](docs/examples.md#project-manager-plan-a-print-release)**. No project is required. The first bot you save becomes your default. Run `~/.local/bin/omp-bots` to open it, or `~/.local/bin/omp-bots bots` to return to the manager.

**[Create your first bot](docs/getting-started.md)** · [Try four worked examples](docs/examples.md)

## Guides

| I want to… | Guide |
| --- | --- |
| Install, update, back up or remove omp-bots | [Installation](docs/installation.md) |
| Create and edit bots in a terminal, OMP or Tern | [Bot Manager](docs/bot-manager.md) |
| Give a bot a role or reuse its instructions | [Personality and templates](docs/personality.md) |
| Inspect notes, tune recall or use Obsidian | [Memory](docs/memory.md) |
| Resume work, run parallel chats or start privately | [Sessions](docs/sessions.md) |
| Share findings or contact a running bot | [Teams](docs/teams.md) |
| Configure models, permissions, projects and defaults | [Configuration](docs/configuration.md) |
| Diagnose a problem | [Troubleshooting](docs/troubleshooting.md) |

**Trust boundary:** bots run under your user account. Tool presets and chat scopes control model calls and managed context, not operating-system access. Only give trusted users access to the manager.

## For contributors

[Architecture](docs/design.md) · [Decisions](docs/decisions.md) · [Measurements](docs/evidence.md)

```sh
bun install          # type definitions, chrono-node, and the reranker's optional ONNX runtime
bun run check        # TypeScript
bun test tests/unit  # unit tests (no network, no omp)
bun scripts/replay-session.ts /path/to/session.jsonl   # compare prompt-cache costs for a saved session
```

Live tests against a real model run on a separate profile: `tests/live/smoke.py`,
`tests/memory-eval/`, `tests/behavior/`. Set `OMP_BOTS_TRACE=/path/to/trace.log` for a per-hook trace.

## License

MIT; see [LICENSE](LICENSE). Runtime dependencies keep their own licences: chrono-node (MIT);
for the optional reranker, onnxruntime-node (MIT), @anush008/tokenizers (MIT) and the hs-rerank-1
model by Hindsight AI (MIT, downloaded at install time from
[Hugging Face](https://huggingface.co/hindsight-ai/hs-rerank-1), never part of this repository).
