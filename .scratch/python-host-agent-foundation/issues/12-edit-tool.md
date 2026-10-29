# 12: Apply a guarded Edit and preserve concurrent user changes

**What to build:** An approved Turn edits an existing workspace fixture and reports conflicts instead of overwriting a changed file.

Blocked by: 11

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Preserve the existing supported Edit matching and error semantics while enforcing Host ownership, capability, and path policy.
- [ ] Guard the expected original content or revision so concurrent user changes produce an explicit conflict.
- [ ] Identical committed retries return the original result; failures around the filesystem effect follow the Write Unknown Outcome policy.
- [ ] Show success, no match, ambiguous match where supported, permission denial, cancellation, and conflict in the existing result surface.
- [ ] Cover restart, retries, symlink replacement, and concurrent modification using actual temporary files.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
