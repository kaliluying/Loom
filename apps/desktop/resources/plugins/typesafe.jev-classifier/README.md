# Jev Classifier (`typesafe.jev-classifier`)

Built-in (disabled by default) Loom plugin providing the TypeSafe Jev `JevClassify` tool for Agent mode (`choice`, `score`, `bool`) using `@pi-desktop/plugin-sdk` (`agent.tool.register`, `net.fetch`, `ui.panel`). Enable it on demand under **Extensions → Installed → Disabled**.

## Permissions

- `agent.tool.register`: Registers the `JevClassify` tool in Agent mode while enabled and configured.
- `net.fetch` scoped to `api.typesafe.ai`: Calls `https://api.typesafe.ai/v1/systemone` with `model: "jev-latest"`.
- `ui.panel`: Provides the key check and enable toggle UI (`Jev Classifier: Configure`).
