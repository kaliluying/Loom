# 28: Upgrade MCP and plugin configuration and private storage

> **Superseded:** Do not implement. ADR 0348 does not import Rust MCP, plugin,
> or credential state. Existing Python Host data continues to upgrade in place.

**Historical proposal:** After upgrade, a user can open an existing fixture
plugin and invoke its configured MCP tool without losing their private state or
widening permissions.

**Blocked by:** 18: Invoke one MCP tool with its own Principal and supervised lifecycle, 20: Preserve plugin commands, panels, enable/disable, and private state, 26: Upgrade an existing project and conversation without losing data.

**Status:** Superseded by ADR 0348.

- [ ] Map existing installed-plugin identity, enable state, version metadata, per-plugin storage, MCP configuration, and credential references.
- [ ] Re-evaluate authorization against the new Principal model; never silently convert legacy approval into broader Session or credential capability.
- [ ] Reuse checkpointed single-writer migration and demonstrate interruption, retry, corrupted input, and supported restore without duplicate processes.
- [ ] Open the migrated panel, run its permitted tool, deny an undeclared request, disable it, and restart using actual internal integration.
- [ ] Use copied state and artificial credentials only; retain existing extension compatibility or document an explicitly approved migration exception.
