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
