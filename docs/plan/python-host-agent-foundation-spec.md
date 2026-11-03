# Python Host migration for a general Agent foundation

Status: Archived historical planning draft. Superseded by ADR 0347 and ADR
0348 after Python Host became the only supported Host and Rust data import was
retired.

> This document records the migration plan as it existed on 2026-10-29.
> Statements below that Rust Host is the current default, that Rust data must
> be migrated, or that Windows Host support remains a target of the current
> delivery do not describe the current product. Current behavior is defined by
> the baseline, Python Host specs, and ADR 0348.

Working tracker: [spec](../../.scratch/python-host-agent-foundation/spec.md).
Date: 2026-10-29
Intended triage label after tracker setup and test-boundary confirmation:
`ready-for-agent`

## Problem Statement

The project owner wants to use the imported PI-Desktop application as the
foundation for a general local Agent product, with Python as the language for
its privileged Host. The desktop already provides conversation, model,
workspace, and extension workflows worth preserving, but its normal startup
still depends on the Rust Host and its existing persistence and control
contracts.

A language replacement alone would leave the harder product problems
unresolved: identifying who may execute a capability, keeping approval scoped
to the right Session and project, supervising delegated work, preventing
duplicate effects after retries, and recovering trustworthy state after
disconnects or process failure.

The first isolated Python Host slice demonstrates an authenticated,
permissioned Read and durable recovery. It does not yet provide a complete
Agent foundation or justify changing the default desktop Host. The owner
needs one specification that captures the agreed target, preserves existing
user data and workflows, and separates that proven slice from the remaining
migration and release gates.

## Solution

Incrementally replace the privileged Rust Host responsibilities with a Python
Host while retaining the Electron desktop and the Node Agent Runtime. The
Python Host becomes the authoritative owner of durable Agent state,
capabilities, permissions, lifecycle, and recovery. Electron Main remains a
thin orchestrator and the sole direct Trusted Host Client; the Agent Runtime
continues to run the Agent Loop and model integration.

Use a versioned Protobuf/gRPC Internal Control Plane over local operating
system IPC. Keep extension access behind the Extension Plane. Model execution
as Session, Turn, Task, and ToolCall, with explicit Principals, scoped
Capability Grants, Execution Leases, idempotent requests, recoverable Event
Revisions, bounded outputs, and structured Audit Events.

Deliver successive vertical slices that remain runnable and testable.
Preserve the shipped desktop path until persistence migration, capability
parity, recovery, normal desktop integration, and distribution are validated.
Completion means users can perform the agreed existing local Agent workflows
through the Python Host and retain their data across upgrade and restart.
Passing the first Read scenario alone is not completion.

## User Stories

1. As a project owner, I want Python to implement privileged Host behavior,
   so that I can maintain and extend the local Agent foundation.
2. As a desktop user, I want my existing conversation and project workflows
   preserved during migration, so that I can continue using the application.
3. As a desktop user, I want my existing durable data preserved on upgrade,
   so that adopting the Python Host does not erase my history or settings.
4. As a desktop user, I want an interrupted migration to leave a recoverable
   application state, so that a failed upgrade does not require deleting data.
5. As a desktop user, I want each Session bound to its project scope,
   so that work in one conversation cannot silently access another project.
6. As a desktop user, I want at most one active root Turn per Session,
   so that concurrent root requests have a predictable order or explicit refusal.
7. As a desktop user, I want delegated Tasks associated with their parent
   Turn, so that their ownership, progress, and cancellation remain clear.
8. As a desktop user, I want ToolCalls to have explicit lifecycle and
   terminal outcomes, so that I can distinguish waiting, execution,
   interruption, and completion.
9. As a desktop user, I want a Read denied before approval,
   so that the Agent cannot assume access merely because a Session exists.
10. As a desktop user, I want a Capability Grant scoped to one Session and
    project, so that approval does not become a global permanent permission.
11. As a desktop user, I want valid Session grants to survive reload and
    restart, so that low-risk approved work does not repeatedly interrupt me.
12. As a desktop user, I want to revoke a Capability Grant,
    so that later requests stop using access I no longer approve.
