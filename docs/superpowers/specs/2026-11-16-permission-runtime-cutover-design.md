# Permission runtime cutover contract

Status: technically accepted contract on 2026-11-16; implementation and activation remain gated. Sources and prerequisite gates are pinned in `../plans/2026-11-16-permission-runtime-cutover.md`. Task 7 source and file-only clarification are now independently accepted at ce94b4d2bd0f0e35e3cb5f413406cab5441ee237, as recorded in task-7-accepted-binding.json and the copied accepted wire handoff. Primary integration is accepted at `55979ebb89fe1a7bd730e5f5c854d0b6e9b1af1f`; later component integration remains a separate gate. No file-only field/API or prose-derived grant is introduced. This file is the shared handoff to Tasks 9 and 10.

## Required managed-output interface and wire

Use the merged SDK method unchanged:

```ts
readOutput(h: SandboxHandle, ref: SandboxExecutionRef,
  opts: {offset: number; maxBytes: number; signal: AbortSignal}): Promise<
  {data: Uint8Array; offset: number; nextOffset: number; totalBytes: number}
  | {unavailable: "lost" | "expired"}
>;
```

Add device operation `backgroundReadOutput` with request args exactly `{ref, offset, maxBytes}`. No scope, path, actor override, grant or limits is accepted. Ref has exactly `instanceId`, `instanceGeneration`, `operationId`, `executionId`; it must match the task's stored device/provider/instance. Success wire value is exactly `{dataB64, offset, nextOffset, totalBytes}`; unavailable is exactly `{unavailable:"lost"|"expired"}`. Unknown keys reject. Bounds: offset/nonnegative safe integer; maxBytes/integer 0–65,536; totalBytes/nonnegative safe integer; nextOffset equals offset plus decoded byte length, with no overflow. For offset beyond total, require empty data and unchanged nextOffset. For an available range, decoded length equals min(request budget, total-offset); unexplained short ranges reject. Decode only canonical valid base64 under frame size limits. Response offset must equal this request's offset.

The kernel adapter sends `min(callerBudget,65536,maxReadBytes(effectiveFrameBytes))`; response invariants use that sent budget. The effective capacity and multi-read algorithms below are normative; a single clamped overlap/suffix request is insufficient. Metadata probes always use zero. If a nonzero read cannot fit data, fail as a transport-capacity error rather than claim EOF. Server validation and SDK cap remain backstops. Deadline/abort is OP_DEADLINE_MS with the caller signal; it cancels only the read. A relay RPC ID may change on retry; the execution ref and byte coordinate do not. Wrong ownership/generation raises scope-denied, absent/untrustworthy retained storage returns lost, known expiry returns expired. Unknown start state is not silently remapped to no launch.

Backend output is one raw merged byte stream before capture, with append-only committed snapshots. Preserve accepted spool journal predecessor/decision evidence, sticky faults and independent stopped evidence. A collector fault remains lost even if child exit raced; cancellation may separately become stopped. Retained bytes may remain readable through lost supervision; do not discard them merely because status is lost. Never adopt an artifact/path/PID as a replacement reference. Output capture truncation is not spool truncation or task cancellation.

## Consumer mapping and authority

| Consumer | Authorization and byte behavior |
| --- | --- |
| TaskOutput | Task's own conversation and org only, fresh device-owner access, existing invocation access. Assemble the parser history from `max(0,readOffset-4096)` and a fresh-byte window through successive bounded reads; see the progress algorithm below. Advance PG readOffset only for newly delivered bytes, including terminal replacement decoding at the verified stream end. Remaining count is max(snapshotTotal-deliveredOffset,0). Repeat bounded calls for larger tool budget; no string-dedup heuristic. |
| HTTP output | Existing visible task conversation or permitted ancestor path and fresh user/device checks. Probe N with budget 0, then assemble every byte of `[max(0,N-tailBytes),N)` through successive capacity-bounded reads. Growth after probe does not extend this response. Preserve leading-fragment UTF-8 handling, unavailable reason and finished-event fallback. |
| TaskStop / finish / poll summary | Existing own-conversation or authorized human stop path. Exact-ref status/stop/tail only; five-second grace, final 20 lines, finish event cap 4,000 characters. Never read a file with exec after stop. |
| Ordinary Read artifact | Current ordinary file authorization only. No task capability grants a path, no profile widening and no automatic resume from task API. Artifact absence/replacement does not alter retained spool bytes. |

TaskOutput control API never accepts a caller-supplied ref: load it from the authorized row. HTTP must not let an ancestor visibility check turn into arbitrary device/ref authority. Use exact recorded generation even if the device has since recreated; do not send old ref to a new instance and search its files. Read access requires no fresh execution operation, profile approval, owner grant or provisioning. Existing real device-access revocation still denies reads.

Kernel state retains task ID, device/provider/incarnation, full execution ref, starting scope and authority provenance, operation/input hash, retention deadline, cancellation intent/outcome and byte cursor. Ref publication and start uncertainty are distinct. A successful start retry returns the original ref/authority; it neither truncates files nor reruns the command. Tail cannot implement positional output. Output retention cleanup cannot prune active cancellation, retirement or at-most-once records.

## Artifact location decision

For new tasks, publish `${workingRoot}/.capybara/tasks/${taskId}.out`. workingRoot is resolved by the same trusted project/default-root resolver as command execution. Check it against the admitted write scope and implicit deny rules before any file creation; persist/hash the absolute path. Do not select arbitrary expanded roots or default roots.tmp if the intended root is denied. Failure is pre-effect and actionable. Accepted helper pinning, no-follow exclusive creation and separate private spool/mirror remain mandatory. OutputPath is not user-selected. Existing rows retain their old paths for display/ordinary access only and enter retirement rather than ref conversion.

