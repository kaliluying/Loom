# 27: Upgrade settings and Provider secret references safely

> **Superseded:** Do not implement. ADR 0348 removes Rust settings and secret
> import. Existing Python Host data continues to upgrade in place.

**Historical proposal:** A user upgrades fixture application settings and
Provider bindings and can complete a Turn without re-entering secrets
unnecessarily or exposing them.

**Blocked by:** 15: Use a saved Provider configuration without exposing its secret, 26: Upgrade an existing project and conversation without losing data.

**Status:** Superseded by ADR 0348.

- [ ] Define supported mappings and verification for existing settings and Provider/model references; retain platform secret-store references where compatible.
- [ ] Unavailable or incompatible credentials produce a recoverable explicit state rather than plaintext export or a silent fallback.
- [ ] Reuse the checkpointed single-writer migration boundary and prove interruption, retry, supported rollback, and unchanged unrelated settings.
- [ ] Verify migrated behavior through existing settings controls and a fixture-provider Turn with bounded redacted diagnostics.
- [ ] No production credential is read; fixture secrets cover both successful lookup and missing-secret recovery.
