# T12 part 2 — a device request bound before enqueue and checked at socket write

For #1519, 2026-12-15. The reviewed baseline is T12 part 1 at `388cc31ad..1c537a5cf`, including the worker import boundary fix. The maintainer confirmed D1–D5 for the T12 test design only. Implementation requires separate approval after review of this specification and its plan. Production device isolation stays disabled.

## Decision and scope

A caller on replica B can bind a request to the authenticated socket on A only if B samples the actual enrollment, lease and authority before the request enters Redis. A's first read after popping cannot establish their original values. Use a separate kernel-only test entry, a versioned queue independent of ordinary requests, and a single-use result record. A request that loses its intended recipient expires. No migration, requeue to another connection, retry as ordinary work or automatic replay is allowed.

The integrated acceptance path is the real T12 child calling lowerCeiling through its provider method and T10 ticket, T08 LocalGateway.send, B's isolated relay, and A's authenticated /10 socket. The result travels back through the same evidence checks. report remains display-only. A direct relay invocation exercises transport behavior only. No new callable child operations, public API, plugin config, HTTP endpoint, production producer or SDK changes.

## Authority and the test boundary

Only a test host may install the fixture capability separately on the two actual service instances. Use an internal test-only factory in relay.ts and a matching opt-in in gateway.ts. Require the named device-local deviceProviderFixture flag under the existing kernel isolation test symbol, explicitly installed by the test harness. No constructor change, new DI token, module registration, environment switch, request flag, global route cache or re-export. Pass the running application's real KernelDb to the installation, never a function returning identity fields. Return a disposable instance-local capability. Share all dispatch state through PG and Redis. The gateway neither publishes support nor reads this queue without the opt-in. Tear down the opt-in before closing the apps.

The caller supplies a host-selected device id under an existing org scope, an approved operation and a bounded lifetime. It cannot supply a snapshot, a callback that certifies it, a Redis key or a replacement connection. Capture once before invoking the child. Keep the original in a private immutable closure. Give the test host a route view and a single-use send function. Require the original bound call's live authority and deadline at preflight, before enqueue and on result. The only child-visible identity fields are the already reviewed public SDK arguments. Neither the child nor a machine reply chooses the relay target. No policy relies on secrecy of a UUID.

| Pinned value | Source and required equality |
|---|---|
| org, device, machine and owner | currentScope must be org. B reads devices, device_instances, device_machines, accounts, memberships and orgs under that scope. Require a live personal device, matching provider and running instance for this fixture, active member owner, a single unrevoked enrollment, matching org and non-deleted device and org. A requires the credential-authenticated MachineIdentity and the same live records. |
| enrollment epoch | Parse the persisted machine consent with the SDK. Compare its epoch with the authenticated /10 hello retained on the socket and any targeted epoch in the body. Require the consent revision column and consent value to agree. Missing, stale or conflicting evidence refuses isolation. |
| programRunId | device_machines.program_run_id written by recordConnect, the lease-scoped transport publication and A's authenticated hello must all agree. Require a nonempty run id. |
| connectionId and maxFrameBytes | Socket-generated UUID and negotiated cap in deviceTransportKey(deviceId, holder), published by the same lease holder. Compare machine, run, id and cap with the socket, ready state and current kernel cap. A smaller live cap refuses. Never resize or rediscover a different recipient. |
| lease identity | Read the actual deviceLeaseKey holder and the publication keyed by it atomically. Compare the raw random holder only inside the host and Redis lease operations. Use a domain-separated digest as the isolated route's leaseGeneration and in the envelope. Require exact ownership and a live lease at enqueue, take, write and result. Do not publish a raw holder to callers, the bus, logs or the machine. |
| dispatchGeneration | B and A share a pure serializer for the ordered pair of `permission_authority_epochs.revision` (kind device, id device id) and `device_machines.consent_revision`. B obtains the fields from its own scoped read. A uses the existing `DialInMachines.dispatchGeneration` query. Preserve types and the left-join null for a missing authority row. No fallback to zero. A compares the opaque serialized pair from the real credential-, target- and drain-aware dispatchGeneration call. Undefined always refuses. B's read is a pin, never permission to bypass A's checks. |
| call generation | Instance handle and the existing local instance creation fence from device_instances. Recheck the exact row, including the original PG creation value at DB precision, independently of the lease and authority pair. A sandbox work holder, a gateway holder, a grant revision and a consent revision are distinct. No new lifecycle or allocation semantics. |