13. As a desktop user, I want high-risk and destructive capabilities evaluated
    under explicit Host policy, so that a low-risk grant cannot authorize them.
14. As a desktop user, I want file access constrained to authorized roots even
    when symlinks change, so that a path race cannot expose unrelated files.
15. As a desktop user, I want file reads and tool outputs bounded,
    so that a large or special file cannot stall or exhaust the application.
16. As a desktop user, I want retries of the same admitted operation to return
    its original committed result, so that reconnects do not duplicate work.
17. As a desktop user, I want conflicting reuse of an idempotency key rejected,
    so that one request cannot silently receive another request's result.
18. As a desktop user, I want an uncertain side effect reported as Unknown
    Outcome, so that the application does not blindly execute it again.
19. As a desktop user, I want cancellation to reach the owned Turn, Tasks,
    ToolCalls, and processes according to their lifecycle policy,
    so that stopping work does not leave hidden execution behind.
20. As a desktop user, I want state rebuilt from a Snapshot and Event Revision
    after reconnect, so that the UI reflects committed Host state.
21. As a desktop user, I want terminal and permission changes preserved when
    event delivery is congested, so that slow consumption cannot hide decisions.
22. As a desktop user, I want large or binary outputs available as Artifacts,
    so that I can retrieve them without flooding the control connection.
23. As a desktop user, I want stale Agent Runtime processes prevented from
    continuing or committing work, so that restart cannot create competing owners.
24. As a desktop user, I want a Turn result committed consistently with its
    transcript, usage, notification state, and status,
    so that visible completion agrees with durable state.
25. As a desktop user, I want model streaming to remain responsive,
    so that Host persistence does not become a bottleneck for token delivery.
26. As a desktop user, I want file, Shell, browser, network, and credential
    capabilities authorized independently, so that access to one does not
    implicitly grant the others.
27. As a desktop user, I want security-sensitive decisions recorded without
    secrets or unbounded content, so that investigation does not create
    another source of private-data exposure.
28. As a desktop user, I want MCP and plugin processes supervised and cleaned
    up by the Host, so that disabling an extension or closing the application
    does not leave unmanaged processes.
29. As an extension developer, I want my extension represented by its own
    Principal and capability ceiling, so that it cannot inherit Electron
    Main's trusted identity.
30. As an extension developer, I want existing supported extension behavior
    preserved or explicitly migrated, so that the Host replacement does not
    silently break the extension contract.
31. As an Agent Runtime maintainer, I want to retain Pi integration, model
    calls, context assembly, and the Agent Loop in Node,
    so that Host migration does not require a simultaneous engine rewrite.
32. As an Agent Runtime maintainer, I want all system-affecting ToolCalls
    routed through Host admission, so that there is one permission and
    side-effect authority.
33. As a desktop maintainer, I want a versioned cross-language control
    contract with explicit compatibility checks,
    so that incompatible components fail clearly before executing work.
34. As a desktop maintainer, I want local Host calls authenticated and
    private runtime state protected,
    so that discovering an endpoint does not grant privileged access.
35. As a desktop maintainer, I want deadlines, stream cancellation, and
    process cleanup verified through real process boundaries,
    so that failures cannot leave hung clients or orphaned Hosts.
36. As a desktop maintainer, I want one reusable high-level process scenario,
    so that Node diagnostics and real Electron Main verify the same contract.
37. As a release maintainer, I want the Python runtime packaged and tested
    for each claimed platform, so that users do not need a development
    environment to launch the application.
38. As a project owner, I want migration progress reported by completed
    capabilities and acceptance evidence,
    so that a successful prototype is not mistaken for a finished replacement.

## Implementation Decisions

1. **Process ownership.** Retain Renderer, Preload IPC, Electron Main, and
   Node Agent Runtime. Replace privileged Rust Host responsibilities with
   Python in stages. Renderer owns interaction, Electron Main owns thin
   orchestration, Python Host owns durable and privileged state, and Node
   owns the Agent Loop. Neither Renderer nor Agent Runtime becomes a
   direct SQLite writer.
