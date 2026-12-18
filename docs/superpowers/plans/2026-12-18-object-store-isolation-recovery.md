# Official object store isolation: direct switch plan

Supersedes the continuity design merged in #2143 (maintainer ruling 2026-12-18).

Implements the [direct switch design](../specs/2026-12-18-object-store-isolation-recovery-design.md)
for [phase P5.2](2026-12-04-extension-permission-model.md#phase-5-device-streams-storage-conversation-targets).
Keep #2126's required-store harness and #2132's loader characterization. Write each failing test
first and see it fail for the intended reason. Tasks marked **reviewed alone** (trust boundary,
multi-replica) are reviewed alone on the most capable model before the next task builds on them;
every finding is fixed. Each new unit or container test joins its checked-in list in the same
change. No fixed sleeps, no per-test timeouts.

## 1. Packaged official isolated pin and bootstrap wiring (reviewed alone)

Run the official `object-store-s3` archive through the #2126 path instead of the synthetic store:
a required offline bootstrap entry, reviewed and granted, elected in the isolated tier on two
replicas. The pin in `packages/kernel/bootstrap.json` is moved by the device/release line;
coordinate the version and integrity with it and do not bump it here. Remove the in-process path
for this provider: no fallback to trusted execution and no second provider on refusal, in the host
or in `loadCliObjectStore`.

- [ ] The official archive (exact name, version, SHA-512) is elected isolated with source
  `install` on both replicas; its S3 traffic goes through `ctx.net` and the `object-store` alias.
- [ ] A competing `object-store@1` provider is refused, not elected, in the host and the CLI.

## 2. Fail-closed startup (reviewed alone)

Make storage readiness a start condition: if the required isolated store is not admitted and ready
(missing or revoked grant, digest mismatch, isolation unavailable, lane not ready, readiness probe
failing), the replica opens no workers, startup gate, gateway or API ingress, and `/health`
reports `storage` failing. The CLI refuses with an actionable error.

- [ ] One test per cause shows the replica never opens ingress, starts no worker, schedule or
  gateway, and activates no storage-dependent extension; the CLI exits non-zero.
- [ ] With the cause removed, a fresh start opens normally.

## 3. Two-replica isolated storage, revocation mid-operation (reviewed alone)

A `container` test on two isolated replicas sharing PG, Redis and S3 (SeaweedFS via `startTestS3`).

- [ ] Replica A writes, B reads the same bytes; B presigns a GET and a PUT that A's objects reflect;
  A deletes, B sees null; ranged reads and list pagination agree across replicas.
- [ ] Keys carry the kernel prefixes for the calling org; a second org cannot read the first's
  keys; a key containing `${` is refused.
- [ ] A presigned upload above its declared size is rejected by the store.
- [ ] Revoking the grant during an in-flight read or write aborts it; the next call on either
  replica is refused within the 5 s grant epoch, and the replica stops serving storage.

## 4. One replica fails, the other serves (reviewed alone)

- [ ] Kill replica A (process exit, not a graceful stop) during traffic; B keeps reading, writing
  and presigning objects A wrote, with no error beyond A's in-flight requests.
- [ ] A restarted A passes fail-closed startup (task 2) and reads B's writes.

## 5. Breaking-change note

Add one entry to `docs/deploy/upgrade.md`: moving to the isolated `object-store-s3` is a breaking
change with no migration path; reset the database and bucket, then reconfigure storage. Add a
changeset on `@capybara-hq/capybara` for the release notes.

- [ ] The note names the release, says data is not carried over, and lists only the reset and
  reconfiguration steps.
