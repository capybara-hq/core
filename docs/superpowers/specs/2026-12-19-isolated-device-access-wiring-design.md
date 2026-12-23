# Device access in the isolated child (5.1e wiring)

For #1519, 2026-12-19. Revised after the security review of #2253, which covered findings H1–H4,
M5–M7 and L8–L10.

This design wires `ctx.deviceAccess` into the isolated child so that the callers P5.1 needs,
Browser and Local Agents, can run on the isolated tier. It builds on the
[method inventory](2026-12-16-device-access-inventory-design.md) and the
[listing component](2026-12-18-isolated-browser-device-listing-design.md). It follows the 5.1e row
and the device-access method table of the
[permission model](2026-12-04-extension-permission-model-design.md#device-access-and-dial-in).

Everything here stays behind the isolation test seam (`KERNEL_ISOLATION_TEST_SEAMS`) until 5.3a
marks the families (see "The 5.3a marking" below).

## Decision

The child never supplies authority. Each `ctx.deviceAccess` call in the child becomes one broker
call, `deviceAccess.<method>`. The host runs it through the revision's own kernel
`ctx.deviceAccess` (`ctx/create-ctx.ts` 1462–1587), keeping:

- the declaration checks,
- the per-key permission lease,
- the owner-only backend checks,
- the withdrawal exemptions.

The host replaces every scope argument with the original host object it bound to the current
invocation: a tool call, a viewer scope or a person handle. The child sends an opaque reference or
the invocation's placeholder. No owner, org, account, conversation, root, deadline or permission
comes from child data. A call refused before dispatch reaches no backend.

**A synthetic call is refused.** A child-built `ToolCallContext` (a copy, a literal, or a call
kept past its handler) is not the invocation's original object and is never live
(`liveCallIdentity`, `tools/call-scope.ts` 123–145). The host refuses it before dispatch.

## Methods and scopes

These are the only methods with real callers. Each method lands in the PR shown.

| Caller (entry) | Method | Scope the host substitutes | PR |
| --- | --- | --- | --- |
| Browser tool | `ensureService`, `request`, `reportBlockedHosts`, `requestSiteAccess` | `scope.toolCall`: the original live call (`revision.ts` 1589) | ② |
| Browser tool | `siteGrants` | a `DeviceAccessScope` built from `liveCallIdentity(scope.toolCall)`: org, the **acting** account, the exact conversation. Never the scheduling `ownerAccountId`, never child fields | ② |
| Browser tool | `loopbackPorts` | as `siteGrants`, read through the production `ListingHost` | ③ |
| Browser watcher run | `request` with `ifRunning` only | the watcher's live call (`watch: true`); every other method is refused in a watcher run | ② |
| Browser embed route | `streamTicket`, `addNetworkHosts`, `answerHandoff`, `grantLoopbackPort`, `revokeLoopbackPort`, `loopbackPorts`, `siteGrants`, `revokeSiteGrant` | `DeviceAccessScope` from the authenticated `RouteCaller`: org `embed` access with a conversation only, as `scopeOf` does in process | ③ |
| Browser embed route (panel refresh) | `request`, viewer-scoped | see "Browser panel refresh" | ③ |
| Local Agents target, page, refresh and device link; UI queries and actions | `personalDevices`, `ensureHostService`, `hostRequest` | the person handle behind a 5.1d `PersonReference` handle id. `personalDevices` takes that invocation's org and account | ④ |
| Local Agents setup | `onServiceEvent` | setup callback, see below | ④ |

`stopHostService` and person-scope `request` have no isolated caller and stay refused. The child
proxy refuses any other method without sending a frame.

### Browser panel refresh

`refreshLoopbackPorts` (`browser.ts` 488–521) builds a `ToolCallContext` from the panel scope and
calls `request`. `routes.ts` 172 starts it without awaiting it. Two changes:

- **Plugins (③).** Browser awaits the refresh inside the `stream-ticket` route. It passes the
  route's placeholder and builds no call.
- **Kernel (③).** A viewer-scoped `request` is admitted only inside an embed route invocation,
  for the declared service. The host forces `ifRunning: true`, so the request never starts the
  service. It runs on the backend's existing panel path (`viewerBinding`), bound to the host's
  `RouteCaller` scope, and is awaited before the route replies.

## Binding and references

- **Tool calls.** `scope.toolCall` is the original object. A tool-scoped method from an invocation
  that is not a tool call is refused.
- **Embed routes.** The host builds the `DeviceAccessScope` from the `RouteCaller` when the route
  invocation starts. Any child scope field that differs from it refuses the call.
- **Person.** The 5.1d `PersonReference` (`codecs/conversation-target.ts` 32–82) resolves the
  handle id to the original handle and checks `personOf` again at use. UI queries and UI actions
  carry person handles too and get references the same way.
- **Lifetime.** References are per invocation and kept in the broker's `Handles`
  (`broker.ts` 148). They are torn down by `scope.cleanup` and never pooled across invocations,
  conversations or replicas. No process memory outlives an invocation.
- **Listing prerequisites (③).** These come from the listing spec, "Lookup and delivery". The
  backend compares the actual owner, org, conversation, root, device and service inside the
  lookup. Relevant grant and binding changes get authoritative cross-replica change history in PG.
  Delivery rechecks it. ③ cannot merge without both.

## Deadlines and limits

Tool and route invocations have no `CodecInvocation`, so each call's deadline is named here.

- **Tool call:** `facts.deadlineAt`.
- **Embed route:** the time the route invocation was received plus `DEVICE_ACCESS_ROUTE_BUDGET_MS`
  (30 s, a new constant in ③). The invocation's signal still ends it earlier.
- **Child `timeoutMs`:** clamped to the remaining budget, never extended.
- **Grant, port, ticket and viewer expiry:** compared with wall-clock time from one injected
  clock, never `performance.now()`.
- **Bytes:** requests and answers each allow `DEVICE_SERVICE_MAX_MESSAGE` (8 MiB). On both
  execution tiers, sandbox and host service specs allow `DEVICE_SERVICE_FILES_MAX_BYTES`
  (64 MiB) across all files. The RPC rate budget and device frame limit still apply. A cold
  dial-in start uses [bounded frames](2026-12-22-device-service-uploads.md) when the files
  do not fit the negotiated limit (16 MiB by default).
  The child paces file uploads from the first chunk at 90% of the default standard request
  rate, leaving room for headers and control frames. Consecutive calls share the host budget
  across children. The host queues eligible service uploads under the actual request budget.
  Cancellation interrupts the wait. Requests that cannot fit are refused without retry.
  The isolated broker binds each upload to its purpose and checks that purpose on consumption.
  Up to one 64 KiB message chunk travels beside the frame. Larger bodies and service files
  go through an upload bound to the invocation, and a larger
  answer is read back in order. Each upload or answer reserves its whole size in the replica's
  codec sink budget before anything is allocated, and counts toward a cap of two per invocation
  until it is released. The cap is checked before dispatch. An answer is reserved only after the
  backend returned it, so `overloaded` from `request` does not mean the request was not sent.
  Each lane (the invocation's mode and org, within its revision's broker) also reserves in its
  own share, `DEVICE_ACCESS_LANE_BYTES` (64 MiB, a quarter of the replica's budget), as
  `DeviceProviderExchange` has a lane budget: one lane cannot spend the budget every other lane's
  codec results share.
- **`reportBlockedHosts`:** the SDK returns void. The child sends it as an ordered frame that the
  host applies before it accepts that invocation's result. Per invocation: at most 32 frames,
  64 hosts per frame, 256 hosts in total, a host of at most 253 bytes, and a `url` of at most
  2048 bytes. A frame past a limit is dropped and counted, and the call result is unaffected.
  A report never grants a connection.

## Fail-closed rules

1. **Admission and placement (①).** `assertIsolatedSection` refuses `permissions.deviceAccess`
   unless the seam's `deviceAccessFixture` names the plugin. The execution decision gets a seam
   entry, sourced only from `KERNEL_ISOLATION_TEST_SEAMS` through `testIsolatedPointsFor`. It
   drops only the server forcing keys of `permissions.deviceaccess`,
   `.loopbackports` and `.siteaccess`. A parity test proves the following:
   - Without the seam, the decision is unchanged.
   - With the seam, exactly those keys go.
   - `permissions.deviceaccess.host:*` still forces the device realm.
   - Admission and placement agree.
2. **Per call.** The broker refuses when the signal, the scope signal or the authority signal is
   aborted, or when the revision is not current. Results are dropped unless the call is still
   admitted at reply. Withdrawals keep only their exemption from the live permission.
3. **Errors.** A `DeviceAccessError` keeps its code. Its message becomes the fixed text of
   `encodeDeviceBrokerError`. `details` survive only for `host_consent_missing` with a reason in
   `DEVICE_CONSENT_REFUSAL_REASONS`. Any other error becomes `IsolatedRpcError("refused")`.
   For a child-chosen `deviceId` in person scope, a device that does not exist and a device that
   is not the person's own get the same code (`not_personal_device`), so the codes are no
   existence oracle.

## `onServiceEvent` (④)

Setup registers a `{ kind: "service.event", id, service }` callback in the child ledger, like
`bus`, and registration is sealed after setup. The host keeps no event buffer. The existing
delivery job (`device-access/service-events.ts`, one job per `seq`, job id
`dse-<device>-<extension>-<service>-<seq>`) calls the isolated revision and awaits the child
handler:

- Only one call is in flight per device, extension and service.
- Only a resolved handler advances `delivered_seq`.
- A failure, timeout, lost lane or revocation fails the job, which retries in `seq` order.
- Delivery stays at least once, as the SDK promises.
- The body is capped at `DEVICE_SERVICE_EVENT_MAX_BODY`.

The host-side registration keeps `host_not_declared`, the
`permissions.deviceaccess.host:<service>` gate and the revocation withdrawal
(`create-ctx.ts` 2102).

- **As built (PR 4e).**
  - **Only a conversation target provider.** The host registers the child's handler only for a
    revision that provides `conversation-target@1`, with an id that names its service, through
    the revision's own `ctx.deviceAccess.onServiceEvent`. Any other revision's registration
    refuses setup. A handler's only kernel effect is its `ctx.conversations` mirror writes, and
    those reach the kernel only through a target mirror reference.
  - **The dispatch.** Each event is a unary `service` method of `conversation-target@1` on a
    worker lane. The host resolves the org's effective config, as for a queue job. Its limit is
    the delivery job's handler limit (`SERVICE_EVENT_CODEC_MS` equals
    `SERVICE_EVENT_HANDLER_TIMEOUT_MS`). The call also ends with its delivery attempt: the bind
    sets `codecCall.deadline` to the attempt's limit and passes the attempt's signal
    (`serviceEventAttemptSignal`, aborted on the attempt's timeout or a host key withdrawal), so
    a handler does not keep writing after its attempt failed (#2281 review L1). A body above the
    inline budget is pulled. The answer must be `null`, and the grant must be confirmed after
    the call. Otherwise the attempt fails and the job retries in `seq` order. A revoked grant
    refuses the event before the child runs.
  - **A failed attempt is at least once, not without effect.** Writes the handler made before
    the attempt failed stay committed, each in its own `ctx.conversations` transaction. Only the
    cursor (`markDelivered`) waits for a resolved handler. The retry delivers the same `seq`
    again, so handlers stay idempotent by `seq`, as the SDK's at-least-once contract says.
  - **The mirror.** `issueServiceMirror` binds the event's org, owner and device, with no
    conversation. Each write names its conversation, and the backend checks the live row
    against that owner and device. The reference ends with the call.
  - **No person.** A service event carries no person handle, so its handler makes no host
    service calls (`TargetExchange.person` and `owner` refuse). The same holds in process.
  - **Evidence owed to ⑤.** A real child with a delivered event on the container tier. In the
    same run, a service handler's writes to (a) another owner's conversation on the same device,
    (b) the owner's conversation on another device and (c) a deleted conversation each get
    `invalid_args` from the backend's live-row check (`ownRow`), and nothing is written (#2281
    review L3).

## Realm placement (④)

Coordinator ruling on review finding M5: an isolated server with a device-realm full-access
acknowledgement is accepted, on these conditions.

- **Grant.** `deviceFullAccess` is derived from the live revision grant, as `isolatedSectionGrant`
  does for the browser realm. No harness flag can stand in for the acknowledgement. The harness
  approves the device realm through a real review.
- **Revocation.** A test revokes only `execution.full-access:device` and proves that:
  - host calls (`ensureHostService`, `hostRequest`, `onServiceEvent` delivery) are refused;
  - the owed host stops are written in the revocation transaction.

  Today `create-ctx.ts` gates only the host key, so ④ adds the realm check if the test is red.
- **As built (PR 4a).**
  - Under the seam entry only, `executionDecision` no longer pushes host keys into server forcing.
    The server stays isolated, and the host keys force the device realm alone.
  - `isolatedSectionGrant` derives `deviceFullAccess` from the live grant's placement. Admission
    accepts `hostServices` only with `deviceAccessFixture` and `deviceFullAccess`.
    `withTestAdmission` drops any harness `deviceFullAccess`, so only the grant gives it.
  - `grantHostServices` keeps host services under a device-only grant only for the seam's isolated
    server (`isolatedDeviceAccessFor`). It applies both at the start check
    (`grantCoversHostServiceLocked`) and to the stops a grant change owes. Production is unchanged:
    the hostServices rule gives every grant with host keys the server realm.
  - The revocation test was green without a new realm check in `create-ctx.ts`: the lease already
    withdraws host keys with a revoked device realm.
- **Review fixes (#2278).**
  - The promotion branch of the start check (the approved revision's grant) takes the same seam
    flag, so the start check and the owed stops agree on every branch (M1).
  - `testAdmissionFor` drops `deviceFullAccess` from the seam's flags at their one source, so the
    migrate and config-declared boot checks never see one either (M2). `withTestAdmission` stays as
    a second guard.
  - Under the seam, a grant that records a server realm still in force keeps no host service once
    that realm is revoked. The server may need the full access, and the revision goes pending, so
    the stop is owed as without the seam (L2).
  - A staged start of a revision with host services reads its grant again, not the convergence's
    snapshot (L5). The lease still refuses per call within the 5 s epoch.
- **Owed by the later ④ PRs.**
  - **Config-declared archives (L1, ④p/⑤).** Under the seam, the config-declared boot check admits
    from the seam flags alone, with no grant. A config-declared archive with host services is
    therefore refused at boot, even after a real review covers its device realm. This fails
    closed. Plan: defer the host services part of that check to activation, where
    `isolatedGrantFor` reads the grant. The plugins harness loads plugins as config-declared
    archives, so ④p's Local Agents test and ⑤ need this.
  - **Isolated host calls after revocation (L3, ④p/④e).** The revocation tests prove the owed stop
    and the lease withdrawal. Refusing the isolated broker's `ensureHostService` and `hostRequest`
    after revocation is proven in ④p, and `onServiceEvent` delivery in ④e (a revoked grant
    refuses the event before the child runs).
- **As built (PR 4p).**
  - **Target calls.** The child maps the frozen handle its provider got to the call's
    `PersonReference` id (`ChildTarget.personReference`, keyed by the call's signal).
    `TargetExchange.person` resolves it through `resolveTargetPerson`. That checks the dispatch's
    own lane scope, method, extension and device, and `personOf` again.
  - **UI actions and queries.** The kernel's handle stays on the host as `Invocation.person`, with
    the UI call's limit as its deadline (`UI_CALL_TIMEOUT_MS`, `UI_QUERY_TIMEOUT_MS`). The child
    gets a placeholder and swaps in a fresh frozen handle for each invocation. It names it by the
    fixed reference `INVOCATION_PERSON`. A handle kept from another invocation maps to nothing:
    `invalid_request` with `HOST_SCOPE_TEXT`, as in process.
  - **`personalDevices`.** Crosses only for the invocation's own org and account: the target's
    dispatch person, or the UI call's handle.
  - **What crosses.** `ensureHostService` and `hostRequest` carry `{ at: { person, deviceId } }`,
    with bodies and files over one chunk sent as uploads bound to the person invocation (not to
    one call: any host call of that invocation may take it, and each re-checks the person and the
    device). The host
    runs the revision's own `ctx.deviceAccess` with its handle, so the backend's full host
    admission still applies. That admission covers the declared service, enablement, the live
    personal device, consent and the grant, and the lease withdraws host methods on revocation.
    The refusal codes cross.
  - **Still refused.** `stopHostService`, tool-scope host calls and every person method outside a
    person invocation, all without a frame.
  - **Nothing is detached.** A host call ends with its invocation's deadline and signal.
    Local Agents' page start, which in process lets `ensureHostService` outlive the action to wait
    for the owner's consent, is cut at the action's limit when isolated. The backend may still
    finish the start, but the plugin does not record its outcome. ⑤ checks this path.
    Superseded by the Local Agents start UX below: the plugin now settles a cut start from the
    page's reads and the kernel's start record.
  - **Config-declared archives (L1).** Under the seam's `deviceAccessFixture`, the boot and
    migrate checks leave the device realm of host services to activation (`bootAdmission`).
    Activation reads the live grant (`isolatedGrantFor`) and refuses without one. The deferred
    value is never stored as a grant. #543 adds no isolated Local Agents test, so the boot
    deferral's Local Agents evidence comes in ⑤.
  - **Revocation (L3).** The isolated broker refuses all four person frames (`personalDevices`,
    `ensureHostService`, `hostRequest`, `openUpload`) once the revision's grant is not current
    or the invocation's authority signal aborted, and the three host calls when the revision's
    own `ctx.deviceAccess` withdrew them. No backend call is made, and only `refused` crosses
    (`isolated-device-access-persons.test.ts`; bypassing the broker's gate or swallowing the
    ctx refusal turns it red). The real lane end to end is ⑤'s container evidence.
- **Consent UI (④b).** The review and consent screens:
  - show "server: isolated" and "device: full access" as separate lines;
  - name each host service as running as the person, outside the sandbox;
  - bind the acknowledgement to `reviewHash`;
  - never label the plugin simply "isolated".
- **As built (PR 4b).**
  - The review's realm card already gave each realm its own line and badge, and listed the device
    only with full access. The device's reasons now name each host service, as running as the
    device's owner, outside the sandbox. Before, they were counted as one family.
  - The extension page's run mode and the inventory's per-replica placement name the server
    ("Server: isolated process"), so neither reads as the whole plugin being isolated. The org's
    full-access disclosure says host services run on the person's own device, as that person.
  - Every acknowledgement path already sends `fullAccessAcknowledgement` with the review's hash.
    A test now pins that a different hash or a missing realm drops it.

## As built: ⑤ and its follow-ups

- **Container evidence (⑤, #2289).** `isolated-device-access-host.dual.test.ts` (container
  project), Local Agents in a real child on two replicas:
  - **(a)** a UI action starts the service, and events reach the child; with replica A's worker
    paused, delivery happens on B.
  - **(b)** a handler's writes to another owner's conversation, another device's conversation and
    a deleted conversation get `invalid_args`, and nothing is written (④e's three cases).
  - **(c)** revoking the host key mid-delivery with the machine connected: the delivery in flight
    fails and its retry drops it, the stop is delivered at once and the placement row goes, and
    host calls are refused on both replicas. Revoking the device realm with the machine away: the
    stop is owed in the revocation's transaction and delivered on reconnect with no new start.
    This is ④p's revocation path (L3) on a real lane.
  - **(d)** another member's device is refused `not_personal_device`, stale or forged handles
    `invalid_request`; while the grant epoch cannot be read, actions answer `502` and nothing
    reaches the machine.
  - **(e)** the page start cut at the action limit (about 5 s, `504 ui.timeout` or the child's
    refusal) while the machine waits for the owner; no call is detached.
  - Two product bugs it found: activation read the seam-only grant instead of the live reviewed
    one (`isolatedGrantFor`), so a config-declared archive with host services was always refused;
    and `broker.deviceAccess.hostRequest` was missing from `BINARY_BROKER_METHODS`, so every host
    request with a body was refused. Each fix has a case that is red without it.
- **Harness (#2286).** `@capybara-hq/testing/isolation` maps `deviceAccessFixture` to the kernel's
  seam entry and grants the reviewed device realm, never the server realm, so `expectIsolated`
  still holds. Local Agents' boot-deferral evidence is the plugins' isolated boot test
  (plugins#545), which loads the packed archive as a config-declared extension under
  `{ conversationTargetFixture, deviceAccessFixture }`; `isolated-plugins.yml` now runs it.
- **Follow-ups ruled on #2289.**
  - **A denied start leaves no placement (#2291).** On `host_consent_missing`, `ensure` deletes
    only this placement's intent row (no digest, no `started_at`, no stop owed) in its own
    transaction under the device lock (`unplaceUnstarted`). A running service's row and a row
    with a stop owed stay.
  - **Revocation drops are logged as such (#2291).** An event with no handler asks the lease:
    `revoked` logs the revocation drop and advances the cursor, `unconfirmed` throws so the job
    retries (fail closed), `served` keeps the "registered no handler" warning.
  - **Lane byte budget (#2297).** Each lane (`${mode}:${orgId}` within a revision's broker)
    reserves in its own `DEVICE_ACCESS_LANE_BYTES` share as well as the replica's codec sink
    budget, all or nothing (see "Deadlines and limits").
- **Start outcomes (#2296).** Migration `0291_device_host_service_starts.sql` keeps each host
  service's latest start per org, device, extension and service: `waiting` with the intent row,
  `denied` when the owner refuses, `running` once placed, with `at` (`clock_timestamp()`) and the
  placement. The row goes with a confirmed stop (unplace, stop settlement, legacy debt, detached
  enrollment) and cascades with the device and the org; erasure registers it. `personalDevices`
  returns it as `hostServiceStarts` (`{ service, state, at }`), only the calling extension's
  declared services, through the isolated codec as well. SDK rc.137.
- **Local Agents start UX (plugins#547, plugins#553).** A start cut after the action answered
  keeps its `starting` claim. Each page read settles it: a `denied` entry at or after the claim
  (`claimed_at` and `at` come from the same PostgreSQL) shows "Denied on this computer"
  (`start_denied`); a service that answers a `detect` with `ifRunning` (starts nothing, asks
  nothing) shows running without a reload; past the machine's 90 s dialog it shows "Not started"
  (`not_started`). A consent refusal without a reason within the action's wait is recorded as
  `start_denied` when the kernel saw a denial since the claim, and logged with `inferred: true`
  (an observed one logs `inferred: false`). Neither outcome is asked again by background reads;
  a new start by the person clears it.
- **Long-connection heartbeat (#2294).** The m7 lab failures were not lease renewal (measured
  renewal p99 around 410–510 ms) but a regression from #1971: `ConnectionGuard` measured the pong
  deadline from the latest ping, so a late timer tick expired a connection whose pong was on time
  (`1008 heartbeat expired`). The deadline now runs from the oldest unanswered ping
  (`pingSentAt`); profile values are unchanged.
- **Hook dispatch test (#2305).** `run-lifecycle-hook.test.ts` waited only for the hook, not the
  trigger source's grant, so a dispatch under load could be refused "unconfirmed" (fail closed,
  correct). The test now waits for the grant before dispatching; no retries.

## Stream binding for isolated revisions (5.3a, after #2265)

Added 2026-12-19. #2265 gave isolated device providers host-held streams: the child relays only
the open step, and the host keeps the codec tickets and serves the SDK `DeviceStream`
(`device-provider-stream.ts`). Each stream is still capped at its call's unary deadline
(`DEVICE_STREAM_MAX_LIFETIME_MS`, 60 s), and the bound facade refuses `openStream` outright
(`sandbox/isolated-device-calls.ts`). The one real caller is the device service viewer
(`device-access/viewer.ts`, Browser's live panel). So device-local stays in-process until a
stream gets its own binding. This section is that binding. Device-local is the only shipped
provider that needs it; device-docker and device-e2b stay fail-closed under isolation (#2312).

- **Who mints.** Only the kernel's viewer path mints a binding. That is
  `DeviceStreamViewers.openLocal` on the replica that holds the machine's dial-in socket, after
  three steps: the ticket is taken (`takeTicket`, single use, with its proof) or the hop is
  claimed (`claimHop`); `ticketCheck` answers `stands`; and `holdForStream` has taken the stream
  lease.
  - The binding fixes:
    - the ticket id's hash;
    - org, acting account, conversation and root conversation;
    - device, provider and service id;
    - the stream lease token;
    - the dial-in connection (`machineId`, `leaseGeneration`, `connectionId`) that this
      replica's gateway holds;
    - mint time and expiry.
  - The binding is a frozen, process-local object, registered in a module `WeakSet` the way
    `installIsolatedDeviceCalls` registers installations. It is never serialized, never sent to
    the child, and nothing can construct it from data.
  - The acting account must still own the device. A device that is not personal, or whose owner
    changed, refuses the mint with `not_personal_device`. Owner-only does not change.
- **Bound form only.** The facade serves `openStream` only when its scope carries a registered
  binding whose fields equal the call: the provider plugin, the device, the lease token, and
  `target.service` equal to the binding's service.
  - Any other `openStream` stays `refused`: unbound, a different service or device, or a
    binding from another lease.
  - The relay gets a `stream` capture whose deadline is the binding's expiry, and only a bound
    scope can ask for it. `revision.ts` keeps its 60 s refusal for every unbound hold.
  - The bound call's `check` adds the binding's own checks to `holderLive` and the captured route
    check: the stream lease is still held, and the binding's connection is still the gateway's
    live connection for the device.
- **Caps.** Constants, no new config:
  - lifetime `DEVICE_STREAM_BOUND_MAX_LIFETIME_MS` (15 min);
  - bytes `DEVICE_STREAM_BOUND_MAX_BYTES` (4 GiB, both directions together), counted in
    `HostDeviceStream`;
  - the existing per-lane and per-org stream counts from #2265.

  Reaching either cap closes the stream as `cap`, and the viewer closes the browser socket with
  `1012` (restart). The panel already reconnects on 1012 with a new ticket, so the next stream is
  a fresh mint with a fresh access check. A cap bounds how long one authority binding lives. It
  never silently ends the view.
- **Stop on revocation or lease end (fail closed within the 5 s epoch).**
  - The #2265 recheck, every 2.5 s, covers the live grant and its epoch, the lease holder, the
    connection and the binding. An unreadable check also closes the stream.
  - Lease loss (`hold.signal`) and the extension's lifecycle signal close the stream at once.
  - For a bound isolated stream, the viewer rechecks the ticket record every 5 s instead of
    `VIEWER_RECHECK_MS` (60 s). That covers the extension switched off, the service no longer
    declared, the conversation deleted or its owner changed, the provider off, and the device's
    owner changed. Each closes with the existing codes (4401 or 4404).
  - A `browserScopeId` viewer keeps its per-input `ticketCheck(record, true)`.
- **One stream per ticket, no replay.**
  - The ticket is taken once (`takeTicket` deletes it), and a hop is accepted once
    (`capk:device-stream-hop:<ticketId>`).
  - A binding is consumed by its first `openStream`; a second call with it is `refused`.
  - The mint also sets `capk:device-stream-bound:<ticketHash>` with `NX` and a TTL of the
    binding's lifetime, so neither a direct open nor a hop can open twice for one ticket on any
    replica.
- **What the child sees.** Only the open step: the target `{ service }`, plus the connection id
  that device-local already reads from its admitted handle. It answers with a receipt, and its
  lane slot is released after that receipt (#2265).
  - The read, send and close tickets stay on the host.
  - Frames go from the gateway's `DialInStream` through `DeviceControls` and `HostDeviceStream`
    to the viewer, never through the child.
  - The child never receives the dial-in socket, a frame, the binding or the viewer ticket.
- **Backpressure and abort.** Nothing new is buffered.
  - Machine to viewer: `HostDeviceStream` reads one message at a time, so the gateway's credit
    holds the machine back. The browser socket waits while over 1 MiB is queued, and is closed
    with 1013 after 30 s paused.
  - Viewer to machine: each message waits for `DeviceStream.send` (one codec credit at a time),
    with the existing 256 KiB message limit and the 2 MiB pause on the browser socket.
  - Any side closing settles everything exactly once: the viewer, the hop, the machine stream,
    the hold, a cap, a failed recheck, or the replica's shutdown (1001). The stream closes, the
    codec invocation and tickets close, and the slots, the lease and the binding marker are
    released.
- **Multi-replica.** The stream lives only on the gateway replica that holds the machine's
  dial-in socket, the same rule as today.
  - A viewer that reaches another replica hops once to the holder, over the existing HMAC hop
    (ticket id and issue time, with the record MACed). The holder claims the hop, mints the
    binding and opens locally. Bytes cross only the hop socket, never Redis or PG.
  - If the machine reconnects to another replica, the binding's connection no longer matches. The
    recheck closes the stream (`device-offline`, 4409), and the panel's new ticket hops to the
    new holder.
  - Each replica's timers cover only its own streams and are cleared on close.
- **Tests (red first).** These go in the kernel unit list and the container project. The facade
  test that a bound open succeeds fails before the change.
  - an unbound open is refused, and so is a mismatched service, device or lease;
  - revocation mid-stream (grant revoked, epoch changed) closes within 5 s;
  - lease end closes at once;
  - reusing a ticket is refused, and so is a second open with one binding;
  - the lifetime and byte caps close with 1012, using small caps through a test seam;
  - a viewer that lands off the holder hops to it on two replicas with isolated device-local,
    and the stream closes when the machine moves.
- **Then the marking.** Only with this binding in place does the per-transport marking retire
  forcing for dial-in providers (device-local). Docker- and E2B-shaped manifests keep forcing,
  and the broker keeps refusing their engines outside the seam.
- **As built (still seam-gated; the production installation is the 5.3a seam removal).**
  - **Where each check lives.**
    - `sandbox/stream-binding.ts` mints, registers and takes bindings. The binding is spent
      before any check, so a refused open spends it too.
    - `SandboxService.holdForStream` asks the viewer's binder only for an isolated device-local
      point. It then binds the point to the hold, acting for the binding's account. A refused
      mint releases the hold.
    - The facade (`isolated-device-calls.ts`) serves only the bound form. Its call check reads
      the hold (`SandboxLeases.streamHoldLive`) and the gateway's connection, and an
      unreadable hold is a refusal. Its one open goes through this replica's gateway on the
      binding's connection. An expired binding is refused before the capture, and again just
      before the open.
    - The relay's `stream` capture (`dial-in/relay.ts`) reads the same PostgreSQL facts as
      every isolated call: a personal device, its owner's machine, not revoked, the instance
      running. It sends nothing through the relay, and it refuses a pin whose account, org or
      connection differs from the binding. That is where "the acting account still owns the
      device" is enforced. There is no separate `not_personal_device` at mint, and a mismatch
      closes the view as 4404.
    - `revision.ts` admits a hold's deadline past 60 s only for a registered binding, and at
      most to its expiry plus the marker margin. The facade captures with half the margin,
      because the capture's deadline is taken a moment later.
    - `HostDeviceStream` counts the byte cap.
  - **Marker.** The viewer writes `capk:device-stream-bound:<sha256>` with NX through
    `LockService.lease`, after the hold and before the open, and never clears it. A failed open
    leaves it in place. A machine that moved after the mint is not hopped to with the same
    ticket (its marker would refuse it there): the view closes with 4409 and the panel's new
    ticket reaches the new holder.
  - **Drain.** A replica shutdown closes bound views with the existing 1001 ("reconnect with a
    new ticket"), the same as in-process views. It releases the stream, the codec, the hold and
    the counts once. 1012 is used only for the caps, also when a send is what reached the byte
    cap.
  - **Fail closed.** A viewer recheck that cannot be read closes with 1011. A
    `HostDeviceStream` recheck that cannot be read closes as `revoked`.
  - **Evidence.**
    - `viewer-bound-stream.test.ts`: marker order, kept on a failed open, reuse 4401, 4409 off
      the holder, a move after the mint 4409 without a hop, lifetime and byte caps 1012 (also on
      a send), 5 s recheck, unreadable recheck, drain, no marker in process.
    - `isolated-device-calls.test.ts`: bound-form checks, an expired binding, a single open, the
      binding spent, fail-closed checks.
    - `isolated-device-provider.test.ts`: the revision's deadline bounds, bound (past expiry
      plus margin) and unbound (past 60 s), each refused before any lane call.
    - `isolated-device-stream.test.ts`: byte cap both ways, unreadable recheck.
    - `isolated-gateway.dual.test.ts`: the real child on the holder, both ways; hold end; the
      machine moving to the other replica; stream capture refusals (a full copy of a minted
      binding refused only as not minted); and the whole viewer hop: a real ticket taken on the
      non-holder, the HMAC hop, the mint and open on the holder, bytes both ways, then the same
      ticket replayed directly to the holder (4401 by the marker), a forged hop record (4401,
      nothing held), an unbound hold and a look-alike binding refused on the holder.
    - Each guard was proven red by putting back its old behaviour.

## The 5.3a marking: per transport, then the seam goes (2026-12-19)

Coordinator rulings of 2026-12-19: forcing keys are per transport, with no compatibility path.
Only dial-in is marked in 5.3a. Docker and E2B keep forcing until #2312, which also owns G5, G2b
and G2c. The create/exec relaxation (G2a) stays closed under isolated placement.

- **Transport, from the reviewed keys only.** The decision runs before anything loads, so the
  transport comes from the revision's canonical keys, never from the provider object.
  - `dial-in`: the revision declares a `permissions.dialin:<protocol>` key and no
    `permissions.net.deviceengine:<name>` key.
  - `engine`: the revision declares at least one device-engine key (Docker today).
  - `cloud`: neither (E2B, and any other provider of `device-provider@2`).

  A manifest that fits more than one class takes every class's key, so a mixed revision keeps
  forcing until every class it declares is marked.
- **Forcing keys.** For `device-provider@2` the provider forcing key becomes
  `execution.provider.unsupported:device-provider@2:<transport>`. Every other point keeps
  `execution.provider.unsupported:<point>`. The SDK adds `deviceProviderTransports(keys)` and
  `ISOLATED_DEVICE_TRANSPORTS_SINCE`. 5.3a marks only `{ "dial-in": 17 }`.
  - **No compat.** A grant that carries the old unqualified key no longer matches its revision's
    decision, so it goes back to review and is never served wider. The changeset says so.
- **Catalog 17 marks dial-in device providers and `conversation-target@1`.** Catalog 16
  is intentionally unused. Admission compares version floors, so the gap is safe.
  - `permissions.dialin` moves from `server` to `surface` and joins `ISOLATED_SURFACE_SINCE`.
  - `ISOLATED_SINCE["conversation-target@1"] = 17`.
  - Device access stays behind its test seam until Browser is compatible. The three
    device-access server families and the host-only server forcing rule stay in place.
- **Retirement.** `forcingKeyPoint` reads the transport suffix. `retirableForcingKey` retires
  `…:device-provider@2:dial-in` only when the transport's version is at most the live replicas'
  floor (unchanged gate: every live replica reports catalog 17, fail closed). `engine` and
  `cloud` keys never retire in 5.3a.
- **The seam goes, as production wiring that does nothing until the marking.**
  - The relay's and gateway's isolated capture, the facade (`installIsolatedDeviceCalls` with
    the stream opener), `DeviceProviders`' isolated wrap, and the admission and revision device
    grants are installed at boot on every replica, instead of under `deviceProviderFixture`,
    `deviceAccessFixture` and the conversation-target fixture.
  - Each is reached only by a revision the decision placed isolated. Before catalog 17 nothing is
    (the forcing keys hold), so this PR can land and be reviewed ahead of the marking.
  - Defense in depth, kept and tested: the isolated broker refuses the `device-docker` and
    `device-e2b` engine kinds for every revision until #2312 marks them. The admission refuses an
    isolated `device-provider@2` whose keys are not `dial-in`. G2a refuses the create/exec
    relaxation under isolated placement.
  - Tests keep the seams for device access and the unmarked Docker and E2B transports.
- **PRs.**
  - **M1, production wiring (high risk, ready on green).** The seam gates become boot wiring
    behind the decision, with the three refusals above and their tests. Nothing changes for a
    released revision: they all still carry forcing keys.
  - **M2, the marking (draft until 4.3b and the load2 runs).** It contains the per-transport
    keys, catalog 17, the surface and point marks, retirement, the regenerated bootstrap
    preseed and compose hashes, and the changeset (old grants re-review). It moves to ready only
    with the X1 and E1 run IDs.
- **Evidence for M2.** The dedicated Linux lab ran two replicas with a real
  `capybara-device` under a separate OS account. Run `w5103-d64786a46d` on
  `6a1bd1970` passed X1 and E1 with `device-local` rc.33 isolated on both replicas.
  Automatic and one-time approvals ran one command each. Replaying the approval and
  requesting an outside-sandbox command each produced zero device frames. Revocation
  stopped the running command in 194 ms in this run and blocked the next command.
  The authenticated dial-in path covered report, create, resume, file I/O, background
  jobs, service start and stop, and a bound viewer stream. The device also delivered
  eight consent callbacks.
- **Browser site report (E2).** Run `w5103-e56e449a36` on candidate `debac2159` and
  run `w5103-197449328d` on release commit `e0cc32c1b` (kernel rc.218, device rc.78)
  both passed on load2. The lab built the runtime image from each tested commit.
  Browser rc.36 and device-local rc.33 ran isolated on both replicas. Neither plugin
  had a full-access realm. A session grant opened one loopback port. In a separate
  conversation, the owner approved one exact private host for one run. Navigation
  and a separately approved `document.title` evaluation ran within that grant.
  The stored approval and its API view identified the site origin. Neither exposed
  a loopback grant port or token. A second private host was denied and received
  zero requests. The lab has no direct egress, so the harness populated the device's
  Chromium install cache through the host proxy before starting the Browser.

### D2's resolution: no widening under isolated placement (G2a, coordinator rulings and maintainer decision 2026-12-19)

D2 is the race in which PostgreSQL authority changes after a capture's last read, so stale work
admitted just before a withdrawal can still reach the machine. Under isolated placement the
facade (`isolated-widening.ts`, called from `isolatedDeviceFacade`) refuses work that widens
device access. Every refusal happens before any capture, with no frame, and raises a
`SandboxScopeDeniedError` with an English message that says what to do instead.

- **(a)** An `exec` or `startBackground` whose `rules` carry `outsideSandbox` is refused, with or
  without an approval. So is one without `rules`.
- **(b) One-time approvals, bound to one command** (maintainer decision 2026-12-19, replacing
  the first ruling that refused them). An `exec` or `startBackground` runs under the standing
  grant (`"auto"`) or under a one-time approval (`"once"`). Any other `authoritySource` is
  refused. A request-approval conversation's owner commands keep working on an isolated
  device-local. The binding (`dial-in/once-approval.ts`):
  - **The body is the kernel's request** (#2350 delta review, high). For every exec or background
    start, under `"auto"` and `"once"` alike, the facade states the canonical machine body its own
    `named.req` maps to (`expectedWork`: the local transport's `parseDeviceFrame` mapping, keys
    sorted). The relay sends a work body only when it is canonically equal to that statement and
    carries no `outsideSandbox`. The child therefore cannot swap the command, cwd, env, rules, tag,
    actor, source, timeouts or background fields, or send one op for the other. The gateway also
    refuses an `outsideSandbox` work body at take.
  - An approval names its op, command tag, owner (the pin's account) and the sha256 of the
    canonical body. All four are in the item's admission MAC context (G1): a valid MAC does not
    verify for a body without the approval, or with another op, tag, owner or command.
  - It is single-use. Before it enqueues, the relay consumes it with an NX write of
    `dial:isolated:v1:once:<device>:<tag>`, whose value names the request id, the body digest and
    the sha256 of the item's bytes. A second request under the same approval is refused there. At
    take, the gateway requires the marker to name exactly this request and these bytes, so the
    approval cannot be moved to another request, op or command, or replayed.
  - It expires no later than the capture's deadline: the item's MAC-bound expiry is within the
    capture, and the marker is kept for the longest exec capture plus 10 minutes
    (`ONCE_MARKER_TTL_MS`, with a module-level assertion that it outlives the capture and the list
    margin).
  - **A failure after consumption spends the approval.** The marker is never released. The caller
    gets a `SandboxScopeDeniedError` with a fixed message (`ONCE_SPENT_MESSAGE`) asking the
    device's owner to approve the command again.
  - **Accepted residual (maintainer, 2026-12-19).** A revocation between the approval's last
    check and the machine's effect still lets the approved command run, as it does in process
    today.
- **(c')** A `create`, `resume`, `ensureService` or `createFileSystem` must be a structural
  subset of the device's authority, recomputed just before the capture.
  - The reference is `SandboxService.deviceLimits` itself, passed to `installBootDeviceCalls` as
    a closure, never copied. It does the same reads the lease path does for `want`: the device
    policy, the org and platform limit overrides, the config, and the network ceiling. The read
    runs under the call's org, and a capture for any other org is refused.
  - Limits (`create`, `createFileSystem`): exactly `cpu`, `memoryMb`, `diskMb` and
    `maxCommandSeconds`. Each must be positive (a zero means unlimited on some engines) and at
    most `providerLimits(want)`.
  - Rules (`create`, `resume`, `ensureService`): within `baselineRules(declarations,
    want.network)` on every axis. That covers write roots, private hosts, and network kind and
    hosts (an allowlist within the reference allowlist, `open` only under `open`).
    `outsideSandbox` is never allowed.
  - Strictness: an option field the method does not carry, an unknown or extra field in the
    limits or rules, a missing limit or a read failure refuses. Equal or narrower passes. Wider
    on any axis refuses. A one-time approval widens none of these: a create carries no approval.
  - Each call reads the reference afresh. A first create on a new device and a re-create after
    a destroy pass at the current authority. A create, resume, service ensure or file-system
    create computed before an admin narrowing refuses.
  - **The last-read race is accepted.** The reference is read just before the capture, not
    inside it, so a change between that read and the machine's effect is the same race as in
    process.
  - **Roots and mode** (accepted as built). The create frame carries only `{limits, rules}`.
    Roots are reported by the machine after a create, and the mode is not sent at all, so
    neither has its own axis. The create's write roots are its `rules.writeRoots`, checked
    against the baseline: `[]` for an owner device, `"instance"` otherwise. That is never wider
    than the committed `permission_roots`, or than the reported roots within the owner's grant
    and the local login ceiling, so the check needs no read of either. Every later operation's
    roots are checked against the committed roots by the existing per-operation rules.
  - **Rejected alternative: an `instance_limits` overlay.** Also bounding a create by the last
    applied limits was rejected. It would block a legitimate admin raise until the instance is
    destroyed, and it does not help D2, which is about stale wider work after a narrowing; the
    live PostgreSQL authority above covers that.
- Ordinary in-sandbox work under the applied limits keeps the same last-read race as in process.
- **Reopening.** Widening stays in process until the device protocol enforces an authority
  generation at the effect boundary, so that the machine itself refuses work issued under a
  withdrawn authority. That condition lifts (a) and (c'), and closes (b)'s accepted residual.

### T16 device workload as built (2026-12-20)

The Linux profile runs a synthetic dial-in provider on the isolated tier. A simulated
`LocalGateway` receives real broker frames. The kernel owns cancellation because the effects
occur on the device. `revision.ts` passes no cancel callback to `runDeviceBroker`, and
`child-registration.ts` implements no device-provider cancel handler. The caller's abort reaches
the transport, the capture is disposed, a late step is refused, and a tagged kill remains owed.
The reserved cancellation pin is tested separately with paired RPC pipes and a simulated peer.

On cancellation grace expiry the RPC peer closes the entire lane. Other in-flight requests
on that lane of the same org receive `closed`. The caller decides whether it is safe to retry
according to the operation's idempotency. A device request that may already have reached the
machine has an unknown outcome. A lost reply cannot establish that the request was never sent.
The device broker records the attempt before sending. Only proof of non-delivery permits
`not_sent`. The runtime retains the uncertain operation identity instead of relaunching it.

Serving groups include the revision, mode and org. A different org keeps its own peer. Grace
expiry tears down the lane intentionally, without crash backoff. The next call can start a fresh
lane as soon as the process and start budgets allow. `IsolatedExtensionQuota.process` charges
the extension's serving start bucket on this replica. At a fixed rate R (`startsPerSecond`),
the bucket holds R tokens and replenishes R per second. A process release returns no token.
At most floor(R + R × t) starts fit in t seconds under a fixed configuration. Changing the rate
resets the bucket. Preflight limits bound simultaneous work, not the rate of replacement.

### M1 as built (2026-12-19)

- **Boot wiring, no seam.**
  - `IsolatedDeviceWiring` (dial-in module, `onApplicationBootstrap`) installs the relay's
    isolated capture (`DialInRelay.installIsolated`), the facade (`installBootDeviceCalls`, with
    the stream opener and `SandboxService.deviceLimits`) and `DeviceProviders.installIsolated` on
    every replica. `onApplicationShutdown` disposes the relay installation, aborting its
    controller.
  - The gateway installs its isolated serving in its own `onApplicationBootstrap` and disposes it
    in `onApplicationShutdown`. A device-local connection peeks the isolated queue once per drain
    when its ordinary queue is empty. Drains come from the request topic, the heartbeat tick and
    revocation, so the peek adds one Redis read per drain at the existing cadence.
  - Each production entry checks for the kernel's own `KernelDb` and refuses a second install.
  - The `…ForTest` variants supersede the boot installation; a second test installation is
    refused.
- **Admission by transport.** `deviceProviderTransports(keys)` classifies a revision's reviewed
  keys as `dial-in`, `engine` or `cloud`; a mixed manifest has every class it declares.
  - `isolatedDeviceProvider(section, marked)` is shared by `assertIsolatedSection` and the
    revision's device gate. It admits `device-provider@2` and `permissions.dialIn` only when
    every class is in `ISOLATED_DEVICE_TRANSPORTS`, which is frozen and empty until M2.
  - `device-provider@2` is never admitted as a whole point from `ISOLATED_EXTENSION_POINTS`.
  - `deviceProviderFixture` remains the isolated test path for Docker and E2B under #2312.
- **Still gated in M1, moved to M2.** `permissions.deviceAccess` is still admitted isolated only
  under `deviceAccessFixture`, and `conversation-target@1` only under its fixture. Lifting them
  (and removing `DEVICE_ACCESS_SEAM_ENTRY`) is part of the marking, M2.
- **Broker.** `runDeviceBroker` refuses the `device-docker` and `device-e2b` engine kinds unless
  `cloudEngines` is set, which only the isolated test fixtures do. The refusal happens before
  any step reaches the child or the engine.
- **Tests (each refusal shown red by mutation):**
  - `test/sandbox/isolated-widening.test.ts` covers G2a on `installBootDeviceCalls`: (a); (b)'s
    exec body stated to the relay for both sources, refused with outside-sandbox rules, without
    a tag or owner, or under another source, and the spent-approval message; (c') on each axis and method, with stale wider calls
    after an admin narrowing, zero limits and a capture for another org.
  - `test/dial-in/once-approval.test.ts` covers the body comparison on every field, the op
    binding in the MAC context and marker, and the marker's TTL.
  - `test/dial-in/isolated-gateway.dual.test.ts` covers (b)'s binding on the real relay and
    gateway: an approved command runs once, a replay refuses, and an approval moved to another
    request or kept past its expiry refuses at take. Under both sources, a child that changes the
    tag, command, cwd, env or rules, adds `outsideSandbox` or sends a background start for a stated
    exec is refused before anything is queued, and a standing-grant body rewritten outside the
    sandbox in Redis is refused at take. Its lease-point exec runs under both
    a request-approval and a delegated conversation.
  - `test/extensions/full-access-realms.test.ts` covers the transport rule, and checks that a
    released dial-in revision with its forcing keys is never placed isolated;
  - `test/extensions/isolated-device-broker.test.ts` covers the engine refusal;
  - `test/dial-in/device-tools.test.ts` checks that a seamless kernel has the boot wiring and
    keeps its fixture dial-in provider in process under the provider forcing key.

### Device control admission as built (2026-12-20)

Only the kernel-bound methods `kill`, `stopTree`, `stopHostService` and `stopService` take the
stop reserve. The separate `cancel` class is for an execution pin held by the kernel. The broker
passes only the pinned invocation ID if cancellation is wired. The isolated dial-in path has no
provider cancel callback. The kernel owns the relay capture and owes the tagged kill because the
device performs the work. A child RPC cannot confirm that the device stopped.

On each replica, `IsolatedExtensionQuota.admitDevicePreflight` and `boundedPreflight` in
`lanes.ts` allow up to C = `max(2, servingLanes)` simultaneous kernel preflights per class per revision.
The two classes have separate counters. Pinned cancellation goes straight to the lane. A full
counter fails immediately with `preflight_limit`. Each org holds at most `ceil(C / 2)` slots in that class and revision. Even at
`servingLanes = 1`, one org can hold one preflight while another admits a kill. This adds one
kernel permit per class at that setting, with no extra RPC slot or sandbox. Hot changes apply to
new admissions as existing holders drain. A flood cannot consume another revision's control
permits. Across R live revisions with the same limit C, the upper bound is 2 × R × C preflights,
including overlapping revisions during upgrades.
Administrators choose the installed revisions and node sizing (4.3) limits the active sandbox
population. Preflights cost kernel work and memory even before a lane is available.

The preflight ends before lane admission. `IsolatedLanes.admitDeviceControl` reserves one slot per
class on an existing serving lane or opens one through `startServing`. Every start takes the
shared serving process quota and goes through the sandbox guard. Scale-up also checks the node
budget reading. First starts and crash replacements go directly to the guard. In `rpc.ts`,
`IsolatedRpcPeer` tracks reserved incoming and outgoing work on the same peer. These slots add
bounded concurrency within existing processes and allocate no extra sandbox beyond node sizing.

### Device access marking (catalog 22)

This supersedes the fixture and server placement rules in the earlier milestones below.
At catalog 21 a service key forced server full access. At 22 the service, loopback port and
site access keys are isolatable surfaces. A replica may retire their server forcing reasons
only when the serving catalog floor reaches 22. The blocking permissions still apply.
A host service continues to force full access on the device for that service. It adds no
server reason. Other forcing keys and the fallback for a deployment without isolation remain.

Structural checks before review can inspect a config archive without granting authority.
For host services, both migration paths recheck the live device grant after login resolution
and before running SQL. Activation and reload also require live authority. A configured
archive must supply its revision SHA-512 even if a package SHA-256 exists. Only an install
uses its package digest for that lookup. Ordinary install migrations check the same
authority. Staged upgrades may apply expand-only SQL under a reviewed warm intent
using the restricted extension login. This intent cannot start host services or activate
the target. The harness uses the same path and has no device
access switch. Only platform plugins can launch host services. The owner check, consent,
signed launch, loopback and site grants, viewer tickets and stream binding remain in the
kernel. Losing device authority or a still-required server acknowledgement owes the
dependent stops transactionally. A retired server reason no longer blocks an isolated server.

The provider transport changes in catalogs 19 and 21 stand. Third-party cloud forcing,
the legacy provider refusal and the G2a command, approval and sandbox limits remain.

### M2 as built (2026-12-20)

The 2026-12-20 ruling narrows the original marking above. Catalog 17 marks only
`permissions.dialin`, the dial-in transport of `device-provider@2`, and
`conversation-target@1`. The conversation-target fixture is removed. The SDK classifies
canonical keys. Mixed providers keep the engine forcing key. Docker and E2B remain behind
the provider fixture until #2312. The production broker rejects both. G2a is unchanged.

Placement and admission share `dialInShapeFits`. Dial-in needs a standalone provider,
no required or optional points and the broker's device protocol. Other shapes require
server review under `execution.dialin.unsupported`. The bootstrap preseed check also
compares the transport marks, even if the catalog version stays the same.

The fourteenth tool in Browser rc.33 has a schema outside the isolated subset. Marking
device access now would prevent activation on every deployment with that release.
`permissions.deviceaccess`, `.loopbackports` and `.siteaccess` still force server access.
A host-only extension would otherwise land on an isolated server unable to register its
services. Host services still force device access and, if otherwise unforced, server access.
`deviceAccessFixture` and `DEVICE_ACCESS_SEAM_ENTRY` keep the isolated tests reachable.
The Browser schema fix and release precede a separate device access marking and E2 run.
The split-role and control lane changes precede this marking. X1 and E1 remain load2 gates.

The old unqualified provider key never retires. Bootstrap and revision placement return
it to review. `missingGrantRealms` blocks promotion, `continuityProblem` blocks reuse even
for an isolated successor, and `grantHostServices` refuses it even with both realms.

During initial and periodic convergence, the host's pending placement branch also calls
`owePendingProviderStops` for that key. The install row lock serializes replicas with
promotion. The transaction rechecks the approved pointer and locks the live grant. It
owes nothing for a superseded generation or a fresh review. For a still-pending provider,
`oweLostHostServices` marks only previously unmarked placements and writes the existing
deterministic delivery job to the outbox in the same transaction. The worker delivers
the stop. Repeated convergence leaves the mark and job unchanged.

### M2 isolated hello callbacks (2026-12-21)

The gateway binds the reviewed provider's dial-in handler once per authenticated machine
connection. The direct registry methods still refuse calls. The host preserves the provider
permission gate when binding its private adapter. Only registered `dialIn.onHello`,
`dialIn.onFrame` and `dialIn.onClose` methods run on the org's gateway lane. The device work
method set stays unchanged. A one-use callback ID binds the response. The child pulls only
the validated body through an invocation-scoped handle, in chunks of at most 64 KiB. It gets
the device ID and SDK connection info. Credentials, lease tokens, sockets, program facts and
settlement proofs stay in the gateway.

An idle connection retains an in-flight grant. Epoch changes revalidate it. An unrelated
grant change leaves a confirmed socket open. Withdrawal or an unconfirmed grant at the
epoch fence ends the connection. A provider switch-off retains its existing stop obligations.
A failed recheck evicts the grant and cancels admitted work. The idle socket pauses while
the gateway seeks a fresh grant immediately, then with 25 ms exponential backoff capped
at 250 ms. Revocation and the original stale or expired epoch fences still apply between
admissions. A periodic check without a pending epoch deadline has a four-second backstop.
The deployment settle timer passes the superseded epoch through the host. It fences
only paused sockets last confirmed there, in any org. A socket already confirmed at a
later epoch has its own deadline. A global read outage
still fences every org four seconds from the last successful read, within the five-second
authority bound, even for sockets paused later.
If a recheck interrupts consent delivery, resume the latest full snapshot after admission.
A newer queued consent supersedes the interrupted one. Never replay commands or service
events. Newly arriving service events remain unacknowledged for device retransmission.
Before effects, transport publication and ready, check the original handler, owner, org, device, machine, live
credential, Redis lease and grant again. A replacement cannot inherit a verdict. Close uses
the original connection identity after hand-back, under an independent stop deadline and a
fresh admission of the same revision. A missing confirmation refuses the callback.
Only a fully accepted hello earns close. If the child accepts but a report read or store fails,
the socket closes before acceptance. The next hello replaces that child state.
Event callbacks await completion of welcome, including obligations after ready.

The first hello precedes capacity publication and may precede instance creation. After a
successful hello or consent write, the host issues one private report ticket bound to
`device-local`, `report`, revision, device and original connection. Only this adapter issues
it. Ordinary `DeviceReports.changed`, tools and HTTP have no ticket. The result goes through
the existing shared command lease, report parser, device row lock and authority writer.
Only the connection ticket allows one extra shared holder above the device command cap.
An exclusive lease or writer intent still blocks it. During hello the host tries once for
a shared lease. A writer may need the device online to finish. If busy, the host owes a
read on this connection and performs all the usual checks before capacity and ready.
Online reflects the live lease and transport. Device views and admission continue to use
only the last committed report, or none. Neither the hello body nor its verdict supplies
a report. After ready, serialize the read with callbacks under the same admission limits.
Each attempt uses a fresh private ticket. A queued consent supersedes that read. A new
connection starts its own hello and cannot inherit a pending read.

After ready, wait for a shared lease for up to one
report timeout per attempt. A busy wait that expires returns the read or consent to the same socket's
queue. Repeat while authorized and connected. If a newer snapshot arrived while waiting,
skip the obsolete report. Only the first delivery of each device snapshot consumes a Redis
rate credit and records machine consent. A host retry repeats only the authorized callback.
A stale grant cache under the locks
rolls back the store. Confirm again outside the transaction and retry only the store with
10–250 ms exponential backoff within the original report lifetime. Lost leases abort.
Check the connection and grant before dispatch, after the reply and before the transaction.
Under the write locks, check Redis ownership, cached grant validity at the fresh epoch
and abort signals including the command lease. No grant query borrows another DB connection.
The report reads the revision's state over RPC without a work step, control, device request,
transport publication or instance write. The first report establishes the baseline. A changed
stored revision publishes once. An unconfirmed, revoked or replaced connection cannot publish
a late report. The host records a service event transactionally and ACKs once after the child
returns, pinned to that connection. If confirmation crosses a grant epoch after commit and
returns false, the host withholds the ACK. The device can resend the unacknowledged event
on the same open socket. The store deduplicates by device, extension, service and sequence.
The child has no device or dial-in broker for these effects.

Only the callback queue is paced. Replies (including service ACK responses), stream data and
network observations keep their own paths. A 128/s token bucket with a burst of 32 gates
serial dispatch. The active frame plus queued wire buffers cost at most 32 frames and 12 MiB
per connection. This fits 32 base64-encoded 256 KiB event bodies with envelope headroom.
Reserve one pending consent slot per admitted socket. Its canonical envelope fits 256 bytes
(64 ASCII epoch characters, a safe integer and two booleans). A newer full snapshot replaces
a queued snapshot. It cannot overwrite an executing one. The gateway budgets 256 bytes per connected
device separately from the 64 MiB shared pool. Neither the org nor the gateway has a
connection limit from consent accounting. Object overhead, the running
decoder, codec copies and transport buffers are separate. Existing Redis limits and callback
quotas still apply.

Only unacknowledged service events can fall back to device replay. If the blocked frame
still cannot fit after five seconds of continuous pressure, close with 1013. A non-replayable
event that cannot fit closes immediately with 1013 so a new hello brings current consent.
Other non-replayable callback failures or a missing isolated binding close the socket so the
next hello can refresh consent. Only isolated oversize frames get the new 1009 close. No lifetime frame limit applies. In the rc.33 pipe trial,
the device simulator's 96 service events peaked at 31 and 39 per rolling second in two runs, with 15 outstanding.
Exec and file replies and viewer data consumed zero callback slots. These figures describe
the local sample. Recheck with a real machine in X1/E1.

## PR split (each PR gets its own security review; all seam-gated until 5.3a)

0. **Slice fix (L8).** `surfacePrefix` keeps a key without a colon whole, in `execution-realm.ts`
   and `realm-retirement.ts`. The test fails first.
1. **Seam, admission and placement.** `deviceAccessFixture`, the placement seam entry with its
   parity test, and a child proxy that refuses every method without a frame.
2. **Tool-scoped methods.** The tool-scoped methods and tool `siteGrants`; watcher runs limited to
   `ifRunning` requests; the error codec; byte transfers; deadlines; `reportBlockedHosts` limits and
   ordering.
3. **Listing and embed routes.** The production `ListingHost` with the listing prerequisites; tool
   and route `loopbackPorts`; embed-route scope and the viewer methods; the viewer-scoped panel
   `request`; the route budget. The Browser change that awaits the refresh is a plugins PR that
   lands with it.
4. **Local Agents.** Person references for target, UI query and UI action invocations; the three
   Local Agents methods; `onServiceEvent` through the delivery job; device-realm placement from
   the live grant; the device-realm revocation test.
   - **4b.** The consent and review UI for the server and device realms.
5. **Container evidence.** Browser and Local Agents on the real isolated tier on two replicas.
   Revocation mid-call, owner mismatch, a synthetic call and an expired grant are all refused.
   The plugins' isolated tests follow. Also owed here: the ④p revocation path on a real lane
   (L3), ④e's delivered event and its three backend-check cases, the Local Agents page start
   cut at the action limit (no detached call), and Local Agents' boot-deferral evidence.

## AGENTS.md rules touched

- Public API reports: regenerate the SDK report and include the SDK and kernel changeset.
- Plugins and the catalog: regenerate the bootstrap review hashes for both host profiles.
- Sandboxes: isolated calls cannot widen device authority. Engine transports remain restricted.

- Device access: only the acting owner on their own device. Host stops are owed transactionally,
  and they are also owed on revocation of the device realm.
- Extensions: each revision runs under its own grant, isolated or with full access per reviewed
  realm, with no in-process fallback. Both fail closed. Org calls carry effective config.
- Multi-replica: no process-memory state beyond one invocation. Event delivery is a job with a
  deterministic id. Shared grants stay in PG and Redis.
- Tests: unit tests are listed, and the container evidence lives in the `container` project. No
  fixed sleeps.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
