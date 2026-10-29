# 13: Search an authorized workspace with Glob and Grep

**What to build:** A Turn discovers files and searches fixture content through Host-authorized Glob and Grep without expanding its Read scope.

Blocked by: 10

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Preserve existing ignore behavior, canonical path restrictions, result ordering where contractual, and supported search options.
- [ ] Bound file count, content bytes, lines, runtime, and result payloads; signal truncation accurately and use Artifacts only where the existing output policy calls for them.
- [ ] Apply the Runtime Principal, grant, lease, cancellation, and audit rules to each search request.
- [ ] Demonstrate successful search, empty results, excluded paths, denied scope, cancellation, and duplicate request recovery through the shared Main/Runtime path.
- [ ] Use real fixture trees, including symlink escape and large-result cases; no production workspace is searched.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
