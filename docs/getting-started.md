# Create your first bot in five minutes

After [installation](installation.md), make **Aster**, a planning assistant that works from the notes you paste. You don't need a repository, Tern or a configuration file of your own.

## 1. Start a draft

Open `omp-bots bots` in a shell or type `/bots` in a new OMP session. Choose **New bot → Manual setup**. Manual setup doesn't call a model. If you prefer an interview, describe the same job and check the suggested settings before saving.

![New bot options in OMP: AI interview, Manual setup or From template](images/omp-create.png)

## 2. Give Aster a job

| Prompt | Answer |
| --- | --- |
| Display name | Aster |
| Bot ID | `aster` (permanent) |
| Role, personality and instructions | Turn rough notes into a short plan. Flag missing dates. Never invent a deadline. |
| Model | Profile default, or choose a model you can use |
| Tool access | `conversation` — no model tool calls needed |

In the shell, press Enter to keep a suggested value. In OMP, follow the key hints: **Ctrl+Q** submits the multiline editor, including the prefilled ID. Enter alone there inserts a newline.

## 3. Review and save

![Aster's draft with Save bot selected](images/omp-review.png)

Leave **Workspace** blank. Pick **Save bot** and confirm. Aster now appears in the manager. Close it to return to your shell. If you installed without the broker, run `omp --profile aster`, use `/login` if needed, then exit OMP.

## 4. Try a conversation

```sh
omp-bots doctor --agent aster
omp-bots run --agent aster
```

Paste this into Aster:

> Friday is the print deadline. I need to check the proofs first and ask Jo for the cover. Give me a plan with dates and open questions.

Look for Friday beside **print**, not beside the other tasks. A useful answer asks when Jo can deliver the cover. If it guesses, refine the role in `omp-bots edit aster` and relaunch.

## 5. Come back to it

Exit the chat normally, run `omp-bots sessions --agent aster` and reopen with `omp-bots run --agent aster`. Ask which deadline you gave. This resumes the same conversation; it doesn't require a saved memory note. To start fresh instead, see [sessions and privacy](sessions.md).

[All guides](../README.md#guides)