The host test adapter reads the live instance and live consent, including the applicable lowering target. It may seed synthetic business data through normal fixtures before sampling. It must refuse an absent row, inconsistent revision, missing program identity or missing holder. T04's generic held-method dispatcher does not admit lowerCeiling. Do not widen it or present a hand-built constant BoundDeviceCall as live proof. The fixture binds the supported control using the above reads, an actual host lifetime and scoped rechecks. If these sources cannot be reached from the approved files, stop and report the missing source. Production binding, including the real grant and retained provider lifecycle, still belongs to T13.

## Source of the owed reduction and dispatch controls (M1, P15)

The two kernels have gateway capability and no worker role, OutboxRelay or MaintenanceProcessor. Check both provider graphs and zero maintenance consumers. Keep DialInRelay and the authenticated socket live. A gateway loads a maintenance queue producer through SandboxModule. OutboxService.add registers a detached after-commit dispatchOwn pass for due jobs. It can add to BullMQ and delete the PG row even without a worker. Absence of consumers alone does not prove retention.

**Test control only.** On A and B install the existing OUTBOX_DISPATCH_FAILS predicate restricted to cap-kernel-maintenance for retention cases, and collect every OUTBOX_FAST_PATH_SETTLED promise per replica. This holds the whole maintenance queue, including related effects. Isolate the experiment and account separately for those effects. Never suppress a different queue, simulate a failed Redis connection or change the actual writer, relay, broker or socket. Require reachable ready queues. Observe the real post-ready oweConnectedStops and oweConnectedReductions transactions completing for the initial connection before lowering. Await all relevant detached passes on both replicas before baseline, after each write or reconnect and before terminal assertions. The callback supplies a pass promise without row ids. Fence each phase by writer completion and its captured passes, then verify rows by identity. Client-visible ready or an empty promise list alone is insufficient.

In the synthetic owner's org scope call OwnerDecisions.lower with the real org, device, owner account, machine, epoch and ceilingRevision. Use both enabled maxima and lower both to false in the success baseline. The nested MachineConsents.write records device.consent_reported and publishes the authority change. The owner appends {lower, expected}, adds the outbox job and records device.ceiling_lowered. Verify both new audit entries after the initial hello. No direct MachineConsents.lower call or hand-written pending rows.

Require the committed revision to equal ceilingRevision + 1. Pin the exact first pending_ceiling_reductions pair. Pass handle null for the lowering DeviceRef as GrantWorker.lower does, with the fixture's separate host-side instance check intact. Send head.lower, preserving omitted switches, and validate the machine response using parseLowerCeilingAck against head.expected including epoch, revision and both maxima. The child enters the broker step before returning its provider acknowledgement. A matching child result alone proves nothing.

For each owner write require exactly one matching outbox row in cap-kernel-maintenance named device-lower-ceiling with id `device-lower-ceiling-<machineId>-<revision>` and data {orgId, deviceId, machineId, epoch, revision}. Keep its actual primary key. After a serving reconnect, oweConnectedReductions adds one job per outstanding revision with suffix `-<connectionId>` and the same payload. Check the initial scan saw no pending work, and enumerate every later eligible socket and pending revision. Include independent connected-stop jobs in the maintenance accounting. These are existing owner delivery triggers, never isolated retries.

For each retained job independently verify identity and data, then one failed fast-path attempt, the test-seam error, scheduled first backoff and null dead_at. Require no delivered BullMQ job for the tracked ids. At exit require the same unconsumed rows and intact head even on success, timeout and stale replies. In a separate hook-off control, keep the queue ready and prove a real fast-path delivery deletes the PG row and leaves the same job waiting without consumption, with the pending head intact. This control makes no PG-retention claim. Never call the reduction settlement worker in these tests. D5 restricts redelivery to the existing owner path.

## Legal same-socket generation change (M2)

Use a different enrollment from the both-false success baseline. Begin at revision r with both maxima true. Owner transaction one lowers only outsideSandbox to false, omitting hostServices. Its expected ceiling at r+1 is false/true. Pin and enqueue that first head through the real child and block before TAKE. Owner transaction two uses ceilingRevision r+1 to lower only hostServices to false, omitting outsideSandbox. Confirm revision r+2 with both maxima false before releasing the barrier. The enrollment, epoch, program, connection and lease stay fixed. Check exact ordered pending pairs, both owner jobs and their audit pairs. No machine report can substitute for the second writer while pending. No reconnect is involved.