## Runtime/helper identity and bootstrap

The actual bootstrap produces `runtimeIdentity = {runtimeHash,helperHash,imageFingerprint,instanceGeneration}` from installed, verified bytes/environment for that instance. It cannot copy request values, SDK package version or a test's fake support report. `runtimeHash` binds the installed runtime bundle manifest; `helperHash` binds the deterministic manifest of all trusted execution/native/output helper bytes, including the accepted output-spool helper and worker control bootstrap; `imageFingerprint` binds the actual runtime environment/image used; instanceGeneration matches both hello and operation refs. The canonical manifest format/order and post-commit binding protocol below define this producer; verify installed bytes before admission. A changed helper set invalidates the report and requires fresh evidence.

Use `permission-runtime-reports.ts` verification and Machines report ingestion, preserving opaque revision semantics. `stagePrivateSource` verifies source hashes/owner-only files; the output helper currently uses fixed bundled Python source via isolated Python. Attestation must cover that actual source and interpreter/environment, not pretend it was the native-files bundle. No model input chooses helper source, executable path or private storage. Missing evidence means no advertised support. Full remains same OS user. Linux restricted support is delivered: the Linux restricted launcher was proven on Docker (aarch64) and on a CI x86_64 runner (Linux 7.0, Landlock; evidence commit 63a449ae1, `VALIDATED_ARCHES` covers both), and the Linux and local-Docker operation backends (permission activation W2-S, 427f19362) run on it; still, neither synthetic identity nor successful parsing is evidence: support is advertised only from a verified installed report.

## Advanced device OWNER ceiling — freeze before Task 10

This proposes an explicit replacement for the old daily `mode` selector while retaining its independent owner authorization. It is a ceiling, not a conversation profile or a choice of runtime backend (`os|docker` remains separate).

Proposed persisted local policy format `version:2` retains allowedDomains, allowCredentials, cpu and memoryMb, replaces mode with:

```ts
ownerCeiling: {
  fullAccess: boolean;
  restrictedProjectReach: "workspace" | "os-user";
}
```

No new project registry/root allowlist is introduced. Kernel `device_projects` stays authoritative. Valid old `mode:auto` translates exactly to `{fullAccess:true,restrictedProjectReach:"os-user"}`; valid old sandbox translates to `{false,"workspace"}`. Preserve existing domains/resources and strict provenance. The one-time version conversion is explicit, locked, atomic and non-widening; malformed/missing policy has no auto default and blocks operation admission. New setup defaults to `{false,"workspace"}` until the local owner expressly authorizes more. After conversion the active parser has one new format; no indefinite compatibility layer. Migration fixtures prove both exact mappings and corruption refusal. The approved public-format replacement includes this conversion; the exact technical schema still requires builder acceptance before implementation. Platform/org/cloud conversion is specified below and retains SandboxLimits.mode solely as an internal ceiling encoding.

Concrete CLI surface proposed:

```text
capybara-device ceiling show
capybara-device ceiling set --full-access allow|deny --project-reach workspace|os-user [--yes]
```

Both set fields are required for an explicit atomic target. Any widening requires local TTY confirmation or --yes with a consequence statement; narrowing applies directly. Show prints the owner ceiling, restricted network baseline and current independent org/runtime restrictions separately, with policy revision. Existing network/resource policy commands remain. Remove `mode auto|sandbox` daily commands at cutover; login/service instructions point to ceiling show/set. Backend strict reader translates the persisted explicit fields into existing DeviceOwnerCeiling, including immutable roots and denied-read rules. Full never creates a privileged OS identity. Owner-only CLI authorization must not be inferred from a web profile selection.

Proposed HTTP/view contract on existing device routes:

```ts
// Read-only device detail/report view; exact schema is owned by kernel.
ownerCeiling: {
  revision: string;
  fullAccess: boolean;
  restrictedProjectReach: "workspace" | "os-user";
  restrictedAllowedDomains: string[];
};
// Local POST /api/v1/orgs/:orgId/devices/:id/policy addition:
ownerCeiling?: {fullAccess?: false; restrictedProjectReach?: "workspace"};
// Existing cloud PATCH /api/v1/orgs/:orgId/devices/:id replacement for mode:
ownerCeiling?: {fullAccess: boolean};
```

Local web writes can only narrow: reject true or os-user even if currently present; only the local owner CLI can widen. Existing authenticated owner web-session checks, policy operation IDs, offline/pending/refused statuses and fresh strict reconciliation apply. Detail readers see last reported facts with online/freshness status; a stale report is not authority. Nonowners get a read-only view. Retain separate allowlist editing, pending operation progress and failures. Cloud owner changes remain session-only, validated against org/platform/provider ceiling with explicit confirmation for widening; they cannot open an outer network boundary. Do not interpret removal of the old mode field as cloud Full authorization: use the effective owner policy and provider authority; a missing setting cannot grant Full. Update route schemas/platform parity as part of backend implementation, not by hand-mirroring a new web-only API.

Task 10 replaces DeviceModeSection's radio cards with advanced device authorization details: Full allowed/denied, project reach and restricted network baseline; a local narrow action and exact local CLI widening instructions; cloud owner editing where permitted. Connection setup must explain these ceilings. Conversation PermissionPicker remains independent and never writes them. Removing the daily selector must not remove an existing owner restriction or imply that Request approval/Approve for me need a daily device-mode switch.

