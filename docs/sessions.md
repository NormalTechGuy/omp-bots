# Sessions and privacy

A **bot** owns a profile. A **project** selects a working directory. A **session** is a saved conversation. Its **scope** determines what other chats can retrieve through omp-bots. A project alone isn't a privacy boundary.

## Start or resume a chat

Open **Sessions** on a bot in Tern, `/bots sessions ID` in OMP or `omp-bots bots sessions ID`
in a shell. Start another conversation even if the first is busy. Pick the project (if any),
a scope and a title. Open a chat to resume it, rename it or archive it without stopping it.
Archiving a chat hides it from the directory, not from its owner's history. Archiving a bot
is a separate action. Parallel sessions can still edit the same working files.

For example, select **Aster → Sessions → New session → Private**, then enter **Gift ideas**. With several projects you'll choose one first. To return, select **Gift ideas → Open session**. If it's running, use its existing pane. The shell can report a running session but can't take it over.

## Choose the scope before you type

![New session on a narrow Tern window, with Unassigned, Private and the Studio space](images/tern-scope.png)

- **Unassigned** chats see the same bot's other unassigned conversations across projects.
- **Private** keeps the session's title, notes and transcript out of other chats' context.
- A **named space** limits the session to the same bot's chats in that space and permitted
  publications in that space, including the bot's own in explicit searches. Start a new session to change scope. Forks keep their
  scope. The bot's baseline identity and owner preferences still apply.

Other conversations appear as a short directory, not a transcript dump. It includes recent
activity, source references and the note-taker's supported findings, marking missing or
outdated notes. The bot can use `brain_search` with `sessionId`, `project`, or `space` and
`brain_recall` for evidence. With the note-taker off, titles and activity still work.
Archived conversations are not private; use **Private** from the start for sensitive work.

Private isn't encryption: local profile files, the owner, model providers and tools with file access are outside these controls. Use separate operating-system accounts for mutually untrusted users. See [teams](teams.md) for what a space can publish.

## Two conversations at once

Leave Aster running in one terminal. In another, run `omp-bots run --agent aster --new`. This starts an **unassigned** conversation, not a private one. Use the manager to choose a different scope. Once both are closed, choose the one you want by title or run `omp-bots run --agent aster --session ID` with the ID from `omp-bots sessions --agent aster --json`.

Only one writer can open a given session. A second launch of that session exits with status 3. See the [command reference](configuration.md#shell-commands) for projects and restoration.

[All guides](../README.md#guides)