The original head remains structurally identical, but its pinned generation is stale. Require a generation refusal before socket write, with both entries and jobs retained. Isolate the consent component in the equivalence and mutation controls since the same write also publishes authority. This is a pre-send refusal test. The existing child fixture returns both maxima false on success and cannot certify successful single-switch acknowledgements. Observe refusal at TAKE as well as zero frames so later write and receipt checks cannot mask a missing take check.

## Separate drain controls (M3)

- With a retained reduction, ordinary non-network work remains denied by dispatchGeneration even when draining is false. A successful isolated lowering cannot clear the head or admit ordinary work. On a serving reconnect with a pending reduction, observe the actual socket flag before and after isolated success. Require it to remain true. Check the flag independently of ordinary denial.
- On a different enrollment keep the pending array empty throughout. Before reconnect owe only a tree stop via stopTreeBinding and stopBinding. The stopping binding fences an unrelated ordinary request during drain. In the scoped test construct a standalone `GrantWorker` with the application's real dependencies and omit the optional `ProviderEmergencyStop`. Call `process` directly for the stop job. Do not load the worker module or register a consumer. Observe the normal provider's `stopTree` call and the correlated socket reply. An emergency receipt must never satisfy this control or mask an invalid reply. Require `parseTreeStop` and the transactional receipt's full target recheck before setting stopped and settling evidence. No reduction worker, direct state edits or owner retirement. Once the only debt is proven settled, the ordinary path can clear drain and admit work. This control proves only ordinary tree settlement.

## Consistent sampling across stores

1. Capture a conservative Redis transit start before spending queue or authentication time. B reads the lease plus its expiring transport publication together with a Lua script. Require positive TTL, an explicit isolated-v1 capability from this connection, and /10. Never use an address or a cached capacity as liveness.
2. In a short org-scoped DB operation read all required values in one statement. Pin the exact original values, including the authority pair. On enqueue re-read those rows and require equality. Compare the actual lease and publication again in the same Redis script that reserves the request id and enqueues. Ignore only irrelevant publication refreshes such as TTL extension. Require the original holder, live capability, identity and cap. No PG transaction spans a network wait on Redis or a socket.
3. This brackets each PG sample with the same non-reused lease. PG and Redis have no common atomic commit. A PG change between the read and enqueue leaves the old version pinned. It cannot bless a change by recapturing the new version. At take and before send A repeats the live DB and lease tests, including the version check. Rely on non-reused connection and lease identities and the existing authority revision discipline. No promise of a distributed transaction or elimination of the physical race after the last observation. A new mandate for atomic PG-to-socket revocation needs a separate design.
4. All reads, including waits and probes, consume the original bounded budget. Refuse expired, inconsistent, missing or unreadable evidence. Never use an older sample on read failure. No credentials or raw Redis command arguments in exception messages, telemetry or test artifacts.

## Queue, compatibility and evidence

Use a dedicated, versioned Redis list scoped to device and original connection. Use independent short-lived per-id state and result keys. Derive keys inside the approved files from trusted values with an unambiguous namespace. The existing device wake-up topic is a hint only and carries no snapshot. Keep ordinary TAKE, PUT_BACK, ACCEPT, GIVE_UP, unpinned cancels and reconnect behavior unchanged. Poll or nudge within the existing drain lifecycle. Keep control drain priority and bound isolated work between ordinary queue checks.

The closed item has top-level type isolated.req.v1, request id, expiry and conservative queue time, mandatory pin, and a nested request payload containing only deadlineMs and the admitted body. Do not put a standalone ordinary req at the top level. Do not duplicate the original connection fields in ordinary positions. Use a closed schema at each level, finite bounded integers, exact ids, the SDK body parser, exact role and method allowlist, and size limits before decoding. Bind the serialized item to a host-created per-id admission MAC at enqueue (see "Admission MAC (G1)" below). An isolated list reader accepts only this version and never calls the ordinary parser as fallback. An ordinary reader at the old revision drops the unknown type even if misrouted. A missing pin, swapped body, changed discriminator, ordinary req in the isolated list, unknown version or missing state never sends. No queue metadata goes through the /10 parser. Build a fresh outbound frame from type req, id, deadlineMs and the validated body, applying existing timing rules. Preserve the M1 comparison at the LocalGateway boundary.

Only an opted-in upgraded holder publishes support, inside its token-scoped capacity record. A legacy holder cannot take isolated work. Mixed fleets keep production off. New callers refuse absent support before enqueue. A downgrade or reconnect after enqueue creates another holder and cannot consume the old list. Let the old items expire and classify based on recorded evidence. Enable any later production producer only after all consumers are upgraded and validated. Rollback disables producers first and waits out bounded in-flight work. Never translate outstanding items to a legacy req.

