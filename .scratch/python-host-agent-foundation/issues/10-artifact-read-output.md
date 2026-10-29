# 10: Retrieve a large Read result as an immutable Artifact

**What to build:** A Turn can obtain a large or binary fixture result by Artifact identity while inline tool output and control-plane memory stay bounded.

Blocked by: 07

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Persist immutable Artifact identity, byte size, content hash, ownership, and bounded metadata; do not place generated artifacts in the project workspace.
- [ ] Use a bounded retrieval interface that revalidates Session/Principal scope and rejects missing, corrupted, or unauthorized artifacts.
- [ ] Integrate retrieval and preview with existing tool-result consumers through Main; small Read results retain their existing behavior.
- [ ] Exercise restart, partial retrieval, size limits, cancellation, and denied cross-Session access through the real process boundary.
- [ ] Define storage lifetime for the owning Session and clean temporary incomplete outputs without deleting unrelated data.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
