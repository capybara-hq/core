# Object store startup and recovery in isolation

Proposed design for
[#1519, phase P5.2](../plans/2026-12-04-extension-permission-model.md#phase-5-device-streams-storage-conversation-targets):
move the official `object-store-s3` bootstrap provider under the isolated layer and recover
from every interruption on the way. The [execution plan](../plans/2026-12-18-object-store-isolation-recovery.md)
builds the kernel half and its evidence. Two independent static reviews of the proposal passed
at proposal level (restart and promotion boundaries, then the recovery addendum). This document
turns them into rules a test can fail. It authorizes no pin change, release, deployment change
or operator permission.

Core paths below are relative to `packages/kernel/src` at `e098e281e` unless qualified.

## What exists and what it proves

[#2126](https://github.com/capybara-hq/core/pull/2126) runs a renamed synthetic store as the
required bootstrap entry on two isolated replicas
([design](2026-12-16-required-store-design.md)). [#2132](https://github.com/capybara-hq/core/pull/2132)
characterizes in memory how `loadCliObjectStore` (`catalog/cli.ts` 174–246) decides: a matching
pin and a serving decision return the store; a moved pin skips the installed archive and falls
back to another eligible provider. Neither proves the official archive, a surviving peer after
one replica fails, recovery of historical data, a PG or maintenance path, or a mixed-version
fleet. The shipped pin in `packages/kernel/bootstrap.json` stays unchanged.

Ordering gaps this design closes (all in the current code):

- The declared extension pass runs before the installed storage pass, and the full-access path
  does not enforce the isolated readiness requirement (`extensions/host.ts` 1993–2030;
  `assertStorageReady` itself is at 4230).
- `KernelLifecycle.start` (`lifecycle/kernel-lifecycle.ts` 272–470) first runs
  `prepareKernelDatabase` (272), `initializeDependencyEdges` (275) and
  `permissionConfig.initialize` (278, which consumes a staged permission config and publishes
  its effects), then the two marketplace syncs (298, ~316), the first bootstrap pass, the bootstrap review, `host.load`, `ctx.bus` subscriptions, then
  `reconcile`, a second bootstrap pass and the review gate, and only then opens workers, the
  startup gate and the gateway. Delivery by the bus precedes enforcement, and role parts start
  before conventional health. An ingress block alone does not stop work.
- `docker/compose.yaml` runs `init` under `set -e`: bootstrap, then preseed approval, and
  gates service creation on success. A held or failed init can leave running processes intact
  while blocking their replacement.
- The direct persist branch of installation (`extensions/admin-ops.ts` 949–980) activates a
  package without any storage-slot guard.

## 1. Enroll before loading

A deployment that chooses this feature has two independent facts about its storage slot:

- **Enrollment** (permanent): a durable enrollment identifier in the supervisor's deployment
  inventory, and a matching permanent PG enrollment row naming the deployment identity, the
  exclusive provider slot, the predecessor and the signed-off inventory digest. Nothing
  resets it, deletes it or replaces it by recreating the same extension name.
- **Selection** (mutable): the committed owner tuple for the slot. A monotonic fence, selected
  source, immutable install identity and final install generation, both package digests,
  reviewed permissions and realm, exact configuration and destination decisions, grant liveness
  and a version of the effective decision that also changes on same-generation revocation and
  restoration. A separate append-only attempt history records each transition and the original
  frozen decision. No record holds a credential or a signed URL.

**Single owner.** Every writer of the slot takes one transaction-scoped advisory lock (via
`XactLock`, never `LockService` inside a transaction) and compares deployment identity, slot,
predecessor and inventory under it: first enrollment, promotion, ordinary install and the
persist branch (version-exists and manual persist included), grant, config and destination
changes. The comparison lives at the common transaction boundary, so an early check cannot be
the only guard. One concurrent writer wins; the loser observes the committed state and refuses.
Before first enrollment, startup is closed on every replica and the elected predecessor is
verified from a consistent snapshot. A held candidate is never presented as the active bytes.
An existing predecessor keeps serving only while independently admitted.

**Fail closed.** A missing or conflicting enrollment fact, an enrolled slot without a selector,
an unreadable authority row or a stale generation leaves the deployment closed. Ordinary
unselected election applies only to a deployment the inventory marks explicitly unenrolled; for
those the generic direct contract for unrelated providers is unchanged.

**One loader decision.** For an enrolled deployment capture the selected source and both
digests before any candidate evaluation. Inspect declarative metadata without importing code.
Reject a competing declaration, a duplicate slot, a mismatch, a missing pin, a missing module
and an unmet migration prerequisite. The host, the CLI (`loadCliObjectStore`) and the recovery
reader must each agree on the same exact owner and check their own authority; none searches for
a second provider on refusal. A successfully opened store at the same endpoint proves nothing
about selection, so the selected identity is recorded independently of backend responses.

## 2. Offline eligibility and closure before drain

The first promotion is limited to an independently staged and verified archive that needs no
new migration and no other extension to start. Before any drain, offline and without importing
code:

- the current DB already satisfies the candidate's migration requirements;
- the archive declares no new dependency and no dependency on another extension;
- the build is reviewed, and its import and setup are limited to registration and local
  initialization. Providers with effects outside the controlled surface are refused.

An unsupported candidate is refused before drain, with the precise reason. The guarantee covers
reviewed builds and controlled surfaces only: it is a test of the reviewed implementation, not
containment of arbitrary full-access code. A fixture that attempts work before readiness (a
network call, a queue claim, a schedule, a route) must fail the trial on any observed effect.

**Closure.** Before ordinary init the supervisor chooses maintenance or ordinary startup. In
maintenance every ordinary path is skipped: automatic bootstrap (both passes), both extension
load passes, both marketplace syncs (`syncOfficialFromConfig`, `syncExtraMarketplaces`), CLI
catalog loading, route mounting (`mountPlugins`), `extensionLifecycle.start`,
`revocations.start`, listeners, subscription delivery,
schedules including `runOnStart`, queue claims and gateway leadership. Only the PG diagnosis
path and explicitly admitted provider challenges run. On release, all normal bootstrap and
reconciliation passes follow the same decision. A requested replacement starts a separate
round. An automatic init failure leaves the roster closed and diagnosable and never selects a
different owner.

**Ordinary restart.** Every restart of an enrolled deployment applies a provider-first barrier
to the committed selection (and an independently admissible held predecessor) before any other
extension can run: source, bytes, live grant, backend and current config must match first.
Verify a current authoritative reference and digest when one exists; if it disappeared,
reconcile the authoritative record before choosing anything. Missing bytes under a still-live
reference fail. With no reference require a bounded read-only backend operation proving
authorized access to the selected namespace. A cache hit, a presign, an empty response and a
generic health endpoint are not proof. Recheck after every reconciliation and before role
activation. During an active closure ordinary startup is forbidden.

## 3. Lifecycle ordering

The decision (`ordinary`, `maintenance` or `closed-diagnose`) is made once per start, from PG
and the supervisor port (section 4), **before** `prepareKernelDatabase` (line 272), right after
the Redis and PG connectivity checks. It reads only the enrollment row and the attempt and
closure state through the pool; if the enrollment table does not exist yet, the inventory alone
decides (an inventory that says enrolled with no table means `closed-diagnose`). This puts the
three earlier writes behind the decision: core migration and RLS preparation (272), dependency
edges (275) and the staged permission config (278) are ordinary-startup writes and do not run
in `maintenance` or `closed-diagnose`. In `maintenance` the sequence is: verify migration state
(read only: no core or extension migration runs, because eligibility already required the
current DB to satisfy them), provider-first load of the elected store alone, challenge, wait for
the release decision, then the normal tail. No bus delivery, queue, schedule, route or gateway
work runs before release. In `ordinary` for an enrolled deployment the provider-first barrier of
section 2 runs where the declared pass starts. The second bootstrap pass, the
`extensionLifecycle.reconcile` calls and the review gate are unreachable before release in
maintenance. A test traces the actual order and every work-surface counter: the three writes at
272, 275 and 278, both bootstrap passes, both marketplace syncs, `mountPlugins`,
`extensionLifecycle.start` and `revocations.start`.

## 4. Prepare, promote and abort

All transitions run under the closed supervisor and the slot lock of section 1.

1. **Freeze and prepare.** Before draining, freeze an operator-approved inventory of exact
   builds, slots, roles and storage inputs; stop the ordinary fleet including command (CLI)
   processes; require independent supervisor evidence of no outstanding writer. Interlock new
   startup admissions with fence changes and account for processes admitted earlier. Persist the
   previous selector and a unique attempt with an absolute deadline. Deadlines and expiries are
   compared on PG `now()`, never on a replica clock.
2. **Stage before the transaction.** Stage the immutable verified target bytes before the writer
   transaction opens. A failure between staging and commit leaves no selection.
3. **Promote atomically.** Under the serialized comparison with grant, config and destination
   changes, verify inventory, predecessor, staged bytes and approvals, then complete enablement,
   required reconciliation, grant promotion and selection in one transaction. Reread the final
   install generation after all writes and persist it with the committed-closed selector and
   attempt. An ambiguous return is resolved only by an authoritative reread. A committed
   transition is never compensated by restoring the predecessor. Tear down every captured
   consumer and provider before the first read bound to the new owner.
4. **Abort.** Allowed only after locking and proving: no promotion committed, the predecessor
   unchanged, and the old authority still valid. Prove prior-build historical reads under
   closure, issue a fresh fence for the predecessor, then explicitly release the previous
   roster; on any uncertainty stay closed. A later aborted attempt never erases an earlier
   committed selection, and an abort after a commit is refused.

### The supervisor port

The kernel reads the supervisor (inventory, closure, launch permission, process-set attestation)
only through a typed port at start and at every work admission. This change provides the port and
the testing-package double only: no config field, no CLI or HTTP write route and no operator
command exists. First enrollment is reachable only through the double in tests. The PG-only
recovery surface (section 7) is read-only: it is a CLI read of PG state and adds no HTTP route; if
a route is ever added, it needs a `platform-ops` exclusion with a reason, default deny and its own
proposal.

## 5. Crash and release matrix

A durable supervisor closure for each attempt exists before any participant stops. It holds
the inventory of old and planned process identities and the expected PG fence. Every automatic
restart consults this independent closure; a missing controller heartbeat cannot open it. Exactly
one supervisor holds exclusive launch control. Losing that control requires an independent stop
and reconciliation before another supervisor may launch anything.

| Failure boundary | Recovery obligation |
| --- | --- |
| Supervisor closed before PG prepare | Prove exit or continued containment of each participant. Reconcile the actual PG predecessor and the absence of an intervening writer. Begin a fresh fenced attempt, including to restore the previous roster. |
| PG prepared or committed, reply lost | Lock and reread the authoritative attempt and owner. Never replay an ambiguous replacement. A committed owner stays selected. |
| PG released, supervisor did not confirm reopening | Keep ingress and launches closed. Account for effects of surviving participants. Fence and drain, verify exit, invalidate proofs, requalify the selected owner. |
| Partial roster reopened, old supervisor resumes, or a starter paused after reading permission | Stop or independently isolate every stale incarnation before another release. Require the latest supervisor ownership and fence at each work admission. A stale read never replaces proof of exit. A new round that changes storage or runs probes first proves exit or continuous isolation; waiting for the next release is too late. |
| Predecessor being restored when the controller dies | Reread the selector, invalidate the restoration attempt, repeat closure and qualification. Never restore over a committed promotion. |

**Completed CLI receipt.** A single-use receipt, bound to the exact selection, decision version,
fence, build, attempt, deadline and a verified CLI exit. The CLI is a separate process whose
exit is part of the proof, so it is not a live challenge; only role processes in the live
challenge roster count. Duplicate and stale receipts and lost roles are refused. A config
change, a revocation even inside one generation, loss of supervision or expiry invalidates the
round, and an expired deadline never grants admission. The older CLI is not used with new
credentials during maintenance.

**Dual admission.** The release transaction checks the current fence, unchanged authority, all
distinct live challenges, the full inventory and no cleanup debt, then permits work. Admission
requires both that PG release and the supervisor's permission; each incarnation rechecks both
before starting any work. Conventional health is a later observation, never a release input. A
death before release invalidates the round; a death after the last heartbeat can race the
release, so simultaneous availability is not promised. After release, record effects already
produced, close ingress, fence further admissions, stop and reconcile the fleet and enter a new
closed round. Earlier acknowledgements are never reused. A database fence alone cannot prove a
disconnected process stopped, so supervisor enforcement remains required.

## 6. Storage obligations and canary debt

Before any probe write, persist an intent: the immutable original destination decision,
namespace, unique object key, operation ID, attempt, content digest and intended cleanup. The
original operation is reconciled to finality before absence is checked; an unknown result can
still materialize and stays debt. Cleanup needs its own authority at the original destination
and fresh absence proof there after finality. A later destination, a revoked grant or an
unavailable old endpoint cannot erase the debt. A backend that cannot establish finality leaves
the deployment closed. Diagnosis stays available through PG, and each debt row survives every
round until resolved.

**Owed work during closure.** Queues are closed, so nothing here is a queue job. The canary
write, its finality reconciliation and its cleanup are intent-first external calls run inline by
the challenge path: the intent row commits first, then the call, then the settlement row. Debt
resolution runs inline in the same path. An outbox row written during closure (a grant promotion
hint, a `kernel.plugins.changed` notice) drains only after release. No BullMQ job is added by
this change.

Historical bytes are read through the selected provider directly, with no local cache and no
presign shortcut, then the same live reference and expected digest are rechecked (the reference table is the
kernel's blob reference table; if it carries `org_id` the recheck runs inside
`asPlatform(reason)` with the `// org-filter: deployment-wide` marker). A
concurrently deleted last reference invalidates the probe and requires fresh selection or the
reviewed empty-store procedure. Missing bytes under an unchanged live reference fail
qualification (the cache path is `extensions/blobs.ts` 240–270). Test fixtures are a dedicated
durable test package and a dedicated historical test object, verified for ownership, retention
and digest before drain; user objects are never fixtures, and a maintenance path whose fixtures
cannot be held through cleanup is refused.

## 7. PG restore

A restored PG may carry an old enrollment, selector or debt set. Before any startup the
deployment reconciles PG with the independent inventory: enrollment identifier, slot, owner
identity, fence floor and outstanding intents. A PG whose fence is behind the inventory, whose
enrollment is missing while the inventory has one, or whose debt rows lack intents the
supervisor recorded stays closed and reports through the PG-only recovery surface. That surface
reports phase and outstanding work without opening a catalog, resolving declared modules,
loading the provider or depending on valid storage settings. Changed approvals or config
require a newly reviewed snapshot under the same committed owner: lock, check the previous
snapshot, advance the fence, open a fresh closed round with a new deadline and invalidate every
earlier challenge. A different owner is a separate promotion.

## 8. Mixed-version fleet

The expand step ships first: tables and a reader that enforces nothing while the inventory says
unenrolled. The selector carries a record version; a build meeting a newer version than it
knows refuses to start work (fail closed). A build older than the feature cannot be stopped by
PG, and a process that never writes a challenge is invisible to PG. So release rests on the
supervisor: the release requires the supervisor's attestation that the set of live launchable
processes equals the inventory, and that the set of distinct live challenges equals that same
set. Enrollment is refused until that attestation shows every inventoried build reads the
enrollment and selector. A legacy replica running an unlisted build makes the attestation fail
and blocks release by the supervisor's permission, not by anything PG holds. A mixed fleet during
a maintenance round is unsupported. CLI receipts carry the build, and a different build is
refused. Rolling back after enrollment is not supported; the proof is a refusal.

## 9. Evidence required for completion

Each item is a deterministic test; none uses a fixed sleep.

- Fixture matrix: both import paths, same-version changed bytes, duplicate attempts, lost
  commit reply, grant reversal in one generation, config change, held and failed bootstrap,
  ordinary restart before and after abort, expired rounds, catalog unavailable, CLI refusal
  before module execution.
- Loader contract: a differently named declaration, a second approved install on the same
  namespace, removal of either enrollment record, enrollment racing ordinary installation;
  zero evaluation of every alternate candidate.
- Dual-replica run on the maintenance path, and a run where one node fails (before the last
  challenge, after it, after release before role start) while the other survives: observe
  effects on every work surface, canary debts, cleanup and actual process exit; recover with a
  new round; total restart; unavailable supervisor.
- Late success at A after an apparent absence, a new config at B with the same key, revoked
  cleanup authority, reopening with old debt.
- Compose-shaped init failing while held, a maintenance-only entry before ordinary init creates
  contexts, no unattended bootstrap side effects after reopening (synthetic harness only).
- The official signed archive and provider-side backend operations need separate
  cross-repository evidence; 5.3a stays closed. No inference from synthetic dual startup to a
  live switch.

## Not in this design

- No pin change in `bootstrap.json`, no release, no deployment file change; a compatible core
  and deployment change are reviewed separately before any pin moves.
- No operator permission is opened: no config field, command or route lets an operator enroll,
  choose, reset or delete an owner, waive debt or skip a closure. Enrollment exists only through
  the test double (section 4).
- No second provider candidate on refusal, no compatibility layer for a pre-feature format
  (pre-0.1.0), and no in-process fallback.

## Open decisions

The real supervisor (exclusive launch control, inventory, enforcement), backend finality for
the official provider, the official archive's behavior, and cross-repository deployment support
are unverified and outside this change. The kernel half defines their contracts and tests them
with a testing-package supervisor double. Whether the first production cut uses `init` or a new
maintenance entry waits for the deployment review.

## AGENTS.md rules touched

- **Multi-replica discipline:** no process-memory state; the selector, attempts, debts and
  challenges live in PG, writes run in `@Transactional()` under an `XactLock` advisory lock,
  owed work is an outbox row in the same transaction (drained only after release), canary work
  is an inline intent-first call, and no BullMQ job is added. Cached authority fails closed past the grant epoch.
- **Migrations:** plain SQL expand-only files (`0287` at `e098e281e`, checked by
  `pnpm check:migrations` and `check:applied-migrations`); the new tables are deployment-wide with no
  `org_id`, so no RLS policy applies; applied files stay immutable.
- **Extensions:** each revision runs under its own grant, isolation failure refuses
  activation, no restarts, migrations expand then contract, hooks observe or deny.
- **Object storage:** key prefixes are added by the kernel; presigned upload size is enforced by
  the store; the canary writes through `ctx.storage`, never a bypass.
- **Plugins and the catalog:** downloads are verified against recorded integrity; the review binds
  the revision grant; installs ask nothing.
- **Tests:** unit tests need no database; the dual-replica and node-failure tests live in the
  `container` project and join `packages/kernel/test/container-tests.json` (kernel
  files) or `packages/testing/test/container-tests.json` (testing-package files) in the same
  change; no fixed sleeps, no
  per-test timeouts.
- **Before 0.1.0:** no compatibility layer; the mixed-version rule is a refusal.
- **Language:** English for docs, comments and identifiers.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