### Admission MAC (G1, as built 2026-12-19)

The 5.3a gate's G1 (#2254 L1). Before it, the state record held a plain sha256 of the queued
bytes, next to those bytes in Redis. Anyone who could write Redis could replace both together.

- **Trust root: the kernel keyring.** The relay that admits an item signs it with HMAC-SHA256
  under a key derived from the master key (HKDF, info `capybara:dial-in-isolated-admission`,
  `dial-in/admission-mac.ts`). Write access to Redis alone cannot forge, move or revive work.
- **What it binds,** each part length-prefixed: a domain tag and version, the org, the device,
  the request id, the target connection and its dispatch generation, the expiry, and the
  canonical bytes. The gateway verifies in its own context (its org, device and connection, and
  the id under which the MAC was stored), at take and again when it correlates an answer.
  Expiry is checked from the bound value.
- **Verification** is constant-time. A missing, malformed or unverifiable MAC, an expired
  context, or keys that cannot be read refuse with no frame written. Rotation: the current key
  signs, previous keys only verify, and a key that has left the keyring verifies nothing.
- **Evidence.** `admission-mac.test.ts` covers the context binding, length prefixing, expiry,
  rotation, a retired key and fail-closed key reads. `isolated-gateway.dual.test.ts` writes
  every Redis structure of a queued item the way a forger with Redis access would:
  - a rewritten command with its recomputed sha256;
  - a valid pair moved to another request id;
  - a pair signed for another device;
  - an expired pair revived with a later expiry;
  - a MAC under a retired key.

  Each is refused at take with no frame. An item rewritten after it was sent gets no answer
  correlated. Each of these goes red without the gateway's MAC check. A validly signed expired
  entry is refused too, by the item's own expiry checks.

## Request state and bounded work

Use a maximum of 32 outstanding isolated attempts per device and connection, including probes. Bound the combined queue and pending count in the enqueue script with an expiry-indexed set of request ids. Prune expired ids on entry and remove completed entries on settlement. Apply an independent list cap of 32 and the existing 32-probe limit. Use the negotiated cap for the stripped frame, with at most 4 KiB additional bounded internal metadata per item. A full queue fails before enqueue. A stale item is consumed without dispatch. Preserve FIFO within the isolated list. Read at most one isolated item between ordinary drain checks. Keep the absolute budget as the minimum of the host deadline, grant, method and transport windows. No new capacity pool, retries or scheduler.

The relay allocates one UUID in the host route before T08 forms the frame. Verify the exact four-field T08 wrapper (deviceId, expectedConnectionId, maxFrameBytes, frame) against that closure. Never assign another id in the queue. For lowerCeiling compare the parsed operation with the host's immutable reduction, including epoch, revision and the exact set of requested switches. Compare both resulting maxima against the head's expected consent. Require equality with the original pending head at all authority reads. A cleared or replaced target cannot newly authorize dispatch. No request body can choose an arbitrary operation. The separate network test uses host-admitted, untimed service.network input directly, before any T08 timing transformation. All ordinary-path tests keep their original producer.

Keep the admission MAC of the exact original queue bytes in the TTL state record along with the original pin and the bounded target facts needed for revalidation. Do not store credentials there. For results read by id alone, use the stored trusted target facts and pin. A missing or expired isolated record must not enter ordinary settlement. Use disjoint result and taken namespaces, unique host ids and an atomic check that no ordinary mark exists for an isolated id. Isolated results require an isolated record regardless of any untrusted body fields. Do not infer an isolated id from a machine-supplied label. Notification only prompts a scoped read. Refuse a result whose original request or expiry proof is missing. Only fixed categories and counters may be logged.

## Taking, writing and settling

