# One-shot withdrawal of dated device directories

The device coordinator initially requested a feasibility study. At 17:48 CST on
2026-12-15 the coordinator relayed the maintainer's direct approval of the nonzero
path for the [D1 cutover](../../deploy/device-grants-cutover.md). Drain /9 work and
host services, close every admission path and use only a standalone one-shot process
in the official pin image to revoke remaining dated directories. Require per-org zero
before reopening. Ordinary workers are prohibited.

This ruling selects the path. The revised design and plan need independent review
and a Ready report to the coordinator before implementation is assigned. Credential
sources and an official artifact remain unverified. A formal isolated rehearsal and
independent evidence review are required. No execution, cut, READY or deployment.

## Decision and evidence

- /9 rc.218 retains directory rows after grant withdrawal. Its only revocation writer
  is `dial-in/enrollment-permissions.ts:23`. Keep the machine enrolled through verification.
- Preserve the TWO control. After command, tree and independent host receipts, one past
  and one future directory remained, with zero grants, host rows and detached placements.
  No retirement, deletion, machine sign-out, data edits or date conversion.
- Z is an independent /9 fixture with no directory approvals. If all organizations have
  zero unrevoked directories and pass the other drain gates, skip this command entirely.
- `roles/worker.module.ts:92` loads internal consumers, the relay and schedulers together.
  `devices/grant-repair.ts:64–131` also runs unrelated work and skips failed devices.
  Neither normal startup nor job replay is an isolated execution path.

## Maintenance boundary

