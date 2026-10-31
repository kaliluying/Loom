# 13: Search an authorized workspace with Glob and Grep

**What to build:** A Turn discovers files and searches fixture content through Host-authorized Glob and Grep without expanding its Read scope.

Blocked by: 10

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [x] Preserve existing ignore behavior, canonical path restrictions, result ordering where contractual, and supported search options.
- [x] Bound file count, content bytes, lines, runtime, and result payloads; signal truncation accurately and use Artifacts only where the existing output policy calls for them.
- [x] Apply the Runtime Principal, grant, lease, cancellation, and audit rules to each search request.
- [x] Demonstrate successful search, empty results, excluded paths, denied scope, cancellation, and duplicate request recovery through the shared Main/Runtime path.
- [x] Use real fixture trees, including symlink escape and large-result cases; no production workspace is searched.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-30: Implemented Glob/Grep through Renderer/Preload/Main and authenticated Python gRPC using the existing workspace.read grant. Added ignore, sensitive-path, symlink, budget, cancellation, idempotency, lease, principal, audit, structured transcript, and Electron recovery coverage. Python Host tests 161 passed; targeted search/service tests 24 passed; Desktop typecheck passed; Host scenario and Python Host Electron E2E passed with a loopback fixture Provider. No real Provider, paid API, credentials, or production workspace used. Main/branch commit and remote integration remain governed by repository worktree policy; independent read-only subagent review was unavailable, so the final pass was performed by the main agent.
