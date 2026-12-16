# Shared spaces and live colleagues

Use a **space** to make selected information retrievable later. Use **Colleagues** to find a running process for a direct message. These are independent: a bot can be discoverable without giving another bot access to its notes.

## Share one decision for review

1. Create two bots, **Aster** and **Fern** (see [examples](examples.md)). Open `omp-bots bots spaces` or `/bots spaces`. Choose **New space**, ID `studio`, display name **Studio**.
2. In **Studio → Publishing mode**, choose **approval** before you share anything. New spaces start in **curated** mode.
3. In **Members**, set Aster's **Contribute** to **Knowledge** and Fern's **Read** to **Knowledge**. Leave the reverse direction off. Confirm each with **Add member**. For existing members use **Save permissions**.
4. For each bot, create a **new** session in **Studio**. In Aster's session details choose **Share a finding**, enter “The printer needs final proofs by Friday”, review the text and select **Submit for approval**.
5. In **Studio → Review shared items**, inspect the pending finding and its source. Approve it. In Fern's Studio conversation, ask it to search shared findings for the printer deadline. Check the cited source. A pending or rejected item should not be available through shared retrieval.

![Editing Fern's Studio permissions in Tern; the screen compares current and proposed access](images/tern-permissions.png)

The screenshot shows an existing member with broader contribution rights. For the one-way example, set Fern's **Contribute** to **Off**.

## What crosses the boundary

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

Use **Set public topic** for a short label, **Share a finding** for a decision and **Select an excerpt** for an eligible original message. The session title isn't the public topic. If a choice is missing, check the session's space and the contributor's level.

## Correct a finding or check what was shared

Submitting the same finding again in the same session leaves one pending or published item. Identical reports from different sessions remain independent. For a correction, choose **Review shared items → the finding → Edit finding**. The old reference stops working. Approval spaces require a fresh approval. The manager shows superseded versions beneath the current text; bots cannot search those versions. Existing duplicates are not automatically deleted. Retract any redundant published copies.

When scripting `manager-api`, reuse the preview’s **publish** action for retries. Use the **Edit finding** action with its `edit` and `previous` values to replace a finding. Different text with a new source is a separate finding. Statistical statements such as `n=1000, p=.05` are accepted; the rest of the text still goes through the sharing filters.

`brain_search` with `sources: ["shared"]` includes your bot’s own published items when its **Read** level permits them. Add `peersOnly: true` for just the other bots. Automatic context remains peer-only for publications. For example, to list the current space’s authorized publications:

```json
{"query":"","sources":["shared"]}
```

Open a result with `brain_recall` using its `share:` reference. The same permissions apply at recall time.

## Contact a running colleague

![Aster's Colleagues screen with additional projects and individual bots in Tern](images/tern-colleagues.png)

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

Try this with two trusted, messaging-enabled bots in Studio: “Find Fern's running Studio session, verify its current address, ask whether Friday still works, and tell me whether delivery succeeded. If there is more than one match, ask me which.” A conversation-only bot cannot send that message. Don't enable broad tools just to share a finding.

[All guides](../README.md#guides)
