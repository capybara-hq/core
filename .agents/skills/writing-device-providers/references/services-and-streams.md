# writing-device-providers: Device services and stream holds

Part of [SKILL.md](../SKILL.md).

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
