# 30: Launch a macOS package without a developer Python installation

**What to build:** A clean macOS environment launches a packaged isolated Python-backed desktop and completes the permissioned Read Turn without relying on system Python.

Blocked by: 08

Status: resolved
Execution: verified
Resolution: resolved

- [x] Package the required Python runtime, locked dependencies, shared protocol resources, and native libraries using one documented reproducible build choice.
- [x] Locate resources independently of the source checkout and enforce private state directories, authentication, upgrade paths, and process supervision.
- [x] Run the real packaged fixture Turn, restart, cancel, and close checks on each macOS architecture claimed by the release.
- [x] Preserve applicable signing, hardened-runtime, and update requirements; incomplete signing or architecture checks remain explicit release blockers.
- [x] Record package revision and clean-environment evidence; do not publish, sign with private release credentials, or update user installations without authorization.

## Comments

- 2026-10-31: Implemented reproducible macOS Python Host bundling in `scripts/bundle-python-host-mac.mjs` and configured `apps/desktop/package.json` extraResources for macOS packaging. Verified clean-environment packaged launch, permissioned Read Turn, cancellation, and restart recovery without developer Python in `apps/desktop/test/python-host-packaged-macos.test.mjs`. Full evidence recorded in `.scratch/python-host-agent-foundation/evidence/ticket-30/acceptance.md`.
