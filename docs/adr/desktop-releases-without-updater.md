# ADR: Desktop Releases Without an Application Updater

- Status: Accepted
- Date: 2026-11-30
- Supersedes: [ADR 0022](0022-application-update-delivery.md)

## Context

The desktop update controller and electron-builder configuration point at
`vastsa/PI-Desktop`. A downstream install can discover or install an upstream
release and replace the application the user installed.

## Decision

Remove the desktop update controller, its renderer and automation entry points,
and the feed configuration from packaged applications and release uploads. Keep
publishing installers and the Linux ASAR. Users upgrade by installing a new
package. The Settings release history uses the bundled changelog and marks the
installed version. Plugin updates remain owned by the plugin marketplace.

## Consequences

Existing app settings records are retained. Upgrade behavior changes when users
install a package containing this change. Copies of the older application keep
the behavior they shipped with.
