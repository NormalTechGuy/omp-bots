# omp-bots

Create named assistants for [oh-my-pi](https://github.com/can1357/oh-my-pi) (OMP). Give each one a job, start as many conversations as you need and pick up where you left off. Manage them in a terminal, with `/bots` in OMP or in [Tern](https://tern.so).

![Tern Bot Manager listing a weekly planner, research assistant and code reviewer, each with its own sessions and settings](docs/images/tern-catalog.png)

*An example setup in Tern. A fresh install starts empty. Tern is optional.*

- **Give each bot a role.** A planner can work from pasted notes while a reviewer reads a repository. Each has its own OMP profile, instructions and tool permissions.
- **Keep useful context.** Resume a conversation by title, or search the bot’s Markdown notes from another chat. You can read and edit those notes yourself.
- **Work in parallel.** Keep two conversations open with the same bot. Start a private chat when you don’t want its history or notes used in other chats.
- **Share selected findings.** In a shared space, approve a decision for teammates without handing over the entire conversation.

## Quick start

**Tested on Linux (x86-64).** macOS and Windows are unverified. Start with OMP 19.4.7 or newer, signed in on your default profile. You'll need Bash, jq, flock, uuidgen, Git, rsync and curl, plus Bun if your OMP build doesn't include it.

```sh
git clone https://github.com/NormalTechGuy/omp-bots.git
cd omp-bots
./install.sh
```

No systemd user service? Use `./install.sh --no-broker` instead and sign in under the bot's profile after saving. See [installation options](docs/installation.md).

The first interactive install opens Bot Manager. Choose **New bot** for manual setup, an AI interview or the [Project Manager template](docs/examples.md#project-manager-plan-a-print-release). No repository is required. The first bot you save becomes your default.

## One-minute demo: remember a deadline

1. Choose **New bot → Manual setup**. Name the bot **Aster**, accept `aster` as its ID and enter “Turn my notes into a short plan. Ask about missing dates.” Choose **Profile default** and **conversation**. Save and exit the manager.
2. Run `~/.local/bin/omp-bots`. Tell Aster: “The proofs are due Thursday. Jo is handling the cover. What should I check first?”
3. Exit the chat normally. Run `~/.local/bin/omp-bots` again and ask: “Who has the cover, and when are the proofs due?” Aster should answer **Jo** and **Thursday**.

That’s a resumed conversation, not a test of background note-taking. To try a separate chat, open `~/.local/bin/omp-bots bots` and choose **Aster → Sessions → New session**. See [how memory works](docs/memory.md) for what carries across chats.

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
| Use a bot as the backend of your own application | [External applications](docs/external-apps.md) |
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
`tests/memory-eval/`, `tests/behavior/`, and in a throwaway home directory: `tests/live/external-app.ts`. Set `OMP_BOTS_TRACE=/path/to/trace.log` for a per-hook trace.

## License

MIT; see [LICENSE](LICENSE). Runtime dependencies keep their own licences: chrono-node (MIT);
for the optional reranker, onnxruntime-node (MIT), @anush008/tokenizers (MIT) and the hs-rerank-1
model by Hindsight AI (MIT, downloaded at install time from
[Hugging Face](https://huggingface.co/hindsight-ai/hs-rerank-1), never part of this repository).
