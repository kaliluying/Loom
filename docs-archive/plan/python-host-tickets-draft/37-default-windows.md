# 37: Make Python the default Host on accepted Windows releases

**What to build:** A Windows user starts the normal desktop on Python by default, retains existing data, and recovers safely from failed startup or upgrade. Other platform cutovers proceed independently.

**Blocked by:** 29: Launch the normal desktop on Python behind an explicit development choice, 34: Launch a Windows package with the authenticated local Host.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Require the Windows clean-package gate and complete local capability parity on the claimed architecture and OS baseline, including native filesystem, Shell, browser, extension, and process behavior.
- [ ] Run normal copied-profile upgrade plus fresh-profile startup, renderer interaction, restart recovery, and actual shutdown on the same candidate.
- [ ] Use the documented backup/restore or downgrade contract; never auto-fallback to Rust writing an incompatible migrated store.
- [ ] Synchronize platform startup selection, architecture documentation, contracts, and user-facing migration/error guidance to actual ownership.
- [ ] An untested platform behavior blocks this platform cutover; acceptance on a different operating system is insufficient.
- [ ] Keep this a local release-candidate change and evidence record; production deployment and package publication require separate authorization.
