# Sandbox runtime maintenance (#2369)

Track each local change against the pinned upstream source and a behavioral test.
Separate address checks and fake-IP handling, macOS vnode and Mach policy, Linux namespace
joining and overlays, and schema and launcher wiring. Inspect released upstream equivalents
first. Prepare remaining general changes for upstream review. Record proposed changes,
acceptance status and the first published version containing each capability.

Keep the working patch and startup probes until the packaged device passes parity on
both platforms. Remove a patch section only with its verified replacement. Pin exact
versions and integrity. Roll back a failed candidate to the previous known-good bundle.
If upstream declines, return a maintenance proposal covering ownership, security fixes,
licensing, distribution and update cadence for explicit approval before creating a fork.
A pending upstream request alone does not complete this phase.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Device isolation, approved writes, network enforcement and abort cleanup remain mandatory.
  Verify the distributed package and include a device changeset for a runtime change.