Network wording must preserve schema1673: local Full uses host environment networking and is unaffected by sandbox.limits.egress:none or the restricted-domain list. Restricted local execution honors its scoped/org/owner network rules. Cloud Full is still bounded by real provider/environment/platform network controls, including egress:none where the kernel controls that boundary. Do not display a universal network-off guarantee for local Full.

## Common writer/event-render handoff to Task 9

Task 8 owns physical device/task authority facts and reusable writers, not new live context-building queries. Task 7's accepted `PermissionTransitions.recordLocked(change,writer)` remains the lower transaction service. All user profile changes and system authority resets (owner ceiling, device/project binding, runtime identity/instance changes) must converge through accepted 6c/7 authority writers; no second profile publisher in device routes or UI. Preserve root revision, actual actor/null system actor, nullable device/scope and descendant supersession/recheck outbox semantics. Bind these details to accepted ce94b4d2 and its copied handoff; do not use older pending-review prose or skip the primary integration gate.

Freeze these common service responsibilities: authority reader returns immutable effective facts; transactional transition writer appends revision/history/audit/outbox; model-context event writer records a snapshot before the model next consumes it; pure renderer renders that recorded payload only. The writer deduplicates per conversation under the existing event transaction, including descendants, using recorded revisions/facts—not a process-local cache. Task 9 owns the versioned payload/schema and text for new profile/device-path context and the active `permission_profile_changed` DriftReason. Independent acceptance of its named design and plan artifacts below is a hard prerequisite to shared context/event-writer edits; this sentence is not permission to choose the schema later during coding. Task 8 supplies actual starting-grant notice facts and selected working root; it must not independently invent English model text or a second event type.

Existing `runtime/context/device-paths.ts` renders historical tier/isolation and mode/network events. Keep these branches and their exact bytes. New event payloads need an explicit distinguishable version; old events without it continue through old rendering. New logs may carry selected project roots, effective profile/revision, starting-work distinction and real network boundary, but replay never resolves current DB profiles, runs a reviewer, probes runtime support or rewrites historical events. `permission_reviewed` is audit evidence, not automatically a system prompt. Persisted tool results/finished events retain their original text. Task 9 must run zero-drift fixture groups before/after changes and test replay under deliberately different current policy.

Do not delete old mode rendering merely because CLI/web controls disappear. Coordinate the final cutover with Task 9 so new production operations cannot emit a misleading old daily-mode description. Task 10 consumes the accepted owner view above and Task 7's `approval.command.permissionScope`, terminal superseded card semantics, and exact displayed candidate arrays only after those handoffs are accepted.


## B1 — platform and org device sandbox settings

The [approval-only profiles design](2026-11-19-approval-only-profiles-design.md) defines
the current platform and org inputs. Config accepts `devices.outsideSandbox`,
`devices.network.default` and `devices.network.ceiling`. Environment overrides win over
file or Nacos, then configured fields win over deployment settings. The admin console
writes `devicesOutsideSandbox` and `devicesNetwork`. Orgs write `outsideSandbox` and
`deviceNetwork` under the platform ceiling. A missing override follows the next ceiling,
and an invalid current stored value fails closed.

File, Nacos and environment inputs all undergo strict schema validation, including whole-section
environment overrides. Publication validates the current version 3 projection, with configured
or delegated outside-sandbox and network sources, egress, org hosts and the canonical host list.
It fingerprints the canonical nonsecret projection. The platform authority lock orders
publication against settings writes and operation admission. A valid predecessor and matching
compare-and-swap permit a change through live reload or explicit startup activation. Semantic
changes update revisions and owe exact revocations in the same transaction. The active fingerprint
continues to fence stale replicas. See [permission config activation](2026-11-16-permission-config-activation-design.md).

**Device lifecycle after the pre-release cleanup.** Operators recreate rc devices and
review permission settings under the current keys. Device operation admission uses the current
owner policy, platform and org ceilings, and the provider's applied limits. Provider updates,
recreates and file resets keep their current lifecycle fencing. Configuration publication
remains the authority for effective configuration and transactional revocation.

**Managed background revocation.** Recovery uses the exact recorded start or execution
reference in the current operation reconciler. Provider-confirmed destruction is evidence for
the exact device, provider and instance generation. A dial-in provider's best-effort destroy
cannot establish an end. A newer generation, an unavailable provider and the foreground
deadline likewise provide no evidence for a background execution. Before resuming a
suspended instance, deliver any owed background stop by exact execution reference or
revoke an unconfirmed dispatch by operation ID. An unconfirmed stop keeps the instance
suspended for retry. If a non-dial-in provider reports definitive loss of supervision, the
kernel can replace the instance on its existing filesystem after fenced destruction succeeds.
The provider must persist a stop before returning `cancel-pending` for a suspended instance and
honor it before resuming. Replacement after a limits change and cleanup of a retired provider
keep the old handle for retry if destruction fails.

The managed revocation reconciler allows eight failed deliveries, with exponential backoff
starting at 30 seconds. At exhaustion the kernel records a dead letter for the exact operation
and stops automatic delivery. The task shows **End status unknown** and asks its owner to check
the device directly. Exhaustion does not acknowledge the stop. An operator can explicitly retry
the dead letter. Later verified evidence clears the dead letter and updates the current task view
while the previous finish event remains in the log. The migration schedules an initial delivery
for existing managed tasks whose stop request still awaits the provider. Earlier destruction
records without explicit confirmation provide no evidence.

## B2 — authenticated owner facts and independent project reach

The report is one strict object everywhere, not a synthetic old mode:

```ts
type OwnerCeilingReport = {
  version: 2;
  revision: string; // opaque strict-reader whole-policy authority identity
  sequence: number; // nonnegative safe integer, persisted under the policy lock
  fullAccess: boolean;
  restrictedProjectReach: "workspace" | "os-user";
  restrictedAllowedDomains: string[];
};
```

The device strict reader builds this from version-2 policy and trusted roots/device identity. Its existing file-generation revision detects edits even if visible fields are unchanged; sequence advances durably on each newly observed revision under the policy lock. Persist `{sequence,lastPublishedRevision}` in the private `owner-report.json` sidecar; exclude that sidecar from policy revision input so publishing does not recursively change the policy generation. The sidecar update and report issuance are ordered under the existing policy lock; a crash before durable sidecar update emits no report. Missing/corrupt sequence state cannot restart at zero on an existing machine; reconcile against the authenticated stored maximum or block pending owner repair without widening. An external policy edit is strictly validated before sequence/report publication; missing/corrupt state blocks new admission and reconciles live owners fail-closed. The local backend uses the fresh strict state, never the cached report.

Use this exact report as `hello.ownerCeiling`, `policy.ownerCeiling`, successful policy response `.ownerCeiling`, policyStatus applied result `.ownerCeiling`, and recorded operation backfill `.ownerCeiling`. Persist it in the machine's authority summary with authenticated connection generation, observedAt and sequence. The actual active authenticated machine credential/device association supplies identity; callers cannot supply another device. `Machines.recordHelloV3`, `recordPolicy`, policy result resolver/backfill and `policy-summary.ts` normalization/diff all enter the existing device authority writer and publish changed effective facts. Same sequence+revision+bytes is idempotent; lower sequence is stale, same sequence with different bytes is a protocol conflict. New connection hello revalidates the current summary; reconnect does not reset sequence. A new machine credential cannot adopt an old machine's sequence or authority. Old policy summaries convert only via the authorized migration and remain stale until a valid current report; they cannot synthesize a revision as if the device attested it.

`PermissionFacts`, project list/candidates/binding/browse, operation scope construction, preview and device GET all consume these persisted authenticated fields. Unknown/stale/missing reports disable new authority with a specific reason; they never infer Full or outside-workspace reach from mode. A disconnected machine may show last-known facts labeled stale, while admission refuses offline/unverified state. The reconnect/report barrier and fresh device enforcement close disconnected local narrowing before any new operation. Policy-operation pending/applied/failed state remains visible; an applied response is accepted only after the matching report is committed.

**Intersection rules:** `effectiveFull = platformFullAllowed && orgFullAllowed && owner.fullAccess && runtimeFullSupported` (and real outer environment ceiling). Restricted project reach uses the owner reach independently of owner.fullAccess. To preserve the previous platform/org absolute filesystem ceiling, outside-workspace reach is allowed only when platform and org Full permission allow that wider *device ceiling*; this gate does not grant conversation Full. Thus with those higher ceilings allowed, all four owner combinations are representable: false/os-user permits a selected outside project under a restricted profile but no Full; true/workspace permits Full while restricted operations/browse remain workspace-bounded. Higher-level off narrows restricted reach to workspace as it did before; no owner report overrides it. Cloud projects remain within their provisioned filesystem. Keep canonical denied-read roots, skills protection and home/too-broad checks. device_projects alone proves project membership; neither hello nor browse registers projects.

`needsFullCeiling` must split its existing conflation of Full execution and broad browse: classify `requiresFullExecution` from profile/device+environment scope, and `requiresBroadProjectReach` from the validated browse/project root and applicable ceilings. Do not use owner.fullAccess to deny an otherwise authorized false/os-user browse, nor use broad browse to advertise Full. Internal limits.mode remains lifecycle ceiling encoding only and never re-encodes these two facts for public readers.

Maintain two projections: whole authority revision/epoch includes reach and restricted hosts and refreshes affected restricted admissions; the Full consent scope revision includes effective Full permission and device/project/environment roots/absolute boundary plus existing semantic full_revision epochs, not restricted-only reach/domains, whole-policy sequence, mere runtime evidence arrival or generation churn. Runtime identity/generation belong to operation admission/availability fencing; they change Full consent only when the independently granted semantic scope actually changes. Existing full_revision and semantic invalidation hooks remain the mechanism. Restricted-only edits do not reset unrelated Full consent or cancel Full tasks; removal of Full or a true absolute environment change does, and widening requires fresh Full consent. Device report writer, config/org writers and supervisor reconciliation must use the same distinction. Required tests cover all four reports through actual preview/browse/admission/view, stale/reordered reports, disconnected narrowing, local web narrowing-only enforcement and preserved Full on restricted-only changes.

## B3 — shared execution classification and durable running authority

Add one kernel-internal predicate `isExecutionMethod(method): method is "exec" | "backgroundStart"`, owned by operation-authority's leaf types. Use it in `operation-intents.ts` host-addition capture, `permission-config-publication.ts` platform network selector, `orgs/settings.service.ts` org selector, `local-devices/policy-summary.ts` owner selector, the accepted Task 7 `PermissionCallGrants.forExecution`/admitted-grant lookup and the local provider's authenticated exec/backgroundStart authority resolver. No native, browse or preparation method acquires execution hosts. All selectors must inspect the immutable stored granted-host provenance, not infer authority from flattened scope hosts or today's unrelated run.

