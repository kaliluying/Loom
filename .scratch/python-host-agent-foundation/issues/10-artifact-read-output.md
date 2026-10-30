# 10: Retrieve a large Read result as an immutable Artifact

**What to build:** A Turn can obtain a large or binary fixture result by Artifact identity while inline tool output and control-plane memory stay bounded.

Blocked by: 07

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [x] Persist immutable Artifact identity, byte size, content hash, ownership, and bounded metadata; do not place generated artifacts in the project workspace.
- [x] Use a bounded retrieval interface that revalidates Session/Principal scope and rejects missing, corrupted, or unauthorized artifacts.
- [x] Integrate retrieval and preview with existing tool-result consumers through Main; small Read results retain their existing behavior.
- [x] Exercise restart, partial retrieval, size limits, cancellation, and denied cross-Session access through the real process boundary.
- [x] Define storage lifetime for the owning Session and clean temporary incomplete outputs without deleting unrelated data.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-30: Local acceptance closed after two independent review findings were
  addressed. A synchronized real Host regression reproduced a cancellation
  defect; explicit worker cancellation now stops retrieval/creation and preserves
  rollback, cleanup and retry. Python 114 tests, focused Artifact 13 tests,
  Host/Runtime E2E, production Electron consumer E2E and Desktop typecheck passed.
  Native-window AI simulated Artifact/delegation walkthrough passed its scoped
  tasks. Round-2 read-only review found no remaining blocker. See
  [acceptance](../evidence/ticket-10/acceptance.md) and its source fingerprints,
  baseline failure, passing logs and review record. Changes remain uncommitted;
  remote-main, PR integration and installed-app validation are not claimed.
