# 30: Launch a macOS package without a developer Python installation

**What to build:** A clean macOS environment launches a packaged isolated Python-backed desktop and completes the permissioned Read Turn without relying on system Python.

Blocked by: 08

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Package the required Python runtime, locked dependencies, shared protocol resources, and native libraries using one documented reproducible build choice.
- [ ] Locate resources independently of the source checkout and enforce private state directories, authentication, upgrade paths, and process supervision.
- [ ] Run the real packaged fixture Turn, restart, cancel, and close checks on each macOS architecture claimed by the release.
- [ ] Preserve applicable signing, hardened-runtime, and update requirements; incomplete signing or architecture checks remain explicit release blockers.
- [ ] Record package revision and clean-environment evidence; do not publish, sign with private release credentials, or update user installations without authorization.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
