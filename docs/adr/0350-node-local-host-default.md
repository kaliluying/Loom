# ADR 0350: Make Node Local Host the default

- Status: Superseded by ADR 0351; retained as a historical record
- Date: 2026-12-19
- Supersedes: ADR 0349's initial Python-default rollout policy

## Context

The Node Local Host implemented the HostControl gRPC v1 contract and opened the
existing SQLite v21 profile. This ADR recorded the staged cutover while the
previous Host implementation was still present for release qualification.

## Decision

1. Select Node as the default Local Host on supported macOS and Linux desktop
   launches.
2. Preserve the single-host ownership rule. The selected Host alone opens
   python-host/host.sqlite; no dual writes, schema change, or data copy is
   introduced by the cutover.
3. Complete retirement of the previous Host runtime, launcher, packaging, CI,
   and parity paths under ADR 0351 before the Node-only release.

## Consequences

ADR 0351 supersedes this staged rollout. Current builds ship only Node Local
Host. The legacy python-host data directory name remains for existing SQLite
profiles, and does not identify a runtime.
