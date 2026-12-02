# Agent Migration (`loom.agent-migration`)

Official on-demand migration plugin for **loom**. Imports historical sessions, model/provider configurations, MCP servers, and skills from external local AI tools without keeping one-time migration parsers inside desktop Core.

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

## Package & Load Locally

```bash
pnpm pi-plugin check examples/plugins/agent-migration
pnpm pi-plugin pack examples/plugins/agent-migration
```
