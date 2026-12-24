# Recorded runs (experimental)

A recorded run is the list of steps an agent took in one answer, saved so you can ask the agent to repeat them later, optionally with new values. It is off by default: turn it on in **Settings → General → Recorded runs**. The setting is kept on that device.

A recorded run is not the same as a [skill](SKILLS.md) or a [workflow](WORKFLOWS.md). A skill is instructions you write. A workflow is the visual canvas. A recorded run is what an agent actually did.

## What it does and does not do

- **Repeating is a guided turn.** The saved steps are added to one message and the agent follows them in the conversation. The agent can still choose to do something different. Afterwards the run is compared with the recording and marked **followed**, **deviated**, **incomplete** or **unverified**; the comparison reports a difference, it does not prevent one.
- **Every action asks for approval as usual.** Saving grants no permission, and a repeat goes through the same approval rules, safety floor and decision log as any other message.
- **Nothing is run by the server.** The backend never executes a step. Only the engine's own tool calls run.
- **Not proven yet.** It has been tried on a few small tasks, mostly with Claude. Do not expect it to be faster or cheaper than a fresh request on every task.

## Seeing what an agent did

Open the workspace panel from the conversation header and choose **Steps**. **This turn** lists the tool calls of the newest answer (pick an older turn from the list). Each step shows whether it can be **repeated exactly**, needs the **agent** to redo it (for example text the agent composed), should be **reviewed**, or is **left out**. This view is always available and does not need the setting. A **Recording · N steps** pill also shows under the answer while the agent works.

Steps that failed, only read something, may have run, or came from a native desktop app are left out and counted. A step whose input was cut short or had a secret removed is handed to the agent. The workspace folder is saved as `{{workspace}}`, so a repeat works in the folder it runs in.

## Saving one

1. With the setting on, open **Steps → This turn** on a finished answer from an agent and press **Save as recorded run**. (A conversation without an agent cannot save.)
2. Review the card: the outcome, which steps to keep, and any warnings. A step that failed after part of it ran is shown as **review**, not silently dropped.
3. **Inputs.** A quoted text, link or file name from your request that a step used exactly as you typed it is offered as an input. Tick it to make it a blank, give the blank a name (a lowercase letter, then lowercase letters, digits or `_`, up to 32), and the value you used stays as the example. Up to 8 are offered.
4. Choose a name (lowercase letters, digits and dashes, up to 48) and **Save recorded run**. It is saved **switched off**. **Undo save** removes it, if it has not changed since.

Secrets are replaced when it is saved. A recorded run holds at most 200 steps and 512 KB, and an agent can have 30. A name that already exists is refused; there is no overwrite.

## Repeating one

1. In **Steps → Recorded runs**, open the recorded run and switch it **on**. It cannot run while it is off.
2. Fill in the values for any blanks. Run is unavailable until each has a value.
3. Press **Run**. The message `Run the recorded run "name"` is sent and the agent follows the steps, asking for approval for each action.
4. Open **Last runs** for the verdict and how many steps matched.

A value is only ever data. If a value contains characters that are unsafe inside a shell command, that step is handed to the agent with the blank in place instead of being filled in, and the value travels separately. A step that writes a file or uses the workspace folder is handed to the agent when the recording was made on a different kind of computer (Windows versus macOS or Linux), because path rules differ.

## Where it is stored

One JSON file per recorded run, `workflows/<name>/workflow.json`, in the agent's own folder. Writes are atomic and the file is readable only by you; a link (symlink) in that folder is refused. Deleting an agent deletes its recorded runs. These folder and route names keep the older word "workflow" internally.

## API

Owner-only (admin scope), under `/api/v1`:

- `GET /threads/{id}/trace` and `GET /threads/{id}/workflow-draft` read a turn's steps and a draft.
- `GET /agents/{id}/workflows` lists, `POST /agents/{id}/workflows/{name}` saves, `PUT .../{name}/enabled` switches, `GET .../{name}/runs` lists last runs, `POST .../{name}/undo` undoes a save, `GET` and `DELETE .../{name}`.
- `workflow` on `POST /threads/{id}/turns` (`{name, inputs}`) repeats one. `422 workflow_unavailable` or `workflow_disabled` refuses it and starts nothing.

## Not built yet

A `/name` picker in the message box, scripted runs, and recording native desktop apps (held back for a privacy review).
