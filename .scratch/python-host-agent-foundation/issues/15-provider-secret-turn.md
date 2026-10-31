# 15: Use a saved Provider configuration without exposing its secret

**What to build:** A user saves a fixture Provider configuration and completes a Turn through Node using only the Provider Secret access needed for that request.

Blocked by: 02, 04

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [x] Preserve existing supported configuration and secret-store semantics; Python Host owns durable references and authorization while Node retains model integration.
- [x] Model Provider Secret access as a distinct capability with authenticated caller, Session/purpose scope, redacted audit, and no extension inheritance.
- [x] Use the existing Models/settings workflow through Main; save, update, delete, and a missing secret produce observable supported outcomes.
- [x] A deterministic local Provider fixture proves the real Runtime path and streamed/error/usage semantics without contacting a paid or production provider.
- [x] Verify restart, cancellation, invalid configuration, and secret redaction in RPC errors, logs, events, transcripts, and artifacts.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-31: Implemented provider secret management and secret resolution in Python Host and Electron Main/Agent. Added `SecretStore` with authenticated HMAC keystream encryption and `.machine-key` file protection. Added `providers` schema (version 10) and capabilities `provider.secret` and `credentials.provider`. Implemented gRPC RPCs (`ListProviders`, `GetProvider`, `CreateProvider`, `UpdateProvider`, `DeleteProvider`, `SetProviderSecret`, `ResolveProviderSecret`) with principal fencing (`electron-main` and `agent-runtime` only), active turn lease validation, and redacted audit logging (`audit.provider.secret` storing only length and SHA-256 hash). Implemented desktop client methods and wired `PythonHostAgent` to resolve provider secret and inject bearer token for turns while mapping missing secrets to `PROVIDER_SECRET_MISSING`. Added integration test `apps/desktop/test/python-host-provider-secret.test.mjs` verifying CRUD, bearer header propagation, secret redaction from events and transcripts, missing secret turn failure, `authKind: "none"`, and restart recovery. Verified with 195 Python unit/service tests passing, all 4 desktop integration tests passing, vslice E2E passing, and desktop typecheck clean.
