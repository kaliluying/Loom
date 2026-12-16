# ADR 0347: Retire Rust Host in favor of Python Host

- Status: Superseded in part by ADR 0348 and ADR 0349
- Date: 2026-11-03

## Context

The desktop migration now routes the local host responsibilities through the
Python Host. Keeping the Rust Host as a second implementation would preserve a
parallel persistence owner, build and release toolchain, and behavior surface.
The desktop must still preserve existing user data from Rust Host installations.

## Decision

Retire the Rust Host implementation, Cargo workspace, binary packaging, and
runtime/test entry points. The Python Host is the only local privileged Host on
supported macOS and Linux Desktop builds and is the exclusive owner of its
SQLite database. The Node pi Agent Runtime remains a separate process.

Existing `pi.sqlite` databases are migration inputs only. Electron takes a
consistent SQLite snapshot into `python-host/host.sqlite`; Python upgrades the
copy and imports legacy session transcripts. The original database and
transcripts are not modified or deleted. Incomplete or unrecognized migration
state fails closed and preserves both copies. This decision does not add local
Windows Host support or change the Python Host gRPC contract.

> Superseded by ADR 0348: the current application no longer imports Rust Host
> data. A data-root `pi.sqlite` and its legacy transcripts are ignored and left
> untouched; only `python-host/host.sqlite` is opened.
>
> Progressively superseded in part by ADR 0349: introduces an opt-in Node.js
> Local Host (`apps/node-host`) running in a dedicated Electron `utilityProcess`
> over the same `python-host/host.sqlite` v21 database and gRPC v1 control plane
> while retaining Python Host as the production default until cutover.

## Consequences

- Rust sources, Cargo manifests, Rust CI, and Rust release steps are removed.
- New host behavior has one implementation and one active persistence owner.
- Existing Rust data remains recoverable in its original location after migration.
- A Python Host regression can affect all local host responsibilities; Python
  unit and desktop integration coverage are release gates.
- The legacy Rust schema importer was later removed by ADR 0348.

## Supersedes

- ADR 0010: Use Rust as backend host core
- ADR 0011: Freeze host RPC, storage ownership, and mode defaults (transport and
  storage clauses only)