2. **Internal and extension boundaries.** Electron Main is the sole direct
   production gRPC client. Runtime requests are relayed through it. MCP and
   the Plugin SDK remain extension contracts, not replacements for the
   Internal Control Plane. Trusted built-in modules obey the same admission
   and audit rules even when running inside the Host.
3. **Transport.** Use versioned Protobuf packages and gRPC commands, queries,
   and event streams. Unix domain sockets are the macOS/Linux local transport.
   Windows Named Pipes remain the accepted transport target, with binding
   feasibility and implementation required before claiming Windows support.
   Remote networking is a separate future boundary.
4. **Contract evolution.** Make additive changes within a protocol version
   and negotiate compatibility explicitly. Preserve role, tool-result,
   cancellation, error, usage, and terminal semantics at existing desktop
   and Runtime boundaries. Any temporary legacy adapter must have one owner
   and must not duplicate permissions or durable writes.
5. **Authentication.** The implemented slice uses a fresh 256-bit bootstrap
   token for every Host process, delivered through private stdin and retained
   in trusted client memory. All unary and streaming calls authenticate it.
   Missing, wrong, or duplicate credentials fail. This credential is not
   delivered to extensions, and a caller-supplied Principal name is not proof
   of identity.
6. **Endpoint and state privacy.** Protect local endpoints and SQLite state
   with owner-only directories, endpoint permissions, and exclusive ownership.
   Reject unsafe existing directories and incompatible databases before
   writing. Close streams, database handles, locks, sockets, and supervised
   processes on shutdown, timeout, cancellation, or startup failure. This
   boundary does not claim to sandbox arbitrary native code running as the
   same operating-system user.
7. **Domain ownership.** Use Session -> Turn -> Task/ToolCall consistently.
   Permit at most one active root Turn per Session. Additional root requests
   must follow explicit queueing or refusal policy rather than execute as
   accidental parallel owners. Host admission limits govern child execution.
8. **Execution authority.** Bind Execution Leases to Session, Turn, Task, and
   Runtime Generation. Electron Main renews them for the Agent Runtime.
   Reconnect validates ownership explicitly; a new Runtime cannot silently
   adopt an old Turn. The Host validates Turn Result Proposals before
   committing terminal transcript, usage, notifications, and Turn status.
9. **Capabilities and Principals.** Evaluate each request against authenticated
   Principal, Session, project, Capability or Capability Class, current grant,
   and Host policy. Distinguish file, Shell, browser, network, Provider Secret,
   user credential, MCP credential, MCP, and plugin authority. Extensions
   receive explicit capability ceilings, not the bootstrap identity.
10. **Grant lifetime.** Persist grants at Session and project scope across
    Turns and restarts until revoked or the Session is deleted. A grant
    cannot bypass path limits, extension policy, high-risk rules, or explicit
    destructive-operation safeguards. Revocation must define admission and
    in-flight behavior for each capability before that capability ships.
11. **ToolCall outcomes and idempotency.** Track admission, permission,
    queueing, execution, streaming, terminal, interrupted, and Unknown Outcome
    semantics. Persist request identity and its canonical comparison or hash
    with the committed result. Identical retries return the original result;
    conflicting requests fail. Transactional result/event commits do not
    imply that an external effect is transactional with SQLite. Uncertain
    side effects require inspection or resolution rather than blind replay.
12. **Events and recovery.** Use stable event identities, monotonic Event
    Revisions, and Snapshot reconciliation. Global revisions may have gaps
    in Session-filtered streams. Bound subscriber resources and define
    overflow/recovery behavior that preserves terminal and permission
    decisions. Transient progress may be coalesced or dropped. Model token
    deltas remain on the Runtime-to-desktop path.
13. **Artifacts and audit.** Store large or binary outputs as immutable,
    Host-managed Artifacts with identity, size, hash, and bounded metadata.
    Record structured security decisions with Principal, scope, ownership,
    redacted arguments, safe path summaries, hashes, and result status.
    Exclude secrets, cookies, full authentication headers, and unbounded
    sensitive payloads.
