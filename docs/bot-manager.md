# Bot Manager

All three interfaces edit the catalog on the host. Changes apply on the next launch, not halfway through a running conversation.

| Where | Open the manager | Start a draft |
| --- | --- | --- |
| Shell | `omp-bots bots` | `omp-bots new` |
| OMP | `/bots` | `/bots new` |
| Tern | **New Bot Manager block** on the connected host | **New bot** |

## In OMP or a shell

- Choose **New bot** (`/bots new` or `omp-bots new`). **AI interview** sends your answers to
  the host's default OMP model without tools or a saved session. **Manual setup** needs no
  model. Review the draft and edit any section before saving. Give the bot a permanent ID
  such as `editor` and a display name. A project is optional: without one, it uses its own
  workspace under the state directory unless you choose a working directory.

![The OMP picker for creating a bot](images/omp-create.png)

Try the [Aster tutorial](getting-started.md) for every prompt. The shell uses numbered choices. In OMP use the arrows and Enter; follow the submit shortcut in text editors. For an interview, describe the job without credentials or sensitive examples. The interview drafts the role, not your permission policy.

## In Tern

To see **Bot Manager** in the New Block chooser, select **Settings → General → Tabs and splits → Ask every time**. On desktop you can also use **Edit widgets…** to add **Bots** or a specific bot. Placement and keybindings are yours to choose.

Choose **New bot**, then open a section to edit its fields. Here the draft is for a researcher with no projects. Check **Permissions** before **Review save**, then confirm. Discard cancels the draft.

![Tern's Research draft showing Identity, Models, Permissions, Integrations, Workspace and Memory and context](images/tern-draft.png)

## Adjust an existing bot

- Open a bot's settings (`/bots edit aster` or `omp-bots edit aster`) to change its
  personality, model, tools, worker models, integrations, memory and workspace. Advanced
  object fields accept JSON. Browse models from the host (the bot's profile when editing)
  or enter a provider/model ID. For a trusted new bot that needs custom providers, turn on
  **Models → Link host models.yml** before saving. This shares the default profile's live
  provider file, including any credentials in it. Copies and templates never inherit this link.
  Empty overrides inherit the profile. Environment changes are
  merged; `null` removes a key. Existing values aren't shown. Treat the host and everyone
  who can access the manager pane as trusted; don't enter secrets in a shared pane.
- **Launch / resume** opens the current conversation. **Archive** hides the bot without
  interrupting it or erasing history. Use **Archived bots** to restore it. Changes take
  effect on next launch. Conflicting saves require reopening the draft. Replaced files
  are backed up under the state directory's `backups/` folder.

Choose **Sessions** to [open a chat by title](sessions.md), **Colleagues** to [adjust live discovery](teams.md), or **Duplicate** to [reuse a role](personality.md). Reload the Tern window plugin to refresh individual shortcuts; **Refresh** updates the manager's list. For Aster, look for **Open Aster** in the palette, not a fixed shortcut.

## On another device

- **On the phone** (or another machine attached to the host): run `omp-bots tern-plugin DIR` on the
  host. It writes a copy of the plugin to `DIR/omp-bots` with your agents' labels, shortcuts and
  project names (no paths) in `agents.luau`, since Tern there cannot read the host's config. Copy
  that folder into Tern's plugins folder there (iPhone: Files › On My iPhone › Tern › Plugins)
  and reload plugins. The plugin then opens the agent on the host.

The manager reads the connected host. The packaged shortcut list is a snapshot: export again after changing names or shortcuts. Check the names before distributing it. On iPhone use the palette rather than a desktop widget.

[All guides](../README.md#guides)
