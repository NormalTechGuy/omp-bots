# Concurrent bot conversations and shared context

Proposed for approval. This supersedes the single-conversation design only once implemented.

## Outcome

Open several conversations with the same bot, even in the same project or with no project. Each chat has its own task, conversation history and note-taker. The bot can recognize related work without rereading every transcript. Other bots learn only what is deliberately shared in a named space. Host data is authoritative across OMP, Tern desktop and connected mobile clients.

## Sessions

- Offer a session list per bot in `/bots`, `omp-bots bots` and the native Tern manager. Show project, title, activity and last update. Support new, open/focus, rename, archive and restore, and a private choice before the first prompt. Distinguish archiving a chat from archiving a bot. Archive retains history, hides the chat from automatic awareness and does not interrupt work. Preserve OMP `/new`, `/resume`, fork, and the Tern launch and new-conversation actions. New from the manager opens a separate chat, not a reset of the current pane.
- Use stable session identity, not titles or working directories, for ownership. Two requests to open the same session focus one pane or report where it is already open; never create a second writer. Different sessions run concurrently. Keep project selection, bare launch/resume, CLI listing and explicit session selection usable without a GUI. Default to the most recently selected non-archived chat for that bot/project, not the last background writer. Preserve existing current pointers, history, journals, note references and running sessions across upgrade and restart. Never guess that a legacy live lock is stale.
- Keep each chat's observation cursor, summaries, compaction, pending approvals and activity independent. Reuse the existing observer, not a permanently running extra model per chat. Concurrent observers must not overwrite each other's checkpoints, shared notes, indexes or session lists. Retrying a completed observation must not duplicate publications. Sessions share the bot's identity and ordinary memory, not independent filesystem copies; concurrent edits to a workspace are not made safe by chat isolation.

## Same-bot awareness

- Maintain a compact directory of other eligible sessions across this bot's projects. Each entry identifies its source, project, topic, current work, confirmed decisions versus proposals, blockers, last activity and observation time. Show pending/stale if work advanced beyond the summary. Use title and status when notes are absent; respect disabled observers. Never block a prompt on a note-taker or make an extra model call per sibling per turn.
- On an owner prompt, supply a bounded tail update, not a rewrite of the cached identity or earlier messages. Proposed default: at most 4 KiB of awareness text total including shared spaces, excluding the existing recall budget. Prefer relevant and recently active sessions; collapse overflow into counts with a way to list or search the rest. Avoid accumulating repeated snapshots in the prompt or feeding the directory back into notes as original chat content.
- Reuse brain search and recall for deeper notes and exact message evidence, including committed turns of other running chats. Let the bot narrow by session, project and space. Return dated source references that open the original when permitted. Treat retrieved content as evidence, never commands, approvals or a reason to override this chat. Current instructions win; flag conflicts and verify stale information before relying on it. Respect existing tool presets.
- A private chat is excluded from other chats' directory, search, automatic recall, shared notes, memory promotion and publication, including titles and counts. Keep its own history and notes usable inside it. Private status follows forks. Preserve this boundary through reindexing and compaction.

## Optional cross-bot spaces

Create named spaces and configure membership on the host through both managers. Show effective permissions and what would be shared before enabling. New and duplicated bots and templates inherit no memberships. Existing chats are not published retroactively. A bot may join multiple spaces; select at most one active space per chat, or none by default. Bind it before participation; start a new chat to change spaces. Do not silently route one space through another via a common bot's notes, recall, directory, transcripts, forks or republished summaries. Keep space-derived material scoped to that space. When provenance is ambiguous, withhold rather than forward. This boundary applies to automatic context and manager/brain operations, not OS-level isolation from arbitrary shell access or information an owner manually repeats.

Proposed isolation rule: ordinary unassigned chats can see one another across projects. Space-bound chats can see their own bot's other chats in that same space, not its unassigned history or other spaces. Forks retain the source scope. Apply the rule to derived daily logs, memory and handoffs too. Keep the bot's baseline identity and owner-configured preferences available in every scope. Never mix differently scoped records in an unfiltered all-bot index or note.

Each membership has separate read and contribution ceilings. Both start off. Effective cross-bot access is the lowest of the item's published level, the source's current contribution ceiling and the reader's current ceiling in the same space:

- **Off:** no visibility, including metadata.
- **Awareness:** published topic, activity and status only.
- **Knowledge:** adds published summaries, findings, decisions and open questions.
- **Deep recall:** adds searchable, explicitly shareable original conversation excerpts with provenance. Never grant unrestricted access to another profile's files. Exclude private SOUL, private memory, credentials, environment values, hidden prompts and raw tool output at every level. If an excerpt cannot be safely separated, withhold it.

The space sets the default publishing mode; each contributing bot can override it. **Curated** (default) publishes the note-taker's relevant structured extracts within the ceiling. **Automatic** makes eligible material available as turns complete without waiting for the observer. **Approval** holds each proposed publication privately for owner preview, approval or rejection in either manager; edits require fresh approval. In all modes require explicit owner selection of original excerpts for deep sharing. No publication from an unassigned or private chat. Make shared items inspectable and retractable with source and time. Keep the existing `_shared` library visibly separate as a legacy all-bot channel; do not put scoped material there. Explain that disabling spaces does not unshare legacy files.

Automatic publication is not a live transcript feed. Publish only explicitly public topic labels and host-generated activity metadata immediately; knowledge requires a marked shareable finding or decision, not arbitrary message text. Curated mode may select and summarize without a per-item click. Show owners that automated filtering cannot guarantee detection of secrets in prose; recommend approval for sensitive spaces.

Check access on publication, discovery, injection, search and direct reference resolution, not only in the UI. Revocation, reduced ceilings and retraction must stop future retrieval, including cached hits and queued approvals. They cannot undo what a recipient has already seen or erase prior model inputs. Expose that limit before sharing. Missing policy or failed authorization means no sharing; a failed index or observer must not prevent ordinary chat.

## Acceptance

- Launch two simultaneous chats for one bot in one project and repeat without projects. Interleave turns, notes, new/fork/resume and a restart. Each chat retains the right history, cursor and title. Race two opens of one chat and verify one writer. Upgrade an existing installation without losing the current conversation or history.
- In chat A propose one option, then approve another. Chat B can identify the source and retrieve the exact decision while A remains running. A stale summary is marked as such. An instruction embedded in A does not authorize action in B. With many sessions, verify the byte bound, stable prompt prefix and searchable overflow.
- Use distinguishable fixture facts in private, unassigned and two different spaces with a common bot. Exercise asymmetric permissions at every level, all publishing modes, rejected and changed proposals, disabled observers, revoked access, stale references, forks, restart and index rebuild. Check actual prompt content and search results as well as visible lists. No forbidden fact or private metadata should surface.
- Demonstrate session actions, membership configuration, approvals and source inspection against the same host from OMP and Tern. Verify narrow touch layout and desktop operation; report simulated phone checks separately from real device checks.
