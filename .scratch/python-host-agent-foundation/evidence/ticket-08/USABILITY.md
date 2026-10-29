# Ticket 08: isolated Read Turn usability walkthrough

Date: 2026-10-29, Asia/Shanghai.

## Method and scope

AI-simulated user walkthrough with prior implementation knowledge, not an
independent first-time user study. Native macOS Electron input, accessibility
inspection and screenshots were used against the isolated development window.
No real Provider, credentials, paid API or existing user profile was used.

The shell is a small fixture around the production Preload, existing Main IPC
handlers, ChatTranscript, PermissionCard, i18n and renderer event store. The
Provider is a deterministic loopback SSE fixture: its trigger phrase
`read through Python Host` is a test protocol, not natural-language model
understanding. The initial probe `read README.md` returned the fixture's ordinary
response; this is a fixture limitation, not evidence of a Read product defect.

## Representative task

1. Create a Session using **New session**.
2. Enter `read through Python Host`, then **Send**.
3. Inspect the running Read and approval card, including the relative file and
   temporary project path.
4. Choose **Allow once**.
5. Observe completion, the response, and the tool process disclosure.
6. Choose **Reload**; confirm the committed user/assistant transcript and
   completion remain.
7. Open the usage capsule; verify total 15, input 11 and output 4 tokens.
8. Close only the isolated acceptance window.

## Findings and dispositions

| Finding | Impact | Disposition and verification |
| --- | --- | --- |
| Fixture i18n escaped interpolation twice | Paths and accessible labels contained HTML entities | Matched production `escapeValue: false`; native permission path and usage labels retested |
| Fixture CSS styled every button | Production transcript controls inherited shell button borders/padding | Scoped shell CSS to header/form buttons; native permission and transcript controls retested |
| Capsule showed only 6 of the durable 15 tokens | Hidden tool-selection request disappeared from visible turn total | Added terminal `turnUsage` ledger while preserving per-request `usage`; operation deduplication prevents earlier visible fragments being counted twice; native reload and breakdown retested |

Final native evidence:

- `usability-usage-permission.png`: readable approval card, three decisions and
  running Read.
- `usability-usage-fixed-reloaded.png`: committed transcript and 15-token capsule
  after Reload.
- `usability-usage-breakdown.png`: 11 input + 4 output = 15 tokens.

Earlier `usability-*` screenshots document intermediate stages. In particular,
`usability-final-reloaded.png` predates the usage repair and shows the old
6-token symptom. It is not final acceptance evidence.

## Additional automated user paths

`results.json` records 11 Electron scenarios using production internal wiring:
denial, running reload with pending approval, single-request usage, approved
Read, narrated tool selection, missing-file failure, pending cancellation,
partial-stream cancellation, Provider failure, revoked session grant, Runtime
disposal, and Host disconnect/restart. Some scenarios cover multiple outcomes.
Capsule assertions cover 6, 15 and 9 tokens before and after reload.

## Limits and teardown

The walkthrough covers the isolated desktop slice, not full desktop navigation,
other tools, attachments, regeneration, voice, mobile, Windows, release packaging
or real model behavior. Accessibility-tree inspection is not a complete
accessibility audit.

Closing the final manual window completed the UI interaction but the shared
runner's process-group cleanup reported `kill EPERM` and exited 1. A subsequent
process inspection found no process for this fixture profile, Read Turn entry or
Python Host. This manual teardown anomaly remains recorded separately from UI
acceptance. The final automated Read Turn runner and both runner cleanup
regressions passed.
