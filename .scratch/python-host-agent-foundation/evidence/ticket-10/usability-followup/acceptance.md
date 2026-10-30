# Ticket 09/10 AI simulated usability walkthrough — 2026-10-30

Candidate: `9b2a8422dc7bbfb0d289aea9e9f80f92683c5598` plus the source in
`../source-sha256-followup-2026-10-30.json`. This is an AI simulation with known
implementation context, not first-user research.

Environment: isolated Electron Read Turn window at 1120×850, fresh temporary
profile/project, production ChatTranscript/tool/permission consumers and
preload/Main IPC, authenticated Python Host, deterministic loopback SSE fixture.
Started with `PI_PYTHON_READ_TURN_MANUAL=1` and an isolated
`PI_PYTHON_READ_TURN_EVIDENCE` directory through
`node scripts/e2e-python-read-turn.mjs`. Native accessibility/visible coordinate
controls were used; no internal API or database was used to complete these tasks.
The owned window was closed and its runner exited 0, releasing its test processes
and temporary profile (`../usability-followup-2026-10-30.log`).

Role: a desktop user reviewing a large Read result and one delegated Read Task.
Goals were to find the result, retrieve more content, see completion, and recover
the task record after reload.

| Ticket / goal | Visible actions and observations | Result / evidence |
|---|---|---|
| 10 / retrieve a large result | New session; submit the deterministic large-Read input; permission card shows LARGE.txt and Allow once; authorize; expand Finished, then the Read row. Output shows size 230000 bytes, SHA-256, Read artifact, and the 64 KiB replacement explanation. Read artifact yields Bytes 0–65536; Read next chunk yields Bytes 65536–131072. | PASS for the scoped consumer task; `artifact-chunk.png`, `artifact-chunk-ax.txt` |
| 10 / recover the transcript | Click Reload; the completed Turn and its tool-process entry remain visible. | PASS for transcript recovery; range/identity recovery is separately covered by the automated Electron run. |
| 09 / inspect a delegated Read | New session; submit the deterministic delegation input; UI shows Subagent working, 0/1 finished, a reader card and its Read permission. Allow once leads to completed; expanding Finished shows Subagent completed, 1/1 finished, reader Completed, 2 steps and the Task Wait result. | PASS; `task-completed.png`, `task-completed-ax.txt` |
| 09 / recover task progress | Click Reload, expand Finished; the same reader card is Completed with 2 steps and 1/1 finished. | PASS; `task-reloaded.png`, `task-reloaded-ax.txt` |

Observed fixture limit: the initial natural-language request
`Read the large file LARGE.txt` produced only the fixed `fixture response`.
The deterministic input `large read through Python Host` exercised the tool;
`delegate fixture normal` exercised delegation. This does not test a real
model's interpretation of ordinary user language.

No blocking usability issue was observed for the completed scoped tasks.
Subagent detail navigation was not established in this fixture; the completion
overview was inspected. An accessibility click occasionally only focused a
control; a visible arrow click opened the Read details. One transient native
capture error was followed by a fresh state inspection confirming the action.
These are not treated as proven product defects.

Not manually exercised: TaskStop, cancellation/error states, binary previews,
all chunks, cross-Session denial or Host restart; those have separate automated
evidence. Full-shell navigation, installed startup, mobile/other languages,
production Providers, paid APIs and real credentials were not used.
