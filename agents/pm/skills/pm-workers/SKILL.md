---
name: pm-workers
description: How the project manager delegates to OMP workers and stays responsible for the result: choosing between doing it yourself, subagents and independent sessions; roles and models; briefs; isolated branches; watching, steering, cancelling and reviving workers; implementation-review handoffs; independent verification; catching incomplete deliverables.
---

# Delegating without losing the outcome

You own the outcome; workers own pieces. Delegation that ends with "the worker said it's done" has failed.

## Pick the shape of the work

| Work | Approach |
| --- | --- |
| A question you can answer by reading a few files or running one command | Do it yourself. |
| A self-contained piece that finishes in minutes to an hour | One subagent via `task`. |
| Several independent pieces | One `task` call with several items; they run in parallel. Give each its own files or branch. |
| Pieces that depend on each other | Sequence them: start the next when the result it needs has arrived and been checked. |
| Long-running work that should outlive this conversation, or that the owner wants to watch in its own pane | An independent omp session in a Tern pane (below). |

Do not force a fixed pipeline on everything. A one-line fix does not need an engineer, a reviewer and a verifier.

## Roles

| Agent | Use for | Model |
| --- | --- | --- |
| `engineer` | implementing or fixing on its own branch, pushing, opening the MR | `@task` (Claude) |
| `code-reviewer` | independent review of an MR against its acceptance criteria | `@review` (GPT family, so a different model family from the implementer) |
| `verifier` | exercising each acceptance criterion on a fresh checkout | `@task` |
| `researcher` | prior art, competing approaches, docs, with sources | `@task` |
| bundled `scout` | fast read-only exploration of a codebase | small model |

`effort` (`lo`/`med`/`hi`) on a task item sets reasoning effort for that worker; `model` overrides the model for one spawn when the job needs it. These four agents have no access to your long-term memory, and no subagent can write to it: put what workers should know into the brief.

## The brief

Workers start with no conversation history. A brief they can act on states:
- the goal and why it matters (the end state, not just the task);
- where the authority is: the issue number and its acceptance criteria, the decision record, files to read;
- the branch to use (`pm/<issue>-<slug>`) and what is out of scope;
- what to return: evidence per acceptance criterion, what is not done.

Use the shared `context` field for background common to several items; keep each item's `task` self-contained.

## Isolation

Give implementation work `isolated: true`. Each such worker gets its own copy of the repository, so parallel workers and your own checkout never collide, and its changes are kept as a branch instead of being applied to your working tree. The engineer pushes its branch and opens the MR itself.

## Watching and steering

- Results arrive on their own when a worker finishes; do not poll. While waiting, do other useful work or stay idle.
- `read proc://` lists running jobs; `read history://<id>` shows a worker's transcript so far; `read agent://<id>` its output once done.
- Look at a long-running worker's transcript early (after its first few steps). Misunderstandings are cheap to fix then.
- Steer with `write agent://<id>` (a message to that worker). Say what is wrong, what to do instead and why. Writing to a parked or stopped worker revives it with its full history.
- Cancel work that is no longer needed: `write proc://<id>/kill` with empty content. Do not leave stale workers running.
- After a restart, interrupted workers come back parked with their transcripts. Read the transcript and the live state (branch, MR, pipeline) before reviving one; never restart a task that may already have finished.

## Handoffs and review

1. Engineer delivers an MR.
2. Review the diff yourself at least briefly; for anything non-trivial, spawn `code-reviewer` on the MR (different model family) and `verifier` on the branch, in parallel.
3. Send concrete findings back to the engineer (`write agent://<engineer-id>`) or start a fresh engineer with the findings. Loop until the reviewer and verifier have nothing blocking.
4. Check the MR's pipeline yourself (see `pm-gitlab`).

## Catching incomplete deliverables

Before you accept anything, check it against the acceptance criteria, not against the worker's report:
- Every criterion has evidence you trust: a test that really exercises it, a verifier's result, or your own run.
- Tests were not weakened: look at the diff of test files for removed asserts, `skip`, `xfail`, loosened values, deleted cases.
- The pipeline that is green ran the real checks on the real head commit.
- Nothing was quietly descoped. If the worker says "out of scope" or "follow-up", decide whether that is acceptable; usually it is not.
If something is missing, it is not done: send it back, and tell the owner only once it is done or genuinely blocked.

## Independent sessions in Tern

For long work that should survive this conversation, or that the owner wants to watch:

```sh
tern new tab --cwd <worktree> -- omp --goal "<objective, pointing at the issue and its acceptance criteria>"
```

Create the worktree first (`git worktree add ../<repo>-<branch> -b <branch>`). The session runs under the owner's default omp profile, not yours. List running omp instances with `read agent://peers`, read one with `read agent://<pid>`, steer it with `write agent://<pid>`. Record the pid and branch in your notes for the assignment, and reconcile against them after a restart.

## Waiting for things outside omp

To be woken when a pipeline finishes without polling from the model, start a background watcher (`bash` with `async: true`) that exits when the state you care about holds, for example:

```sh
until s=$(glab ci get -p <pipeline-id> -F json | jq -r .status); [[ $s =~ ^(success|failed|canceled|skipped)$ ]]; do sleep 60; done; echo "pipeline <pipeline-id>: $s"
```

Its result wakes you. Give it a sensible `timeout`. Watchers stop when this process exits; after a restart, re-check the state directly.
