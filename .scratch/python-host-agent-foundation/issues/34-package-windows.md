# 34: Launch a Windows package with the authenticated local Host

**What to build:** A clean Windows environment launches a packaged Python-backed fixture desktop and completes a permissioned Read Turn without a developer environment.

Blocked by: 08, 33

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Bundle the required Python runtime, native modules, shared protocol resources, and desktop client with no silent network-transport fallback.
- [ ] Validate installed resource discovery, current-user private state, Runtime generation, process-tree termination, restart, and missing-runtime failure.
- [ ] Run actual packaged launch/read/deny/cancel/restart/exit checks and preserve applicable installer and update requirements.
- [ ] Record claimed architecture and Windows baseline; untested platforms or incomplete signing remain release blockers.
- [ ] This package smoke gate does not replace the full Windows capability parity gate before default cutover; no release publication is authorized.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
