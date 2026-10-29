# Ticket 08: complete isolated Python Read Turn

Date: 2026-10-29, Asia/Shanghai.

## Candidate and scope

- Worktree: `/Users/gml/.codex/worktrees/python-project-groups/Loom`.
- Branch: `codex/python-project-groups`.
- Base HEAD: `2724df118a4e1704f8111aa48e98cfbf56268cc3`.
- Candidate: uncommitted worktree changes, including the preexisting migration.
- Source/doc fingerprint: `review-round-3.json`, 42 files, SHA-256
  `7490364315c3a6f6f9f314da6099f3db51292ab6112bdb4d9a0c21b8ad376585`.
- Environment: macOS Darwin arm64, Node v24.21.0, Python 3.14.7, existing
  workspace dependencies and Python virtual environment. No dependency install.
- Base main: no local `origin/main` ref; no fetch/rebase or PR integration
  candidate was created. These are dirty-worktree acceptance results, not
  remote-main landing approval.

The normal installed Read Turn startup remains unchanged. The Python path is an
isolated development entry: Renderer -> production Preload -> existing Main IPC
-> Python gRPC. Renderer neither opens SQLite nor connects to gRPC. The fixture
renderer CSP forbids network connections. Host authentication and leases stay in
Main; Snapshot does not expose them.

## Implemented behavior

- Main adapter routes session create/list/get, agent prompt/abort/status,
  pendingInteractive and toolResolvePermission through existing IPC handlers.
  Events use the existing `IPC.event.agentMessage`.
- Real Agent Runtime requests Read through authenticated Main admission and
  Python's scope, capability, cancellation and lease gates.
- Deny, allow-once, allow-session, revocation and stale approval handling retain
  Host authority. Main cannot silently regrant a revoked session capability.
- Atomic Snapshot includes committed transcript and Turn states. Main overlays
  only the active live tail for reload. Restart fences unfinished work.
- Cancellation waits for Runtime agent_end and commits final assistant/tool/
  usage before publishing renderer completion. Runtime disconnect preserves
  staged output in a failed Turn while Host remains reachable.
- Tool transcript retains toolCallId, toolName, args, result, isError and error
  classification. Ordinary Read errors remain failures, distinct from denial.
- Turn usage unions physical operation identities. An additive terminal
  `UiMessage.turnUsage` carries the aggregate through transcript recovery;
  per-request `usage` and throughput remain unchanged.
- Project Group routing remains fail closed after Host exit, restart and failed
  startup following prior ownership. Ownership intent persists before import.
  Desktop timestamps explicitly map to/from protobuf `*AtMs` fields.

## Verification

| Command / surface | Result | What it proves |
| --- | --- | --- |
| `apps/python-host/.venv/bin/python -m pytest apps/python-host/tests -q` | 92 passed | Durable tool success/error fields, retry/restart, identity rollback, ordered Snapshot transcript, authenticated session listing/counts and prior Host behavior |
| `node --test apps/desktop/test/project-group-host.test.mjs apps/desktop/test/python-project-group-wire.test.mjs apps/desktop/test/isolated-session-launch.test.mjs` | 11 passed | Routing failure gates, real protobuf timestamp roundtrip and cold-start ownership persistence |
| `node --test apps/desktop/test/python-read-turn-usage.test.mjs apps/desktop/test/transcript-summary.test.mjs apps/desktop/test/latest-turn-context.test.mjs apps/desktop/test/assistant-turns.test.mjs apps/desktop/test/transcript-projection.test.mjs` | 50 passed | Turn aggregates, request context, visible/hidden selection, cancellation/failure and existing transcript projection behavior |
| `pnpm --filter @pi-desktop/shared exec vitest run src/message-usage.test.ts src/event-usage.test.ts` | 14 passed | Operation deduplication, event attribution and existing accounting contracts |
| `pnpm --filter @pi-desktop/shared build` | Passed | Additive shared type compiles |
| `pnpm --filter @pi-desktop/desktop typecheck` | Passed | Main and renderer compile against the contract |
| `node scripts/e2e-python-read-turn.mjs` | 11 scenarios passed | Full isolated Renderer/Preload/Main/Python path; see results.json |
| `node scripts/e2e-python-host-project.mjs` | Passed | Actual ProjectsPage/Main/Python path and restart |
| `pnpm test:e2e:python-host` | Passed | 2 process cleanup regressions and real Node/Runtime/Host fixture slice |
| `pnpm test:e2e:python-host-electron` | Passed | Full Desktop electron-vite build and Electron/Runtime/Host fixture slice |
| `rtk proxy pnpm lint` | Passed | Configured Biome scope (132 files) and style-token checks; not every new file is included by that configuration |
| `git diff --check` | Passed | No whitespace errors in tracked changes |
| Native AI-simulated usability walkthrough | UI path passed; manual runner teardown anomaly recorded | Approval, completion, reload and usage breakdown; see USABILITY.md |

