# ADR: Extract External Agent Migration into an On-Demand Official Plugin

- Status: Accepted
- Date: 2026-12-02

## Context

Loom previously bundled four built-in external AI-tool importers inside Electron Main (`apps/desktop/electron/main/importers/`), `packages/shared/` (`model-config-import.ts`, `external-import.ts`), and inline Settings panels (`ModelConfigPage`, `AgentMcpPage`, `AgentSkillsPage`):

- **Sessions** from Claude Code, Codex, OpenCode, and Pi
- **Model/Provider configurations** from CC Switch, Claude Code, OpenCode, Codex, and Pi
- **MCP servers** from Claude Desktop, Claude Code, Cursor, Codex, OpenCode, and ChatGPT Desktop
- **Skills** from Claude Code and Pi

Maintaining format-specific parsers for fast-moving third-party tools inside desktop Core increases core maintenance overhead, couples Settings UI and IPC contracts to external config formats, and keeps one-time migration code resident in every installation.

At the same time, migrating provider credentials, MCP servers, and skills requires a narrow privilege boundary:
1. A migration plugin must not gain unrestricted filesystem read/write powers or learn existing Loom API keys stored in the OS keychain.
2. Users should still keep a one-click scan workflow with explicit host-owned consent before external tool directories (`~/.claude`, `~/.codex`, `~/.config/opencode`, `~/.pi`, `~/.cursor`, `~/.cc-switch`, etc.) are scanned.

## Decision

1. **Move all four external importers out of Core** into a built-in official plugin at `apps/desktop/resources/plugins/loom.agent-migration/` (`loom.agent-migration`) with `"enabledByDefault": false`, so it is immediately discoverable in **Extensions → Installed → Disabled** and stays idle with zero startup process overhead until the user enables it on demand.
2. **Add a minimal-privilege high-risk Plugin SDK permission `"config.import"`** and `pi.migration` host namespace (`requestExternalScanConsent`, `importProviders`, `importMcpServers`, `importSkills`):
   - `requestExternalScanConsent` displays a host-owned native consent dialog mapping allowlisted source IDs to host-owned directory descriptions and grants session-scoped consent that is revoked on plugin unload, disable, or crash.
   - `importProviders` performs secret-aware deduplication (`baseUrl`/`apiStyle`/`vendorKey` + secret equality) inside Electron Main so existing Loom API keys are never exposed to plugins.
   - `importMcpServers` and `importSkills` route writes through Python Host RPCs (`mcp.upsert`, `mcp.setEnabled`, `skills.import`) with bounded batch sizes and path-root checks inside authorized external skill directories.
   - `loom.agent-migration` combines `"config.import"` with existing `"ui.panel"`, `"session.import"`, and `"project.create"` permissions and declares zero network permissions (`net.fetch` omitted).
3. **Remove Core external importer code and inline Settings import panels**, while preserving manual MCP JSON paste (`packages/shared/src/mcp-import.ts`) and manual Skill folder/file import in Core Settings.

## Consequences

- Desktop Core drops legacy external importer scanners, IPC channels, shared model-config import parsers, and inline Settings import panels, reducing maintenance surface and Core coupling to third-party tool storage formats.
- Users who want to migrate from Claude Code, Codex, OpenCode, Pi, Cursor, ChatGPT Desktop, or CC Switch can simply enable the built-in `loom.agent-migration` extension on demand without inflating default Core UI or startup processes.
- Future upstream format changes in third-party AI tools can be updated independently in the migration plugin without modifying Electron Main or Python Host.
