# Official object store in the isolated tier: a direct switch

Supersedes the continuity design merged in #2143 (maintainer ruling 2026-12-18).

Design for
[#1519, phase P5.2](../plans/2026-12-04-extension-permission-model.md#phase-5-device-streams-storage-conversation-targets):
run the official `object-store-s3` bootstrap provider in the isolated tier on every replica. The
[plan](../plans/2026-12-18-object-store-isolation-recovery.md) builds it and its evidence.

## The ruling

Capybara has never been used outside the project, and prod is a demo that accepts data loss. The
switch is therefore a breaking change with no migration path. Effort goes into doing the switched
state right: correct isolation, fail-closed security, multi-replica correctness and real
verification, not into carrying old state across.

## What exists

- [#2126](https://github.com/capybara-hq/core/pull/2126) runs a packaged synthetic store as the
  required offline bootstrap pin on two isolated replicas
  ([design](2026-12-16-required-store-design.md)): review, grant, election and shared data through
  the host adapter.
- [#2132](https://github.com/capybara-hq/core/pull/2132) characterizes how `loadCliObjectStore`
  (`catalog/cli.ts`) chooses a store.
- `ExtensionHost.assertStorageReady` (`extensions/host.ts`) guards the declared and installed load
  passes and backs the `storage` health check (`kernel.module.ts`).
- `object-store-s3` is the required pin in `packages/kernel/bootstrap.json`, running in process.

## Design

1. **Isolated required bootstrap plugin.** `object-store-s3` stays the one required entry for
   `object-store@1` and runs isolated, under its own revision grant, like any isolated revision.
   Its build reaches S3 only through `ctx.net` (P1.2b); the `object-store` private endpoint alias is
   the only private destination it gets. No in-process fallback, no second provider on refusal: the
   host and the CLI (`loadCliObjectStore`) elect the same pinned revision or refuse.
2. **Fail closed at startup.** A replica that cannot admit and ready the required isolated store
   (missing or revoked grant, digest mismatch, isolation unavailable, lane not ready, backend
   unreachable on the readiness probe) does not open: no workers, startup gate, gateway or HTTP
   ingress beyond health. `/health` reports `storage` failing. Nothing serves without storage, and
   no extension that depends on storage activates before the store is ready. The CLI refuses the
   same way.
3. **Kept rules.** Revocation takes effect mid-operation (an in-flight call on a revoked grant is
   aborted, the next call refused); cached authority fails closed past the 5 s grant epoch; the
   kernel adds the key prefixes (`plugins/PLUGIN/ORG_ID/`, `kernel/ORG_ID/`, `deployment/`), so an
   isolated provider never chooses an org's namespace; the store enforces presigned upload size;
   keys with `${` are refused; presigned GETs keep disposition and content type; shared and
   rendered HTML is served only with the sandbox CSP, never from a presigned URL on the app origin.
4. **Multi-replica.** No process-memory state: each replica runs its own lane, and two replicas
   read each other's writes, presigns and deletes through their isolated lanes. One replica failing
   leaves the other serving.
5. **Breaking change.** Upgrading means resetting the deployment (database and bucket) and
   reconfiguring storage. `docs/deploy/upgrade.md` says so in one breaking-change note with no
   migration steps.

## Dropped, and why

The ruling removes the reason for each of these; none is built:

- enrollment and selection records, single-owner promotion and the slot lock;
- drain, maintenance and `closed-diagnose` startup modes, the supervisor port and its double;
- prepare, promote, abort and rollback, the crash and release matrix, CLI receipts, dual admission;
- canary intents and debt, historical-byte qualification, PG restore reconciliation;
- mixed-version fleets and the expand step for them;
- the migration that would have carried those tables.

Upgrade continuity protects data and fleets that do not exist. Fail-closed startup, revocation and
the replica tests cover the security and correctness that remain.

## Not in this design

- The pin change itself: the device/release line publishes the isolated-ready `object-store-s3`
  build and moves the pin; this work coordinates with it and does not bump it.
- 5.3a (marking `object-store` isolatable per point) stays gated on this evidence.

## AGENTS.md rules touched

- **Multi-replica discipline:** no process-memory state; cached authority fails closed past the
  5 s grant epoch; tested on two replicas, including one failing.
- **Extensions:** each revision runs under its own grant; failed isolation refuses activation; no
  restarts.
- **Object storage:** key prefixes are added by the kernel; presigned upload size is enforced by
  the store.
- **File sharing:** shared and rendered HTML only with the sandbox CSP, never from a presigned URL
  on the app origin.
- **Plugins and the catalog:** downloads verified against recorded integrity; the review binds the
  revision grant; URLs through `ctx.net`.
- **Tests:** dual-replica tests in the `container` project, listed in the same change; no fixed
  sleeps, no per-test timeouts.
- **Before 0.1.0:** no compatibility layer; the switch resets instead of migrating.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
