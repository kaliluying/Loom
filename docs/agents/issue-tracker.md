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
