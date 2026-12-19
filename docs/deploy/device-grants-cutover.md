# Device grants and protocol 10 cutover

> **Historical.** The cutover is complete (production on core rc.227 since 2026-12-19).
> Migration `0291_contract_device_grants.sql` drops the grant, directory and work timing
> columns, and the release that carries it no longer has the
> `capybara devices withdraw-dated-directories` command. Older releases still read those
> columns: stop the api, worker and gateway replicas, run migrate, then start the new image.
> If the migration refuses because a timed grant or directory is still live, start the previous
> image so its repair sweep withdraws the rows, then stop every replica and retry
> ([release guide](release.md#order-across-repositories-and-downtime)).

For the **2026-12-16 pre-release single-host outage**, follow the
[single-host exception](#pre-release-single-host-exception) and the shared steps below.
Record the route before A. Keep the original registration and continuous observation
rules for the historical procedures. Never switch routes to bypass a failed check.

**Historical nonzero path.** At 17:48 CST on
2026-12-15 the coordinator relayed the maintainer's direct approval of the nonzero
path. Drain /9 work and host services, fence all admissions and revoke remaining dated
directories through a standalone one-shot maintenance entry in the official pin image.
Ordinary workers are prohibited in the fenced window. Require zero in every org before
reopening. For this historical nonzero path, the revised design and plan require
independent review and a Ready report before the coordinator assigns implementation.

For every route require a formal isolated rehearsal and independent review of its
evidence. Route selection grants no credentials, deployment or release authority.
Keep the maintenance window closed to new work until the operator signs off.
**Never deploy rc.219.** It carries SDK rc.134 and kernel rc.190 but pins a /9 provider.
Wait for the matching provider pin images before the isolated rehearsal. The release owner
controls production. The device release requires separate approval after the production switch.

## Prepare the isolated rehearsal

Use fresh synthetic accounts, a private network, disposable volumes and device homes.
Use dedicated PostgreSQL and the matching queue engine. Do not import deployment settings, credentials,
queue keys or data. Record image digests, package integrities and Git revisions.

| Checkpoint | Expected |
| --- | --- |
| Released /9 reference | v0.1.0-rc.218 (5af4c4bdf), kernel rc.189, SDK rc.133, device rc.69, device-local rc.31, journal through 0279 |
| Expansion | Only the official target migrator may apply 0280 and later migrations after the old replicas are fenced. |
| Target | Official target digest, marketplace commit and matching device-local and local-agents SHA-512 values from the release record |

Do not run a custom build or inject a script into an image. Capture original dates and
identities. At the migration checkpoint verify the journal checksum for 0280 is
`4dda65f1ae350d90b74164ff5c5a418fcd3257196d4f402f856cfeb9ebcae5e3`.
Both expiry columns now allow NULL. Old timestamps must match exactly. Do not edit data,
retire work or use elapsed time to clear a gate. Only the single-host reset below
permits targeted machine revocation.

### Rehearsal inputs

For the single-host rehearsal use independent **Z**, **TWO** and **reset** fixtures.
Follow the workload below with reset in place of nonzero maintenance. Include an
empty org, an unaffected org, unrelated jobs and files with known checksums. Add
remembered private hosts to reset. Record the control org before and after targeted
withdrawal and reset, then drain it separately. Never convert TWO into reset.

For the historical rehearsal prepare **Z**, **TWO** and a separate nonzero maintenance fixture, each with a control org.
Letters A through E below identify checkpoints only. In **Z**, keep writes in the
workspace and never approve a directory. In **TWO**, preserve the two-directory sample as a
blocking control. Recreate the two dates independently for maintenance. Never derive
Z by removing the machine or cleaning TWO. Use the same grant, command, service and
disconnect sequence for all three. Enroll an isolated /9 machine. Using the
owner UI and a disposable workspace, create the following workload. Capture the actual
IDs from the responses. Do not import a SQL fixture into a live stack.

**Start directory preparation more than 24 real hours before A** in TWO, reset
and historical nonzero maintenance independently. Approve a writable directory
through an actual conversation request. Preserve the root, device and decision.
After its recorded server expiry verify the same ID is past and unrevoked. Near A
approve another directory on a separate root. Require exactly one past and one
future unrevoked decision on the target. A grant path alone cannot create either
approval. Never renew the first path, edit timestamps or accelerate clocks.

The maintainer approved separate /9 controls. rc.218 starts local-agent trees
under a person's decision. A task service scope cannot demonstrate a task-bound
tree. Require all the following evidence in each case before A.

| Target | Setup | Expected before withdrawal |
| --- | --- | --- |
| Chat | Grant outside execution for one hour. Run a bounded, cancellable background heartbeat in the disposable workspace. | Live command tag, operation and background-running binding dependent on the chat grant |
| Automation | Save a time-based task on the owner's personal device. Keep it paused. After all policy edits choose **24 h** in Review device access and include outside execution. As creator choose **Run now** once, without trial. | One unattended task command with its own tag and the dependencies below. The schedule remains paused with the same live grant. |
| Owner tree | In a separate conversation the owner starts a real offline local-agent turn on that device. | Confirmed running tree with person-mode decision, binding, service, placement and tree IDs independent of the task |
| Host | Record the original host-services consent and running daemon. | Original service, machine and placement IDs and matching host row |
| Timers | Change chat scope while retaining the command. Capture both grants' server expiries and revisions. | Match org, device, grant and revision to outbox and queue IDs for reminder 15 minutes before expiry and expiry itself. Retain the old revision, refreshed deadline and any pending superseded jobs. |
| Control | Record an independent device and its counts. | No cross-org change during withdrawal. Drain it separately before the global gate. |

Use a separately reviewed **already-installed** platform local-agents scenario
for the tree and host checks. Verify the official /9 package, serving revision,
migration, org enablement, reviewed host files and owner consent. Keep it in the
installed inventory through E. Never preinstall local-agents or change bootstrap.
Require a genuine supported CLI, offline backend and live process. Detection alone
cannot pass. Keep the installed upgrade and fresh consent checks below.

A synthetic model may supply only model output through a reviewed offline provider.
The staged model-fake directive cannot drive the scheduled prompt with its header.
Preserve that header. Require an actual Bash call with description, a bounded
workspace heartbeat, `run_in_background=true`, `sandbox=escalated` and a valid
justification. Verify task tool policy and enrollment consent in advance. Never
override a denial, join the run, approve a command interactively or simulate
work, permissions, a CLI, bindings or receipts.

Before disconnect save the restricted task evidence while dependencies still exist.

- Match the task to `automation_runs.automation_id`, its run to
  `runs.automation_run_id` and the background task to `background_tasks.run_id`.
  Verify creator, conversation, device, `manual=true`, `trial=false`, one actual
  run and no competing tick. A 202 alone proves acceptance only.
- Match the running operation to its binding by org, device, instance and tag.
  Record the original machine, epoch, live heartbeat and effective command timeout.
  Join `device_work_dependencies` by org and binding ID. Require a delegation
  dependency matching the task grant ID, revision, scope and expiry, check
  `task_id` and `scope.taskRevision` against the task and independently match
  the outside consent. A workspace command can lack the task dependency.

Stop before A on any missing prerequisite or evidence. Keep both grants well
ahead of their reminders and allow time for disconnect and settlement before
any local deadline. If setup expires, prepare a fresh baseline through the UI.

## Inventory before and after each barrier

Use the [common isolation procedure](#external-isolation-for-both-paths) for every fixture.
For each checkpoint start a new read-only snapshot and save the timestamp and org roster.

Run in psql with `-X -v ON_ERROR_STOP=1 -v org=<org-id>` for every org under an authorized
read-only role subject to RLS. Confirm positive visibility as specified in the restricted ledger below.
Retain restricted per-device counts and evidence IDs, excluding job payloads and command text.

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path TO capybara, public;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL capybara.rls = 'enforce';
SET LOCAL capybara.scope = 'org';
SET LOCAL capybara.org_id = :'org';

SELECT name, checksum FROM _migrations ORDER BY name;
WITH decisions AS (
  SELECT 'grant' AS kind, expires_at FROM device_delegations
  WHERE org_id = :'org' AND revoked_at IS NULL
  UNION ALL
  SELECT 'directory', expires_at FROM conversation_device_directories
  WHERE org_id = :'org' AND revoked_at IS NULL
)
SELECT :'org' AS org_id, k.kind, count(d.kind) AS unrevoked,
       count(d.kind) FILTER (WHERE expires_at <= now()) AS past,
       count(d.kind) FILTER (WHERE expires_at > now()) AS future,
       count(d.kind) FILTER (WHERE expires_at IS NULL) AS untimed
FROM (VALUES ('grant'), ('directory')) AS k(kind)
LEFT JOIN decisions d ON d.kind = k.kind
GROUP BY k.kind ORDER BY k.kind;

SELECT :'org' AS org_id, count(*) AS directory_dependencies,
       count(*) FILTER (WHERE b.status <> 'stopped' OR b.id IS NULL) AS unresolved
FROM conversation_device_directories c
JOIN device_work_dependencies d ON d.org_id = c.org_id
 AND d.authority_kind = 'directory' AND d.authority_id = c.id
LEFT JOIN device_work_bindings b ON b.org_id = d.org_id AND b.id = d.binding_id
WHERE c.org_id = :'org' AND c.revoked_at IS NULL;

SELECT id, device_id, account_id, revoked_at,
       jsonb_array_length(pending_ceiling_reductions) AS pending_reductions
FROM device_machines WHERE org_id = :'org' ORDER BY id;

SELECT :'org' AS org_id, count(*) AS network_invalidations
FROM device_service_networks n WHERE n.org_id = :'org' AND service = 'browser.browser'
 AND EXISTS (SELECT 1 FROM conversation_device_directories c
             WHERE c.org_id = :'org' AND c.device_id = n.device_id AND c.revoked_at IS NULL)
 AND (pending OR jsonb_array_length(scopes) > 0 OR jsonb_array_length(confirmed) > 0);

SELECT device_id, status, count(tag) AS commands, count(tree_id) AS trees, count(*) AS total
FROM device_work_bindings WHERE org_id = :'org' GROUP BY 1,2 ORDER BY 1,2;
SELECT device_id, method, state, revoke_acknowledged, owner_acknowledged_uncertain,
       outcome_unknown, count(*)
FROM sandbox_operation_intents WHERE org_id = :'org'
GROUP BY 1,2,3,4,5,6 ORDER BY 1,2,3;
SELECT device_id, source_kind, target_kind,
       count(*) FILTER (WHERE settled_at IS NULL AND retired_at IS NULL) AS owed,
       count(settled_at) AS proven, count(retired_at) AS retired
FROM device_provider_stop_evidence WHERE org_id = :'org' GROUP BY 1,2,3 ORDER BY 1,2,3;
SELECT device_id, status, count(*) AS placements
FROM device_service_placements WHERE org_id = :'org' GROUP BY 1,2 ORDER BY 1,2;
SELECT device_id, count(*) AS hosts, count(stop_owed_at) AS pending
FROM device_host_services WHERE org_id = :'org' GROUP BY 1 ORDER BY 1;
SELECT device_id, count(*) AS detached,
       count(*) FILTER (WHERE placement_id IS NOT NULL AND tree_id IS NULL AND tag IS NULL)
         AS detached_placements
FROM device_enrollment_debts
WHERE org_id = :'org' GROUP BY 1 ORDER BY 1;

SELECT queue, job_name, CASE WHEN job_name = 'device-grant' THEN data->>'kind' END AS kind,
       count(*) AS total, count(dead_at) AS dead, min(run_at) AS earliest
FROM outbox WHERE org_id = :'org' AND queue IN ('cap-kernel-maintenance','cap-device-service-events')
GROUP BY 1,2,3 ORDER BY 1,2,3;
COMMIT;
```

For reset the two queries using live directories cannot find revoked targets.
At B through E also count **all** directory dependencies by the frozen org and
directory IDs, including retained references. Apply the same browser network
predicate to the frozen org and device IDs without the live-directory join.
Require both counts to be zero. Include private-host IDs, revocation times and
`kill_acked_at` in the restricted inventory, including previously revoked rows.

### Restricted checkpoint ledger

The queries above are summaries. At A–E also export the following projections under
the same read-only snapshots. Use the exact release schema and record all kernel and
plugin journal names and checksums. At /9 rc.218 through 0279 mark 0280 and 0281
absent by journal and catalog inspection. After migration require both and every later
expected migration. Unknown schema or missing evidence blocks progression.

| Source | Required restricted comparison |
| --- | --- |
| Platform roster and org visibility | Compare every `orgs.id`, including deleted and empty orgs, with an independently signed deployment inventory. In each scope verify the effective role has no RLS bypass, enforced org context, table privileges and a known visible scoped row such as a membership. Check a foreign control row is hidden. For a genuinely empty scope require an independent authorized read-only census proving emptiness and a positive same-policy control in a populated scope. If visibility cannot be established, stop. |
| Registration, grants and directories | Match device, machine ID, account and revocation state to A, allowing only documented reset revocations before B. Export org, device, decision ID, root or task, original expiry and revocation time for both decision tables. Join dependencies by authority and binding ID. No pending machine ceiling reductions from B. On 0281+ require no noncomplete `device_withdrawals` by org, ID, scope, provider and generation. |
| Work and receipts | Match operation and binding IDs to the original tag or tree, service and placement. In `device_provider_stop_evidence` retain obligation ID, source kind and ID, target kind and ID, machine, epoch, allocation and settlement or retirement time. Require the exact committed receipts below. Compare placement, host and detached debt identities separately. |
| Networks | Veto only qualifying browser rows on directory target devices. Freeze the target device set before revocation for reset and at C otherwise and query that same set again at D and E, even after revocation removes the live join. A second unrelated device must not veto or change. |
| Outbox and queues | Record every outbox ID, org (including platform NULL), queue, job ID, kind, due and dead state. Match delivery history to the complete queue ledger below. No outstanding device action, fresh obligation or unexplained delta. |
| Audits and epochs | Capture `audit_events` identities, affected decision, reason and time, plus `permission_authority_epochs` kind, ID, revision and full revision for the locked vector. From C allow only reviewed migration effects, then for nonzero maintenance one `duration_removed` directory revocation audit per ID, missing epoch initialization and one device revision increment per committed page. No profile widening or other changes. |

Keep raw identifiers only in the restricted ledger. Publish counts and stage codes only.

### Comparing evidence across schema versions

The operator owns A–C on /9 and repeats the same read-only projections at D and E.
The kernel guard requires the migrated schema. It cannot certify the pre-migration
baseline. Never run it against /9 or substitute the group totals above for the ledger.

1. Capture each org's sorted multiset of `(kind, identity)` rows using the approved
   release's `directory-cutover-guard.ts` ledger field order on both sides. Use UTC,
   PostgreSQL JSON array text with original microsecond precision, explicit nulls and
   SHA-256 of the same UTF-8 JSONB text for network scopes, dependency scopes and
   profile consent. Record empty sets explicitly. Include root epochs, profile and
   revision, registration, operation outcome uncertainty and binding account. On
   /9 mark the withdrawal projection absent only after proving the schema ends at
   0279. At D verify the new table is empty. Do not discard unexpected rows.
2. Match A to B by original IDs with an explicit disposition for each withdrawn
   decision and each command, tree and host obligation. Reconcile the quiescing job
   transitions from B to C against delivery history. Freeze C's exact roster, release
   journals, target devices and identity sets. TWO ends here.
3. At D check the complete migration manifest independently. The guard also requires
   `0280_expand_device_grants.sql` with the checksum above and
   `0281_device_withdrawals.sql` with SHA-256
   `fd8718c29e742ce2b6ac72b4cf1e7c2fc67492f51a8bdba97a6379464d2f00c9`.
   Reconcile C to D by exact identity and multiplicity, allowing only reviewed
   migration effects. Missing read access, unknown changes or skips block D.
4. Compare D to E exactly on Z and reset. For maintenance allow only signed directory revocations,
   matching audits and the specified epoch changes. `assertSameInventory` checks
   unchanged migrated snapshots only. Independently reconcile approved differences
   and reject any other drift, including unrelated networks or profile changes.

The guard blocks org outbox entries in both `cap-kernel-maintenance` and
`cap-device-service-events`, including delayed and dead rows. The independent
operator must separately read platform `org_id IS NULL` outbox identities under
authorized platform read access, reconcile **every** queue against the selected
observation records and require zero outstanding device deliveries through E. An org snapshot
cannot see platform rows. Missing platform evidence blocks the next step.

## Quiesce and withdraw on /9

1. Take a consistent backup for investigation only. Never restore this pre-drain state.
   Stop external event sources and automation triggers. At the
   maintenance ingress allow only the operator and owner sessions, device control connection,
   recovery and health paths. Block grant POSTs, new turns and interactive start approvals.
   Let the measured background launches finish dispatch. Preserve the two live
   commands and owner tree. Stop or cancel unrelated active runs through the UI.
   Verify the run and subagent queues have no active starts. Pause admission consumers for `cap-kernel-runs` and
   `cap-kernel-subagent-runs` using the deployment's queue controls. Account for queued and
   waiting work before resuming. Keep API, gateway, maintenance and outbox workers up.
   Check a new start is refused and the binding inventory does not grow.
2. Break the lab network connection without logout. Keep the program running.
   Under `/api/v1/orgs/:orgId` use the owner's session to DELETE
   `devices/:id/delegations/:delegationId` for the task first with its current revision
   `{"expectedRevision":N}`. Require 204. On 409 reload and review. Before any
   other withdrawal verify the owner audit, revoked task grant and original
   intent, stopping binding, pending original tag and durable maintenance job.
   Task edits, expiry or cancellation invalidate this control. Separately archive
   the owner's disposable local-agent conversation through the owner UI. Verify
   its person mode is revoked and its original tree stop is owed while the host
   consent remains live. For every affected chat root GET
   `conversations/:id/permissions`, then
   PATCH the same path with `{"profile":"request-approval","expectedRevision":N}` using
   the observed profile revision. This may already revoke the conversation grant. Read
   `GET devices/:id/delegations` again. For each still-live row, including automation and
   elapsed rows, send `DELETE devices/:id/delegations/:delegationId` with JSON
   `{"expectedRevision":N}` using the delegation revision. Expect 204. On 409 reload and
   review the new state. Verify the list against the database and halt on hidden live rows.
   Require revoked decisions, stopping bindings and durable tag and tree obligations before
   reconnect. Save the unsettled IDs. Check a delivery attempt alone cannot clear them.
3. Reconnect the original /9 enrollment while control workers are still live. Match each
   command by org, device, enrollment, operation and tag. A reply containing only `killed`
   leaves the tag owed. Require its exact `stopped` acknowledgement, committed settlement,
   stopped binding and cleared dependencies.
   A tree receipt must match service, placementId and treeId on the original binding.
   Check original machine and epoch or allocation against the evidence. A timeout, process
   disappearance, delivery or empty queue cannot substitute for proof.
4. **Stop the host before revoking the machine.** A stopped tree can leave a ready
   placement. GET `devices/:id/machine-consents`. For an enabled host-services consent
   DELETE the same path with `kind` set to `hostServices`, the returned `machineId`,
   `epoch` and `ceilingRevision` from `ceiling.epoch` and `ceiling.revision`, and
   `expectedRevision` from the live hostServices consent. Expect 204. Allow the
   `device-host-services-stop` job to run. Require the original service, machineId and
   placementId in the host receipt, the host row gone and the placement stopped.
   Investigate any remaining installation, ready or rotating placement before the registration check.
   Revoking the machine first can detach an entire placement as unconfirmed debt.
5. Require no active operation, nonterminal binding, unacknowledged revoke, open stop
   evidence or detached debt. An exact stop can leave the original outcome unknown.
   Never replay the command. Reconcile historical rows against receipts and separately
   recorded historical outcomes. No new retirement is permitted.

### Pre-release single-host exception

The [approved reset sequence](../superpowers/specs/2026-12-16-device-prerelease-reset-design.md#supported-sequence)
changes registration handling only for reset. Its
[observation decision](../superpowers/specs/2026-12-16-device-prerelease-reset-design.md#single-host-observation-decision)
applies only to this single-host outage and its isolated rehearsal. Keep all other
checks. Use a separate restricted ledger per case. Preserve business data, logical
devices, local workspaces, journals, unrelated jobs, audit and stop evidence.

1. **Before A** verify rc.218 through 0279 and the
   [offline inputs](#offline-migration-prerequisites-for-both-paths). Use rc.220
   only as the provider pin baseline. Require the official target release to include
   that pin and subsequent merged fixes. Check its platform digest and architecture,
   installed plugin versions, core, backfill and plugin manifest and approved /10 test
   artifact. Take A before closing ingress. Keep replacement logins closed from
   [withdrawal](#quiesce-and-withdraw-on-9) until controlled re-login.
2. **Drain on /9** using steps 1–5 above. After the disconnect control, reconnect
   for original command, tree and separate host receipts. Stay online. Check for pending ceiling reductions. As owner
   under `/api/v1/orgs/:orgId`, list `GET devices/:id/private-hosts` and revoke
   each live permission with `DELETE devices/:id/private-hosts/:hostId`. Keep
   control and maintenance reachable until no private host remains authorized and
   every revoked row has `kill_acked_at`. Retries depend on a recently seen active
   machine. A missing acknowledgement blocks shutdown.
3. **Before stopping any client** freeze remaining directory IDs and target devices
   per org. Require the original active personal enrollment and matching owner for
   each reset target. Recheck every original machine for empty
   `pending_ceiling_reductions`, no active work, unresolved stops, legacy fences,
   detached placements or enrollment debt. Require stopped placements and no host
   rows. On success stop the old clients, prevent restart and record settled journal
   checksums. Keep local state intact.
4. **Reset only** revalidate each target and use the owner's session to
   `POST /api/v1/orgs/:orgId/devices/:id/machines/:machineId/revoke` once per
   affected machine. Verify the exact machine revocation, device `logged_out_at`
   and revoked directories by ID. A stale target can return 204. Missing or changed
   enrollment, local logout or a successful response alone cannot clear this gate.
   Retain clean registrations. Preserve TWO unchanged.
5. **At B** repeat the stop, private-host acknowledgement and reduction checks
   on the original identities. Settle resulting jobs before freezing workers.
   Require zero residual grants and directories in every expiry bucket and org,
   and zero dependencies and network invalidations on frozen targets. TWO alone
   keeps its two directories and stops at C. Follow [queue reconciliation](#reconcile-jobs-and-fence-writers)
   and [external isolation](#external-isolation-for-both-paths).
6. **At C, D and E** repeat B's checks and record actual processes, restart policies,
   both stores' sessions, writer exclusion, full org roster and scoped inventory.
   Compare every queue, schedule and outbox entry including platform rows by identity
   and state. Account for elapsed timers. Keep isolation through E. At C verify the
   paired backup by isolated restore before any /10 write. At D verify the standalone
   migration against C and the expected manifest. Take a fresh E before bootstrap.
   Neither Z nor reset runs directory cleanup.

In separate disposable controls require refusal on wrong receipts, missing private-host
acknowledgement, unresolved debt, absent registration, stale 204, unexpected writer,
missing org, equal-count job substitution, incomplete restore or skipped plugin.
Never inject probes into the measured interval. Record stream continuity, offset and
transient-write tests as **not applicable** because checkpoint comparisons can miss
writes reversed between scans. Mark dedicated cleanup controller, permit and page
recovery tests **not applicable** because this route has no cleanup writer. Give none
of these tests pass credit. Missing checks, a restart, lost isolation or unexplained
changes stop progress. Apply [partial-write recovery](#partial-write-recovery) if
a /10 write was possible.

### Production path — retain the enrollment

This historical requirement applies outside the single-host exception.

Through drain and cutover verification, do not revoke the machine, sign it out, unlink it,
delete its state or replace its credential. Verify the original registration at each barrier.
Record the logical device ID, enrollment machine ID and journal checksum before login.
Stop the old program only after proof, preserving its state for the matched upgrade.
Record these checks separately for each device.

| Check | Required evidence |
| --- | --- |
| Tree | Exact service, placementId and treeId, plus committed settlement |
| Independent host stop | Exact service, machineId and placementId. A wrong machine must leave the host owed. |
| Host row | No matching device_host_services row and the installed placement is stopped |
| Detached placement | Zero placement-only debts, verified independently of the placement status |
| Other debt | Zero remaining device_enrollment_debts and unresolved stop obligations |
| Directories | Count both past and future unrevoked decisions, retaining original dates |

### Checkpoint order for both paths

Use the same complete org roster at each checkpoint. Include empty orgs. A missing org,
unknown scope or missing read privilege fails the check. Compare the original IDs and
expiry values privately as well as counts. Time crossing may change buckets. Each kind
must satisfy `unrevoked = past + future + untimed`.

| Checkpoint | When to collect the per-org inventory |
| --- | --- |
| A | Before closing /9 ingress and scheduled triggers |
| B | After admission freeze, owner withdrawals and verified command, tree and host stops |
| C | After queue reconciliation and the external isolation checks below, before any /10 write |
| D | After the standalone target migrator exits, before cleanup, bootstrap or serving |
| E | Fresh final read after D and any separately approved cleanup, before bootstrap |

At B and C require zero unrevoked grants, active work, unresolved stops and detached debts.
Keep the original registration except for the verified resets before B. Reject untimed rows in either table and any directory
dependencies, including retained references. Stop if the roster or decision set changes
between B and C.

## Reconcile jobs and fence writers

After withdrawal verify the old repair tick has no remaining timed targets. Let the
outbox deliver, including delayed work, and investigate dead rows. Disable restarts.
Stop /9 API and gateway gracefully after cleanup. Stop workers last, including repair ticks.
Finish queue reconciliation before C. If new obligations appeared, halt and follow
the recovery rule below. With consumers quiescent, page every BullMQ queue by state (waiting, active, delayed, paused,
prioritized, waiting-children, failed and completed). Match org, queue and job ID against
outbox rows. Record distinct IDs per kind and state, keeping history separate from pending
work. Repeat the scan until stable. Never dump payloads or flush the queue.

Use this classification for maintenance work. For every other queue require a reviewed
disposition per job and schedule. No pending start may run on reopening. Halt on unknowns.

| Job | Action |
| --- | --- |
| device-grant expiry, reminder, refresh | Only after the withdrawal and proof gates, remove individually verified obsolete pending jobs by ID using BullMQ. Never remove active jobs. |
| device-grant stop, abandoned, rotate, withdraw | Preserve cleanup. Resolve outstanding work through its worker. |
| sandbox-operation-revoke, sandbox-operation-reconcile, device-lower-ceiling, device-host-services-stop | Preserve and verify settlement independently. |
| `device-private-host-revoke` (rc.218) | Preserve the job and retries. Let the /9 maintenance worker settle it while the original machine is online. Match org, device and host ID to the revoked row and verify `kill_acked_at` before shutdown and again after any reset. Job completion alone is insufficient. |
| Unknown kind, mismatched org or duplicate with different contents | Halt and investigate. |

Require zero old producers, pending obsolete jobs and undelivered timed outbox rows. Keep
audit history. Do not rely on a later live sweep to finish a drain.

### Verify queue coverage

Before C reconcile both releases' `infra/queue/queue-names.ts` KERNEL_QUEUES and
installed extension queue declarations with deployment configuration and a complete
store scan. Include platform jobs and queues without keys. Map each queue to store,
shard, database, prefix, client identities, state totals and job IDs. Include repeat
schedules, paused and delayed jobs, timers, repair, relay and external publishers.
Reconcile all PostgreSQL outbox scopes. An unmapped client, keyspace or schedule fails.

For the [single-host exception](#pre-release-single-host-exception), retain full
queue coverage above and use the C, D and E comparisons in place of the following
stream checks. Still prove denial for existing clients and reconnects to both stores.

For historical paths require an independent read-only observer of a loss-detecting store audit stream
covering every shard and prefix, including new keys, scripts, transactions, removals
and client or server restarts. At source retain metadata only, never payloads. Record
store and boot IDs, monotonic offsets, heartbeat continuity, queue and job identity,
state transitions and write outcomes. Correlate with DB session, transaction and
outbox change records. Anchor full scans before C and after E to these offsets and
reconcile every intervening event. A poll, key count or lossy subscription cannot
certify absence of transient writes. Without this capability stop before C.

In separate disposable controls prove detection of enqueue then removal between scans,
a new queue, a restart and an interrupted observer. Prove old open clients and reconnects
cannot write to either store. Never inject probes into the rehearsal interval. Any gap,
unexpected write or lost fence stops the next action and invokes recovery if writes
are possible.

## External isolation for both paths

**These checks apply to Z even when every directory count is zero.** Before C, pre-stage
the approved official target digest and all required local inputs. Check availability without
starting any process. Missing artifacts or evidence block the transition.

1. Disable automatic restarts, schedulers, deployment reconciliation and scaling. Block
   outside clients, webhooks and device connections. Stop every old replica, standalone
   process, extension host, producer and consumer, including internal timers and the outbox
   relay. Capture desired and actual replica counts and the process inventory.
2. Enforce default-deny network and identity policies on PostgreSQL and every queue
   store, including alternate endpoints. Terminate old pooled and direct connections,
   deny reconnection and verify both client lists. Keep only named read-only observers
   and the phase-specific DB writer. Retain policy revisions and denial evidence.
   Check PostgreSQL sessions, including idle
   and pooled connections, against the deployment inventory. Require zero old sessions.
   Identify every remaining connection. Restrict the one-shot processes to database
   access and verify that queue stores and external services are unreachable from them.
3. For the single-host exception use the checkpoint comparisons above while keeping
   steps 1 and 2 enforced through E. For historical paths start independent continuous
   observation before C of **all** internal and extension queues, including delayed work. Keep observing through completion of E. Record workers,
   producer activity, job IDs and states, pending outbox and stop evidence IDs. Require
   no active consumers, producers, new enqueues or unexplained changes. An empty queue
   or two matching endpoint snapshots cannot establish this. A monitoring gap blocks
   progress. Keep the isolation controls in place through E.
4. Take C now. Compare all orgs against B. No migration or other /10 write may precede C.
   Under this fence seal a coordinated post-drain recovery point. Include DB data and
   journals for core and extensions, outbox, queue data and schedules at C (include
   offsets on historical paths), registration, device journal checksum and exact receipts. Verify a restore in an
   isolated non-serving copy outside the fenced deployment against C before migration. Never restore queued
   launches or withdrawn authority.

**Recovery rule.** Restoring any /9 component invalidates C and every later result.
Before any /10 write, repeat withdrawal and settlement as necessary, retake B, reapply
the complete isolation procedure and retake C. Never reuse earlier evidence. If /10
may have written, including a failed migration, keep the fence and follow [partial-write recovery](#partial-write-recovery) before any /9 recovery.
Repeat B and C on the recovered deployment.

## Select the path at C

- **Reset** requires the verified B revocations and zero residual authority at C.
  Proceed to standalone migration only. Keep the reset ledger distinct from Z.
- **Z** requires zero unrevoked directories in every org. Proceed to standalone migration.
- **TWO** preserves one past and one future directory after both independent service
  receipts. Stop at C and keep this control intact.
- **Nonzero maintenance** requires a separate fixture with dated, dependency-free
  directories only. Never use Z for nonzero counts. Require full C isolation and
  recovery, independent execution approval, the official pin digest containing the
  dedicated entry, exclusive controller and [maintenance configuration gate](#maintenance-configuration-gate).
  Missing prerequisites stop the run at C or earlier. Require D and an independently
  signed target manifest before withdrawal. An untimed row always blocks.

Historical disposable controls removed the enrollment with and without host proof.
Both lost the host row. Only the latter left one detached placement. Neither qualifies
as Z. Do not repeat those removals in the retained-enrollment rehearsal.

## Offline migration prerequisites for both paths

Verify the following before C using the exact official digest and approved configuration.
Missing inputs stop the rehearsal. Do not download or install anything inside C–E.

- Check the PostgreSQL version. Split database roles require PostgreSQL 16 or later and
  `db.provisionerUrl`. Keep the runtime connection, schema owner migration connection and
  provisioner distinct. Stop if role setup would be required.
- Inventory every `config.extensions` entry, even if its grant is pending. Verify each
  reviewed local `.tgz` at its configured path or file URL, SHA-512, SDK compatibility,
  dependency order, migration files and writable private `extensionHost.dir` cache.
  If the list is empty, record that fact. Never empty it to bypass a missing input.
- Supply the migrator's runtime `db.url` for reading grants and sealed logins, the
  separate schema owner `db.migrationUrl`, and local `masterKey` and required
  `masterKeyPrevious` keyring for those logins. Verify the dedicated
  PostgreSQL identities for admitted isolated migrations. Never log connection strings,
  keys or passwords. No registry, object store or Redis dependency is allowed for this
  isolated run. Bootstrap archives do not substitute for configured migration inputs.
- Freeze a reviewed manifest by extension name, revision, package digest, schema,
  expected journal before and after, and expected applied files or verified no-op.
  Include kernel backfills and their expected effects. `capybara migrate` applies
  kernel SQL and backfill before processing configured extensions. Pending permission
  reviews and unready split logins can skip migrations with exit code zero.
  **The single-host route forbids all plugin migration skips.** A no-op requires
  proof that the expected journal was already complete. A skipped plugin fails D
  and blocks E even if the skip has a known reason. Only historical paths may list
  a permitted skip and its exact reason in the reviewed manifest. On every route
  require exact manifest equality at D, including identities, checksums and outcomes.
  Missing work, unexplained differences or partial failure block progression.
  Never bootstrap, approve or reconcile logins to make the migration gate pass.

## Maintenance configuration gate

For nonzero maintenance verify these conditions before C and recheck before starting
the one-shot entry after D. No credential source has been approved here. Runtime-only
describes DB privileges and egress. Disabling Redis modules leaves config validation
in force.

| Input | Required evidence |
| --- | --- |
| Local file | Separately provisioned, access-restricted read-only mount via explicit `CAPYBARA_CONFIG_SOURCE=file` and `CAPYBARA_CONFIG_FILE`. Start with only the reviewed image environment allowlist and these selectors. Environment overrides win. Verify resolved inputs and their provenance. Reject remote or fallback sources, inherited configuration and unexpected overrides. |
| Database | Runtime `db.url` only. No owner, provisioner or plugin credentials. Verify the effective identity and database-only egress. |
| Redis | A separately approved inert nonempty `redis.url` without credentials. Verify Redis and external access are denied. Reject connection attempts. |
| Key | Independently approve the custodian, source and purpose of a base64 `masterKey` decoding to 32 bytes. Require empty `masterKeyPrevious`. Never copy the migrator environment, mounts or keyring or supply an arbitrary placeholder. Record no values. |

Before accepting a dedicated key prove the entire path, including audit, publication,
rollback and shutdown, neither depends on existing ciphertext nor reads sealed values
or writes encrypted data. If safe sourcing cannot be established, stop. Under separate
authorization require disposable controls using the actual reviewed official digest
and command. Capture normal configuration resolution, sanitized mounts and identities,
network denials, startup, exact allowed DB effects and clean exit. Missing key or
inherited configuration must fail before mutation. A module probe cannot pass this
gate. Any discrepancy stops execution. For possible writes follow
[partial-write recovery](#partial-write-recovery).

## Standalone migration and final checks

1. **C to D permits only standalone `capybara migrate`** from the pre-staged
   official target image by verified digest. Use its CLI entrypoint with the single argument
   `migrate` (`docker/kernel.Dockerfile:134–135`). Disable image pulls, dependency
   startup, health probes and automatic restart. Do not fetch packages, start services,
   run cleanup or use Compose `up` or the default `init` service. Its shell entrypoint
   chains migration, bootstrap, conditional approval, login reconciliation and optional
   admin creation (`docker/compose.yaml:348–402`).
   Passing `migrate` as a command to that service does not replace its entrypoint.
2. Require a successful exit and exact manifest match. Record the digest, sanitized
   executable and argument names, process tree, mount purposes, identity separation,
   network restrictions, journals and backfill results. Tear down the migrator and
   its secret mounts. Take D. Require unchanged registrations, no new obligations
   and the C decision set.
   Before D passes, compare the entire restricted ledger against C, including work,
   registrations, queue history, evidence IDs and expected migration effects.
   Z and reset must still have zero directories. Halt on any failure.
3. **Z and reset skip cleanup entirely.** For nonzero maintenance only, after D
   require zero network invalidations and dependencies on the frozen target devices.
   Run only the `capybara devices withdraw-dated-directories` entry under
   the [exclusive execution rules](#exclusive-maintenance-runner) with
   the independently verified maintenance configuration. No inherited migrator environment, owner,
   provisioner, conversion or plugin credentials or migration keyring mounts. If the
   approved command cannot boot with this separation, stop. Never start a worker.
   Match each prior directory ID to its revocation and `duration_removed` audit.
4. Take E in a fresh transaction, including on Z and reset. Require zero grants and directories
   across all three buckets in every org. Compare registrations, queue observations,
   outbox and evidence identities against C and D. Reject even a newly issued stop
   settled during the window. Reconcile the closing scan under the fence
   against C and D for the single-host exception or observer offsets otherwise.
   Record D and E separately. If either check fails or evidence is incomplete, keep
   bootstrap, approval and all serving roles closed.

### Exclusive maintenance runner

For nonzero maintenance require one deployment
controller with a durable exclusive reservation keyed by deployment, acquired before
preflight and retained through the final read. Deny other launches and DB writers by
policy. Bind its execution identity to the reservation generation. No lease takeover
on timeout. On lost control deny further writes, terminate the session and reconcile
any in-flight commit before releasing exclusivity. Bound acquisition and DB lock waits
by the reviewed window. A timeout fails the run.

Have an independent reviewer sign the restricted D manifest bound to C, deployment,
digest, reservation generation, complete roster and sorted target tuples (org, device,
account, enrollment, root, decision ID, original expiry). Mount it read-only at a fixed
location. Verify signature and scope before any mutation. Reject arbitrary selectors.
Keep the external deployment fence continuous through the final read. Compare the
full roster and identity ledger across all orgs at preflight and completion. Under
each page lock, before and after withdrawal, verify that device's remaining targets,
ownership and authority vector, and check blockers across its entire org, including
other devices. Network checks use the frozen target device set. Never scan the
global ledger while holding a page lock. Never replace the approved inventory by a fresh scan.
On explicitly authorized retry retain the original reservation and manifest. If
exclusivity was lost, require independent reauthorization binding the next generation
to the same signed inventory and verified prior session termination. Verify both
signatures. The original signature alone cannot authorize replacement. No approval
repairs an observation gap. Subtract only pages proven by exact IDs, original
dates, committed revocations, audits and matching epoch deltas. Halt on ambiguity.

### Signed controller inputs

C3 provides the verifier and claimant. Deployment must supply the external control
plane. Stock Compose cannot provide the reservation or independent DB gate. Before
execution, require independent approval of both key fingerprints, the credential source,
image digest, deployment, database identity, mount sources and observer. Keep signing
keys and DB session-control privileges outside the writer. Compare the reviewed public
key fingerprints out of band. Reject a missing prerequisite.

Use only the official pin release's `ghcr.io/capybara-hq/capybara-api@sha256:<digest>`.
Before granting DB access, the independent launcher must match the release digest to
both signed `image` fields and the local image, verify the platform manifest and
inspect the effective container configuration and mount sources. Refuse any missing
proof or mismatch. The role alone cannot establish image provenance.

Keep the native `CAPYBARA_ROLES=api` without overrides. Missing, combined or other
roles fail closed. Keep the `node /app/bin/capybara.mjs` entrypoint and replace
`start` with exactly `devices withdraw-dated-directories`. Never start API, worker
or gateway services. Disable pulls, restarts and health checks. Use UID 10001,
an empty `/var/lib/capybara/plugins` volume and no TTY (`TERM` is refused).
Allow only the reviewed image environment (including base `PATH`, `NODE_VERSION`
and `YARN_VERSION`), Docker's `HOME` and `HOSTNAME` and the two file selectors.
No env file or command options.

Mount exactly
these inputs below `/run/capybara-cutover`, with no inherited data or secret mounts.
Use regular read-only files accessible only to the process or its dedicated group
(mode 0400 or 0440). Mount the control directory read-only to the writer.

| Input | Contract |
| --- | --- |
| `config.json` | Explicit file selectors from the configuration gate. Only `db` (runtime URL as `capybara_runtime` without query or fragment, RLS `enforce`), `redis.url` equal to `redis://127.0.0.1:1`, approved `masterKey` and optionally empty `masterKeyPrevious`. The inert address still needs approval and network denial. |
| `trust.json` | Independent `reviewer` and `controller` Ed25519 public keys in base64 DER SPKI. Pin the file separately from approval and control inputs. |
| `approval.json` | Restricted D `manifest` including the controller SPKI fingerprint, authoritative `volume` identity and `configuration` digest, reviewer `signature` and, only on recovery, reviewer-signed `resume`. Preserve the original D ledger bytes. |
| `control/permit.json` | Controller-signed `permit` plus `signature`. The permit binds D digest, C, image, deployment, database, volume, configuration digest, reviewer fingerprint, generation, unique attempt, slot, absolute end time and prior evidence. |
| `control/live.json` | Controller atomically publishes `issuedAt` and `signature` only while exclusive DB access and uninterrupted observation hold. Require synchronized clocks. Age must be nonnegative and below five seconds. |
| `state` | One durable writable directory shared by every possible launcher, initially containing only `identity` with the provisioned volume digest. No per-host substitute. Require exclusive creation and durable file and directory sync. |

Use the strict schemas in `packages/kernel/src/infra/cli/cutover-reservation.ts`.
Canonical JSON uses `canonicalJson` in `packages/kernel/src/tools/canonical-json.ts`,
UTF-8 with no BOM or trailing newline, object keys sorted by UTF-16 code unit,
unchanged array order and JSON.stringify scalar encoding. Reject duplicate and extra
fields. Hash canonical values with SHA-256 in lowercase hex. Sign UTF-8
`capybara-directory-cutover/v1/<purpose>/<digest>` with Ed25519, standard base64.
Purposes `inventory`, `resume` and `permit` cover the manifest, recovery proof and
permit respectively. For `live` hash `{current,issuedAt}` where `current` is the
permit digest. Times are Unix milliseconds. Hash the base64 SPKI string for the
reviewer and controller fingerprints. Hash the canonical dedicated configuration file
for `configuration`. Keep approval, control and state files restricted.

Reserve the deployment externally before starting. Admit one attempt with at most
one hour remaining. Slot zero requires the original generation. Each attempt consumes
the next numeric slot by exclusive creation before DB access. Preserve all slots even
on error. For any retry, including same-generation retry, block writes and reconnects
first. Fence the old process and restarts, terminate every residual session, verify
absence and reconcile prepared and in-flight work. Record independent termination
evidence and the fresh census digest. Require the controller to attest those ordered
events, continuous observation, direct predecessor permit digest, generation and
attempt. Require a new reviewer signature binding the exact successor permit digest,
original manifest, reconciled census and committed page count. No automatic recovery
from a torn, lost, stale or restored record. Never delete a slot or recreate the volume.

Before granting DB access the controller must compare mount sources and immutable
identities against an independently stored deployment record. Inspect the host-side
source, volume ID, driver, access mode, credential custody and digest of each input.
Container paths and a copied `identity` file cannot prove provenance. Keep a durable
append-only controller ledger outside the reservation volume with the expected slot,
permit chain, attempt, generation and outcome. Atomically reserve the successor there
before signing. Never issue a live signal for a fork, stale slot, restored snapshot or
missing, torn or uncertain record. Reconcile the consumed slot against the independent
record before any further attempt. Exercise volume rollback with the external ledger
intact and require refusal before DB access. A copied or rolled-back ledger on the
same volume cannot meet this condition.

Identify the short-lived database-roles probe and single runtime backend by `cap-cutover-`
followed by the first 48 hex characters of the canonical digest of
`[deployment,generation,attempt]`. Verify the entire execution identity at the DB
gate independently, including sessions without this label. From preflight through
final verification the PID and backend start must stay fixed, with no second runtime
session or prepared transaction. Prove final-read failure by blocking it in an
isolated control. Require a nonzero stage result, no automatic restart and retained
reservation. The connection uses 1 s lock and 10 s statement timeouts, including the
final scan. Bound the whole attempt independently. Capture write and reconnect denial
**before** termination, then evidence of zero residual sessions and exact outcomes
of in-flight commits. Do not infer termination from a lost socket.

C4 must independently demonstrate cross-host exclusivity or enforced single-host
affinity, storage durability and anti-rollback, attempted alternate launches, loss
of control while DB access is still possible, delayed termination, denied reconnect
and observer gaps. The local watchdog checks every 500 ms. It cannot establish that
remote writes stopped. Enforce the DB gate outside the process even if the writer
hangs. Output counts cover confirmed commits in this invocation only. Reconcile any
uncertain commit separately. For recovery use the cumulative number of proven pages
from the original D, including earlier attempts. Add confirmed deltas only once and
verify totals against exact audit IDs, directories and epochs. No recovery signature repairs an observation gap.

## Partial-write recovery

Keep admissions, restarts, bootstrap and consumers closed. Require an authorized
recovery decision, verified schema compatibility, external effect reconciliation and
review of obsolete jobs and every revocation before any role resumes.

| Last known stage | Recovery requirement |
| --- | --- |
| Proven no /10 write | Abort under the fence. Preserve the drained state. Never restore the early backup. |
| Failed or uncertain migration | Assume partial commit. Compare core, backfill and extension journals and data with C. Require a reviewed forward repair or verified coordinated recovery preserving later revocations. Never start workers to repair an unknown schema. |
| Interrupted cleanup | Keep committed pages revoked. Reconcile exact page evidence under the original manifest. An uncertain commit blocks retry until resolved. Never restore C over later withdrawals. |
| Bootstrap or later | Fence any new processes. Inventory plugin grants, logins, new decisions, external actions and queue effects. Require a separate compatible recovery plan and proof of settlement. Never replay starts or run /9 over untimed data. |

Any /9 restart voids C onward. Repeat B, isolation and C. In separate disposable
controls prove recovery after a committed migration including loss of the success response.
Only nonzero maintenance also requires recovery after a committed withdrawal page.

## Switch and reopen

1. **Only after both D and E pass**, hand off to the separately authorized bootstrap,
   review, approval and login reconciliation steps. Keep admissions closed. Verify the
   provider and marketplace revision before review and activation.
   Upgrade optional local-agents only where installed. Require super-admin re-review.
   Obtain owner re-consent only after reconnect reconciliation. Check the matching kernel, daemon and device agree on modeDigest.
   Do not preinstall local-agents.
2. In the isolated trial verify an actual /9 handshake is refused before dispatch
   separately from rejection of the old credential. Use only approved official artifacts.
   After cutover verification, install the matching binary. A /9 credential must elicit
   the login prompt. Run `capybara-device login --url <deployment-url>` with the same
   OS account and state directory. The /10 program replaces only a /10 login in place
   (it stages the new login and finishes on the original computer); it refuses to replace
   a /9 login (pre-0.1.0 ruling: no continuity reader). In the web confirmation choose a
   new device, never one with the same name. Record both IDs again.
   Require a fresh authenticated enrollment, rejection of the former credential (delete
   the /9 device in Devices; its `capybara-device logout` then forgets the revoked login),
   intact command journal and no inherited grants, directories or host consent. Record any machine ID change. Do not copy credentials or edit the
   protocol number. Restart the program with the new login. Verify reconnect applies revocations, reductions
   and pending stops before accepting new starts. Keep cleanup reachable. A replacement
   enrollment with old debt stays blocked until exact proof arrives.
3. After first reconnect reconciliation, verify the settled journal and retained files,
   confirm old grants do not return, obtain fresh consent and explicitly select a new
   auto scope. Keep general admission closed during the controlled test.
   Verify one new command runs once. Disconnect again. Running /10 work continues,
   new launches stay blocked and offline withdrawal shows stop pending until reconnect
   and proof. Verify an unrelated service retains its network lease while connected.
4. Repeat the inventory, check no obsolete jobs recur and attach evidence before reopening.
   On failure follow [partial-write recovery](#partial-write-recovery).

## Operator evidence

In the restricted ledger record UTC, operator, path, digests, sanitized launch, journal checksums,
per-org A–E counts, exact receipt references and historical unconfirmed outcomes.
Attach restart, process and store session evidence. Include C, D and E comparisons
for the single-host exception or continuous observations through E otherwise. Record
separate D and E verdicts, bootstrap time, handshake and credential refusals, reconnect
and fresh auto result. Submit redacted results, negative controls and untested conditions
for independent review. For a blocked case record the last checkpoint and reason. Any missing gate blocks sign-off.

Record trial authorization and artifact provenance separately. Trial results alone
grant no production cut or device release approval.
