# Pre-release device reset for the /9 to /10 upgrade

## Decision and limits

For this upgrade the maintainer accepts losing old machine registrations, credentials,
remembered device permissions (including private hosts) and auto selections. Preserve
logical devices, local journals and workspaces, files, accounts, conversations, projects,
unrelated queued work, audit history and every stop obligation. No compatibility layer,
direct data edits, forced retirement or device deletion.

This proposal changes [D1 T11](../plans/2026-12-15-device-grants-without-duration.md#task-11-rehearse-drain-before-publishing)
and the [retained-enrollment rule](../../deploy/device-grants-cutover.md#production-path--retain-the-enrollment).
Retain the original registration through verified shutdown. Where directories remain,
revoke that registration on /9 before checkpoint B. Skip revocation on clean devices.
Use the resulting inventory as the baseline through E. This replaces the retained
nonzero rehearsal and [post-migration directory withdrawal](2026-12-15-device-directory-cutover-design.md)
for this route. Only zero residual authority may enter migration. No withdrawal CLI,
cleanup permits or dedicated cleanup controller are needed. Preserve the historical
two-directory control separately. Keep all cutover runbook checks unless this route
explicitly replaces them.
Normal logout and stop evidence rules still apply.

## Supported sequence

1. **Inventory and close admission.** At A record all orgs including empty ones,
   logical device and machine IDs, journal checksums, decisions, work and debts.
   Block new starts, approvals, auto grants, replacement logins and automation.
   Keep /9 control, maintenance and outbox delivery available. Use the rc.218
   [owner withdrawal flow](../../deploy/device-grants-cutover.md#quiesce-and-withdraw-on-9)
   to reset auto and revoke all delegations, including elapsed and automation grants.
2. **Drain on the original machine.** Require committed exact command stops or verified
   exits against the original operation and tag, and tree receipts matching service,
   placement and tree. Withdraw host-services consent separately. Require the original
   service, machine and placement receipt, stopped placement and cleared host row.
   Check detached placements independently. Delivery, a kill signal or a missing row
   cannot prove exit. Never replay uncertain work.
3. **Clear private hosts while connected.** As owner under `/api/v1/orgs/:orgId`,
   use `GET devices/:id/private-hosts` and `DELETE devices/:id/private-hosts/:hostId`
   for each live permission. Reconcile against all stored rows, including earlier
   revocations. Require zero live permissions and a populated `kill_acked_at` for every
   revoked row before stopping the client or revoking registration. The rc.218 retry
   sweep needs a recently seen active machine (`sandbox/private-host-kills.ts:125–145`).
   Revocation of a still-live permission resets its acknowledgement
   (`dial-in/enrollment-permissions.ts:41–83`).
4. **Reset only after proof.** Require zero active work, unresolved stops, legacy
   fences and detached or enrollment debt. Before stopping any client, require empty
   `pending_ceiling_reductions` on every original machine. The rc.218 worker only
   processes active enrollments. Freeze directory IDs and their target devices by org
   before reset. Keep this set through E to verify dependencies and network invalidations
   even after the directories disappear from active queries.
   Stop the old client and prevent restart
   without clearing local state. For each remaining directory require the same active
   personal enrollment, owner, org and device. The owner or authorized org admin uses
   a session to `POST devices/:id/machines/:machineId/revoke` once per affected machine.
   This revokes unrevoked directories regardless of expiry. A stale target can return
   204 without changing anything (`devices/devices.service.ts:1192–1228`). Missing or
   changed registration blocks reset. Never substitute local logout or a new registration.
5. **Verify B, then isolate.** Verify each intended machine revocation, logged-out
   state and unchanged unrelated registrations. Before freezing workers require zero
   pending reductions on the original machines, zero missing `kill_acked_at` values,
   all resulting stop jobs settled, no host rows,
   no active placements and zero detached or other outstanding debt. Require zero
   unrevoked grants and directories per org across past, future and NULL expiry buckets.
   Check the frozen targets for remaining directory dependencies and pending network
   invalidations. Stop on either. Reconcile queues and outbox by kind and ID.
   Fence producers, old replicas, existing sessions, reconnects and restarts. At C repeat
   the checks and verify a coordinated post-revocation backup and isolated restore before
   any /10 write.
6. **Migrate and verify.** Use rc.220 as the provider pin baseline only. Verify the
   official target release contains that pin and subsequent merged fixes. Match the
   target platform image digest to its release record. Derive the expected migration
   manifest from that release and the actual installed plugin inventory. Run standalone
   `capybara migrate` only. No default Compose init, serving roles or worker cleanup.
   At D compare core, backfill and plugin journals with the manifest. A skipped migration
   blocks even on exit zero. At E independently reread the inventory before bootstrap.
   Both checks must preserve C's data, revocations and zero debt with only expected changes.
7. **Reopen deliberately.** After D and E verify the matching provider at bootstrap.
   Upgrade optional local-agents where installed with super-admin review, owner consent
   and matching `modeDigest`. Device /10 ships last under separate approval. Keep work
   closed. Verify an actual /9 handshake is refused before dispatch, independently
   verify rejection of the old credential and require login to select the same org
   and logical device using the original OS account and state directory. Verify journal
   continuity, fresh enrollment, no inherited authority and explicit consent and auto scope.

## Acceptance and failure

Require independent review of a disposable isolated trial with official artifacts and
synthetic data. Run Z without directory approvals. Prepare TWO and reset separately
more than 24 real hours ahead with past and future directories. TWO stops at C.
Include remembered private hosts in reset.

The approved [split workload](../../deploy/device-grants-cutover.md#rehearsal-inputs)
requires a real unattended command dependent on a 24-hour task grant alongside
the one-hour chat command. With the device disconnected, task withdrawal must
owe the original command tag. Independently stop the person-initiated tree in
the separately reviewed already-installed local-agents case. Verify both tags,
the tree and the separate host receipt on the original enrollment. Task-triggered tree
withdrawal remains untested. Never preinstall local-agents. Only model output
may be simulated. Missing any control blocks acceptance.

Compare preserved data and receipts, then verify one fresh command runs once.
Missing enrollment, a stale 204, missing acknowledgement,
unproven host exit, detached debt, residual authority or skipped migration must each
stop at the relevant barrier. Keep admissions closed on any gap or unknown outcome.
Preserve evidence for reviewed recovery. Never restore revoked authority.

## Single-host observation decision

On 2026-12-16 the maintainer accepted checkpoint comparisons for this pre-release
single-host outage only. This replaces the continuous store audit stream, its offset
anchors, detection of writes reversed between scans and continuous queue observation
in the [queue checks](../../deploy/device-grants-cutover.md#verify-queue-coverage),
external isolation step 3 and operator evidence. Keep all queue coverage, writer
isolation, backup and recovery checks. Do not claim continuous audit coverage.

Before relying on snapshots, verify all old services, automatic restarts, producers
and consumers are off and old connections cannot write or reconnect. Keep that
isolation through E. At C, D and E record the actual processes, restart settings,
store sessions, full org roster and per-org inventory. Compare all queues, schedules
and outbox entries including platform rows by identity and state. Preserve unrelated
jobs and account for elapsed timers. Verify the paired database and queue backup by
restoring a separate non-serving copy against C before migration.

Matching snapshots cannot rule out a write reversed between observations. The
maintainer accepts this residual risk. A missing check, unexpected restart, writer,
unexplained difference, active work, residual authority or unconfirmed stop blocks
progress. Apply the [recovery rules](../../deploy/device-grants-cutover.md#partial-write-recovery)
for any possible /10 write. This decision grants no execution or release authority.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Keep org boundaries, transactional
  withdrawal and outbox delivery, exact stop evidence and immutable applied migrations.
