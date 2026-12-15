# Four bot workflows to try

Use the built-in template for the project manager and **New bot → Manual setup** for the other bots. Choose a model available in your profile. The checks below describe what to look for, not recorded model answers.

## Project Manager: plan a print release

Choose **New bot → From template → Project Manager** in Bot Manager, or open the draft directly:

```sh
omp-bots bots fromTemplate builtin:pm
```

![The Project Manager draft in OMP, with Identity selected for editing](images/omp-pm.png)

Under **Identity**, change the display name to **Studio lead** and the ID to `studio-pm`. Review the role and SOUL. Leave **Permissions** on **Assisted** so you can review tool calls. Save and confirm. No repository, GitLab account or specific model provider is required.

```sh
omp-bots doctor --agent studio-pm
omp-bots run --agent studio-pm
```

Give the PM a brief with a missing dependency:

> We need 200 posters by Monday. The printer needs final PDFs by Friday at noon. Jo owns design. We don't have a proof approver or a confirmed turnaround time. Plan only. Don't contact anyone, change files or delegate.

Look for a sequence from design through approval, submission and delivery. The PM should flag the missing approver and ask whether the printer can deliver by Monday. It shouldn't report the deadline as guaranteed.

Now give it a status update:

> Lee agreed to approve proofs by Thursday at 4 pm. Jo sent a draft, not the final PDF. What's done, what's blocked and what should I check next?

Check that the approver is assigned but approval is still pending. The printer's turnaround is still unknown. Exit and reopen `omp-bots run --agent studio-pm` to continue the same plan.

For software teams, the separate [GitLab PM configuration](../config.example.json) uses the [repository-specific PM profile](../agents/pm/APPEND_SYSTEM.md.tpl) with worker roles and GitLab playbooks. Adapt the example project paths and models before [installing a hand-written configuration](configuration.md).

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

In Tern, choose **Workspace → Optional projects → Add project**. Enter `studio`, then `~/Projects/studio-notes`. Edit **Searchable documents** and add `docs/**/*.md`. The first project is the default.

In OMP or the shell, enter the equivalent object under **Workspace → Optional projects** and set **Default project ID** to `studio`:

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
