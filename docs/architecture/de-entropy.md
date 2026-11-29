# Architecture de-entropy progress

This branch holds 63 behavior-preserving refactors. Each commit moves one duplicated rule onto the module that already owned it, then deletes the copy.

## Landed

- refactor(desktop): move plugin host notes out of the runtime
- refactor(desktop): move plugin setting checks out of the runtime
- refactor(desktop): share one project path normalizer
- refactor(desktop): share one localStorage reader
- refactor(agent-runtime): share proxy socket piping
- refactor(desktop): share plugin rate-window counting
- refactor(desktop): use the logger broken-pipe check
- refactor(desktop): share work-panel chat width parsing
- refactor(desktop): share session order helpers
- refactor(desktop): share session queue replacement
- refactor(shared): share one plain-object guard
- refactor(desktop): share MCP string-list parsing
- refactor(desktop): share plugin protocol not-found responses
- refactor(shared): share path containment checks
- refactor(desktop): share transfer byte formatting
- refactor(shared): share catalog entry merging
- refactor(plugin-sdk): share relative path rejection
- refactor(desktop): drop the plugin setting validation forwarder
- refactor(desktop): share importer content text
- refactor(shared): share HTML escaping
- refactor(shared): use one model wire id comparison
- refactor(shared): share provider alias matching
- refactor(shared): use one record guard in tool artifacts
- refactor(agent-runtime): share speech error construction
- refactor(shared): share invalid-argument errors
- refactor(shared): share the record type guard
- refactor(agent-runtime): use the shared thinking-level map
- refactor(agent-runtime): use the shared provider alias
- refactor(desktop): use the shared permission mode check
- refactor(desktop): use the shared UTF-8 byte length
- refactor(desktop): share pointer drag arming
- refactor(desktop): share session queue head and clear
- refactor(agent-runtime): share native session hashing
- refactor(agent-runtime): share checkpoint user text
- refactor(agent-runtime): share empty file operations
- refactor(desktop): share coded error construction
- refactor(desktop): share vendor key normalization
- refactor(desktop): share non-negative number checks
- refactor(desktop): share store listener subscribe
- refactor(desktop): share the plain record check
- refactor(desktop): use the shared record check for live audio
- refactor(desktop): share absolute path detection
- refactor(desktop): reuse coded errors in speech
- refactor(desktop): use the shared record guard in the sidebar
- refactor(agent-runtime): use one record guard
- refactor(desktop): use the shared record guard in the renderer host
- refactor(desktop): share four more record guards
- refactor(desktop): use the SDK loopback host check
- refactor(desktop): share two more store subscriptions
- refactor(host-runtime): use the shared record guard for intent
- refactor(desktop): share the project display name
- refactor(desktop): share the path project name
- refactor(desktop): reuse the path project name for imports
- refactor(shared): share endpoint URL comparison
- refactor(desktop): share deployment suffix stripping
- refactor(desktop): share session queue removal
- refactor(desktop): share the insecure endpoint switch
- refactor(shared): use the shared record guard for RPC errors
- refactor(agent-runtime): use the shared record guard for local errors
- refactor(desktop): use the shared record guard in the model catalog
- refactor(python-host): share the workspace tool result
- refactor(python-host): share UTC timestamp formatting
- refactor(python-host): share the capability store fixture

## Left on purpose

- toolResultFromUi stays split: the runtime handles MCP resources, delegation history normalizes legacy tool names per provider.
- safeJson copies differ in failure text, and some are used for equality.
- tool-call-dedupe treats arrays as records. The python host bridge does too.
- config-sync-preferences is compiled into a data URL by its test, so a relative import does not resolve there.
- voice-runtime does not depend on shared. Its four-line record check stays.
- Enum membership checks each name a different set. A shared helper would only forward.
- Byte formatting differs at the MB precision and at the zero case.
- Both refactor branches are on main: plugin-runtime-notes at e991d0d, tool-call-shaping at 4432937.

## Not done

- No ADR. These changes preserve behavior and add no new boundary.
- check-architecture.mjs already runs in CI. check-style-tokens.mjs runs from the desktop lint script.
