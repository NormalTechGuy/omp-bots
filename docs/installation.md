# Install, update or remove omp-bots

## Requirements

- `omp` 19.4.7 or later, logged in under your default profile
- Bash, `jq`, `flock`, `uuidgen`, `git`, `rsync`, `curl`. A standalone Bun installation is optional if your OMP binary includes Bun.
- systemd user services, for the loopback auth broker (optional: `--no-broker`)
- Tern, for the button (optional)
- `glab`, for GitLab work (optional)

## Install from a checkout

```sh
git clone https://github.com/NormalTechGuy/omp-bots ~/Projects/omp-bots && cd ~/Projects/omp-bots
./install.sh --dry-run    # print what it would do; changes nothing
./install.sh
```

A fresh install starts with **zero bots**. In a terminal, Bot Manager opens automatically.
Choose **New bot → AI interview** to describe what you want, **Manual setup** to enter
the details yourself, or **From template → [Project Manager](examples.md#project-manager-plan-a-print-release)**.
No project is required. Review the draft and choose **Save bot**
to create the profile. The first bot you save becomes the default.

You can also close the manager without creating anything. Run `~/.local/bin/omp-bots bots`
to return, or use `/bots` in a new OMP session. If `~/.local/bin` is on your `PATH`,
`omp-bots` alone opens the manager while the list is empty and launches your default
bot once you have one.

Use `./install.sh --no-setup` to skip the menu. Updates, dry runs and non-interactive
installs never prompt. Without systemd user services, use `--no-broker` and sign in
with `omp --profile ID` after saving your bot with **Profile default**. Bot Manager remembers
the last install's broker choice for new profiles, even if an old broker token remains.
Existing profiles keep their settings. Tern is optional (`--no-tern`).

Add `export PATH="$HOME/.local/bin:$PATH"` to your shell startup file if needed. [Create Aster](getting-started.md) to check your first conversation.

## What changes on disk

`install.sh` is safe to rerun. It:

- copies the application to `~/.local/share/omp-bots` and links `~/.local/bin/omp-bots`, and
  installs its runtime dependencies there (with Bun, or omp's own Bun when `bun` is not on PATH);
- creates an empty `~/.config/omp-bots/config.json` only if you have none. [config.example.json](../config.example.json)
  is a reference for configuring a project manager by hand, not an installed bot;
- for every agent in the config (or only those named with `--agent <id>`, repeatable), creates the
  omp profile `~/.omp/profiles/<profile>`, installs its personality, worker roles and playbooks
  from `agents/<template>/`, links the omp-bots extension into the profile
  (`agent/extensions/omp-bots`), renders its identity with its [SOUL](personality.md) and creates its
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

## Update without starting over

1. Finish active work and close bot processes. Older launchers may read across newer [session scopes](sessions.md). Back up the data below while nothing is writing to it.
2. In the original checkout, run `git pull --ff-only`. Preview with `./install.sh --dry-run`, then run `./install.sh` again with your original options, such as `--no-broker --no-tern`. Don't edit the installed application copy; the installer synchronizes it from the checkout.
3. Start a new OMP session and reload the Tern plugin if used. Run `omp-bots doctor --agent aster` (substitute your ID). Reopen an existing session from **Sessions** rather than creating a new one.

## Back up and remove

Keep these together in a protected backup. Paths below assume the default XDG directories.

| Location | What you need it for |
| --- | --- |
| `~/.config/omp-bots/` | Bot definitions, templates and environment settings |
| `~/.local/state/omp-bots/` | Session registry and scopes, spaces, publications, scoped notes, backups and default workspaces |
| `~/Agents/` or your configured library | SOUL, ordinary notes, shared preferences and Git history |
| `~/.omp/profiles/` | OMP settings and conversation files; protect any credentials |

Back up external project directories separately. The installer's file backups are not a snapshot of all this data.

```sh
./uninstall.sh
```

This removes the application, launcher, extension links, installed Tern integration and its own broker unit. Profiles using that service need another broker or their own login. Revoke dedicated third-party tokens separately.

**Destructive option:** `./uninstall.sh --purge` also removes the configuration and state directories, including files you created in default workspaces and private or space-specific notes. The ordinary library and OMP profiles survive, including transcripts, but those files alone don't restore the original sharing boundaries. Don't reuse old transcripts as ordinary chats without reviewing them.

[All guides](../README.md#guides)
