# Troubleshooting

Use your own bot ID in place of `aster`. Start with the manager if you haven't saved a bot yet. After saving, run:

```sh
omp-bots doctor --agent aster
omp-bots status --agent aster --json
omp-bots sessions --agent aster --json
```

`doctor` reports all checks and exits with status 1 if any fail. Read the `FAIL` lines before retrying. If all bots are archived, run `omp-bots` in a terminal and choose **Archived bots** to restore one.

## Installation and sign-in

| Symptom | What to check |
| --- | --- |
| `omp-bots: command not found` | Run `~/.local/bin/omp-bots bots`. If that works, put `~/.local/bin` on PATH. Otherwise rerun the [installer](installation.md). |
| No setup menu | Only a fresh interactive install opens it. Run `omp-bots bots`. An empty list is expected; no PM is installed by default. |
| `/bots` is missing | Start a new OMP session after installation. Check the extension link for the profile you're using. Use the shell manager meanwhile. |
| Interview unavailable or no model | Try **Manual setup**. Check the default host profile's login and model for interviews. Check the bot profile separately for chat. |
| No systemd user service | Use `--no-broker` and log in via `omp --profile aster`. For an existing broker setup check `systemctl --user status omp-bots-auth-broker.service` or the older reused service. Skipping installation doesn't necessarily unlink an existing broker. |
| Custom provider missing | Check `omp --profile aster models`. A new trusted bot can link the host's `models.yml` under **Models**. This shares credentials too; don't copy the file into a public issue. |

## Saving and launching

- **Changed on the host:** another save changed the catalog or SOUL. Reopen the bot, compare the current values and reapply your changes. Don't overwrite the file with the old draft.
- **Cannot remove project:** active or archived sessions still refer to that ID. Keep the project and change its working folder if you moved it. If you removed it by hand, add the original ID back with the correct path.
- **Model unavailable in the new profile:** choose **Profile default** to sign in later, or enable **Link host models.yml** for a trusted bot and browse again. Listing a model checks the profile's catalog, not whether a provider will accept a request.
- **ID already in use:** archived bots, existing profile folders and prior state can reserve an ID. Restore from **Archived bots** or choose a different ID. Don't delete a profile to free a name.
- **Invalid JSON:** give each advanced field just its own object. Check the full catalog with `jq empty ~/.config/omp-bots/config.json`. This checks syntax, not paths or model availability.
- **Already open or exit status 3:** find the running session in **Sessions**. Return to its pane or use **New session**. Never delete a live session's lock.
- **Launch shows a command instead of opening a window:** run the displayed command in another terminal. OMP needs a supported terminal or multiplexer to open one for you.
- **Assisted tool call refused:** approve in an interactive UI. A background call with no approval surface is refused; don't switch to Autonomous just to bypass the prompt.

## Missing conversations, notes or colleagues

1. Check the bot and project. Look in **Archived sessions** as well as the active list. A new chat is not a resume.
2. Check the [scope](sessions.md). An unassigned chat can't join a space after creation. Start a new one in that space. For a shared item, check both members' permissions, the item level and approval status.
3. If titles appear but summaries don't, check the [note-taker](memory.md), idle threshold and model. An index that hasn't been built before first launch is not evidence of lost notes. Reranking needs its separate installation and falls back to normal search when unavailable.
4. For live discovery, check both sessions are running and neither is private nor archived. A directory entry isn't a delivery receipt. Check the [OMP mesh and tool access](teams.md#contact-a-running-colleague).

## Tern and diagnostics

Use **Refresh** in the manager. Reload the window plugin for individual shortcuts. On another device, [regenerate the package](bot-manager.md#on-another-device) and check which host is connected.

For a reproducible issue, note the OMP version, which interface you used and the first failing step. If needed, set `OMP_BOTS_TRACE` to a private writable log path for one launch. Review logs and screenshots for sensitive paths, prompts and credentials before sharing. Back up [all data directories](installation.md#back-up-and-remove) before recovery; **never use purge as a repair step**.

[All guides](../README.md#guides)
