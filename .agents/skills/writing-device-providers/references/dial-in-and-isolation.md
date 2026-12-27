# writing-device-providers: Dial-in devices and isolated providers

Part of [SKILL.md](../SKILL.md).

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
