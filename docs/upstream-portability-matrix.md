# Upstream portability matrix

How much of `vastsa/PI-Desktop` since the Loom baseline can be reused, and what
each item costs here.

## Measured inputs

- Baseline: Loom imported PI-Desktop on 2026-10-29, which is upstream ≈ `v0.21.0`
  (released 2026-10-24).
- Upstream now: `v0.25.0-beta.3` (2026-12-09), 1,696 commits and 107 `feat`
  commits since 2026-10-29.
- Runtime: upstream pins `@earendil-works/pi-*@1.8.0`; Loom was measured at
  `1.7.0` and has since moved to `1.9.0` (#12). Upstream is two releases behind
  on the runtime it builds on.
- Divergence that matters: upstream owns persistence in Rust
  (`crates/host-core`, `rusqlite`) and remote hosts through RACP
  (`packages/racp`, `apps/pi-host`). Loom replaced both with
  `apps/node-host`. Every upstream host-side commit is reference behavior
  only, not a cherry-pick.

Effort scale:

| Size | Meaning |
| --- | --- |
| S | ≤ 300 LOC, no new boundary, renderer or one service file |
| M | 300–1,000 LOC, or one new RPC/settings surface |
| L | 1–2 weeks, new host table/RPC or a new inbound network boundary |
| XL | 3+ weeks, new OS capability or a cross-cutting state model |

## Matrix

| # | Capability | Upstream location | Loom today | Boundary it crosses | Effort |
| --- | --- | --- | --- | --- | --- |
| 1 | pi runtime 1.7 → 1.9 | `packages/agent-runtime/package.json`, `patches/@earendil-works__*@1.8.0.patch` | done (#12): `1.9.0` + 3 rebased patches | agent runtime + `pi-upstream-*` contract tests + Windows shell spawn | M (done) |
| 2 | LAN WebUI phone companion | `src/features/lan-webui` (6 files, 565 LOC), `electron/main/lan-webui` (4 files, 1,944 LOC), `resources/lan-webui` assets, 6 ADRs under `docs/adr/lan-webui-*` | absent | Node main + WebSocket + static assets; no Rust, but a new inbound network + pairing boundary | L |
| 3 | Computer Use | `src/features/computer-use` (334), `electron/main/computer-use` (679), `packages/computer-use`, `crates/host-core/src/computer/*`, ADRs 0342/0344/0347 | supported (macOS native via Swift Helper daemon + UDS JSON-Lines, ADR 0353) | OS screen capture + input injection + permissions + audit, owned by `@loom/node-host` + `com.loom.computer-use` | XL (done) |
| 4 | User-defined staged Modes | `src/features/modes` (15 files, 2,865), `runtime/mode-*.ts` (2,170), `crates/host-core/src/mode_runs/*` | only the permission mode (`ask`/`accept-edits`/`auto`) and `plan`/`goal` proposal kinds | new persisted run model in the Python Host + orchestration + editor UI | XL |
| 5 | Persistent session Goal | `src/features/goals` (836), `runtime/goal-*.ts` (257), `crates/host-core/src/session_goals/*` | `goal` exists only as a proposal kind (`packages/shared/src/types/plans.ts`) | new host table + RPC + resumption, interacts with scheduled runs | L |
| 6 | Subagent collaboration UI | composer `@agent` routing, presence bar, queued worker reports, spawn thinking level, sidebar worker groups | `session.collaboration.*` RPC and `SubagentTab` exist; no `@agent` mention, no presence bar, no queued reports | runtime events + renderer, host side already present | M |
| 7 | Plugin platform expansion | `plugin-sdk`: `context-cards.ts`, `localized-string.ts`; `src/features/plugin-pages`; `pi.official-enhancements` bundle 0.14.1; marketplace paging; host type scale; reasoning-effort binding; launcher; selection→panel | SDK missing both modules; no plugin pages; bundles only browser/file-manager/migration/roundtable/jev | S for type scale + reasoning-effort, M for pages/paging, L for scoped session events and model context (host-gated), L for official-enhancements | S–L |
| 8 | Transcript redesign | fold long prompts and reasoning, thinking excerpts, floating session context card, compaction disclosure, turn/session cost, transcript image lightbox, native edit menu | chat 91 files / 15,880 LOC vs upstream 122 / 19,133; has `ActivityGroup`, `SubagentDetail`, `GeneratedImageViewer`, `ShowThinkingRow`; no session context card, no prompt/reasoning folding, no turn cost, no transcript image lightbox | renderer + shared types; cost needs turn usage history | M per cluster, S for lightbox/cost |
| 9 | Typography axes + code font | interface/reply/code split, independent code font, host type scale to plugin views | single `FontFamilyRow` + `FontSizeRow` | settings + CSS variables + plugin variables | S |
| 10 | Composer TTFT/TPS | runtime metrics + functional placeholder hints | stream timestamps not surfaced | runtime event timing + composer display | S–M |
| 11 | Background Bash continuation | opt-in resume after a background job; `Bash` yields after the initial wait | `pi_host/background_tasks.py` exists, no continuation policy | agent runtime + host + setting | M |
| 12 | Browser tab mute | toolbar mute per tab | `electron/main/browser-view.ts` exists, no mute | electron main + work-panel UI | S |
| 13 | File Manager upgrade | `resources/plugins/pi.file-manager` at 0.14.0-pi.2 + 4 patches + SSH agent ADR | 0.9.1-pi.1 + `patches/file-manager-search-theme.patch` | plugin bundle + patch re-apply + rebase the local theme patch | S–M |
| 14 | Release update cards | `src/features/updates` (10 files, 2,137) | none; only `shared/changelog*` | renderer + live settings | M |
| 15 | Native editing context menu | OS-level copy/paste menu for editable text | only `frameless-system-menu.ts` (window chrome), no editable-text menu | electron main + preload | S |

## Not portable

These upstream areas changed heavily since the baseline and cannot be applied
here without a Python rewrite. Treat them as behavior specifications.

- `crates/host-core`: config sync, outbox, file batches, plans, plugin sessions,
  usage, `mode_runs`, `session_goals`, `computer`, storage perf and hardening.
- Remote hosts: `packages/racp`, `apps/pi-host`, `docs/adr/0205`, `0285`, `0286`,
  `0292`, `0326`, `0327`.
- Host-side security fixes that live only in Rust or in `apps/desktop` wiring to
  Rust RPC (`host-core` credential denylist, audit redaction, tool process-tree
  cleanup).

## Suggested order

1. **Phase 0 — runtime gate (done).** pi 1.9 landed in #12 with its three
   breaking changes handled (`getShellConfig().commandTransport` has no caller,
   `SessionManager.open` only opens existing sessions, `openrouter-images` →
   `openrouter-chat-images`), and the `pi-upstream-*` contract tests reflect the
   new version. Everything else lands on top.
2. **Phase 1 — S items.** Typography axes + code font, browser tab mute, native
   edit menu, transcript image lightbox, update cards.
3. **Phase 2 — M items by value.** Subagent collaboration UI (best
   value/effort ratio), transcript folding and context card, plugin pages +
   type scale + marketplace paging, TTFT/TPS, File Manager 0.14.
4. **Phase 3 — L items with an ADR.** Session goal, then LAN WebUI (security
   review first: inbound interface allow-list, pairing, tool-approval parity).
5. **Phase 4 — XL items.** User modes and Computer Use; both need a new host
   capability model and an ADR before code.

Already present at the baseline and needing no port: the radial context menu
(`RadialMenu.tsx` is byte-identical to upstream), scheduled runs, worktree and
project groups.

## Verified against

Counts above were measured on 2026-12-10 from `gh api` commit/release listings
and a `--depth 1` clone of upstream `main`. Upstream release bodies are
cumulative, so per-version attribution of a given commit is approximate;
capability presence and LOC were read from the working tree.
