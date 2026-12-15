# Three bots you can try

Use **New bot → Manual setup**. The instructions below are inputs, and the checks describe what to look for, not recorded model answers. Choose a model available in your profile. Use fictional data while trying the workflows.

## Aster: a personal planner

Create [Aster](getting-started.md) with **Conversation** access and no project. Paste:

> Tuesday: pick up the posters. Jo offered to check the venue, but hasn't confirmed. I need a microphone. Separate commitments, open questions and errands.

Check that venue confirmation stays open and the microphone has no invented deadline. Close and reopen Aster. Ask what Jo offered to do. If you want “open questions first” to apply in new chats, put it in [SOUL](personality.md), not just this transcript.

## Fern: a researcher who cites local documents

Create a sample reading folder in a new directory on the host:

```sh
mkdir -p ~/Projects/studio-notes/docs
printf '%s\n' 'Proofs are due Friday. The printer accepts PDF.' > ~/Projects/studio-notes/docs/brief.md
printf '%s\n' 'The venue is not confirmed.' > ~/Projects/studio-notes/docs/venue.md
```

Create **Fern** (`fern`), choose **Read-only**, and use this role:

> Answer from the supplied documents. For every claim, cite a filename and quote the supporting line. Say when the sources disagree or are silent.

Under **Workspace → Optional projects**, enter this object and set **Default project ID** to `studio`:

```json
{"studio":{"path":"~/Projects/studio-notes","docs":["docs/**/*.md"]}}
```

Save and run `omp-bots run --agent fern --project studio`. Ask “Which file format does the printer accept, and is the venue booked?” Look for PDF from `brief.md` and no booking claim from `venue.md`. Read-only limits tool names; it doesn't confine reads to this folder. Only use trusted files.

## A development team: hand a decision to a reviewer

Use Fern as the reviewer. Create **Builder** (`builder`) with **Assisted** access, the same project object and this role:

> Propose a small change, state which files it affects, and wait for approval before editing. Report what you checked and what remains unknown.

1. Run `omp-bots doctor --agent builder`. In **Shared spaces**, make a space named **Release** (`release`), select **approval**, and grant Builder **Contribute: Knowledge** and Fern **Read: Knowledge**. Leave other directions off.
2. Create a **Release** session for each bot, not an unassigned chat. Ask Builder: “Propose a checklist for accepting print submissions. Don't edit files.” Decline any unexpected tool call.
3. Open Builder's session details, **Share a finding** and submit “Proposed acceptance rule: PDF, with proofs by Friday.” Approve it under **Release → Review shared items**.
4. Ask Fern to compare the shared proposal to `docs/brief.md` and cite both. A match supports the deadline and format, not a new venue requirement. Retract the finding when finished; retraction can't erase an answer Fern has already seen.

For direct questions instead of published findings, see [live colleagues](teams.md#contact-a-running-colleague). Read-only Fern cannot send native writes. Two bots sharing a checkout can affect the same files; separate checkouts before parallel editing.

[All guides](../README.md#guides)
