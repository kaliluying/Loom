# Agent Skills Setup Draft

Status: Approved and applied on 2026-10-29.

This document preserves the approved configuration draft. The configuration
has been written to the root entry points and `docs/agents/`. The existing
Python Host spec and ticket drafts remain unpublished.

## Decisions

- Confirmed: local Markdown issue tracker under `.scratch/<feature-slug>/`.
- Confirmed: keep the five default triage labels.
- Confirmed: single-context domain docs, using the existing root `GLOSSARY.md`
  and `docs/adr/`, shared across the monorepo.
- Scope: repository-local configuration only.

## Root entry points

Append the following block to the existing `CLAUDE.md` and `AGENTS.md`.
Keep the surrounding policy unchanged. Change the `Policy-Sync:` token in
both files from `2026-09-26.1` to `2026-10-29.1`.

```markdown
## Agent skills

### Issue tracker

Before reading or publishing issues and specs, use the local Markdown
tracker defined in `docs/agents/issue-tracker.md`.

### Triage labels

Before assigning triage state, read `docs/agents/triage-labels.md`.

### Domain docs

Before domain analysis, read the single-context conventions in
`docs/agents/domain.md`.
```

## Proposed `docs/agents/issue-tracker.md`

```markdown
# Issue Tracker: Local Markdown

Issues and specs live in `.scratch/` within this repository.

## Paths

- One feature per directory: `.scratch/<feature-slug>/`.
- Spec: `.scratch/<feature-slug>/spec.md`.
- One file per implementation ticket:
  `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`.

Keep ticket numbers stable once published. Resolve a ticket number within
its feature directory; ask for the feature when the number is ambiguous.

## Ticket state and dependencies

Record triage state as a `Status:` line near the top of each ticket.
Use the vocabulary in `triage-labels.md`.

Record dependencies as `Blocked by: NN, NN`, or `Blocked by: none`.
Dependencies refer to ticket numbers in the same feature directory.
Use a relative Markdown link for a dependency outside that directory.

`ready-for-agent` means the ticket is sufficiently specified for agent
implementation. Start it only after all blockers have met their acceptance
criteria, with completion and verification evidence recorded in those tickets.

Append discussion, completion evidence, and verification results under
`## Comments`, preserving earlier entries.

## Skill operations

When a skill says "publish to the issue tracker", write the spec or individual
ticket files at the paths above after the skill's required approval.

When a skill says "fetch the relevant ticket", read the referenced local file.

Configuring this tracker does not approve, publish, or execute existing drafts.
```

## Proposed `docs/agents/triage-labels.md`

```markdown
# Triage Labels

The local tracker records these canonical roles as `Status:` strings.

| Canonical role | Tracker value | Meaning |
| --- | --- | --- |
| `needs-triage` | `needs-triage` | Maintainer needs to evaluate the issue |
| `needs-info` | `needs-info` | Waiting on the reporter for more information |
| `ready-for-agent` | `ready-for-agent` | Fully specified for agent implementation |
| `ready-for-human` | `ready-for-human` | Requires human implementation |
| `wontfix` | `wontfix` | Will not be actioned |

When a skill mentions a triage role, use the corresponding tracker value.
Dependency readiness follows `issue-tracker.md`.
```

## Proposed `docs/agents/domain.md`

```markdown
# Domain Docs

## Layout

Use a single context across the monorepo:

- `GLOSSARY.md` at the repository root defines domain vocabulary.
- `docs/adr/` at the repository root records architectural decisions.

Package boundaries alone do not require separate domain glossaries.

## Before domain analysis

Read the root glossary and ADRs relevant to the topic.
Resolve these paths from the repository root.

If the glossary or ADR directory is absent, proceed silently.
Domain-modeling work creates them lazily as terms and decisions are resolved.

## Vocabulary and decisions

Use the glossary's terms in issue titles, specifications, proposals, and tests.
If a needed term is missing, check existing usage before proposing a new term;
record a real vocabulary gap for domain-modeling work.

Surface contradictions with existing ADRs explicitly, identifying the ADR
and the reason to revisit it. Verify current code, schemas, tests, and specs
before claiming an ADR describes current behavior.
```

## Validation after approval

- Run `pnpm check:agent-policy` for the synchronized root entry points.
- Check the three entry-point targets and all referenced existing paths.
- Verify one `## Agent skills` block per root entry point, identical blocks,
  matching policy tokens, and the five exact triage strings.
- Run `git diff --check` and check new Markdown files for whitespace errors.
- Review the task-specific diff; preserve the existing migration changes.

This setup changes documentation only. Runtime tests are not required for
this change. New-session loading and skill behavior will remain unverified
until those workflows are used.