14. **Existing slice boundaries.** The isolated implementation supports
    Health, Handshake, CreateSession, GetSession, GrantCapability, Read through
    ExecuteTool, GetSnapshot, and SubscribeEvents. It authenticates the
    Electron Main Principal only. Nonempty Turn or Task identities are
    rejected until their ownership model exists.
15. **Existing Read guarantees.** Require a matching Session/project grant,
    canonical containment, descriptor-anchored traversal without following
    replaced symlinks, regular files, bounded byte reads, and bounded
    identities. Read results and success events commit atomically and survive
    restart. This is evidence for the first capability, not proof of
    revocation, delegated Principals, or general mutating-tool safety.
16. **Persistence migration.** Keep the first Python database separate from
    shipped Rust data. Before cutover, inventory existing durable domains and
    define schema mapping, version checks, interruption recovery, data
    verification, backup/restore, and supported rollback behavior. There must
    be one writer per durable domain and no simultaneous Rust/Python writers
    for the same data. Unknown schemas fail safely; deleting user state is
    not an upgrade strategy. Detailed mappings and downgrade support are
    release blockers to resolve, not decisions already established here.
17. **Delivery slices.** Retain the completed isolated Read/recovery slice.
    Next establish durable execution ownership, leases, revocation, audit,
    and recovery through one real Turn path. Then migrate capability groups
    and extension lifecycle with their permission and failure behavior.
    Complete data migration, normal desktop wiring, parity validation, and
    packaged startup before default cutover. Keep every intermediate stage
    runnable and remove replaced adapters and dead paths as ownership moves.
18. **Cutover criteria.** Inventory retained workflows and bind each to a
    parity or explicitly approved migration criterion. Switch default startup
    only after those criteria pass, persistence recovery is proven, and
    distribution works on each claimed platform. Synchronize architecture
    rules and product contracts when implemented ownership changes. Retire
    Rust Host requirements after replacement acceptance, not when the first
    Python capability works.

## Testing Decisions

- **Primary existing seam, proposed for confirmation:** use the shared real
  Electron Main -> gRPC -> Python Host -> isolated SQLite/filesystem scenario.
  Reuse its existing Node diagnostic entry rather than create a parallel test
  authority. Test observable outcomes through the production client and Host;
  do not mock their internal wiring or assert private call counts.
- **First-slice acceptance:** authenticate and handshake; reject unauthorized
  identity; create a Session; deny Read without a grant; reject mismatched
  project scope and path escape; grant Read; verify content; concurrently retry
  the same identity; reject conflict; receive and cancel events; restart the
  Host with a new token; reject the old token; recover the Session, cached
  result, Snapshot, and events.
- **Extend the same boundary:** add actual Node Agent Runtime wiring for a
  Turn using a deterministic model-provider fixture at the external model
  boundary. Exercise admission, lease expiry, Runtime Generation changes,
  cancellation, stale-result refusal, terminal commit, and reconnect through
  real internal components. The current Read scenario does not already test
  these behaviors.
- **Focused lower-level regressions:** retain Python store/service/boundary
  tests for forced symlink replacement, private directories, incompatible
  databases, transaction rollback, invalid inputs, token validation, socket
  ownership, cancelled shutdown, and multi-page event replay. These failures
  need controlled injection that is unreliable at the desktop boundary.
- **Lifecycle regressions:** retain the real process-runner tests for timeout,
  descendants resistant to termination, repeated interruptions, process-group
  cleanup, and temporary-profile cleanup. An exited launcher alone does not
  prove its child Host stopped.
- **Persistence and capability migration:** use representative old-schema
  fixtures and fault injection to prove preservation, single-writer ownership,
  interruption recovery, and the supported rollback contract. For each
  mutating capability, cover response loss, duplicate admission, restart,
  permission revocation, cancellation, and Unknown Outcome as applicable.
- **Extension and credential migration:** prove Principal separation,
  capability ceilings, credential-purpose isolation, redacted audit output,
  and cleanup on disable, uninstall, restart, and shutdown. Mock only external
  services and untrusted extension processes where needed for deterministic
  failure.
- **Desktop and distribution gates:** add representative user-path checks
  through the existing Renderer/Preload/Main boundary before default cutover.
  Validate packaged startup on a clean environment for each claimed platform,
  without a developer Python environment. The isolated Main scenario is not
  a substitute for normal startup, rendered interaction, or installer tests.