- Enqueue once with a host UUID, state, digest, deadline and finite TTL. Reserve the id with NX. Bound list size and payload bytes. Bound retained per-id evidence through the existing answer margin and list grace. Per-item absolute expiry is mandatory even when new work refreshes the list TTL.
- Atomically take once for the matching holder, changing queued to claimed. Check state, item binding and deadline. On the real socket verify org, owner, device, machine, epoch, program, connection, cap and lease against the original. Use dispatchTarget and cleanupBody derived from validated work, never an untrusted cleanup bit. Call the original dispatchGeneration with the actual draining state. Compare the original value without updating it. Isolated traffic never clears, sets or publishes a change to the socket's draining flag. Call the read-only dispatchGeneration path directly with the current flag. Do not call the ordinary generation helper that clears draining on success. Only the ordinary path may finish drain. A mismatch refuses before write.
- For service.network preserve the one-use ping/pong and conservative Redis clock. Pin before starting the probe and recheck after pong. Never restart the 5 s proof or extend the 60 s service lease. Compute timedFrame once at final dispatch. A direct relay test covers the timed path. T12's child can call only lowerCeiling and report. No second timing stamp on a previously timed request.
- Before every isolated send, including after a probe, repeat the full authenticated and persisted checks. Finish with one Redis script checking original holder, publication, lease TTL, original request state and budget, atomically moving claimed to may-have-sent. After that await returns, synchronously check local loss signal, holding/ready state, socket OPEN, unchanged connection/run/enrollment/cap, drain eligibility, deadline and probe ownership. Serialize and bound the stripped frame and call socket.send in the same turn with no intervening await. Do not call an async boolean helper and then assume its answer survives another yield. A failed synchronous check after the CAS leaves may-have-sent unknown, sends nothing and never restores queued or claimed. A consumed send reservation is conservatively unknown even if the socket throws.
- Before the send reservation a gateway refusal or caller cancellation can atomically win against dispatch and record definitely unsent. After reservation a timeout, cancellation, takeover, missing state or late answer is unknown unless independently proven. Neither a caller timeout nor disappearance of the list entry proves unsent. Never requeue or repeat work. Do not create a second settlement authority.
- A new isolated id has no ordinary taken mark. For a response require matching id, may-have-sent state, authenticated original socket and pin, current PG facts and generation, exact lease and remaining TTL. Accept once with a Redis compare-and-set. A reply on another socket, including the same program on reconnect, cannot consume that mark. The bus is only a notification. B rereads the scoped result and original binding, returns only a correlated SDK res, and the T10 broker still checks the independent result. No old reply can settle a debt. Existing ordinary responses retain their own reconnect rules.
- Keep reconnect debt and reductions first. Ordinary work remains behind the existing gate. Preserve exact-stop controls, lowering, detached stop obligations, and network-specific checks for unrelated live scopes. Never settle tag, tree or host-service debt from row disappearance, a timeout, a mere kill request or an unrelated receipt. Keep the existing settlement owners and lock order. New work cannot suppress controls.

## Maintainer decisions for the T12 test design

| Decision | Confirmed scope |
|---|---|
| D1 / L1 | In `dial-in/machines.ts`, extract only the existing serialization of the two generation values into a shared pure function. Leave the query, admission, credential handling, drain checks, authorization and undefined result unchanged. Test each replica against independently written expected bytes and the actual authenticated dispatch result. Require order, type and null mutants to fail even when both replicas share the same bug. |
| D2 | Accept the residual last-observation race only for the T12 `lowerCeiling` test, a narrowing operation. Reassess device-side fencing for T13 create and exec before enabling any widening effect. No /10 change is authorized. |
| D3 | Permit the disposable test capability in the two services only behind the kernel isolation test symbol. Require negative production composition and unopted holder tests. |
| D4 | For tests only, allow 32 outstanding attempts per device and connection including probes, list bound 32, 4 KiB metadata, one isolated item between ordinary checks and no retries. Revisit with T13 load evidence. |
| D5 | After reservation keep unknown outcomes pending. Only the existing owner may redeliver through `GrantWorker.lower` under its current rules. No isolated automatic retry, new worker or new recovery path. Neither fixture kernel runs that worker. |

## Evidence and gates

The companion plan names the red/green cases, legacy-parser control, real-child route and regression suite. The decision covers only the host test seam. No child create/exec evidence, production resolver, real Linux isolation or physical-device timing is claimed. P5.1, 5.3a and T13/T14 remain gated. No production route may fall back to an ordinary relay.

## AGENTS.md rules touched

Use org scope on every kernel read, existing lock order, no external wait under a DB transaction and no new DB writes or migrations. The queued effect requires the original admitted host intent. Redis data is bounded and expiring. Process-local state is limited to the existing socket and disposable test capability. No new workers, queues in BullMQ, public interfaces, plugin permissions, web routes or credentials. English comments and docs, synthetic test data, no fixed sleeps, two local workers, a registered container test, reviewed design and plan, independent boundary review and maintainer merge are required.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

## Split roles as built

The host may dispatch unary work on a captured device-local connection from an API or
worker replica. Redis hands the request to the gateway holding the socket. Both the codec
and the local transport enforce this distinction. Stream opening and socket control stay
on the gateway. No child input selects the role or transport.

The original two API + gateway replicas could satisfy a local gateway check on both ends.
The dual suite now also exercises exec, kill and stopTree from API + worker to gateway only.