Z, the nonzero maintenance path and the preserved TWO control share the [external isolation checks](../../deploy/device-grants-cutover.md#external-isolation-for-both-paths).
Before C disable automatic restarts and all producers, stop every old replica and consumer,
prevent reconnection and verify zero old DB sessions, including idle connections. Independently
observe all internal and extension queues continuously from before C through E. Missing
evidence or a monitoring gap blocks the transition. Restoring any /9 component invalidates
C and subsequent checks. Repeat B, isolation and C after any authorized recovery.

Require [queue coverage](../../deploy/device-grants-cutover.md#verify-queue-coverage).
Reconcile both releases' queue lists, extension declarations, platform work, empty
namespaces, schedules, stores, prefixes and clients. Fence existing and reconnecting
writers at both stores. An independent read-only observer must reconcile per-job
transitions with continuous metadata offsets, boot IDs and heartbeats through E.
Prove detection of transient writes and gaps separately. Missing coverage blocks C.
Possible writes require recovery, even if the final counts match.

Pre-stage the verified official pin digest before C. The only process allowed from C to D
on either path is standalone `capybara migrate`. No image or package pulls, dependency startup,
service launch or cleanup. Default Compose `init` also runs bootstrap and conditional
approval and is prohibited. Z requires separate zero reads at D and E. Bootstrap may
begin only after both pass.

Follow the [offline migration prerequisites](../../deploy/device-grants-cutover.md#offline-migration-prerequisites-for-both-paths).
Split mode requires PostgreSQL 16+, db.provisionerUrl even after conversion, runtime
db.url, separate owner db.migrationUrl and the local current and previous keyring for
sealed logins. Exclude conversion credentials. Before C verify configured
archives, writable local cache, migration metadata and dedicated logins. At D reconcile
each revision, digest, schema, backfill, journal delta and skip reason against a frozen
manifest. Unknown skips fail D even on exit zero. Known missing inputs block before C.
Bootstrap and login reconciliation remain outside the migration and cleanup window.

TWO stays blocked at C. Reproduce its past and future decisions in an independent
maintenance fixture. Nonzero counts disqualify Z. Stop at C unless the full fence,
recovery point, official entry, dedicated configuration and execution approval are
verified. Run the same isolated migration. Only after D and independent signature of
the exact targets may the maintenance branch run the proposed `capybara devices withdraw-dated-directories`
with runtime PostgreSQL access only. Deny Redis and external access. No custom image,
inline script, ordinary role, HTTP route, automatic startup, repair or force flag. Only
the migrator receives migration credentials. Tear down its environment and keyring
mounts before admitting a separately configured runtime-only process. A DB-only process
cannot certify the fence.

## Dedicated maintenance configuration

Use only the official pin release's `ghcr.io/capybara-hq/capybara-api` by digest.
The independent launcher must match the actual image to the release and both signed
digests before granting access. Require native `CAPYBARA_ROLES=api` and reject
overrides, missing values and every other role combination. Keep the image entrypoint
and replace the default `start` command with `devices withdraw-dated-directories`.
The one-shot CLI starts no serving roles, workers or gateway. The environment check
cannot establish provenance or replace the external fence.

Runtime-only limits DB privileges and egress. Normal config validation still requires
`db.url`, nonempty `redis.url` and a base64 `masterKey` decoding to 32 bytes
(`config/schema.ts:370–372,486–495,653–667`). The runtime URL checks persisted mode
(`db/database-mode.ts:193–202`). The split migrator's provisioner stays out of cleanup.

Require an independently provisioned, read-only, access-restricted local file via
`CAPYBARA_CONFIG_SOURCE=file` and explicit `CAPYBARA_CONFIG_FILE`. Environment
overrides win (`config/load.ts:44–50,193–195`). Start from a clean allowlist of the
reviewed image environment and these selectors. Reject unexpected inputs, inherited
mounts or effective configuration drift before mutation. Require an approved inert
Redis URL without credentials and enforced denial of Redis and external access.
Keep `masterKeyPrevious` empty. Never copy the migrator's keyring or use a dummy key.

No source is approved here. Before accepting a separately custodied maintenance key,
prove the complete startup, withdrawal, audit, publication and shutdown path neither
reads sealed values nor seals or persists encrypted data. Require independent source
and purpose approval, then [real entrypoint evidence](../../deploy/device-grants-cutover.md#maintenance-configuration-gate)
from a disposable official-image control before formal rehearsal. Missing evidence,
unavailable isolation or boot failure stops the path. Never fall back to a worker.

## Census and gates

Use the runbook's A–E snapshots. Count every org before freeze, after drain, after
old-replica isolation **before any /10 write**, after migration and after cleanup.
For grants and directories separately, count all rows with revoked_at NULL, divided
into past (including equality), future and NULL expiry. Include zeros. Compare exact
IDs, enrollment and original timestamps under restricted access. Time crossing alone
changes buckets. Missing orgs, mismatched sets or unexpected NULL decisions fail.

Use the [restricted checkpoint ledger](../../deploy/device-grants-cutover.md#restricted-checkpoint-ledger).
Reconcile the unfiltered org roster with independent inventory. Require positive scoped
visibility and a cross-org negative control, independently evidenced empty scopes and
schema-version checks. Match pending_ceiling_reductions, withdrawal generations from
0281, exact receipts, registration, outbox IDs, audit and epoch deltas. Freeze the
target device set for network checks through E. Unrelated networks must not veto.

Require all orgs to pass preflight before the first mutation.
Keep the external deployment fence continuous through the final read. Compare the
full roster and identity ledger across all orgs at preflight and completion. Under
each page lock, before and after withdrawal, verify that device's remaining targets,
ownership and authority vector, and check blockers across its entire org, including
other devices. Network checks use the frozen target device set. Never scan the
global ledger while holding a page lock. Reject these conditions.

- Any unrevoked grant, unsettled command, active binding, pending reduction, open
  withdrawal, active host or placement, outstanding stop evidence or enrollment debt.
  Check detached placements separately. Require the independent host receipt and row
  removal. Do not count an unconfirmed retirement as proof.
- Any dependency on a target directory, including historical references. Do not
  delete a reference to make this check pass. Reject a missing device or ownership
  mismatch. Reject pending or nonempty browser service networks on target devices.
- Any undelivered device maintenance obligation, queue drift, new writer or fresh
  stop obligation. Compare original evidence identities as well as totals so a newly
  created and immediately settled obligation cannot disappear in the comparison.

## Exclusive execution and target binding

Require the [deployment reservation](../../deploy/device-grants-cutover.md#exclusive-maintenance-runner)
before preflight through the final read. A single controller admits one generation
and binds the DB writer to it. Deny parallel operators and automatic takeover.
Set finite admission and lock deadlines. Loss or timeout closes access and aborts
the session. Require independent reconciliation of possible commits before replacement.

Verify an independently signed, fixed read-only D manifest bound to C, image digest,
deployment, reservation generation, roster and exact org, device, account, enrollment,
root, decision ID and original expiry tuples. No command-line selection. Compare all
orgs before mutation and remaining targets under lock before every page. Require the
same approved manifest on retry. If a new reservation is required, independently
authorize its binding to the unchanged signed inventory after proving the old writer
has terminated. The original signature alone cannot admit a replacement generation.
Reauthorization cannot fill an observation gap. Deduct only reconciled committed pages with exact
audits and epoch deltas. Reject drift, substitutions and uncertain commits.

## C3 admission contract

The [operator inputs](../../deploy/device-grants-cutover.md#signed-controller-inputs)
use canonical UTF-8 JSON and purpose-separated Ed25519 signatures. D also binds the DB
name, controller SPKI fingerprint, provisioned volume identity and runtime config
digest. Pin distinct reviewer and controller keys outside the writer. The controller
binds the runtime configuration digest, volume identity, exact attempt and generation.
Its live signal bounds unobserved loss. It independently closes DB access before
terminating sessions. Neither clock expiry nor process exit grants a successor.

Consume one deployment-wide append-only slot per invocation, including same-generation
retries. Require a contiguous controller-signed history and a fresh reviewer signature
over the successor permit digest, reconciled snapshot and exact prefix. Bind the prior
permit, old execution and generation, ordered write denial, termination proof and
reconciliation with continuous observation. No generation may return after replacement.
A torn slot blocks the run. C4 must prove storage uniqueness, persistence, rollback
protection and independent network and session control. These properties cannot be
inferred from a valid local directory or successful CLI exit. Require an independent
durable controller high-water mark and deny stale slots before enabling any DB access.
The command tags its probe and one-connection pool per attempt. Check backend PID
and start time, competing runtime sessions and prepared transactions before preflight,
inside each page and around the final scan. These samples supplement the externally
enforced write fence. Never use a session name to authenticate a writer.

## Execution and isolation

- A kernel facade opens `openKernelCli(config, {redis:false, modules:[…]})` with a
  small command module importing only `PermissionCeilingWritesModule`. Close in
  finally. This context substitutes one rejecting provider for OutboxModule.
  The isolated boot probe resolved ceiling writes and outbox but no Redis, bus,
  LockService, worker, scheduler, relay or any of the 18 kernel queue tokens.
  This proves module composition only.
- Enumerate the complete org roster inside `asPlatform(reason)` with the deployment-wide
  org-filter marker. Enter `withOrgScope` **before** each transaction. Use the existing
  database role, forced RLS and explicit org filters. Never change org scope within
  a transaction. Keep the command single-instance under the deployment fence.
- In stable org/device order, run one bounded page per `@Transactional()` method.
  Lock the device before the device authority, then verify the target set and guards.
  Use the same lock order as `withdrawDatedPage` in `devices/withdraw-authority.ts:281–360`.
  Factor its existing locked body for reuse if needed to avoid double acquisition.
  Never use a job payload or a synthetic refresh. The general helper also selects
  grants. A new grant at any point is a conflict, never another cleanup target.
- Require strict progress on each nonempty page of at most 32 directories. The current
  helper uses SKIP LOCKED and returns false for both contention and no work. A locked
  or missing target is a failure. Verify the expected IDs and audit rows before commit.
  Count remaining rows again after commit. Do not trust an empty page as completion.

## publishLocked and other side effects

| Source | Allowed effects | Failure behavior |
| --- | --- | --- |
| Dated withdrawal | Set revoked_at once, preserve expires_at and write one device.directory_revoked audit per target with duration_removed | Roll back the page on any unrelated change or missing audit |
| changeAuthority | No dependent work exists | Any dependency or attempt to owe a stop aborts |
| invalidateServiceNetwork | No qualifying browser network row | Pending, scoped or confirmed rows could enqueue service-network. Reject before writing |
| publishLocked(target, "device", false) | Read locked authority vector, initialize missing epoch rows and CAS-increment the device revision once per committed page | Missing lock, conflicting revision or failed audit aborts. No profile reset, loopback refresh or intent revocation |
| OutboxService | No calls that create obligations | Reject adds before commit, including duplicates. No deferred fast path or relay |

See `sandbox/permission-ceiling-writes.ts:91–123,156–200`,
`sandbox/permission-authority-epochs.ts:39–84` and
`sandbox/service-network-jobs.ts:22–44`. The false revoke flag does not suppress
network invalidation in withdrawAuthority. Pass a throwing owed-work adapter into
the helper. Also guard the actual transaction's outbox effects and compare durable
state before commit. Redis absence alone cannot prevent a PostgreSQL outbox insert.

## Failure and exit

Follow [partial-write recovery](../../deploy/device-grants-cutover.md#partial-write-recovery).
Verify the fenced post-drain C restore point outside the deployment. Cover DB, both journals,
queue offsets and contents, enrollment and receipts before migration. Never restore
pre-drain authority. Separate proven pre-write abort, uncertain migration, partial
cleanup and post-bootstrap effects. Preserve later revocations. Require authorized
recovery, schema checks and reconciliation of external effects and stale jobs before
resumption. Any /9 restart requires fresh B, isolation and C.

Any failure stops traversal. Return nonzero when possible. Roll back uncommitted work. Previously
committed withdrawals remain revoked. Preserve the fence, report the failed stage and
committed counts, and reconcile against the original manifest before an explicit retry. A crash after commit cannot
regrant access or produce duplicate audit records. No automatic fallback to a worker.
A successful fresh all-org scan requires zero unrevoked directories in every bucket,
no new obligations, unchanged registrations and no grant or profile widening. Return
only counts and stage codes. Never log directory paths, commands, credentials or DSNs.
E remains provisional until the closing scan reconciles with observation offsets
under the fence. Success never opens traffic. Require independent review of the isolated rehearsal.

## AGENTS.md rules touched

Kernel and CLI dependency direction, explicit Nest injection, org scopes and forced RLS,
transactional writes, lock order, outbox discipline, no replica-local scheduling, tests
and changesets apply. No protocol change, migration, SDK API, device release or rule
change. Retire the command before the later column contract migration.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
The proposal only narrows authority in the current expanded schema via the existing
kernel writer. It must never parse an old credential, protocol frame or job. The
17:48 ruling covers only this bounded maintenance path.