**Chosen lifetime model: retain the start intent as running authority.** Extend the durable intent state union/schema with `background-running` and explicit acknowledged result/ref fields. An acknowledged start records the typed stable result in the intent and task row atomically under the accepted shared authority locks and row fences; it does **not** call foreground `OperationIntents.complete`. `PermissionCeilingWrites.publishLocked` candidates include `background-running` in addition to admitted/dispatching/started-or-unknown. The start RPC can be complete/retryable while this intent remains revocable. Result retention and live authority have separate lifetimes; pruning either task output or a start-response payload never removes the live record/ref/grant provenance.

Pre-effect admission still requires the genuine current run execution claim. Once dispatch occurred, exact-result acknowledgment/reconciliation is not another admission and must not require that launching run still be running: verify the persisted operation ID, input digest, dispatch execution identity and task ID, exact generation and result. A task-specific recovery worker may do this under its own durable claim without impersonating a foreground run. Return a recorded result only through authorized task/call access. The same acknowledged operation never dispatches again or refreshes starting authority merely to recover a result.

If a writer revoked the intent before the start acknowledgment, attach the returned exact ref to the already-revoked task obligation, preserve revocation, and enqueue/join its deterministic cancellation; do not resurrect background-running. If revocation commits after acknowledgment, the writer selects background-running and enqueues the same task-owned cancellation. The revoke worker branches on backgroundStart and calls exact background.stop, preserving grace/pending outcomes; foreground revoke remains separate. Stop-before-ref sends the existing exact operation revoke and recovers by the stable start identity, never PID. A task tag belongs to the task/operation, never the launching holder token. Foreground claim loss/reaper cleanup excludes acknowledged background authority; root normal run completion leaves it live. Explicit sub-agent/deletion policies retain their intended task selection.

On true terminal settlement, atomically persist the terminal task/event and remove the intent from active revocation selection; unresolved cancellation or lost supervision retains an independent pending obligation. Prior exit, cancellation-won and output-fault states keep their accepted meaning. No run foreign-key cleanup can cascade-delete a live task authority row; store run attribution durably even if the live run is gone. Exact granted-host source/id/account/evidence and any originally bounded validity are persisted with the starting grant; run completion alone cannot silently discard that task's admitted authority. Actual source revocation/expiry, owner/org/platform ceilings still apply. Profile-only changes leave it unchanged.

Required joined tests invoke real platform/org/policy writers and outbox consumers before/after ACK, after launching run completion and through disconnect; include independently valid additions surviving owner baseline removal, two tasks with only one affected, duplicate revoke, stop-before-start and revocation racing ACK. Direct supervisor tests are insufficient for this new selection/lifetime join.


## B4 — generation allocation, binding handshake and manifest producer

Keep the accepted identity comparison `instanceGeneration === String(device_instances.created_at.getTime())`; do not substitute a device UUID or first-operation ref. Use a two-stage **post-commit binding** for local instances:

