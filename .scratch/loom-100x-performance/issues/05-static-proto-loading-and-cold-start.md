# 05: Static Proto Descriptor Precompilation for Cold Start

Spec: [spec.md](../spec.md)
Blocked by: 01
Status: ready-for-agent

**What to build:** Eliminate synchronous runtime `.proto` parsing from both Local Host and Trusted Host Client startup paths by precompiling static protobuf descriptors during the build, shrinking cold-start readiness time while maintaining exact gRPC v1 wire compatibility.

## Acceptance criteria

- [ ] Build pipeline generates static protobuf descriptor artifacts from the canonical `agent_host/v1` proto definitions (checked or deterministically regenerated without manual editing drift).
- [ ] Local Host gRPC server and Trusted Host Client load precompiled descriptors instead of invoking synchronous `protoLoader.loadSync()` at runtime.
- [ ] Wire compatibility tests verify identical RPC service names, method signatures, field defaults, and error handling across Local Host and Trusted Host Client.
- [ ] Cold-start benchmark (`bench:host-baseline`) shows reduced median and P95 readiness latency compared to Ticket 01 baseline, with zero regressions in existing Local Host and desktop client tests.

## Comments
