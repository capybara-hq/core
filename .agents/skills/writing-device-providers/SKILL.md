---
name: writing-device-providers
description: 'Use when changing the kernel side of device-provider@2, provider declarations, OperationRules, exec intents keyed by tag, command admission and cancellation, dial-in, owner consent, services, sandbox leases, file systems, isolation or the runDeviceProviderConformance suite.'
---

# Devices and sandboxes in the kernel

`device-provider@2` is a multi, brokered, org-scoped extension point. Several providers can
serve the same org. Only the kernel consumes them. Conversations and their sub-agents share
the device's files and instance through `SandboxService`. Read
`packages/plugin-sdk/src/device-provider.ts` for the contract and the official
[provider READMEs](https://github.com/capybara-hq/plugins/tree/main/plugins) for deployment details.

## Rules from AGENTS.md

- Keep a device bound to its provider for life. If it is unavailable, retain the files and
  instance. Never substitute another provider. Scope every lookup to the authenticated org.
- Only the acting owner can widen access on their own device. Use interactive human decisions
  and scoped automatic grants. Enforce local login limits independently on the machine.
  Only platform plugins can run host services. Owe dependent stops transactionally.
- Keep command review and outside-write checks fail closed. Enforce each call's `OperationRules`
  for writes and network access, terminate descendants on abort and never publish the Docker socket proxy
  on a host address. Keep secrets and other orgs' identifiers out of logs and errors.

### Site access and viewer authorization

- Remote site actions require the owner's own device and a declared
  `permissions.deviceAccess.siteAccess` capability. Use `requestSiteAccess` only for site
  actions. Bind one-time approval to the exact action, canonical origin and tool call.
  Explicit web approval can remember one action at that origin for that root conversation
  for up to 24 hours. Unattended runs cannot use site approvals or remembered site grants,
  even with a task grant.
- Review the sandboxed service launch command and fail closed. Issue single-use viewer
  tickets and refuse deleted conversations. Start the stream with the kernel's viewer
  context from the ticket's conversation and root. Never accept that context from the panel.
  Keep stream frames out of Redis and PG.
- Owe the kernel's conversation-deleted notice in the deletion transaction. Deliver only
  to that device's running sandboxed services on its current instance. Never start or resume
  for delivery and never notify host services. Track acknowledgements per service. End delivery
  when all acknowledge, the device is gone, or the restore window has elapsed and the machine
  answered. Retry unreachable machines with backoff up to `NOTICE_MAX_AGE_MS`.

### Private Browser sessions

Follow the [Browser amendment in §6.6](../../../docs/superpowers/specs/2026-12-06-device-model-simplification-design.md).
Only the approved platform Browser revision can receive private scopes. Keep it sandboxed.
Treat `reportBlockedHosts` as untrusted observations. Validate the destination and ask the
verified owner separately for each eligible private host. Neither reports nor site decisions
grant network access.

Private navigation follows exact grant generations through every Browser upgrade that used
continuity. Replacing the scope of an older grant, revoking it or retiring it cuts off private
navigation for every descendant in that chain. A new review of the older revision cannot
repair those links. To restore access, review the currently installed Browser revision afresh.

Use a separate Chromium context and authenticated proxy per authorized conversation.
Retain the public network restrictions and allow only that scope's exact approved destinations.
Keep private destinations closed on the shared proxy. Never share login cookies across
contexts. Route tool calls and follow-ups by their trusted conversation and scope ID.
Use the verified viewer's exact conversation for the panel. Reject stale tabs, mismatches
and attempts by payloads, parents or sibling conversations to select another context.

For both sandbox and Browser, bind approvals to canonical hostname and port. Resolve once
and dial the checked numeric address. Check literals too. Before private matching, deny
metadata, link-local, loopback and all current device interface addresses including IPv6
and IPv4-mapped forms. Refresh interface addresses as they change. Fail closed on uncertainty.
Direct sandbox loopback remains open. Browser access to a local service requires a separate
live kernel grant for the exact conversation and port on `localhost`, `127.0.0.1` or `[::1]`.
No aliases. Expire each port independently. For loopback-only changes keep the scope,
credentials and context, close removed sockets before acknowledgement and publish new
ports only at commit.

Deliver all scopes in a single snapshot per service and enrollment. Renew with a new revision.
Duplicates never extend the lease. Enforce the 60-second maximum and individual port expiries
against wall and monotonic clocks. Deliver credentials only on a separate local control frame.
On narrowing, withdrawal, run or conversation end, enrollment change, disconnect or expiry,
close affected tunnels and detach contexts before acknowledging. Empty snapshots retire all
scopes. Preserve unaffected scopes and public traffic. Retry missing receipts. After 30 minutes
without tool or viewer activity retire even a remembered host's context. The next authorized
use starts fresh and may require login.

Reserve durable audit capacity before dialing. Record each successful private socket before
forwarding, including panel traffic. Retry the same event UUID for up to 24 hours. Validate the
authenticated enrollment, conversation, issued scope and exact host and port against 25 hours of
issued history. Acknowledge only committed events or exact duplicates. Aggregate unique events
per scope, host, port and server minute. Omit URL paths, credentials, content and inferred tool IDs.

## Provider declarations and rules

Validate the five static booleans with `assertDeviceProviderDeclarations`. An owner is
required for `outsideSandbox` and `hostServices`. A declaration describes what the provider
can enforce. Check authorization separately on every use. A device report describes state
for people and cannot authorize work.

| Provider | `owner` | `outsideSandbox` | `privateHosts` | `egressAllowlist` | `hostServices` |
| --- | --- | --- | --- | --- | --- |
| device-local | true | true | true | false | true |
| device-docker | false | false | true | true | false |
| device-e2b | false | false | false | true | false |

Follow the [device model §5.2](../../../docs/superpowers/specs/2026-12-06-device-model-simplification-design.md)
with the [owner decision amendments](../../../docs/superpowers/specs/2026-12-13-remove-signing-design.md).
Pass effective `OperationRules` on each work call. `SandboxLimits` contains CPU, memory, disk
and maximum command duration. Network restrictions travel in the rules.

- **Owner device.** The machine's owner consents locally when connecting. Read the whole
  machine except `DEVICE_DENIED_SECRET_PATHS`, program state and other connections' state
  and working directories. Write only in the selected project, device workspace and temp.
  Without a project use `~/.capybara/workspace/<deviceId>` and temp. The owner confirms the
  exact project path. Extra directories last one conversation. Recheck canonical paths and
  protected writes even inside approved roots. Public internet and localhost are open.
  Unix sockets stay closed in the sandbox.
- **Device without an owner.** The platform or org consents by enabling the provider.
  `writeRoots: "instance"` applies with or without a project. Keep provider secrets out of
  the instance. Allow its own loopback. Public internet is open or restricted to an allowlist.
  The org can narrow the platform default. Refuse a provider lacking `egressAllowlist` when
  the org requires it. Apply current rules before use, including after recovery.
- **Private hosts.** Ask on first access only with `privateHosts`. Approve a canonical host
  for the run by default. Remember it only on explicit request for this org, owner and
  device until revocation or unlink. Audit decisions and access. Use the proxy and check
  every resolved address before connecting to that exact IP. Block private destinations
  without a grant, and refuse forbidden classes even for listed hosts. Never offer a
  metadata exception to the user. Docker and local must block metadata.
- **E2B residual** ([plugins#521](https://github.com/capybara-hq/plugins/issues/521)) —
  metadata service reachable, returns 401 without a token; full isolation not claimed.
  Count only an unauthenticated 401 with an empty body as this named residual, separately
  from passes and skips. Fail on any data or other status. Never request credentials or
  log response data.

## Provider contract

Instance name: `cap-device-<deviceId>` for both the file system and the instance.

### File system versus instance

- The **file system** is the device's files (a volume, a template's persistent disk) and lives until the device is deleted. The **instance** is the process
  host attached to it: it is suspended when idle, destroyed after long disuse (`destroyAfterInactiveDays`), and recreated on the next use with the same files.
  `destroy` / `destroyByName` therefore never touch the file system; only `destroyFileSystem` / `destroyFileSystemByName` do.
- `create` with a file system that is gone throws **`FileSystemGoneError`** (duck-typed like `SandboxGoneError`; use `isFileSystemGoneError`) instead of making an empty one.
  A Docker provider must check that the volumes exist before mounting them, because Docker would otherwise create empty ones. The kernel reports it to the model and
  the device page rather than silently rebuilding: the files are lost.
- `image` is optional; without it the provider uses its own published image. The kernel passes one only when a device pins a custom image.

- Use the returned workspace, skills and temp roots for kernel files. Resolve permissions and symlinks as the sandbox
  user. Keep `/skills` read-only to commands. A privileged installation must never follow a
  user-controlled link outside that tree. Use `list` and `scan` for project discovery.
  Discovery gives no write permission.
- Resume an existing stopped instance for work. Keep status, tail and cancellation passive.
  Throw `SandboxGoneError` only for a known missing instance and return `"gone"` on resume.
  Keep transport failures distinct. Use `DeviceRequestNotSentError` only if dispatch provably
  failed before delivery. Rebuilding the instance never authorizes replay of uncertain work.
- Honor abort signals. Enforce the time budget inside the sandbox even when the calling
  replica dies. Stop the entire command tree on abort or timeout. Preserve collected output
  after an interrupted launch. Limit combined stdout and stderr to `maxOutputBytes`,
  truncating only on UTF-8 boundaries.

### Command identity, retries and stop delivery

Use one lowercase UUIDv7 tag per foreground or background command. Reject new tags more than
`CLOCK_SKEW_MS` (120000 ms) ahead of provider time. Persist intent before dispatch. Fence it
to the authenticated org, device and instance. A repeated retained background start returns
the original `startedAt`. Read `backgroundStatus` for either kind and `backgroundTail` for
background output. Keep live records and retain history across suspend and restart.
Before evicting completed records advance a durable monotonic watermark through their issue
times. Check retained records first. An absent tag at or below the watermark is `too_old`.
Refuse its start. Only report `unknown` when the command provably never started.
Never rerun uncertain work or infer cancellation from `too_old`.

Send `kill({ tags })` with exact whole tags. Cap each array at 1000 and fit the negotiated
frame. Validate both result arrays against the issued batch and authenticated instance.
Never use reported tags to select arbitrary server rows.

- `killed` lists live commands actually stopped and is informational.
- `stopped` acknowledges that a command cannot continue or start later. Serialize cancellation
  with admission. Persist tombstones even for unseen tags until the watermark covers them.
  Repeat durable acknowledgements on retry after a lost reply. Keep cancellation owed for
  every missing acknowledgement. Leave unrelated commands alone.
- E2B must tombstone unseen tags transactionally even while paused. Never resume for a kill.
  Keep live tags owed until their processes are gone. Settle stops before admitting work or
  streams on resume. Only verified destruction of the entire VM and file system permits E2B
  to acknowledge every requested tag with an empty `killed` on every retry.
- E2B sandboxes carry keyed markers only: `capybara-sandbox-name` is
  `E2bMarkerSet.sandbox(allocationId)` and `capybara-deployment` is `deployment(deploymentId)`,
  both HMACs of `devices.e2b.markerSecret`. Take them from `E2bMarkers.markers()` (refuses without
  the secret or on a check-value mismatch); only the first create calls `ensureInitialized()`.
  Never store a marker in PG. One live database per E2B team: a clone needs its own secret.
- The inventory sweep (`E2bInventory`) deletes only on positive evidence: a dead allocation of the
  same route, seen twice 10 min apart in PG time, at most 20 per org per run; unknown markers are
  only counted. A head-key `DELETE` writes its attempt first and never replays an unclear outcome.
- An E2B create is intent first (`E2bCreateIntents.begin`, in its own transaction, org caps under
  `device-e2b-create:<orgId>`): `ensureInitialized` before the snapshot, the reservation, the
  pending intent and its `device-create-reconcile` job. Only a request never sent or an
  E2B-format 4xx (not 408/429) is a definite refusal; everything else stays pending for
  `E2bCreateReconcile`, which settles only under its live claim (`claim_generation`) past the PG
  fence, adopts only the exact request's echo (`request_digest`) and binds none of several.
- Every host-side E2B request goes through the kernel `E2bEndpoint` (`ExtensionHost.e2bEndpoint()`).
  It holds the route's `endpoint_digest` pin and the wire check (API origin or
  `49983-<sandbox>.<domain>`, key and tokens each on their own host). It follows no redirects, and
  a private origin needs `device-e2b`'s standing `e2b` alias decision (`e2bPrivateDecision`: fresh
  epoch, every local lease, else the installed revision's grant).
  Never build another E2B client. `device-e2b` registers only `{ transport: "e2b", declarations }`,
  bound to that name both ways. The kernel resolves the E2B row in `revision.ts` after admission.

### Owner decisions and delegation

At login explain server control. Ask separately about commands outside the sandbox and host
services. Both default off per enrollment. Only local action can raise a limit. Enforce both
at dispatch and deny on unknown state. A remote reduction blocks new work on commit.
Deliver it durably by enrollment and revision through `lowerCeiling`. Persist it, stop affected
work and acknowledge, including on retry. Reconcile before work on reconnect.

Require the acting owner's live human session and org membership to confirm the exact
action, revision, target and scope. Consume once approvals within their reply and audit
the decision transactionally. Review the exact command and cwd before approving an
outside call. Start in request-approval mode. Choosing auto with a scope grants access
with [no time limit](../../../docs/superpowers/specs/2026-12-15-device-grants-without-duration-design.md).
Leaving auto revokes the grant. Automation needs its own current task grant. Web sign-out and timeout
preserve grants and conversation directories. Machine logout stops work before clearing credentials.

Serialize admission and changes on the locked grant row. Persist actual dependencies,
including remembered capabilities and uncertain starts. Recheck before send. Rebind only
to a fully covering consecutive revision of the same grant. Mode off, target loss, lower
limits or lost coverage owe a targeted stop in that transaction. Deliver through the outbox.
Stop survives deletion and wins over late starts. Stop trees by immutable ID and placement,
including queued work. Leave the daemon running. Track pending stops until proven.
On disconnect keep running work and block new launches. Reconcile withdrawals and reductions
on reconnect before dispatch. Keep independent command timeouts and service network leases.
Use the kernel's `authoritySource` only for logging and stop targeting.

## Dial-in devices (`packages/kernel/src/dial-in`)

Use `capybara-device/10` only for device-local. Require authenticated dial-in and instance
fencing. Reject obsolete majors and fields. Keep consent reports, settings including
`keepAwake`, and flat `service.*` operations. The machine credential grants no user API
access. The server checks consent and authorizes each request before dispatch.

A provider whose machines connect to the deployment (device provider spec §5) declares
`permissions.dialIn: { protocol }` and implements `DeviceProvider.dialIn` (`onHello`, optional
`onFrame` / `onClose`, each called in the credential's organization scope. The connection
info carries `{ orgId, machineId, connectionId }`, so the first hello can write an owned row and
a `replaced` close still names the old machine);
providing the point is refused when one is declared without the other. The
kernel knows no device location: local devices are the `device-local` plugin's, and the kernel
treats a dial-in device like any other through its provider, declarations and report.

- **Sign-in.** `capybara-device login` (or any program speaking the provider's protocol) runs the
  device authorization flow against `/api/v1/device/*`: `authorize` names the program's protocol,
  the person confirms into a new or own device of a dial-in provider on in the org that speaks it,
  `token` hands over the machine credential (`cap_dev_…`, only its sha256 in `device_machines`, one
  active machine per device). `DialInMachines.authenticate` accepts a credential while its machine,
  device, org and membership stand; whether the device's provider takes it now is the connection's
  next check (`DialInHandlers.forDevice`: a provider switched off in the org or on the deployment
  is upgraded and closed at once with 4004, see below; not loaded or not a dial-in provider is 403
  `device.provider_unavailable`; then 426 `device.program_outdated` for another protocol).
- **Connection.** The gateway role holds the WebSocket at `/device/connect`, claims the device's
  lease after the hello envelope (program facts and frame capacity; the body is the provider's),
  records the program facts (`recordConnect`), asks the provider's `onHello`, then sends `ready`
  (connection id and effective `maxFrameBytes`). Events go to `onFrame`, the close reason to
  `onClose`. Close codes (`DEVICE_CLOSE`): 1001 shutdown, 1009 frame too big, 1011 internal, 4001
  lease lost (reconnect), 4002 replaced and 4003 revoked or deleted (the program exits), 4004
  provider switched off (`DEVICE_CLOSE_PROVIDER_OFF`), 4400 protocol, 4409 claim timeout.
- **Provider switched off.** Every switch-off path owes, in its own transaction, the stops of
  the host services on the devices the switched-off extension serves as their provider, and,
  when it serves a live device there, the `device-provider-off` job
  (`oweHostServicesStopOfProvider`): from `oweHostServicesStop` (an org switch-off or
  `disableIn` on uninstall, rollback and a scope sync's removal, a deployment disable or an
  install left disabled); from `ScopeWriter` where the extension intent goes from on to off in an
  org with its devices (`providerOrgsOf` before the write, `oweProvidersWentOff` after: the org's
  catalog switch `setOrgSwitch`, a catalog disable `setDisabled`, an unshare); and from
  `ExtensionRevisionGrants` in the orgs where the intent is off after a grant stops being live
  or its named scope drops an org (another revision still serving keeps it on). A platform
  scope edit owes at its scope sync. The job's body publishes `device.provider-off`
  (`{ provider, orgId }`); every gateway replica reads the switch state once per org among its
  connections of that provider and closes those with 4004 (`DialInGateway.providerOff`). The
  destructive checks act on the switch state only (`DialInHandlers.switchedOff`: deployment
  `desired_state`, an uninstalled provider with no install record and no config declaration,
  extension intent with grant coverage); a provider on but unconfigured (config invalid or
  unreadable, `configured()` false or throwing) is `unconfigured`, closes nothing and owes
  nothing, and a read error throws and keeps the connection. A lost notice is bounded by the
  connection's own checks: an event, the periodic credential check (every minute) and a connect
  find the provider `off`, owe the device's not yet owed stops
  (`DialInMachines.oweProviderOffStops`, once per connection) and close with 4004. The contract
  for the program on 4004: it stops every host service and keeps reconnecting with backoff
  (does not exit), so it can confirm the owed stops later (`capybara-device` does this). While the provider is off each connect is closed 4004 again and the owed stops
  stay owed (the delivery finds the device unavailable, no retry loop); once it is on again, the
  connect's `recordConnect` owes their delivery.
- **Relay.** `ctx.dialIn.request(deviceId, body, { timeoutMs, signal })` queues an opaque body on
  `capk:device-req:<deviceId>`; the holder sends it and stores the response under
  `capk:device-res:<requestId>`. No holder: `DeviceOfflineError` at once; a request refused before
  it was sent: `DeviceRequestNotSentError`; a machine that reconnects as another program run
  (`programRunId`) ends a waiting request with `DeviceProgramRestartedError`. Every call checks the
  device is bound to the calling provider. Before a new managed dispatch on a dial-in device the
  sandbox service asks `DialInRelay.connection`, so an offline or revoked machine fails before
  anything is recorded as sent. `ctx.dialIn.capacity(deviceId)` gives a provider the current
  connection's negotiated `maxFrameBytes` (the value of `ready`, read from the holder's
  `capk:device-transport:*` record under its lease, never config) to size its frames by; null
  with no holder.
- **Streams.** `ctx.dialIn.openStream(deviceId, body, { signal })` (`DialInGateway.openStream`,
  `dial-in/streams.ts`) opens a byte stream to the machine straight over its socket: `stream-open`
  / `stream-opened`, then `stream-data` (one whole message in base64 per frame, or as a binary
  message (`encodeDialInStreamData`) when the hello's `transport.binaryStreamData` and the ready
  agree; a message that does not fit the connection's `maxFrameBytes` is refused, never split),
  `stream-credit` and `stream-close`. Each side starts with `DIAL_IN_STREAM_INITIAL_CREDIT` messages of credit and
  grants one more per message it consumed, so a stream never starves the connection's requests.
  Frames never touch Redis or PG, so only the gateway replica holding the socket opens a stream;
  any other replica throws `DialInStreamElsewhereError` (no holder: `DeviceOfflineError`). The
  holder writes `{ token, address }` (its lease token and internal origin, `gateway.internalUrl`,
  default `http://<hostname>:<http.port>`) under `capk:device-holder-addr:<deviceId>` at the
  claim and on ping, only while it holds the lease, and removes it on release unless a successor
  holds it; `DialInGateway.holderAddress` reads it under the current lease token in one Lua step
  (an expired lease or an unwritten takeover answers null, never a gone replica). An open the
  machine does not answer within 15 s (`STREAM_OPEN_TIMEOUT_MS`) fails and is closed; the signal is
  required. A consumer that breaks or throws out of `messages` closes the stream on both sides;
  `messages` has one consumer (a concurrent `next()` rejects). The stream table is the
  connection's own state: the socket's close ends every stream with `device-offline`; the
  extension's end closes its streams. Tests: `FakeDialInMachine.onStream`
  (honours credit; `autoCredit = false` withholds it) and the fixture's `POST /stream` seam.
- **Reports.** A provider stores what its machine says (in `ctx.kv` / `ctx.db`) and calls
  `ctx.devices.reportChanged(deviceId)`; the kernel reads `report()` again and moves the device's
  authority epoch when the revision changed. Online state is `DialInRelay.online` (a replica holds
  the connection).

## Isolated device providers

Catalog 17 marks dial-in for the supported protocol. Catalog 21 removes named Engine access.
Keep `device-provider@2` as the sole provided point without dependencies. Classification
alone confers no authority. Docker and E2B both classify as cloud. Only
`device-docker` (no named Engine declaration) and `device-e2b` (the exact
platform-only deployment schema and thin registration) use the respective kernel brokers.
Require exact official publisher proof or a Docker bootstrap pin. An operator manifest
recorded by `capybara bootstrap --manifest` is a Docker trust root during rolling upgrades.
Require the exact npm name `@capybara-hq/plugin-device-docker` and verified archive integrity.
Reject mixed transports for the reserved Docker and E2B names and refuse missing host rows.
Reject any saved manifest with `permissions.net.deviceEngine`, even alongside dial-in.
Third-party cloud providers require reviewed
server full access and never receive broker rows. Keep the E2B key on the
host and require a single-use ticket for work. No fixture flag grants transport access.

Isolated Docker requires a paired Engine with runsc. An explicit reviewed `host.no-isolation`
grant allows device-only Docker on hosts without isolation. E2B always requires isolation.
A failed supervisor never authorizes a switch to in-process execution.

- **The child relays, it never sees the work.** The host builds each frame from the kernel's
  own call (`prepareLocal(call.args)`). The child gets only the method and a one-use
  `{ step, localIds }` ticket, and its step must deep-equal the prepared one. The host settles
  only on an exact `{ method, receipt }` echo. File bytes, commands, environment and output never
  reach the child.
- **Authority is explicit.** Each call binds one lease point's scope (`deviceId`, `lease`, a
  kernel-minted `DeviceCallAuthority`). `WORKER_AUTHORITY` covers only `WORKER_METHODS` (stops,
  cleanup, limits). An account call carries `accountAuthority`, minted only at the human request
  entries. Each of the seven narrow owner entries (`NARROW_ENTRY_METHODS`) is minted by its named
  helper in one module (`device-call-authority-callers.test.ts`). An entry that starts a service
  may also create or resume the device's instance, within its current limits. A missing authority refuses
  every call.
- **Outcomes.** Once a frame may have reached the machine, a lost, withheld or tampered answer is
  `SandboxOperationOutcomeUnknownError`, never an ordinary failure. Only a definite "not sent"
  stays a definite failure.
- **Exec budget.** An exec may outlast one unary request (60 s,
  `ISOLATED_UNARY_DEADLINE_MS`). Its capture is the command's `timeoutMs` (already cut to
  `sandbox.limits.maxCommandSeconds`, default 7200, and the run's time left) plus the relay
  answer margin plus 30 s. It is never below 60 s or above the RPC's 24 h lease
  (`ISOLATED_EXEC_DEADLINE_MS`). The child cannot raise it: the relay admits a frame deadline up
  to the kernel's capture only.
- **Local service requests.** The host validates the requested timeout (1–600,000 ms) before
  applying a shorter invocation budget. The capture has a 60 s floor and adds the relay answer
  margin and 30 s for admission, at most 90 s extra. A longer capture selects the existing
  `serviceRequest.leased` method privately. The relay binds its op and timeout before enqueue,
  and the transport refuses if the remaining time cannot fit the work and the answer. A long
  machine budget avoids a pre-send refusal but does not extend the caller or the child's 60 s
  unary broker callback. Responses taking longer than 60 s remain unsupported. Host launches use up to
  90 s via `ensureService.leased`, bound to the named host service. This leaves admission time
  alongside 30 s readiness and the answer margin. Probes, upload chunks and sandbox service
  starts stay unary. All use ordinary queue slots.
- **Cancellation and owed stops.** An exec's cancel takes the reserved `device-provider.cancel`
  lane and never awaits the child. The exec intent owes the tagged kill. The revoke job binds
  the point as the worker to a shared lease held for that one call, which ignores the command
  cap, and sends `kill` through it (`SandboxOperationReconcileJob.asWorker`). Owed tree stops and
  gone devices take the kernel's own direct paths, never the point (`DeviceProviders.isolatedLocal`).
- **Lane capacity.** Each connection admits 32 outstanding ordinary items, and stops and other
  narrowings (`kill`, `stopTree`, `service.stop`, `service.stopHost`, `lowerCeiling`, `destroy`)
  up to 40, so abandoned execs never block the kill that ends them. A suspended
  instance still takes `resume`, `suspend`, `destroy` and the stops, because a resume first settles
  what an earlier one left owed (`SUSPENDED_WORK`). An abandoned exec frees its slot when the device confirms its end: its own
  late answer (which answers nobody) or an authenticated kill that both requested and reported
  its tag stopped (`releaseStoppedExecs`, under the same connection owner check as the
  answer). Without a confirmation the slot stays charged until
  its original deadline (fail closed). Pending sets are per connection.
- **Status reads disclose, so they never run as the worker.** The reconcile job reads an
  uncertain exec's status through the narrow owner entry `operationReconcile`
  (`["backgroundStatus"]`), minted only from the operation row. It acts as the row's own account,
  for the row's own tag only, while the row is still `dispatching` or `started-or-unknown`, and
  binds the same one-call shared lease. `backgroundStatus` stays out of `WORKER_METHODS`.
- **Tests.** `test/dial-in/isolated-gateway.dual.test.ts` (container: real child, authenticated
  socket, two replicas), `test/extensions/isolated-device-*.test.ts` and
  `test/sandbox/isolated-device-calls.test.ts`.

## Device services and stream holds

- **Services.** Optional `ensureService` / `stopService` / `serviceRequest` (all three, else
  `DeviceServices` refuses `capability_missing`), `openStream` for viewers and `serviceStatus`:
  one named long-lived Node process per device in its own state directory, under the device's
  sandbox and network, killed with the instance on suspend and destroy. **Names are ids.** A
  provider only ever sees a service id, `<extension>.<name>` (`DEVICE_SERVICE_ID_RE`,
  `deviceServiceId`, core#817): `DeviceAccessService` namespaces the extension's declared name
  before every `DeviceServices` call and the viewer opens `deviceServiceId(ticket.extension,
  ticket.service)`; `DeviceServices` refuses a bare name. So two extensions declaring the same
  name never start, stop or reach each other's process. Providers key everything of a service
  (state and code directories, socket, process records) by the id; the extension sees only its
  own name (`ctx.deviceAccess` maps the status back). The kernel reaches them
  only through `DeviceServices` (`sandbox/device-services.ts`: `ensure`, `request`, `status`,
  `refresh`, `stop`). Only `ensure` and `request` may resume a suspended instance.
  Use `ifRunning` to apply current service rules without launching a stopped service.
  Bound the combined service files by `DEVICE_SERVICE_FILES_MAX_BYTES` (64 MiB) and each
  message by `DEVICE_SERVICE_MAX_MESSAGE` (8 MiB). Account for transport rate budgets and
  the dial-in frame limit (16 MiB by default). Preflight the complete request envelope.
  Use `planDeviceServiceUpload` on a cold start. Keep the connection pinned, recheck
  admission before every request and check each receipt with `assertDeviceServiceUploadAck`.
  Only the final `service.ensure` can launch the service. Never retry a partial transfer.
  A running status includes the digest of the files used at launch. Test the digest algorithm against
  `DEVICE_SERVICE_FILES_DIGEST_VECTOR`. Verify new files before replacing the old service.
  For a sandboxed device-local launch, derive the device directory from the workspace home
  and bound device id. Match both `svc/<extension>.<name>` and `svc-files/<extension>.<name>`
  exactly. Under the service lock, after waiting for the install lease, check every component
  from `svc-files` through the entry with lstat before launch. Check the stored digest marker
  for digest-only requests. Network restarts and revivals must preserve the original digest
  source. A missing or changed transfer marker refuses the restart. For an originally unmarked
  transfer, recompute the SDK digest over the complete tree of regular files without following
  links and compare it with the digest at launch.
  Keep the code tree read-only to services and commands. The kernel cannot resolve remote links.
  Honor the busy roll check and never roll back to a draining revision.
- **Device access placement.** From catalog 22, services, loopback and site access can run
  through the isolated tool broker. Keep the permission checks on every call. A host service
  requires its own device full-access acknowledgement even when the server is isolated.
  Check the live grant on activation and when signing a launch. A structural boot check
  cannot authorize either. Revoking the device realm owes stops in the same transaction.
- **Host services.** Check live owner authority, personal device, platform plugin placement,
  extension grant and service declaration. Check the enrollment's local host services limit,
  the server switch and owner consent for the named service and exact files digest.
  Changed files require fresh consent. Authorize each service call separately.
  Persist placement before launch. On consent withdrawal,
  placement loss or disable, owe a service stop in that transaction. Clear only on confirmed
  stop for the matching placement. Keep code separate from writable state.
- **Host process containment.** Review every child launcher. Keep descendants in the
  service's containment and prohibit deliberate escape through detached sessions,
  double-forking or reparenting. Fence queued launches durably and return the exact
  service, placement and tree receipt only after verified exit. On Linux prefer a systemd
  user scope, then an owned cgroup v2 subtree. Verify an empty group. Without either,
  use the macOS fallback of process groups, sessions and recorded PID/start identities.
  Verify every recorded member and receipt. Missing evidence keeps the stop owed.
  An intentionally detached user process may survive the fallback. A reboot gives stronger
  evidence. The mode in the device details is informational. On macOS this gap also covers
  `outsideSandbox` commands: a descendant that calls `setsid` and loses its parent link between
  two scans cannot be proven gone (no cgroups, kqueue `NOTE_TRACK` is unsupported, other
  processes' environments are hidden). Only an observed escapee stays tracked by PID (#2078).
  Z/E rows of a listing keep exit pending when they may belong to the tree (`exitPending`).
- **Device service events** (local agents spec, Part 1; `device-access/service-events.ts`, 0223).
  A host service writes events to `CAPYBARA_SERVICE_EVENT_SOCKET`; `capybara-device` numbers
  them (from 1 per service, its own count, never the frame's), keeps each on disk and sends
  `service.event` until the provider acks it (`service.event.ack`), resending on every
  connection. The provider calls `ctx.devices.serviceEvent({ deviceId, service, seq, body })`
  and acks only once it resolved. `ServiceEvents.record` refuses a seq below 1 or a body above
  `DEVICE_SERVICE_EVENT_MAX_BODY`, answers `not-served` for a device of another provider, stores
  the event with a `device-service-events` job (one id per event) in one transaction when the
  service is placed there or has a delivery cursor (a stopped service's late events), and
  answers `dropped` otherwise. Delivery (worker role, queue `cap-device-service-events`) tries
  the service's lock without waiting, hands events on in seq order after the cursor
  (`device_service_event_cursors`, moved with `GREATEST`), waits out a missing seq for
  `SERVICE_EVENTS_STALL_MS` and then skips it with a warning; a new event at or below the cursor
  is logged and marked delivered without a call. `ServiceEventSweepJob` (every 5 minutes) owes
  stalled deliveries again and deletes delivered rows after 7 days. Tests:
  `device-access/service-events.test.ts`.
- **Stream holds.** `SandboxService.holdForStream(deviceId, orgId, signal)` returns
  `{ h, p, signal, release }` for an open viewer: a token in the sorted set
  `capk:sandbox-streams:<device>` (scored by expiry, renewed while held) that exempts the device
  from idle suspension only; it takes no `maxConcurrentCommands` slot and yields to every
  exclusive step (limits change, rebuild, destroy, reset, forced suspension): its `signal` aborts
  and the viewer closes. The idle sweep takes its lease with `tryExclusive(…, { unlessStreams })`,
  refused while a hold is live (counted once the lock is held, when no new hold can be taken).
  Always `release()`.

## Lifecycle: `SandboxService` (`packages/kernel/src/sandbox/sandbox.service.ts`)

The kernel schedules lifecycle work. Providers implement the primitives and persist
their admission and cancellation state.

- **State** lives in the device's row (instance status `creating` / `running` / `suspended` / `destroyed`, instance handle, file system handle, owning provider), keyed by
  **device id**, never by conversation. The file system is created with the device; the instance is created lazily on the first sandbox tool call of any session.
- **Leases** (phase C, `packages/kernel/src/sandbox/leases.ts`, spec `docs/superpowers/specs/2026-10-26-subagents-design.md` §10): using a sandbox recorded
  `running` takes a **shared** lease (up to `sandbox.maxConcurrentCommands`, default 6, hot, shared by all sessions of the device):
  every sandbox tool, attachment sync, `Skill` copies. Every lifecycle change (create instance, first use, rebuild after `gone`, `resume`,
  `suspend`, `destroy`, the exact revocation after a resume) takes the **exclusive** lease, alone. Keys: `capk:sandbox:<env>` (the lock key: an exclusive token or the literal `shared`), `capk:sandbox-users:<env>` (zset of shared tokens by expiry), `capk:sandbox-intent:<env>`
  (an exclusive waiter's intent: new shared leases wait, writer preference), `capk:sandbox-holders:<env>` (holder records), `capk:sandbox-path:<env>:<sha256>`.
  Every key carries a TTL, never shortened by a holder for a TTL another holder set: the lease keys (`capk:sandbox:<env>`, `capk:sandbox-users:<env>`)
  60 s (`SANDBOX_LOCK_TTL_MS`; the lease is a `LockService` shared lease, `tryShared` / `tryExclusive` in `infra/lock`, renewed every TTL/3 and lost at
  the deadline of decision R19 of the Nest kernel spec: send time of the last successful renewal + 2/3 TTL, which aborts that holder's signal); the holder records
  `sandbox.limits.maxCommandSeconds` + 10 min; the intent max(4 × poll, 2 s); a path lease 30 s (renewed); the seen key
  below `destroyAfterInactiveDays` + 1 day. A caller loops: sandbox `running` → one try at a shared lease; otherwise one try at the exclusive lease with
  intent (same token, so it can switch to shared under its own intent once someone else made the sandbox run); the exclusive holder makes it run and
  **downgrades** to a shared lease to run its own command (always release the view `downgrade` returned; any view's `release` releases the lease's current kind).
  Waiting is capped at `sandbox.lockWaitSeconds` (default 75, **must be greater than the lease TTL**, Ruling M15), then `sandbox.busy`. Two replicas using it
  for the first time at once build only one; several holders hitting `gone` together rebuild once (the others find the new instance and see "recreated").
  A holder that was not there for the rebuild (the parent, or a sibling sub-agent, on its next call) also sees "recreated": the kernel keeps the
  instance each agent conversation last used (`capk:sandbox-seen:<env>:<holder conv>`, its `created_at`, TTL `destroyAfterInactiveDays` + 1 day)
  and reports a change once.
  Identify instances by their incarnation even when a provider reuses a resource name.
  On takeover persist exact outstanding cancellations before forgetting a lost holder.
- **Kernel file writes per path**: `Write`, `Edit`, attachment sync (its marker) and `Skill` copies (the skill's marker) take a per-path
  lease (30 s, renewed, waited for up to 30 s, then the tool error "Another sub-agent is writing this file; wait a moment and retry."). What shell commands write is not
  serialized; the `Bash` description says other sub-agents may run commands at the same time.
- **Fencing generation**: each lease acquisition (shared ones too) first increments `generation`, and later state writes (exclusive holders only; shared holders only move `last_used_at` forward with `GREATEST`) compare against it, so an old exclusive holder's writes necessarily fail (`SandboxLockLostError`).
- **Provider fencing.** Commit the generation before the provider call. Pass the fence to
  create and destruction methods. Reject stale tokens with `StaleFenceError`. Never let a
  stale holder tear down a replacement. Keep provider calls outside transactions.
- **Access**: the kernel checks the conversation owner's access to the device when it acquires the instance for a tool call; a loss fails the tool with `device.forbidden` / `device.not_found`.
- **Suspension**: a `@LockedCron` (`sandbox-suspend-idle`, once per minute across replicas) calls `suspend` on instances idle (no command from any session of the device) longer than `suspendAfterIdleMinutes` (default 10), or running continuously longer than `maxRunningMinutes`
  (default 120, Ruling M1). Those with any holder are skipped until the next time (one try at the exclusive lease, no intent); one past `maxRunningMinutes`
  gets the intent for about a second so new commands wait briefly and the suspension can get in when the running ones end. `last_used_at` is set when each
  holder leaves, so the idle clock starts when the last concurrent holder finishes.
- **Destruction**: a `@LockedCron` (`sandbox-destroy-inactive`, hourly); instances inactive longer than `destroyAfterInactiveDays` (default 7) get `destroy` (instance only; the files stay); a deleted device or org gets `destroy` and `destroyFileSystem`;
  a deleted device (also a departing member's) is destroyed immediately, instance and file system, through the one-off maintenance job
  `sandbox-destroy-for` (producer `SandboxJobs.destroy(deviceIds)`, data `{ deviceIds }`, consumer `SandboxService.destroyDevice`).
- **File reset**: `POST …/devices/:id/files/reset` records the audit row and, after the commit, enqueues the one-off maintenance job `sandbox-reset-files`
  (producer `SandboxJobs.resetFiles(deviceId)`, job id `sandbox-reset-files-<deviceId>`: a second request while one waits or runs joins it; removed when
  it ends, so a later request is a new job; consumer `SandboxService.resetFileSystem`, which waits for the exclusive lease) and answers 202.
- **Skill directories accumulate**: `Skill` copies each skill version to its own `/skills/<name>@<digest12>/` in the device's file system, which every
  conversation of the device shares, and nothing deletes an old one (there is no delete primitive in `device-provider@2`, and another conversation may still use that
  version). They are small and stay until the files are reset or the device is deleted.
- **Transparent recovery**: a suspended instance is `resume`d on next use; on `gone` or after the instance was destroyed, a new instance is created on the kept file system
  (`restarted: true`, processes are gone, files stay) and the tool result carries an English notice. After a file reset each conversation's next use is told the files were
  reset instead (`filesReset: true`, `SANDBOX_FILES_RESET_NOTICE`): the seen key records `<created_at>:<fs_resets>`, a count of resets the kernel keeps itself, because a
  provider may give the new file system the old id (device-docker's volumes are named after the device; the fake does it with `setFakeFileSystemIdsByName`). A file system gone at the provider is never replaced: `fs_status = 'lost'` and `device.files_lost` until reset.
- **Provider per device**: a device is bound to its provider (`devices.provider`) for life
  (`DeviceProviders.forDevice`, never another provider in its place). A use needs that provider loaded **and** on in the
  device's org (`DeviceProviderSelection.isOnInOrg`, read at every use; an in-process provider a test registers is on wherever it is registered);
  otherwise, and for an instance row naming another provider, the use fails `device.unavailable` (503) and nothing
  changes: files and instance stay, nothing is demoted, recreated or taken over. Lifecycle work (destroy, reset, the
  sweeps, revocation delivery) needs the provider loaded only; deleting a device whose provider is not loaded fails and
  the row stays for a retry, unless the provider is no longer installed on the deployment (no `extension_installs` row,
  or its catalog item removed; never an in-process `@…` one): then `destroyDevice` abandons the instance (#675), one
  statement that sets `device_instances.abandoned_at` (0180; the row keeps `handle` / `fs_handle` / `prev_handle`) and
  writes the platform audit event `device.instance_abandoned` with those names, once; the job succeeds and nothing
  retries the row. A plugin of that name installed again destroys it in the gone-sweep. The sweeps (`suspendIdle` and `destroyInactive`) run per loaded provider over its own rows; rows of a provider that is
  not loaded are never touched.
- **Which provider a new device gets**: device creation (`POST /devices`) takes a provider name, one that is on in the org
  (`GET /devices` lists them); absent, the org's default (`DeviceProviderSelection.defaultFor`): the org setting
  `deviceDefaultProvider`, else the platform setting `devices.defaultProvider` (deployment config or the admin console). Without a usable default (none set, or
  the named provider is not on in the org) `defaultFor` returns none, and the caller must name a provider (`device.provider_required`, 400). `DeviceProviders` is a pure registry (`register`, `forDevice`,
  `loaded`); which providers serve an org is `DeviceProviderSelection` (`onInOrg`, `isOnInOrg`, `defaultFor`).
- **Live devices only**: the instance row is created only for a live device (`deleted_at IS NULL`) of the caller's org, with the device's own `org_id`, and
  the use path re-checks it under the exclusive lease before creating anything: a use that waited behind `destroyDevice` gets `device.not_found` instead of bringing
  the provider resources back. A row of another org is also reported as `device.not_found`.
- **Per-command** limit `sandbox.limits.maxCommandSeconds` (default 7200); `Bash` defaults to 120 seconds. When a run duration limit is set
  (`runtime.maxRunSeconds` > 0; the default 0 is no limit, and then there is no `runDeadline` and no tightening), a command timeout is also
  tightened to the time remaining in the owning run minus 30 seconds (Ruling M20; the built-in tool context's `runDeadline`), and the result
  tells the model it was due to the run time limit. Long commands then need `maxRunSeconds ≥ maxCommandSeconds`, otherwise startup logs a warn.
- **Background task jobs** (`packages/kernel/src/background`, rows in `capybara.background_tasks`): the worker's `@LockedInterval`
  `background-task-poll` (every `sandbox.background.pollSeconds`) checks running tasks through `SandboxService.ifRunning` and finishes each
  with one conditional update plus its event; the daily `@LockedCron` `background-task-prune` deletes finished rows after
  `tools.outputRetentionDays`. A stop claims its task in PG first (`stopping_at`, abandoned after 5 min, `STOP_CLAIM_TTL_MS`) so the poll
  skips it. A wake inside the 60 s window (`WAKE_WINDOW_MS`) is the delayed job `bg-wake-<conversationId>-<windowEnd>[-r<n>]` on
  `cap-kernel-maintenance` (`-r<n>`: re-scheduled when it fires early).
  A machine's revocation (`revokeEnrollment`: logout, sign-out, deletion, re-enrollment replacement, account sign-out) owes `background-machine-revoked` in its
  transaction when a task's start operation is bound to that machine (`instance_machine_id`); the job finishes those
  tasks `lost` / `stop_unconfirmed` (the exact cancellation stays owed). An offline machine's tasks keep running.

## Security

Keep the Docker socket proxy on an internal network accessible only to the kernel.
Never attach sandbox containers to that network or publish the proxy on a host address.
The proxy's request filter is only a backstop.

- **The socket moves to the guard** (spec `2026-12-19-docker-production-transport-design.md` §2.2, §2.3):
  `device-engine-guard` is the only Compose service that mounts `/var/run/docker.sock`, on no
  network, non-root in the socket's group; `sandbox-proxy` reaches no Engine, only the guard's
  Unix socket (`/run/capybara-device-engine-guard/guard.sock`, 0660, group 10005 which HAProxy's
  uid 99 joins). The guard answers the measured attest (caller secret HMAC, `/info`, the pinned
  images, the peer probe in paired mode), forwards only on an attested connection, admits only
  `cap-` names and kernel-profile networks, and refuses a gid-0 Docker socket (Docker Desktop's
  `root:root`). Its key K lives on the `device-engine-key` volume, which is excluded from backups:
  a restore then fails every Docker device closed until a human re-enrolls. `pnpm
  check:compose-sandbox` holds the Compose models to this, and a guard running with
  `DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS` is refused by the kernel outside its test seam.

- **The device program's control socket is local and owner-only** (`<machineDir>/run/<hash>.sock`, mode 0600, made only in 0700 directories owned by the user; see `packages/device/README.md`): it never listens on a network address and carries no credential, so it is not a remote surface of the kernel.
- **The proxy config has a copy in capybara-hq/plugins**: the `device-docker` tests start a real HAProxy from `plugins/device-docker/test/sandbox-proxy/haproxy.cfg` in that repository.
  `pnpm check:bootstrap --network` (rule `bootstrap-haproxy`) requires that copy, at the bootstrap manifest's `marketplace.commit`, to equal core's `docker/sandbox-proxy/haproxy.cfg` byte for byte.
  A change to the proxy rules therefore lands in both repositories: in capybara-hq/plugins with a violating case against the real proxy (proving it is rejected), then here with the
  `marketplace.commit` bump.
- **Sandbox images**: the compose `sandbox` profile builds `capybara-sandbox` and `capybara-sandbox-egress` from git contexts
  `https://github.com/capybara-hq/plugins.git#<marketplace.commit>:plugins/device-docker/image` (and `…:plugins/device-docker/egress-proxy`), pinned to the same commit
  (rule `bootstrap-compose-ref` of `pnpm check:bootstrap`). The images themselves (container hardening, the egress proxy that blocks DNS rebinding by checking every resolved IP)
  are the plugin's; see its skill.
- **Restricted write policy** (`packages/plugin-sdk/src/sandbox-write-denies.ts`, one source for the
  Linux broker, `native-files.py` with `denyWrites`, the device agent and the macOS runtime's ordered
  regex rules through the pnpm patch of `@anthropic-ai/sandbox-runtime`): mandatory denies (shell,
  git-global, `.envrc`, `.npmrc`, editor, agent and hook-manager files), the gitdir allowlist, no
  forged repository inside it, no bare-repository `HEAD`, nothing moved out of `.git`. Known
  limitations: a restricted command cannot `git init` or create submodules, worktrees or bare
  repositories; it **can forge a rebase or cherry-pick in progress** (`rebase-merge/`,
  `rebase-apply/`, `sequencer/` are writable for git's own use), and the owner's `git rebase
  --continue` (or `cherry-pick --continue`) then runs the `exec` lines of the todo list it wrote;
  `package.json` scripts and similar convention-run files are not covered; `git worktree prune`
  and the config-section removal of `git branch -D` fail under restricted; on macOS a multi-commit
  cherry-pick or revert reports it cannot remove `.git/sequencer` (the worker removes it when empty). On macOS a directory
  renamed into git's subtrees keeps contents Seatbelt never saw; owners are advised to set
  `git config --global safe.bareRepository explicit` (documented, never changed automatically).

## Tests

Use the kernel fake for lifecycle and dual-replica tests. It provides no isolation.
Run `runDeviceProviderConformance` from `@capybara-hq/testing` on each implementation and
`runDeviceServiceConformance` for services. Always exercise durable cancellation, retry after
lost replies and unseen tags. Never skip these cases for a provider. Cover paused E2B
cancellation and settlement before work and streams. Run live E2B only in an approved
environment with `CAPYBARA_TEST_E2B_API_KEY`. Otherwise record it as not run.
