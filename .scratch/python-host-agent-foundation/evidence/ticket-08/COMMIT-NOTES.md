# Local commit preparation

The reports and manifests in this directory describe the reviewed, uncommitted
candidate. They remain historical evidence.

Staging exposed one extra blank line at EOF in each of
`apps/desktop/electron/main/project-group-host.ts` and
`apps/desktop/electron/main/python-host-process.ts`. Commit preparation removes
only those two blank lines. Their original reviewed bytes are reproduced by
appending one LF to each current file; all other reviewed files remain identical.
The staged whitespace check covers newly added files as well as tracked files.

The requested integration is a local fast-forward. No remote is configured.
The primary checkout's unrelated plugin-view bounds changes are excluded.
