# Jev Classifier (`typesafe.jev-classifier`)

Built-in (disabled by default) Loom plugin providing the TypeSafe Jev `JevClassify` tool for Agent mode (`choice`, `score`, `bool`) using `@pi-desktop/plugin-sdk` (`agent.tool.register`, `net.fetch`, `net.anyHost`). Enable it on demand under **Extensions → Installed → Disabled** and configure `enabled`, `baseUrl`, and `apiKey` in its native settings modal.

## Permissions

- `agent.tool.register`: Registers the `JevClassify` tool in Agent mode while enabled and configured.
- `net.fetch` scoped to `api.typesafe.ai` plus `net.anyHost`: Calls `https://api.typesafe.ai/v1/systemone` or a user-configured custom Base URL with `model: "jev-latest"`.
