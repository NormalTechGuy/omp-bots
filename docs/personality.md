# Give a bot a role

A role answers “What do you do?” SOUL answers “How should this particular bot work with me?” Neither sets tool permissions. For those, use **Permissions** in [Bot Manager](bot-manager.md).

## Write the reusable part first

Open `omp-bots edit aster` → **Identity → Role, personality and instructions**. Describe the result, what to do with uncertainty and when to stop. For example:

> Turn meeting notes into a checklist. Keep the original wording of decisions. For each task, list its owner and due date. Write “unknown” when either is missing. Don't send reminders.

In **Private SOUL**, add a preference specific to this bot:

> I read my plan on a phone. Put unanswered questions first and keep each task to one line.

For a manager-created Aster, that's normally `~/Agents/aster/SOUL.md`. You can edit it directly. The launcher uses the body without front matter or HTML comments to render the profile's `APPEND_SYSTEM.md`. `omp-bots render --agent aster` regenerates the file; relaunch to load it. Edit SOUL, not the generated file.

**Private** here means excluded from copies and the setup interview. SOUL still goes into model context and may be in your library's Git history. Never use it to store passwords. Put preferences meant for every bot in `_shared/Owner.md` instead.

## Replace OMP's prompt

By default a bot is OMP's coding agent plus its role and SOUL. That suits a reviewer or a project manager. For a bot that isn't about software, set **Identity → System prompt** to **replace** (`"systemPrompt": "replace"` in the catalog). The model then gets:

- the rendered identity: template, SOUL and role;
- the skills and always-on rules OMP lists for the profile, when there are any, and its note on redacted secrets;
- your `_shared/Owner.md` preferences and the project's `rules` files.

OMP's coding instructions, tool guides, workstation details, `AGENTS.md` files, MCP server instructions and auto-learn guidance are left out, so put anything the bot still needs to know in its role. Tool definitions are sent as usual. Workers the bot starts keep OMP's own prompt.

Two things are outside this setting. If another bot's message wakes a fresh process before its first prompt, that one turn also carries OMP's short project footer. And a Claude subscription login always puts its own identity line in front; an API key doesn't.

The identity is rendered to `BOT_SYSTEM.md` in the profile instead of `APPEND_SYSTEM.md`. Setting the field back to **append** restores the default at the next launch.

## Reuse the role

- **Duplicate** makes an independent draft. **Save as template** makes a reusable definition
  available under **New bot**. Put reusable personality and instructions in the role field,
  not private SOUL. Neither path copies private SOUL, projects, environment, credentials,
  conversations or memory. A new profile can use the host's existing login broker by link;
  otherwise log in with `omp --profile ID`. The library's `_shared` notes are still shared.

For a second planner, select **Aster → Save as template**, name the template **Planner** (ID `planner`) and save. Choose **New bot → From template → Planner**, set a new name and ID, and review tools and model before saving. A template is a starting point, not a live link. **Duplicate** is quicker for a one-off copy. These creation options appear only when a template or an active bot exists.

**Project Manager** (`builtin:pm`) is always available, including before you create your first bot. It starts with editable PM instructions and a fresh copy of the bundled [PM SOUL](../agents/pm/SOUL.md), not another bot's private notes. It uses the general profile so it doesn't assume a GitLab project or impose worker models. A template you save as `pm` remains separate. [Try a project planning example](examples.md#project-manager-plan-a-print-release).

**Personal Assistant** (`builtin:assistant`) is for everyday help. It replaces OMP's prompt and can only search the web and use its own memory. Add tools by name under **Permissions → Custom tool allowlist**: `read`, `write` and `wait` to message other bots, or the names of tools an [external application](external-apps.md) provides.

[All guides](../README.md#guides)