> **Superseded for local devices (device-provider design, 2026-11-21; #765).** Local devices are now the `device-local` plugin, which commits and binds its own generation inside `create` (before the kernel allocates `created_at`). The kernel's generation stays `created_at` for its own records (intents, tasks, retirement), but an execution ref's `instanceGeneration` is the provider's: the kernel matches a ref by operation id and handle id and never compares its generation with `created_at`.

1. A first authenticated v3 hello may be unbound: `instanceGeneration:null`, no runtimeIdentity, and permissionSupport reports no supported operations with an initialization reason. It still carries strict owner report, roots, program version and transport capacity. Only bootstrap/lifecycle/report/policy controls are admitted in this state; no user operation. It is never a verified unsupported capability result that would wrongly prohibit the accepted deferred-check consent flow. When the generation currently installed for this machine is no longer attested by its hello (an unbound hello, or a bound one naming another generation or another runtime identity), the kernel replaces that instance under the device writer: the device epoch advances (admitted and started work of the old generation is revoked, with its outbox job), the row forgets its instance and moves its fence on, and the files stay; the next use allocates and binds a new generation under the program's new evidence. A hello that later re-names the old identity no longer restores support. A binding installed by the hello's own connection (its bind answer can arrive before that connection's hello is recorded) is newer than the hello and is never replaced by it; the comparison is by the installing connection ID, unique per socket across replicas, not by clocks. The hello never resets Full consent itself: install compares the proven fingerprint and resets at most once. Accepted: a restarted program that fails to recover its stored binding for a transient reason also starts unbound and is treated like a runtime change, so the instance is replaced; this costs liveness (a new generation, revoked in-flight work), never safety. Extend the canonical v3 hello schema for this explicit state, rather than inventing an empty/fake generation. A reconnect with a persisted binding sends its exact bound generation and verified identity instead.
2. Existing local create reports roots under current independent limits but does not create a usable operation supervisor or choose a generation. The kernel's existing `PermissionInstanceWrites.commitHandle` allocates/commits created_at after provider create under the lifecycle and authority fences. Allocate an exact integer epoch-millisecond value through a durable per-device high-water record under the same device authority/row fence: `max(database now in ms, highWaterMs + 1)`. Commit both highWaterMs and created_at representing that exact millisecond in the same transaction. The high-water record lives independently of device_instances and survives instance deletion/reset/rebuild; never reconstruct it from only the current row. Initialize once from the validated greatest existing instance/binding/retirement generation; inconsistent prior identity blocks conversion. Refuse timestamp/date-range exhaustion rather than wrap. Thus clock rollback, same-millisecond replacements and deletion/recreation cannot reuse a prior generation; concurrent attempts serialize/CAS. A device identity is never recycled after deletion. Preserve 6c instance publication/consent-reset semantics. Commit a random bindingId in a new instance binding record with status `awaiting-device`; permission report remains unprobed.
3. Before downgrade to shared/admission, the local lifecycle coordinator sends authenticated private RPC `bindInstance` with exactly `{instanceId,instanceGeneration,bindingId,expectedPreviousGeneration}`. instanceId is the device handle ID; generation and bindingId are the committed row values; previous is the last acknowledged binding or null. This is a local-provider lifecycle method/coordinator, not a user SandboxOperation or a new optional provider fallback. Wire parser validates bounded identifiers and refuses caller-provided paths/policies/manifests. Reconnect reconciliation retries the identical binding ID; no ordinary operation can bind implicitly.
4. The device verifies its authenticated device ID, stored previous binding and exact trusted roots, strict owner policy, installed manifest and retirement state. It durably writes the bound identity before constructing/enabling that generation's supervisor. Same binding/generation retry is idempotent; the durable device binding records both, and an equal generation with a different bindingId is a conflict, never permission to reopen/adopt another journal. A different binding/generation is refused while live foreground work or unknown retirement obligations of an older generation remain; only after the bind has passed every other check are the older generation's live background tasks exact-stopped (bounded; a stop that does not settle stays owned as cancel-pending and refuses the bind), so a refused bind stops nothing. A `create` exact-stops the bound generation's live background tasks the same way. A new timestamp cannot clear either side's old uncertainty. Failure after persistence is recovered by the same request, never a new generation to escape a conflict.
5. bindInstance returns `{instanceId,instanceGeneration,bindingId,runtimeIdentity,permissionSupport,ownerCeiling}`. The active authenticated connection provides machine identity. The kernel re-enters the existing device authority writer, verifies instance row/generation/provider/bindingId and machine/connection fencing, calls PermissionRuntimeReports.record and the common owner-summary publisher, then marks the binding installed. Only a matching installed binding plus current publication admits scoped work. Failed validation leaves unprobed/blocked. A delayed old reply cannot populate a replacement row.

No distributed lease is acquired inside these DB transactions. Provider/RPC I/O occurs outside them while the lifecycle lease remains held; commits validate that lease's fence. If a replica dies or commit acknowledgment is lost after committing awaiting-device, another holder reads/reconciles that exact committed generation/binding, never allocates a replacement solely to retry. Required collision tests force equal database millisecond values, clock rollback, instance-row removal, concurrent allocation and lost-commit reply; prior refs and journals remain distinct, and exact revocation remains owed. A bound hello can finish installation only against the matching pending/installed row and bindingId under those same checks; it cannot create an instance row. If no provider/runtime evidence is available, preserve unavailable state rather than report success.

**Lifetime distinctions.** Socket reconnect keeps the same process supervisor/generation/binding and re-reports current verified bytes. Process supervisor restart keeps the persisted binding only for accepted same-generation journal/spool recovery: it never reattaches processes by PID or claims surviving lost work complete. Live/uncertain prior ownership blocks new operation admission until exact cancellation/retirement is established; retained output/control remains available under accepted recovery rules. A real instance replacement is allocated by the kernel only after lifecycle/retirement evidence and gets a new timestamp/binding; old refs reject. Service restart, credential reload, helper update or arbitrary device assertion is not proof of physical retirement. A changed installed artifact/environment invalidates the old report and requires revalidation and the applicable admission authority transition; it cannot silently relabel running old workers with new identity. Their original identity and obligations remain recorded until settled. Linux same-pinned-root proof is delivered with the Linux restricted launcher (proven on Docker (aarch64) and on a CI x86_64 runner (Linux 7.0, Landlock; evidence commit 63a449ae1, `VALIDATED_ARCHES` covers both), and the Linux and local-Docker operation backends (permission activation W2-S, 427f19362) run on it); a valid handshake alone never stands in for it.

**Initial Full consent and proof arrival.** Preserve accepted Task 3/6c scope semantics: an explicit device with unprobed capabilities may receive Full consent to the displayed independent roots/network/owner/platform/org ceiling. The first create/bind supplies enforcement evidence, not a new user authorization. Store that displayed semantic scope and compare it under the common device writer to the verified post-bind semantic scope. If unchanged, keep its exact consent scopeRevision/full_revision and proceed once runtime availability is supported; do not hash newly arrived runtimeIdentity/created_at/bindingId into consent or reset solely because a report changed unprobed→supported. Operation admission still binds the new exact generation and verified runtime hashes. If initial roots, outer boundary or independent Full authority differ (including a real widening), reset through the existing transition/consent writer and require fresh displayed consent. Once the actual scope is known, the same bind/retry cannot reset it again. Same-authority restart/reconnect remains consent-stable; a real changed authority or runtime environment that changes the granted reach resets/revokes appropriately. A failed/unsupported proof leaves consent unusable, never grants an execution fallback. Add first-unprobed-Full→create→bind→one admitted operation, same-bound retry/restart, and different-root/environment reset tests so neither an infinite reconsent loop nor a widening is hidden.

**Canonical manifest (version 1).** The production package build emits a private manifest beside the device executable; add `packages/device/tools/runtime-manifest.ts` as its generator and `packages/device/src/exec/runtime-manifest.ts` as runtime verifier. The generator consumes the exact emitted/runtime assets actually shipped. It does not hash TypeScript sources as a substitute for running JavaScript. The verifier resolves the trusted package/OS executable locations itself; a wire request never supplies executable paths. Hash files through opened regular-file handles, validate no substitution between verification and trusted staging/launch, and refuse mutable/missing/unverifiable closures. Use the accepted stagePrivateSource hash/owner checks for staged bytes and verify their returned identity before use.

Each entry is the tuple `[logicalName,byteLength,sha256]`, with UTF-8 bytes, byteLength a nonnegative safe integer, lowercase 64-hex SHA-256, unique slash-separated package-relative logicalName with no parent segments. Sort entries by Unicode code-point logicalName (ASCII logical names only), not locale; array ordering and tuple arity are fixed. Canonical bytes are UTF-8 JSON.stringify of the following tuple arrays, no whitespace/newline. Hashes are SHA-256 of those bytes:

```text
runtimeManifest = [1,"runtime",runtimeEntries]
helperManifest  = [1,"helpers",helperEntries]
environmentManifest = [1,"environment",platform,arch,osBuild,
  effectiveUid,nodeRealPath,nodeSha256,nodeVersion,
  pythonRealPath,pythonSha256,pythonVersion,
  shellRealPath,shellSha256,providerImageDigestOrNull,
  interpreterLibraryEntries,environmentBoundaryDigest]
runtimeHash = sha256(runtimeManifest)
helperHash = sha256(helperManifest)
imageFingerprint = sha256(environmentManifest)
```

Runtime entries cover the resolved installed sandbox-runtime package's executed JS/native/assets and transitive runtime helper closure, with package version/lock integrity included as a manifest entry, not used instead of byte hashing. Helper entries cover exact SDK native-files.py source, exact bundled output-spool Python source, exact generated worker control/bootstrap string, and the emitted device modules that construct/validate/dispatch their control protocols (worker, supervisor, native-helper-client, output-spool/helper, runtime-source, operation backend/types/shared and their emitted production dependency closure). The build generator must fail if any dynamic runtime/helper import cannot be enumerated; the runtime verifier validates the resolved installed closure matches. Constant inline Python/worker strings receive their own logical entries in addition to containing modules. Provider ports and random proxy tokens are excluded; they are not stable identity.

Interpreter entries cover the executable and resolved Python standard-library/Node runtime-support artifacts actually used by the isolated helper path, including native dynamic dependencies supplied by the packaged/runtime environment. Pin realpaths and verify content/identity, not only `--version` output or package metadata. For macOS host execution, osBuild is the trusted OS build identifier; environmentBoundaryDigest hashes a fixed canonical tuple of trusted instance roots, execution uid and provisioned absolute environment restrictions. Exclude restricted-profile domain/project choices and mutable conversation profiles, so a restricted-only edit does not masquerade as a changed Full runtime. For cloud providers, the provider's installed image/template/runtime attestation supplies actual immutable image digest and outer boundary; missing verified evidence is unsupported. The implementation must enumerate the actual closure for each supported runtime and prove changed helper/interpreter/library/environment bytes invalidate reports before admission. It must not claim a complete interpreter closure from the executable alone.

This schema specifies the producer and joins, not new isolation proof. The accepted portable SDK native bundle contains only native-files.py; its hash alone cannot attest sandbox runtime, output helper or worker bootstrap. Tests cover missing/mismatched files and changed interpreter/environment using owned fixtures; no held Linux experiment is authorized.

## B5 — effective frame capacity and bounded output assembly

Extend hello with `transport:{maxFrameBytes:number}` from the device's actual saved/configured send-and-receive limit (currently credential.maxFrameBytes). The authenticated kernel gateway replies before requests with `ready:{connectionId,maxFrameBytes}`, where the effective value is min(device advertisement, current deployment gateway limit). Both values must be safe positive integers and fit the control-frame minimum; if hello/ready themselves cannot fit, refuse connection with an actionable configuration error. Store effective cap and connectionId with the active machine/gateway-holder record. The provider/relay obtains that exact connection's cap from DeviceTargets, not just current global config. Requests include/fence the relay connection identity internally so an old capacity cannot be used on a replacement socket. Device fit(), incoming parser and kernel outgoing/incoming frame checks all enforce the effective cap. No data requests precede ready.

A saved client limit lower than deployment yields the lower limit; a newer lower deployment limit also wins. A runtime cap decrease closes/quiesces the old transport before requests use the new value and requires the same handshake; there is no silent stale-cap optimism. Reconnect may change capacity while keeping task refs. An in-flight read encountering reconnect/capacity mismatch fails and may retry from the same byte offset after negotiation; no cursor advances for bytes not delivered. Provider semantic read bounds stay 65,536 decoded bytes regardless of framing.

Define `C=min(65536,maxReadBytes(effectiveFrameBytes))` using the existing conservative 65,536 envelope reservation. Metadata probes use maxBytes=0. If C=0 and unread data is needed, return an actionable transport-capacity error immediately; do not loop or report EOF. C>0 works even when C<=4096 by reading multiple adjacent ranges. Deadline/cancellation bounds the loop; there are no fixed sleeps or unbounded transport retries.

**TaskOutput assembly:** snapshot stored cursor R, get committed total N via zero-budget read, set H=max(0,R-4096). Assemble history `[H,min(R,N))` by consecutive reads at the *next unassembled offset*, each budget min(C,end-position); never repeatedly read H. A successful range may report a larger total, but slice/budget remains bounded to the captured endpoint. Require totals not regress below N for the same retained snapshot; otherwise return lost/error, not false EOF. If R>N, treat the cursor/storage mismatch as unavailable rather than moving it backward. A valid empty stream at R=N returns no new output normally.

Then assemble fresh `[R,F)` where F=min(N,R+freshBudget), freshBudget is the existing tool-output budget capped per assembly to at most 61,440 bytes and at least 4 bytes when data is available; transport chunks can be 1 byte. Keep at most 4,096 history bytes plus this fresh window (65,536 bytes total) and a bounded decoder carry, never the retained full spool. If a larger existing tool budget is used, process sequential such windows through the existing bounded result/spill path; the total result budget remains enforced. Parser receives the exact history plus newly delivered bytes, so split login codes are preserved. Chunk size never defines byte ownership.

For a live stream or a window ending before the final committed end, deliver only the whole UTF-8 prefix; retain an incomplete trailing sequence by not advancing over its bytes. Fetch adjacent raw bytes up to the window/end to complete a character even when C<4. If the live committed end itself holds an incomplete sequence, return a truthful no-new-complete-text result and wait for a later caller/poll; do not spin against an unchanged N. When status establishes terminal collection before the metadata snapshot (or a subsequent terminal metadata check confirms the same final N) and F=N, consume all remaining raw bytes and decode invalid/incomplete sequences using the existing UTF-8 replacement behavior; advance by raw byte count, never replacement-character encoded length. This terminal rule also works when the window happens to equal its budget. If terminal status arrives after a running snapshot, re-probe metadata or treat that window as non-final; do not assume the earlier N was final. A task already terminal in the kernel (including lost) may decode the last retained snapshot as a terminal display boundary using replacement bytes, as the existing ended branch did, without claiming collector completion or process success. This display rule consumes only actually returned retained bytes; it never synthesizes unavailable bytes or alters the lost outcome. Stop/lost/output-fault wording remains independent.

Advance PG cursor monotonically from R to R+deliveredRawBytes only for text included in the returned tool result, preserving existing concurrent-read semantics. If deadline expires before any fresh text is assembled, return timeout/capacity failure without cursor progress, not a repeat-read loop. If a bounded partial fresh prefix is returned, advance only for it. Remaining count uses max(N-deliveredOffset,0), not a later response's grown total. Concurrent appends appear next read; duplicate/retried raw reads do not consume bytes provider-side.

**HTTP suffix:** choose requested tail budget B<=65,536, probe N, set S=max(0,N-B). Read `[S,N)` using adjacent chunks budget min(C,N-position), assembling at most B bytes. After complete assembly remove only the leading partial UTF-8 fragment per existing HTTP behavior; never apply terminal 20-line limits. The response's captured endpoint remains N even if every later range reports a larger total. If interruption/storage failure prevents completion, use the existing explicitly unavailable/event-summary path rather than return a beginning fragment falsely labeled the suffix. N=0 needs no data read; C=0 with N>S is a deterministic capacity error. This preserves exact range semantics without changing the accepted provider API.

Required cases include C=3072 from frame 69,632, C below/equal/above 4096, C=1/2/3 at four-byte UTF-8 boundaries, terminal invalid/incomplete bytes, zero capacity, saved client/config mismatch, reconnect mid-range and concurrent growth after metadata. Assert bounded memory, adjacent request offsets, no overlap-only loop, cursor/remaining byte correctness and HTTP suffix endpoint N.

## B6 — reviewed Task 9 contract is a dependency artifact

The exact producer/schema is intentionally owned by the separate Task 9 planner. The required artifacts are `.superpowers/sdd/2026-11-16-permission-profile-delivery/task-9-bound-design-proposal.md` and `task-9-bound-plan-proposal.md`, plus their independent builder acceptance report and exact accepted SHA-256 manifest. They may be drafted concurrently, but drafts alone do not satisfy phase 8.0. Root records the accepted revision/hashes in the integration manifest before **any** shared context/event-writer edit; scoped transport/spool/lifetime work may proceed independently. Paired activation additionally waits for Task 9 implementation/zero-drift gates at the bound source revision.

The accepted Task 9 design must supply, in one place: (1) a separate future-only context event or explicit new discriminator never applied to existing unversioned profile events; (2) exact payload for effective profile, revisions, device/project roots, authority/network/availability facts, actor/trigger/unattended semantics and render version; (3) exact canonical dedupe key and whether it is per-conversation, with run/summary restoration rules; (4) authority-before-event-lock transaction order under the real execution claim; (5) actual producer wiring at `runtime/model-call.ts` or the equivalent per-request boundary, including mid-run changes, descendants, unattended and nonowner triggers, retry and post-summary restoration; (6) concrete reconstruction/change-detection metadata and DRIFT_ORDER use for permission_profile_changed, with no unused enum-only implementation.

Task 8 supplies immutable admitted/background starting facts, current device/owner/environment facts and the selected working-root identity to that accepted writer contract. It does not choose an alternative model text, profile event or producer. Old permission_profile_changed initialization/transition events remain UI/audit-only forever; old device_paths render their original bytes. The new context is appended before the next model request, never injected into an already-running request or reconstructed from today's DB/reviewer. Replays with the recorded future context have zero drift; a deliberate supported counterfactual context change produces the named drift reason through the actual reconstruction metadata path. Required Task 9 tests prove these distinctions plus descendant/schedule/nonowner and summary restoration behavior. If the reviewed artifact is missing or changes, shared-writer implementation remains gated and the integration manifest must be rebound; there is no second permission publisher.

## Known limitations (delivered activation)

Recorded at the activation's integrated verification (permission activation W6); each fails closed:

- **Local Docker mode needs the host's `/usr/bin/python3`.** A `capybara-device` in Docker mode runs the
  restricted output helper with the host interpreter; without it the device reports restricted support
  unavailable.
- **E2B is Full access only.** `sandbox-e2b` reports no restricted support, so an E2B device runs only
  conversations on Full access; restricted profiles read `unsupported` there.
- **`DockerContainer.ready` is not reset after a `docker rm` or a daemon restart.** The Docker provider keeps
  its readiness flag, so operations on that container fail closed until the provider (the kernel process)
  restarts.
