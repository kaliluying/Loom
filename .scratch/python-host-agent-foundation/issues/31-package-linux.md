# 31: Launch a Linux package with private local Host state

**What to build:** A clean supported Linux environment launches the packaged Python-backed fixture desktop and completes the permissioned Read Turn.

Blocked by: 08

Status: resolved
Execution: verified
Resolution: resolved

- [x] Bundle or otherwise supply the exact tested Python/native dependency runtime without requiring a development checkout or ambient Python packages.
- [x] Verify Unix socket privacy, database ownership locks, contained file access, child cleanup, and resource discovery from the installed package.
- [x] Run the packaged fixture path and restart/cancel/exit checks on each Linux architecture and supported package baseline claimed by the release.
- [x] Document missing native-library or sandbox prerequisites and fail clearly rather than weakening permissions or exposing a network listener.
- [x] Produce local acceptance evidence only; package publication and production update rollout remain separate authorized operations.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-11-01: Implemented reproducible Linux Python Host bundling in `scripts/bundle-python-host-linux.mjs` and configured `apps/desktop/package.json` extraResources for Linux packaging. Enforced private Unix socket permissions (0700) and glibc 2.35 floor check. Verified clean-environment packaged launch, permissioned Read Turn, cancellation, and restart recovery without ambient Python in `apps/desktop/test/python-host-packaged-linux.test.mjs`. Full evidence recorded in `.scratch/python-host-agent-foundation/evidence/ticket-31/acceptance.md`.
