# Agent Migration (`loom.agent-migration`)

Official built-in (disabled by default) migration plugin for **loom**. Imports historical sessions, model/provider configurations, MCP servers, and skills from external local AI tools on demand without running at startup or keeping one-time migration parsers inside desktop Core.

## Enabling

Open **Extensions → Installed → Disabled**, enable **Agent Migration**, and click **Open panel**.

## Supported Sources

- **Sessions**: Claude Code (`~/.claude/projects`), Codex (`~/.codex/sessions`), OpenCode (`~/.local/share/opencode/storage`), Pi (`~/.pi/agent/sessions`)
- **Model Configs**: CC Switch (`~/.cc-switch`), Claude Code, OpenCode, Codex, Pi
- **MCP Servers**: Claude Desktop, Claude Code, Cursor (global & workspace), Codex, OpenCode
- **Skills**: Claude Code (`~/.claude/skills` & `<workspace>/.claude/skills`), Pi (`~/.agents/skills` & `<workspace>/.agents/skills`)

## Permissions

- `ui.panel` — renders the migration workbench window (`panel.html`)
- `session.import` — imports converted sessions into declared `sessionSources`
- `project.create` — creates or reuses durable project records for imported sessions
- `config.import` — asks host-owned consent before scanning external tool directories and writes imported providers, MCP servers, and skills without exposing existing loom API keys

## Verify Locally

```bash
pnpm pi-plugin check apps/desktop/resources/plugins/loom.agent-migration
pnpm pi-plugin pack apps/desktop/resources/plugins/loom.agent-migration
```