Python and Project Group checks ran after their final source changes; subsequent
changes were confined to transcript usage projection, typed errors and fixtures.
Node/Electron Host E2E, renderer accounting regressions, typecheck and lint were
rerun after those final code changes.

Failing regression evidence preceded the usage repair: hidden selection produced
6 instead of 15 tokens; a cancellation without a visible terminal assistant left
the preceding 15-token capsule instead of showing the new 9-token total. Both now
have automated capsule assertions before/after reload. A unit regression also
covers an earlier visible selection without double counting, and verifies latest
request context remains 6 while turn total is 15.

## Independent review

Three read-only rounds by fresh-context reviewer Plato. Historical inputs are
`review-input.json`, `review-round-2.json` and `review-round-3.json`.

| Round | Finding | Disposition |
| --- | --- | --- |
| 1 | P1: cold Main restart could lose Python ownership and fall back to Rust | Persist ownership intent before import; conservative pre-marker database detection; cold-start regression passes |
| 1 | P2: desktop timestamps did not match protobuf field names | Explicit mapping in both directions; real wire regression passes |
| 1 | P2: multiple physical requests overwrote Turn usage | Existing addUsage/usageForEvent operation ledger; durable 15/9 assertions pass |
| 1 | P2: ordinary tool errors were marked as permission denial | Only PERMISSION_DENIED sets denied; missing-file failure/reload assertion passes |
| 2 | P2: capsule omitted hidden request usage; aggregate overwrite would harm context/double count | Distinct terminal turnUsage, operation-union summary, per-request usage preserved; renderer and native/Electron regressions pass |
| 3 | No remaining actionable findings | Reviewer confirmed all 42 file hashes and independently passed 47 related renderer checks; inspected the 11-scenario Electron PASS artifact |

The reviewer did not independently rerun Electron, Python, typecheck, build or
lint in round three. Those remain the executing agent's recorded evidence.
The final source/doc files still match the reviewed fingerprint; completion
ticket and evidence records were added afterward.

CodeVault query `6f30fec78e0c43d6a2d0bdb4fd8c1e23` informed the durable projection
decision: authoritative Python SQLite Snapshot, stable message identity and
committed terminal projection, without a second journal. The local usage decision
was recorded as adapted. No CodeVault implementation was copied.

## Anomalies and remaining boundaries

- One earlier process-cleanup regression transiently exited 1 instead of 0.
  Its isolated retry and subsequent complete Host Node E2E reruns passed.
  No runner implementation was changed; the transient is not a proven baseline
  defect or a claim of repeatable success on every invocation.
- Final manual-window closure caused a runner `kill EPERM`; no fixture process
  remained at inspection. Automated Read Turn/Host runners and cleanup tests
  passed. See USABILITY.md.
- Build emitted large-chunk warnings; project harness emitted import.meta/CJS
  warnings; macOS Electron emitted sandbox-extension diagnostics. Passing
  commands are reported above without treating warnings as release acceptance.
- Real Providers, paid APIs, actual credentials, installed-user profiles,
  packaged deployment and Windows were not exercised. Unix socket tests do not
  certify Windows. Text-only isolated entry excludes attachments, transcript
  replacement/regeneration, voice, other tools and queue dispatch.
- No new worktree, Git reinitialization, primary-checkout edits, commit, push or
  merge. Existing uncommitted work remains preserved.
