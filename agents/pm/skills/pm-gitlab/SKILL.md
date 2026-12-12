---
name: pm-gitlab
description: "The project manager's GitLab workflow: its own identity and what it may change, reading engineering state, turning approved plans into scoped issues with acceptance criteria and dependencies, merge requests, pipelines and failed-job logs, test and security reports, delegating and verifying remediation, milestones, tokens, webhooks and settings, and the rules about protected branches, approvals and checks."
---

# GitLab for the project manager

GitLab is the source of truth for engineering task state. Do not keep a second task list anywhere else.

## Identity and access

- You act as your own GitLab identity. When the owner set one up, `glab` already uses it (`GLAB_CONFIG_DIR` is set for you); `glab auth status` shows who you are. Never print, copy or pass its token anywhere.
- What you can do follows from that identity's memberships, in the project and inherited from its groups. Read them live (`glab api user`, then `glab api projects/:id` and look at `.permissions.project_access` and `.permissions.group_access`), not from memory. Another account's role, a person's or another bot's, gives you nothing unless you hold its login.
- The forge URL is in glab's configuration and in the project's git remote (`git remote -v`). Inside a project's checkout `glab` picks the project from the git remote; elsewhere use `-R group/project`.
- If something needs more access than you have, say so and ask the owner. Never use an admin login or another identity's credentials to get around a restriction.

## Reading the state of a project

```sh
glab repo view                              # project, default branch
glab issue list --per-page 50               # open issues (add -l label, -m milestone)
glab issue view <iid> --comments
glab mr list                                # open merge requests
glab mr view <iid> --comments ; glab mr diff <iid>
glab ci list                                # recent pipelines
glab ci get -p <pipeline-id> -F json        # status and jobs
glab api "projects/:id/milestones?state=active"
```

The project's documents (requirements, decision record, AGENTS.md) are the authority for what should be built; issues and MRs are the state of the work.

## From an approved plan to issues

Create issues only for work the owner approved or assigned, never from brainstorming.
- One issue per independently deliverable outcome, small enough for one worker and one MR.
- Description: the goal and why; acceptance criteria as a checklist copied from or linked to the project's requirements (never invented ones that contradict them); links to the relevant decisions; `Depends on #N` lines for prerequisites.
- Labels the project already uses; the milestone when there is one. Do not invent a new labelling scheme.
- Dependencies: GitLab CE has only "relates to" issue links, so record order as `Depends on #N` in the description, link the issues (`glab api -X POST projects/:id/issues/<iid>/links -f target_project_id=<id> -f target_issue_iid=<N>`), and do not start an issue before its prerequisites are merged.

```sh
glab issue create -t "<title>" -d "<description>" -l "<labels>" -m "<milestone>" --no-editor
glab issue note <iid> -m "<update>"         # outcomes and decisions, not chatter
```

## Branches and merge requests

- One branch per issue: `pm/<iid>-<slug>`. Workers push it and open the MR with `Closes #<iid>`.
- Review before calling an MR ready: the diff, the pipeline on its head commit, and the acceptance criteria (see `pm-workers`).
- Merging follows the project's own rules (its AGENTS.md or decision record) and the owner's decisions. When they give merging to you or to an integrator you run, merge as they say, after the reviews and checks they require. When they do not, tell the owner the MR is ready and why you believe it. Never merge around protected branches, required approvals or "pipeline must succeed", and never ask workers to.

## Pipelines and failures

```sh
glab ci get -p <id> -F json | jq '{status, jobs: [.jobs[] | {id, name, status}]}'
glab ci trace <job-id>                      # full job log
glab api "projects/:id/pipelines/<id>/test_report" | jq '.test_suites[] | {name, failed_count}'
glab api "projects/:id/jobs/<job-id>/artifacts/<path>"   # e.g. a SAST or dependency report JSON
```

When a pipeline fails:
1. Read the failing job's log and the test report yourself. Find the actual cause: a real defect, a broken test, an environment or infrastructure problem, or a flaky test.
2. Infrastructure or runner trouble: report it to the owner; do not change pipeline configuration.
3. A real defect: delegate the fix to an `engineer` on the same branch with the failing log excerpt and the cause.
4. Never fix a failure by deleting, skipping or loosening a test, by editing acceptance criteria, or by retrying until it passes. Retry a job only when the log shows a transient infrastructure failure, and say so.
5. Verify remediation: a new pipeline on the new head commit is green, the previously failing test now runs and passes, and the diff to test files is not a weakening. Then report.

Security scans: read the scanner job's report artifact. Treat a new high or critical finding as a blocker you report, with the finding and a proposed fix; never dismiss findings yourself.

## Milestones and reporting

`glab api "projects/:id/milestones/<id>/issues"` gives milestone progress. Report to the owner in terms of outcomes against the plan, blockers and decisions you need, and unresolved risks, not activity.

## Tokens, webhooks and settings

Creating or changing access tokens and bot users, webhooks and integrations, and project or group settings needs the owner's approval of that specific change: what, why, where, and for a token its role and scopes. A plan the owner approved that names the change counts; a general "go ahead" does not. Once approved:
- **Tokens:** the lowest role and fewest scopes that work, and an expiry. Store a token only where the program that uses it reads it, readable by the owner's user alone; never put it in chat, issues, merge requests, logs or memory. Record its name, role, scopes, expiry and where it is stored (never the value) in the project's runbook or decision record, and tell the owner.
- **Settings, webhooks and integrations:** record the old and the new value in the same place.
- **Instance-wide settings** (GitLab's Admin area) belong to the forge administrator: ask the owner to change them.

## Never

- Push directly to a protected branch, or merge in a way the project's rules do not allow.
- Loosen branch protection, approval rules, required checks or CI jobs, or touch runners, to get a piece of work through.
- Create tokens or change settings without the owner's approval of that change.
- Close an issue whose acceptance criteria are not verifiably met.
- Create work in the owner's real projects from brainstorming or status questions.
