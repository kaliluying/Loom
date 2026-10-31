# 19: Invoke a third-party plugin tool without inheriting Main authority

**What to build:** An installed fixture plugin contributes one Agent tool that executes within its declared capability ceiling and returns a bounded, recoverable result.

Blocked by: 10, 16

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [x] Run untrusted plugin execution out of process with an authenticated delegated Principal; never provide the Host bootstrap token.
- [x] Validate tool schemas and resolve declared permissions through the same Host admission and audit path used by built-in capabilities.
- [x] Use the real Plugin SDK and Runtime path; a forged Session/Principal, undeclared credential access, or out-of-scope resource is denied.
- [x] Demonstrate allowed invocation, refusal, plugin crash, cancellation, and Host restart with known or Unknown Outcome semantics for side effects.
- [x] Retain supported tool contracts and prove cleanup of this plugin process; marketplace and new plugin languages are excluded.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-31: Implemented third-party plugin tool admission and capability ceiling governance in Python Host and Electron desktop runtime. Added AdmitPluginTool gRPC RPC and host capability support (`plugin.call`, `credentials.plugin`). Enforced delegated principal boundaries (`plugin:<pluginId>`), blocking access to user credentials and browser actions while allowing plugin credentials when explicitly granted. Built admission and audit paths (`audit.plugin.call`, `audit.plugin.denied`) with idempotency key caching. Wired `PythonHostAgent` to register `pluginRuntime` tools, perform Host tool admission prior to execution, capture oversized results as Python Host artifacts, and propagate cancellation signals and session lifecycle cleanup. Added comprehensive Python test suite (`test_plugin_capability.py`) and Desktop integration test suite (`python-host-plugin.test.mjs`).
