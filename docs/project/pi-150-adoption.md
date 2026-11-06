# Pi 1.5.0 adoption

## Scope

Upgrade Agent Runtime's `pi-agent-core`, `pi-ai`, and `pi-coding-agent`, plus
Desktop's `pi-ai` and `pi-mcp`, to exactly 1.5.0. Keep the whole Pi release
group aligned through the lockfile and exact release-age exclusions:
`pi-agent-core`, `pi-ai`, `pi-codemode`, `pi-coding-agent`, `pi-mcp`,
`pi-telemetry`, and `pi-tui`. No Host protocol, database schema, persisted
provider endpoint, permission policy, extension `VERSION` marker, or storage
ownership changes.

Official release notes: [Pi 1.5.0](https://github.com/earendil-works/pi/releases/tag/v1.5.0),
[pi-ai changelog](https://github.com/earendil-works/pi/blob/v1.5.0/packages/ai/CHANGELOG.md),
[pi-agent-core changelog](https://github.com/earendil-works/pi/blob/v1.5.0/packages/agent/CHANGELOG.md),
and [pi-coding-agent changelog](https://github.com/earendil-works/pi/blob/v1.5.0/packages/coding-agent/CHANGELOG.md).

## Compatibility work

- Rebase the three pnpm patches onto the published 1.5.0 package layouts and
  keep the same audited deltas: hosted-search streaming, replay and
  estimation; bounded Anthropic OAuth handling; DeepSeek reasoning replay and
  endpoint-scoped capability; local request errors; model-aware native session
  context estimation; and image degradation for tool results.
- Follow the 1.5.0 streaming rework instead of re-adding the old scratch
  fields. Upstream assembles tool-call arguments through
  `ToolCallArgumentsStream`, keeps Anthropic open blocks in a keyed map, and no
  longer stores `index`, `partialJson`, or `customInput` on content blocks, so
  the hosted-search block handling and delta forwarding are ported onto that
  structure. Partial stream deltas still degrade to empty strings instead of
  producing `undefined` frame content.
- pi-ai 1.5.0 no longer re-exports TypeBox. Agent Runtime imports `Type` from
  `typebox` directly; extension-facing `Type`/`Static`/`TSchema` imports keep
  resolving through pi-ai's compat entry, so the trusted-extension shim and its
  legacy `VERSION` marker are unchanged.
- pi-ai 1.5.0 validates tool arguments with `@earendil-works/pi-schema`.
  Desktop-owned tool schemas use plain JSON Schema constructs, so the removed
  TypeBox-only features (`Type.Refine`, `Type.BigInt`, `Type.Undefined`,
  codecs, `Format.Set` formats) are not in use and no schema behavior changes.
- Keep the pi-ai `serviceTier` pass-through for Fast mode (ADR 0334), endpoint
  projection, provider retry policy, MCP ownership, context projection,
  compaction, and session persistence unchanged.

## Explicitly unchanged

- Existing user data needs no migration. No persisted format, RPC, Plugin SDK,
  or permission contract changes.
- Desktop continues to own its model catalog overlays, default model selection,
  and endpoint projection. Upstream's move to models.dev v2 and its new default
  model do not change Desktop's model list or defaults.
- `pi-coding-agent` remains transitional; it is not the normal Desktop agent
  loop, compaction engine, or durable session store.
- Agent Runtime and subagents still set `attribution: null` while retaining
  pi-ai's versioned `User-Agent`. Native Pi sessions still follow
  pi-coding-agent's install-telemetry attribution setting.

## Validation

Validation ran from the dedicated request worktree based on `d88177f` (main at
task start, 2026-11-06), reusing the primary checkout's Python Host virtualenv
and Electron binary instead of provisioning a second runtime environment.

- Pi dependency and patch gates passed; all patch-hash fixture tests passed.
- `pnpm -r --filter '!@pi-desktop/docs' --if-present build` and the same
  `typecheck` run passed.
- `pnpm lint` and `pnpm docs:check` (87 locale pairs, 656 pages) passed.
- Agent Runtime: 112 files, 1,562 tests passed.
- Python Host: 295 tests passed through the reused virtualenv.
- Desktop: 4,281 tests passed, 3 skipped, 8 failures. The same suite on the
  primary checkout at 1.4.0 fails 15 tests, and every 1.5.0 failure is one of
  them, so none is a 1.5.0 regression; for example
  `TodoDock never reads the local host for remote or native sessions` fails
  identically at 1.4.0.
- Two stale 1.5.0 assertions were corrected rather than worked around: the
  Anthropic OAuth token test pinned pi's `User-Agent` to `1.4.0`, and the
  sidecar bundle test measured the entry file against esbuild's 500 KiB
  warning. The entry now absorbs undici and pi-ai provider data that upstream
  used to place in a statically imported chunk (871,992 bytes); the eagerly
  loaded JavaScript only moved from 1.29 MB to 1.34 MB while the lazy
  native-session/coding-agent half grew from 6.7 MB to 8.0 MB.
- No real provider credentials or live services were used.

## Rollback

Roll back the direct manifests, lockfile, exact release-age exclusions, three
patch files, version gates, and synchronized specs together. Never mix a
patched 1.4.0 package with the 1.5.0 release group.
