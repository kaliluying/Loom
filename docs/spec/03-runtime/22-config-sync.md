# Cloud sync retirement

The S3 configuration sync and backup feature has been removed from PI-Desktop.
Settings navigation and search no longer offer Cloud sync. A stale Settings
route falls back to General. The Python Host no longer schedules sync, contacts
S3 for sync or backup, or offers restore. The old dedicated gRPC methods return
`UNIMPLEMENTED`.

The upgrade leaves existing local configuration records, encrypted credentials,
and local sync files in place. It does not delete or modify remote S3 objects.
Local settings and project data continue to use their existing storage. This
change requires no SQLite schema migration.
