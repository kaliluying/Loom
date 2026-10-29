# 28: Upgrade MCP and plugin configuration and private storage

**What to build:** After upgrade, a user can open an existing fixture plugin and invoke its configured MCP tool without losing their private state or widening permissions.

Blocked by: 18, 20, 26

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Map existing installed-plugin identity, enable state, version metadata, per-plugin storage, MCP configuration, and credential references.
- [ ] Re-evaluate authorization against the new Principal model; never silently convert legacy approval into broader Session or credential capability.
- [ ] Reuse checkpointed single-writer migration and demonstrate interruption, retry, corrupted input, and supported restore without duplicate processes.
- [ ] Open the migrated panel, run its permitted tool, deny an undeclared request, disable it, and restart using actual internal integration.
- [ ] Use copied state and artificial credentials only; retain existing extension compatibility or document an explicitly approved migration exception.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
