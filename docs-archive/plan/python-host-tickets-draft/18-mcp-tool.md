# 18: Invoke one MCP tool with its own Principal and supervised lifecycle

**What to build:** A Turn invokes a fixture MCP tool through Host admission and receives a bounded result, while disable or cancellation stops owned work.

**Blocked by:** 10: Retrieve a large Read result as an immutable Artifact, 16: Authorize outbound requests and purpose-bound credentials separately.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Launch the fixture MCP server out of process, validate its protocol input, and assign a distinct Principal and explicit capability ceiling.
- [ ] Keep connection configuration, MCP credential purpose, network access, tool admission, and audit under Host policy.
- [ ] Demonstrate successful tool invocation, malformed output, denied capability, timeout, connection failure, and restart recovery without automatic effect replay.
- [ ] Disable, project switch, Host shutdown, and cancellation close streams and terminate owned processes according to documented lifecycle.
- [ ] Use the real existing MCP integration path and one artificial server; third-party credentials and production servers are excluded.