- **Prior art and current evidence:** reuse
  `E2E-PYTHON-HOST-permissioned-read-recovery`, the shared process scenario,
  Python boundary tests, and runner regressions. The slice plan records 27
  passing Python tests, passing Node and isolated Electron Main scenarios,
  desktop typechecking, lint, and reproducible Protobuf generation on
  2026-10-29. These are prior slice results, not tests rerun for this document
  or evidence that later slices pass.
- **Validation isolation:** use temporary profiles, projects, databases,
  sockets, and fixture Providers. Do not test against a running user instance,
  real credentials, production services, or paid model calls. Reuse the
  provisioned dependency environment where compatible. Run targeted contract,
  integration, type, and generation checks for each changed surface.
- **Release evidence:** record the tested revision, baseline, environment,
  commands, and outcome. Uncommitted local results are not remote integration
  evidence. Mark unexecuted gates explicitly; documentation and typechecking
  alone cannot establish cross-process correctness.

## Out of Scope

- Rewriting the React desktop, Electron shell, Pi integration, or Node Agent
  Loop in Python.
- A remote Host, LAN listener, Gateway, hosted service, browser-only product,
  or a public control API.
- A new plugin marketplace, extension language, cloud multi-tenant platform,
  or arbitrary orchestration framework.
- Unrelated UI redesign, rebranding, dependency upgrades, or cleanup.
- Claiming an operating-system sandbox against arbitrary code already running
  as the same user.
- Implementing the entire migration as part of publishing this specification.
  Capability migration, Turn/Task ownership, leases, revocation, audit,
  Artifacts, data migration, Windows transport, and packaging are remaining
  implementation work within the migration target, not completed features.
- Choosing an unconfigured issue destination, publishing to the original
  upstream by assumption, changing tracker configuration, or committing and
  pushing the local work as a side effect of drafting this document.

## Further Notes

- This is a synthesis of the decisions already accepted in the conversation
  and ADRs 0338, 0339, 0340, 0341, 0342, 0343, 0344, not a replacement for the executable contract or proof
  that the target architecture has shipped.
- At the time of this plan, normal startup still used the Rust Host. Current
  supported macOS/Linux startup uses Python Host only.
- The first slice uses Python schema version 1 and a separate database. Its
  Snapshot currently returns at most 256 events; event subscription pages
  contain at most 128 events. It retains history and is not yet a complete
  compacted state projection or bounded subscriber-admission implementation.
- Session creation and grant creation are not yet idempotent. The existing
  `tool.succeeded` lifecycle event is not a complete security Audit Event.
  No installer, Windows transport, normal Renderer workflow, or Rust data
  migration had been accepted by the existing slice tests.
- The reviewed slice remains uncommitted in its dedicated request worktree.
  The local repository has no configured remote or project skill tracker/
  triage configuration. This document is an unpublished review draft; its
  intended `ready-for-agent` label has not been applied to an issue.
- Before issue publication, confirm the proposed testing boundary and
  configure the project's tracker with `/setup-matt-pocock-skills`.
- Sources: [domain glossary](../../GLOSSARY.md),
  [control-plane ADR](../adr/0338-python-host-internal-control-plane.md),
  [execution hierarchy ADR](../adr/0339-agent-execution-hierarchy-and-recovery.md),
  [grant scope ADR](../adr/0340-session-scoped-capability-grants.md),
  [responsibility ADR](../adr/0341-host-and-agent-runtime-responsibility-boundary.md),
  [commit authority ADR](../adr/0342-host-authoritative-turn-and-tool-commit.md),
  [lease and event ADR](../adr/0343-leases-idempotency-artifacts-and-bounded-events.md),
  [Principal and audit ADR](../adr/0344-capability-principal-and-audit-boundaries.md),
  [implemented slice](../spec/02-architecture/07-python-host-vertical-slice.md),
  [slice plan and validation](python-host-vertical-slice.md), and
  [E2E plan](../spec/06-delivery/04-e2e-test-plan.md).
