# Authoring: extension point device-provider

<!-- generated:extension-point -->
- Name: `device-provider` (a ref is `device-provider@<major>`)
- Provides devices (an instance plus kept files) agents run commands in: containers, microVMs, connected machines.
- Providers: several
- Enabled per org: yes
- The kernel resolves and invokes implementations.
<!-- /generated -->

Contract: DeviceProvider (`device-provider.ts`)

The kernel accepts only `device-provider@2`. Several providers may load together. Each device
keeps the provider that made it and a file system that outlives its instances.

- Declare `owner`, `outsideSandbox`, `privateHosts`, `egressAllowlist` and `hostServices` in
  `declarations`. Both `outsideSandbox` and `hostServices` require `owner`.
- Implement `createFileSystem`, `destroyFileSystem`, `destroyFileSystemByName`, `create`, `resume`,
  `suspend`, `destroy` and `destroyByName`. Throw `FileSystemGoneError` if `create` finds the files
  missing. Destroying an instance keeps its files.
- Enforce `OperationRules` on `exec`, `startBackground`, `readFile`, `writeFile` and `stat`.
  A write outside `rules.writeRoots` throws `SandboxScopeDeniedError`. Commands run concurrently.
  An abort must kill the command and its process tree. Address `backgroundStatus`,
  `backgroundTail` and `kill` by tag. Require UUIDv7 tags for new commands. Keep a durable
  watermark through the greatest issue time of evicted commands. If an absent tag was issued
  at or before that watermark, report `too_old` and never start it again. That result alone
  cannot prove a command has stopped.
- Return `{ killed, stopped }` from `kill`. Use `killed` for live commands actually stopped.
  Acknowledge a tag in `stopped` only when the command has ended or never ran and cannot
  start later. Serialize cancellation with admission. Persist cancellation of unseen tags
  until the watermark covers them and acknowledge the same stops on retry. Each array may
  contain up to 1,000 tags and the entire reply must fit the negotiated frame size.
  Check both lists against the requested tags for the authenticated org, device and instance.
- Apply the latest public network rules across the instance. Apply them on `create`, `resume` and
  `ensureService` before processes connect. Keep metadata closed and loopback open inside the
  instance. Report refused and reached private hosts in `ExecResult.network`.
- Protocol 10 can require settlement after the authenticated hello and before provider
  admission or `ready`. A machine receiving `settle` blocks new work and verifies all
  pre-upgrade processes, tagged groups and host services have stopped. Echo the exact
  `fence` and `challenge` in `settled` with `ok: true` only after verification. Otherwise
  return `ok: false`. A missing or mismatched receipt keeps admission blocked. Retries
  use a fresh challenge and must be idempotent. The gateway checks the authenticated
  enrollment and session. A receipt grants no permission and selects no work.
- Owner providers implement `lowerCeiling`. Persist reductions for the matching enrollment
  and revision, stop the affected work and return the complete `MachineConsent`. Only local
  action can enable either switch. A host start also requires server consent for the exact
  service and files. Reject `outsideSandbox` on files and on the `create`, `resume` and
  `ensureService` network baselines.
- On `exec` and `backgroundStart`, owner providers receive the kernel's
  `authoritySource` (`auto` or `once`). Forward it unchanged for logs and stop targeting
  only. Never use it to grant permission. Non-owner commands omit this field.
- Protocol 10 grants have no deadline or refresh operation. On disconnect, let running
  work continue and block new starts, including queued launches. Reconcile outstanding
  stops and reductions before dispatch resumes. Keep command timeouts and RPC budgets.
  Only `service.network` uses the transport bound for its independent 60-second lease.
- Host service providers relay `ServiceAdmission` in the first request message, separate
  from plugin bytes. The device adds its current connection UUID as `dispatchGeneration`
  in the local service envelope only. Compare it with `SERVICE_DISPATCH_GENERATION_FILE`
  in the service state directory at receipt and immediately before each launch or queued
  turn. Reject missing or mismatched markers and invalidate dispatch on lifeline close.
  This cooperative check cannot replace admission checks or isolate a malicious daemon.
  A disconnect invalidates the marker for new work while
  running work continues. Use `encodeServiceControlEnvelope` for tree controls. Implement `stopTree`
  to fence an exact tree even before launch. After cancelling its queue and confirming all
  descendants have exited, echo that tree and repeat the acknowledgement on retry. Leave
  the daemon running.
- Require the kernel's `opts.placement` on host starts. Relay `{ placementId, generation }`
  in the top-level `placement` field of `service.ensure`, separate from `spec` and `rules`.
  Omit it for sandbox services and all `ifRunning: true` probes. Validate it with
  `parseServicePlacement(placement, { host, ifRunning })` using the flat wire fields.
  Recheck the current enrollment, account, approved files and service binding on start.
- Persist the generation per org, device and service across restarts. Reject lower
  generations and changed IDs at the same generation. Retrying the same pair is idempotent.
  Only activate a fresh ID at a higher generation after retiring the previous placement.
  Fence old sockets and admissions before draining. If offline, defer activation until
  retirement is confirmed. Never roll back or rotate on a plugin request.
- The supervisor supplies `DEVICE_SERVICE_PLACEMENT_ENV` at host daemon startup. Preserve
  the active placement and state across ordinary restarts. Reject tree work on absent or
  mismatched placement. Never select a placement from a plugin request or the first admission.
- Reserve each tree ID before launch. Count live, pending and stopped IDs, including unseen
  stop reservations, against `LOCAL_AGENT_PLACEMENT_TREE_LIMIT` (4,096). At capacity
  durably seal the placement to new launches. The kernel schedules replacement automatically. Continue existing
  controls and cleanup without killing siblings. A sealed placement may acknowledge an
  unknown stop without another row only with proof the tree is absent.
- Never evict tombstones by age, count, expiry, idle, restart or conversation deletion.
  Keep one current bucket per service. Compact the prior bucket atomically only after
  irreversible durable retirement, verified termination of all old work and queues, and
  replacement with a new placement. The fence must reject every old launch across restarts
  and let the machine acknowledge repeated stops. Retain owed receipts and never replay
  retired admissions or superseded revisions.
- Implement `report(device, signal)` for display. An optional project picker uses `list` and
  `scan`. Throw `ProjectPathRefusedError` when the directory cannot be served.

See `extensions` for the rules every extension follows.
