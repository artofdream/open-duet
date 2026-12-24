# Recorded runs: manual verification checklist

For a person to run by hand. The automated checks (backend tests, frontend tests, and `npm run e2e:recorded` in `frontend/`) cover the page flow without an engine; this list covers what they cannot. Record the engine, the operating system and the result for each line.

Not yet checked on: macOS, Linux, PostgreSQL, the desktop build, engines other than Claude, and a symlink in the recorded runs folder (that test is skipped on Windows).

## Setup

- [ ] Backend and web UI running; an agent exists; the engine is signed in.
- [ ] **Settings → General → Recorded runs** is off by default. In **Steps → This turn** there is no Save button and no **Recorded runs** view.
- [ ] Turn it on: the Save button and the **Recorded runs** view appear.

## Seeing and saving

- [ ] Ask the agent to write a file with a quoted name and copy it to a second quoted name. In **Steps → This turn** both steps show, titled by what they did, and both say **Repeats exactly**.
- [ ] **Save as recorded run** opens the review card with the outcome and both file names offered as inputs.
- [ ] Tick one input, name the blank, save. It is saved switched off. **Undo save** removes it.
- [ ] A step that failed is shown as left out; a combined command that failed part-way is shown as **review**.
- [ ] A name that already exists is refused with a clear message.

## Repeating

- [ ] Open the recorded run: Run is unavailable while it is off; switch it on; Run asks for the blank's value.
- [ ] Run it with a new value. The agent asks for approval for each action; allow them. **Last runs** shows **followed** and the steps matched.
- [ ] Deny one action: the run is not marked followed.
- [ ] Use a value with a shell-unsafe character (for example `x; echo hi`). Nothing extra runs; that step is handed to the agent and the value is treated as text.
- [ ] A recorded run saved on Windows and repeated on macOS/Linux (or the reverse): file-path steps are handed to the agent, not repeated exactly.

## Other

- [ ] Delete a recorded run from its row (confirmation dialog). Deleting the agent removes its recorded runs.
- [ ] Switch the setting off: the Save button and **Recorded runs** view disappear; saved recorded runs are untouched; the steps stay visible.
- [ ] Narrow workspace panel: the tab row shows arrows, and **Steps** can be reached.
