# @capybara-hq/device

## 0.1.0-rc.88

### Patch Changes

- a9eef83: Fence outstanding host tasks together on exit, give slow stops bounded time, and recover exact stop receipts after lost replies and restarts.

## 0.1.0-rc.87

### Patch Changes

- 392a348: Stop up to four independent host trees at once during withdrawal so a slow tree does not block the other stop receipts.
  
  Prevent queued service revivals and new streams during shutdown. Keep the connection open for final host event acknowledgements during local shutdown and retry kept events before logout.
  
  Allow managed recovery on shutdown timeout and wait for launchd shutdown during service stop and restart.
  
  Report pending events even when another service lacks stop proof, identify missing receipts, explain cancellation limits and reconcile exact receipts on retry.
- 4a00ea2: Stopping a host service on a busy Linux machine no longer leaves its exit unconfirmed because unrelated processes ended during the process scan.

## 0.1.0-rc.86

### Patch Changes

- 4bc6a0e: Rebind a supervised session read channel to a fresh connection only after the daemon confirms the new identity.
- b44de79: Reserve an independent, opt-in socket for reading an existing local session after supervised host registration.
- 7bc42f5: Prepare a bounded private exchange for command and goal reads on an existing local session. This does not enable the transport or start a service.
- 8b2a751: Negotiate read-only access to an existing local session on a pinned device connection and discard responses after consent, identity or connection changes.

## 0.1.0-rc.85

### Patch Changes

- 479f531: Strip stale restart capability flags from device reports before fitting the connection hello.
- dff826e: Respect exact restart preparation cancellation on the private device connection. Keep committed delivery and ordinary stop evidence intact. Live negotiation remains disabled.
- c16f916: Recheck the captured exit before replying to a session-bound restart confirmation. Live recovery remains disabled.
- ddb3f0a: Persist a committed restart decision and all captured work before returning a device receipt. The private protocol remains disabled and does not release pending work.
- 622f1f1: Checkpoint authorized restart completion before releasing the exact captured trees. Preserve independent retirement and reject stale ordinary stop requests. Live negotiation remains disabled.
- 8591b7b: Order restart preparation after preceding cancellations on the same connection without extending a challenge deadline.
- f161e2e: Check local service occupancy and consent before recording restart evidence. Live recovery remains disabled.
- a2a4419: Report boot UUIDs in lowercase on device connections and matching debt receipts while preserving local boot records.
- b0684eb: Check preparation and observation probes against the device's durable restart evidence. Live recovery remains disabled.
- 0dcc42a: Bind local restart preparation and observation proofs to the current enrolled device connection. Live negotiation remains disabled.
- 7851901: Track placement changes across host cleanup so restart evidence can distinguish an expected exit from intervening work.
- 0bd09f1: Recognize a machine-bound restart capability echo in the dial-in ready frame. Reject unsolicited acceptance on the device before admitting the connection.
- 52812b0: Negotiate private restart controls on enrolled Mac connections with matching host consent and gateway acceptance.

## 0.1.0-rc.84

### Patch Changes

- 5c6f7cd: Preserve matching local service evidence during macOS startup cleanup when a prior preparation exists. Recovery remains disabled. The device still requires existing stop receipts before retiring pending work.
- 0e25d9f: Validate fragmented replies for local session command and goal reads with bounded buffering. The private read channel remains disabled until both endpoints can negotiate it.

## 0.1.0-rc.83

### Patch Changes

- b68ebec: Validate command and goal read messages for existing local sessions. Reject unsolicited
  messages and inherited offers. This update does not enable local session reads.

## 0.1.0-rc.82

### Patch Changes

- abf8b1d: Connect the staged device's host supervisor and negotiated observation transport through a
  credential-scoped broker. This wiring remains disabled by default and requires a known daemon
  digest. Reconnecting never restores an outstanding observation challenge.

## 0.1.0-rc.81

### Patch Changes

- 64b6964: Keep late status reports from using the new connection's reporting budget after a reconnect.

## 0.1.0-rc.80

### Patch Changes

- d2009af: Prepare an optional channel for reporting activity from an already supervised local agent service. Keep observation traffic separate from service commands and leave reporting disabled by default.
- 124cd91: Reserve an optional private status channel for supervised local agent services. Existing launches keep the current behavior until the device opts in.

## 0.1.0-rc.79

### Patch Changes

- 66edfd8: Accept service files across multiple dial-in frames on one connection and verify the assembled files against the service digest before starting.

## 0.1.0-rc.78

### Patch Changes

- 0129128: Use a short private name for a Linux sandbox service's temporary directory when its nested Chromium socket would exceed the Unix socket path limit. The temporary files stay in the service's own state directory.

## 0.1.0-rc.77

### Patch Changes

- 72ee5b1: Resolve capybara-device on the service PATH at each start and fall back to the recorded installation when needed. Run capybara-device service install again to update existing units. Service status reports the running Node path and version and warns about mismatches.

## 0.1.0-rc.76

### Patch Changes

- de15204: Reject linked sandbox service entries and parent directories after install waits. Verify the original digest marker or rehash unmarked service files before an internal restart.

## 0.1.0-rc.75

### Patch Changes

- 6ccf683: Share host pattern matching and public suffix validation across the kernel and device. Export conformance vectors for standalone proxies.

## 0.1.0-rc.74

### Patch Changes

- 4a5eafc: On macOS, a process that exits while the process table is being read no longer hides a child it
  forked during that read: command completion, recovery and host stops stay pending until a later
  scan proves the tree gone, while unrelated exits never block them. Host service exit scans run in a
  child process with a timeout and cancellation, so the device keeps answering requests while one
  runs; a failed or cancelled scan leaves the stop owed.
- 22d27b5: Commands the earlier device program (protocol 8) started are no longer reported as stopped on the same boot, on Linux and macOS: they ran without process containment, so a process that left their session could still run unseen. The device still stops what it can prove is theirs, says once (and in `capybara-device status`) that the computer needs a restart, and settles them with the deployment after the restart.

## 0.1.0-rc.73

### Patch Changes

- f139f39: `capybara-device login` can sign in again into the connection of a device this computer logged
  out of completely (same deployment and organization, nothing owed): the workspace stays; consent
  starts fresh. A login
  the computer refuses to store is given up at the deployment at once, so the device does not stay
  signed in with a credential nobody holds.

## 0.1.0-rc.72

### Patch Changes

- 28ff6cc: Logout no longer refuses after a reboot. A command counts as stopped when the journal confirmed its
  stop (while its stop control still said pending), when it was launched in an earlier boot, or when
  the journal retired its tag. A logout attempt opened before a macOS reboot still matches its
  credential: the pin no longer includes the volume's device number, which macOS assigns anew at
  each boot.
  
  Background command output recorded before a macOS reboot is recovered, read back and expired again
  instead of blocking the command journal: an output locator records its boot, and the volume's device
  number is compared only within that boot.

## 0.1.0-rc.71

### Patch Changes

- efb9f40: Re-login replaces this computer's credential only through a recorded decision, recovers an interrupted attempt on the next login, and logout can now forget a connection the deployment has revoked once local work is verified stopped.

## 0.1.0-rc.70

### Minor Changes

- e427ea4: Speak device protocol 10: grants have no duration (auto mode is the grant), dispatch generations fence queued starts after a disconnect, stops stay pending until attributed, and a re-login replaces a machine only through a recorded decision. Requires a kernel with protocol 10 (core rc.222 or later); reinstall the device program after the server upgrade.

## 0.1.0-rc.69

### Minor Changes

- 3b37c0a: Upgrade the device program to protocol 9. Deploy the matching kernel and device-local provider
  before upgrading this program. Owners can approve work in the web app within two local limits.
  Host services and commands outside the sandbox both default to off.
  
  The program never replays old commands during an upgrade. If it cannot verify that old work
  stopped, restart the computer or review the option to retire old work on the device page.
  Review the updated local-agents service and grant fresh consent before using it.

## 0.1.0-rc.68

### Patch Changes

- 811bc4b: Start owner-device conversations in Request approval and show when a grant has ended. Show device names with IDs, compact empty permission lists, and localize login guidance and runtime cache cleanup messages.

## 0.1.0-rc.67

### Patch Changes

- 0e59b4b: Use lowercase private hosts across signing and device admission, including bracketed IPv6 addresses.
  Verify deferred approvals in counter order when the same signature also authorizes the command.
  Recheck fresh passkey counters under the machine lock before storing an approval.
- 0f6c947: Keep a refused remembered private host out of a command's grants while checking its other approvals.
  If the sandbox blocks the remembered host, show the replacement on the pending card and renew its proof on approval.

## 0.1.0-rc.66

### Minor Changes

- 332ccd8: Host services and signatures (device model simplification phase 2, spec §6.10).
  
  - A running host service has signed statements verified by the machine: a `verify` frame on its
    event socket is answered with a `verified` frame. A `host-call` of that service is spent at its
    first verify; a delegation listing the service answers its scope for it; revocations refuse; the
    result echoes the statement digest. At most 20 verifies per second per service (more answer
    `rate_limited`, reported once a second; a connection over the rate five seconds in a row is
    closed); a malformed request is answered `malformed` and the socket stays open. Refusals are
    logged and reported for the kernel's audit.
  - A host service start needs a signature, checked before any consent dialog and spent only when
    the start is admitted: a `host-service` call for exactly this service, files and arguments, the
    machine consent answering exactly this start (applied here; one start each), or a delegation
    listing the service. Without an enrolled key no host service starts. A revival relaunches only
    the last signed start under the same enrollment.
  - `service.ensure` and `service.request` carry `approvals`; a request passes them to the service
    unread in its request envelope.
  - `@capybara-hq/testing`: `fakeHostVerifySocket`, the machine's side of the event socket for plugin
    tests.
- 332ccd8: Signed approvals on the machine (device model simplification, phase 2), device protocol 8.
  
  - `login` pins the signing keys chosen on the link page (`keys.json`) and prints their client
    names and fingerprints; a new login or `keys add` replaces them; `logout` clears the keys, the
    signed consents and the replay, revocation and recorded-project lists.
  - Every widening part of an operation (a directory beyond the workspace, a private host, running
    outside the sandbox, a host service start) is admitted only by a verified signature, a recorded
    project directory or a delegation, checked in the program before any dialog or worker; a
    refusal is a scope denial with the `approval_signature_invalid[...]` head, a
    `signature.refused` event and a `commands.log` line.
  - The `signed` operation: revocations and recorded statements (machine consent, its removal, key
    add and remove, project directories), with replay and revocation-time checks.
  - `keys list | add | remove`; `status` shows the pinned keys and signed consents; the consent text
    says every widening approval needs the person's signature (its digest changes).
  - Protocol 8: the hello reports the pinned keys and their revision, and a change sends a `keys`
    event. Credentials of protocol 7 ask to log in again.

### Patch Changes

- 332ccd8: Require successful machine consent application before using it to start a host service.
  Check for a live pinned key before launch and revival. Pause verification replies under
  backpressure and mirror connection closure for sustained overuse in the test socket.
- 332ccd8: Verify deferred delegations and host approvals on delivery, preserving the passkey counter at verification without spending a call. Bundle pending verifications with direct operations so newer signatures cannot overtake them. Review subagent delegations against the root conversation and keep signed project prompts complete after reload.

## 0.1.0-rc.65

### Patch Changes

- f14e5d4: Concurrent host-service starts for the same files and entry share the on-machine consent
  question. A request whose deadline elapses while the question is open reports `pending`.
  The kernel explains the Not now cooldown and logs start refusals with the service key, reason,
  and any queued prompt ID.

## 0.1.0-rc.64

### Patch Changes

- 3d7ece4: The macOS sandbox self-check no longer starts a spare operation worker, so it answers only once
  nothing of it still writes in the state directory.
- 3d7ece4: Discarding the spare operation worker now also lets a caller wait until a spare that was still
  starting has stopped writing to the state directory.

## 0.1.0-rc.63

### Patch Changes

- 7aee28a: Tell the model what a background command's merge kept (device model #1556).
  
  - SDK: an exited background status (`SandboxExecutionStatus`) and an already-exited stop (`SandboxStopResult`) and a `stopped` one (a killed command's writes are merged too) may carry the merge report an exec result carries (`ExecWriteMerge`: `dropped` / `droppedCount` / `conflicts` / `conflictCount` / `mergeError`). The device protocol's `backgroundStatus` and `backgroundStop` answers accept these fields and validate them as the exec result does, now through the exported `parseExecWriteMerge` (bad paths dropped, counts kept, `mergeError` clipped to `EXEC_MERGE_ERROR_MAX`, counts clipped to `EXEC_MERGE_COUNT_MAX`). Same protocol major (7); a relay must parse with this SDK version or newer, since older parsers refuse the new fields.
  - Device: a background command's status and its already-exited or stopped stop report its overlay merge (Linux: protected paths not kept, paths not merged, a failed merge) instead of keeping it only on the machine.
  - Kernel: the merge report is logged with the task's finish (`background_task_finished.merge`); the completion notice ends with the same notes a `Bash` result ends with, and `TaskOutput` and `TaskStop` show them for an ended task (under a "recorded when the task finished" line when the notice carries them). Merge notes, for `Bash` too, quote each path and the merge error as a JSON string, and a rest over 100000 reads "more than 100000". Rendered from the log: no `DriftReason`.
- b1fff45: Staging a private runtime file is now atomic: two commands starting at once no longer fail with
  "Runtime source identity mismatch", and a copy damaged by an earlier crash is replaced.

## 0.1.0-rc.62

### Patch Changes

- 8299b71: Truthful device write results and clearer consent text (device model acceptance #1556).
  
  - Kernel: a `Bash` result on a device that merges a command's writes from an overlay ends with notes for the paths the computer did not keep (protected paths such as a new `.git`), the ones it did not merge because they changed there meanwhile, and a merge that failed closed; long lists are clipped with "… and N more" and keep their counts. The notes are part of the logged tool result (no `DriftReason`).
  - SDK: `outsideSandboxConsentMessage` and `outsideSandboxConsentOf` give a device's outside-sandbox consent refusal a machine-readable head (`consent_needed[timeout prompt=0a1b2c3d]: …`) on an ordinary scope denial; `OutsideSandboxConsentReason` and `OutsideSandboxConsentRefusal` name its parts.
  - Device: an outside-sandbox consent refusal now crosses the wire as a scope denial (`denied`) with that head, instead of a generic error. Kernel: the model gets a text per reason (never, not now, no answer with or without a queued prompt id, dialog budget spent, consent file unreadable, allowed after the deadline) saying what happened, what the owner can do on the computer and not to retry in a loop; host service consent refusals say the same per reason.
  - Device: the `outside-sandbox on` text reads in plain English (and its Chinese text matches).
  - `capybara-device logout` gives its credential up at the deployment (`POST /api/v1/device/logout`): the machine is revoked and the device is shown as logged out (已登出), not offline, until a machine signed in to the same device connects; its owner can delete it. An unreachable deployment is said, with how to remove the device there. Migration 0262 adds `devices.logged_out_at`.
  - Kernel: a machine whose hello names another program run than its last one (the program ended, and stopped its host services) has the device's host service placements no stop is owed for forgotten, so the kernel no longer takes a service of the old run for running; the next ensure starts it again. Migration 0263 adds `device_machines.program_run_id`. Device: while the start-up sweep of a previous run's host services cannot read the process table, host services stay off (each launch tries the sweep again first).

## 0.1.0-rc.61

### Patch Changes

- d37c596: An unreadable consent file is reported as closed consent (everything never) under a fresh epoch,
  kept while the file stays unreadable, so the kernel and device-local accept it as a new state and
  owe the stop of withdrawn host services instead of dropping it as not newer.
- 1a2ee07: Linux: sandboxed commands run again. In 0.1.0-rc.60 every sandboxed Linux command failed: with
  bubblewrap older than 0.11 (Ubuntu 24.04 ships 0.9, Debian 12 0.8) on `--overlay-src`, and on
  every bubblewrap with exit 127, because the runtime's seccomp helper `apply-seccomp` was staged
  without its execute bit (`pnpm pack` keeps execute bits only for `bin` entries) inside the
  connection directory every command is denied. Now the device mounts each command's overlay itself
  (a user and mount namespace of the command's own, `userxattr`) and bubblewrap only binds the
  mounted directory; the runtime manifest marks the executable files and staging gives them 0500
  whatever the installed mode; the staged helpers are readable inside the sandbox. `login` checks
  bwrap, socat, ripgrep, pasta and python3, runs one real sandboxed command through the operation
  worker (refusing to log in when it fails although the dependencies are present), refuses `~/.capybara/device` on overlayfs or NFS and a home whose path leaves no room for the unix
  sockets, and the network namespace's bridge socket moved to `~/.capybara/device/run/`, one per namespace
  instance (in the connection directory its path passed the socket limit with a home of 15 bytes).
  bubblewrap and nsenter are resolved to absolute paths once per process.
- d31fd7d: Sandboxed commands start much faster. On macOS the Seatbelt profile no longer repeats every
  protected-name rule for each write root (a typical command has four: the project, the workspace, the
  sandbox home and the temporary directory), and Seatbelt compiled that profile again for every
  command: the profile is now about a fifth of its size with the same denies. Every command no longer
  waits about 300 ms for its worker to end, and on macOS and Linux alike the next sandboxed command
  starts on a spare worker that has already loaded the sandbox runtime (one command per worker still;
  the spare holds no rules, and a command never waits more than a second for it). `commands.log`
  records each exec's phase timings (`timings`), and `CAPYBARA_DEVICE_DEBUG_TIMINGS=1` prints them to
  stderr.
- 6cd156a: A consent dialog nobody answers in time now queues the same question for `capybara-device prompts`,
  so the owner can answer it over ssh (the request is still refused `timeout`, naming the prompt id).
  One prompt waits per service: a newer question (other files) replaces the older one. New
  `capybara-device outside-sandbox status|on|off|never` answers the outside-sandbox question ahead of
  time from a terminal (`on` shows what it lets through and asks to confirm, or takes `--yes`).

## 0.1.0-rc.60

### Minor Changes

- a99eb13: Breaking (release candidate): capybara-device runs every operation under the rules the deployment sends with it (protocol 7), inside fixed machine rules, with the owner's consent on the machine. The state directory moves to `~/.capybara/device` (devices in `~/.capybara/devices/<id>`, the workspace and free-mode root in `~/.capybara/workspace/<id>`); `XDG_CONFIG_HOME` no longer moves it, the old `~/.config/capybara-device` stays denied to the sandbox and `login` removes it. The `ceiling`, `policy` and `keep-awake` commands are removed (keep awake is a device setting on the device page), docker mode is gone, and `login` refuses `--mode` and `--dir`. `status --json` drops `mode` and `sharedProjects` and adds `workspace` and `consent`; the live status drops `mode`. An approved call outside the sandbox asks the owner in a dialog the first time; the machine shows at most five consent dialogs per ten minutes. Linux runs commands in bubblewrap in one network namespace per connection with vetted overlays. Every machine logs in again (`capybara-device login`).
  
  When the deployment turns off the provider serving the machine (close code 4004), capybara-device stops every host service, keeps reconnecting with backoff instead of exiting, and says why once per spell (on stderr, in `commands.log` and as the offline reason `status` shows). `capybara-device prompts list | allow <id> | deny <id>` answers the questions a machine without a display session queued instead of showing a dialog. A host service's first start asks the owner in a dialog for that service and its files (Allow records exactly that service and digest). The home directory itself is never a write root (`machineWriteRootRefusal` returns `home`; free mode writes the device workspace), and in-process file writes refuse a new `.git` node or a `HEAD` outside an existing gitdir, as the sandbox does. Linux vets every command's writes through an overlay before they reach the machine (what the macOS rules refuse is dropped and reported); it needs `python3` and Linux 5.11 or later, checked by `login`. An exec result whose reported paths include one the protocol cannot carry keeps the others, and `login` removes only an earlier release's own state files, keeping any working directory beside them.
- 95983e5: Device protocol 7 and the rules of a device with an owner. New `OperationRules` (`parseOperationRules`): the write roots, private hosts, public network and per-call outside-sandbox flag the kernel sends with every operation; an operation scope carries either `rules` or, for a device without an owner, `filesystem` and `network`. New `ExecNetworkReport` (`asks`, `privateAccess`, at most `EXEC_NETWORK_REPORT_MAX` each), `MachineConsent` and `ConsentState` (`parseMachineConsent`), `machineWriteRootRefusal` (the fixed write refusals shared by the machine and the kernel), `validatePrivateHost`, and `DEVICE_METADATA_CIDRS` / `DEVICE_PRIVATE_CIDRS` derived from the address-class table. `DEVICE_PROTOCOL_VERSION` is 7: the hello carries `consent` instead of `ownerCeiling`, `policy` and `mode`; a `consent` event replaces the `policy` event; scope-bearing operations require `rules`, and exec takes no `limits` or `grants`. Removed: the project reach and owner ceiling (`ProjectReachAuthority`, `matchesProjectReachAck`, `narrowerProjectReach`, `SandboxProjectReachSupport`, `projectReachNeedsUpdate`, `negotiateDeviceProjectReach`, `DeviceOwnerCeiling`, `parseOwnerCeilingReport`, `DeviceProjectReach`), `limitedBy` in the permission support, the `loopbackPorts` and `projectReach` hello features, `ensureService`'s `projectReach` option, the `host_gate_closed` device access error, and `PersonalDeviceView.outsideSandbox` (`hostServices` is now the machine's `ConsentState`). A machine on protocol 6 must log in again. New `ExecResult.dropped` / `droppedCount`: the paths of a command's writes a Linux machine did not copy from the command's overlay (what the macOS write rules refuse: new git metadata, gitdir internals, protected names), `conflicts` / `conflictCount` for paths changed on the machine meanwhile (the command's version kept beside each), and `mergeError` when the merge failed closed.

## 0.1.0-rc.59

### Patch Changes

- 4111814: A policy.json.lock written before the current boot is now stale whatever its pid, so a pid reused
  after a reboot no longer blocks `capybara-device login` and the device service.

## 0.1.0-rc.58

### Patch Changes

- c598596: Before a package has a stable version, `capybara-plugin release` publishes prereleases under the
  npm dist-tag `latest` (then `next` once a stable exists), so an install without a version gets the
  newest release candidate. The device upgrade hints no longer name `@next`.

## 0.1.0-rc.57

### Patch Changes

- 09db4f0: Send host service events with a bounded window (at most 16 unproven frames per connection, below
  the kernel's cap of 32), oldest first, and resend failed stores on the live connection without
  adding frames the gateway may still hold: a backlog of unacknowledged events no longer gets every
  connection closed and keeps the device offline. A probe left unanswered for 60 s (a
  deployment outage, a stalled provider) closes and reopens the connection so every unacknowledged
  event goes again from the oldest, waiting longer after each such reconnect.

## 0.1.0-rc.56

### Patch Changes

- 32508f2: Publish the remaining core packages through npm trusted publishing.

## 0.1.0-rc.55

### Patch Changes

- 1ec2e3a: Guard `HostServiceEvents.send` against synchronous sink switches so a replaced connection cannot
  mark an event sent in the new connection's resend epoch map, and remove the unused public
  `resend()` method.

## 0.1.0-rc.54

### Minor Changes

- eeaf4f9: Run host device services: a service spec with `host: true` starts outside the device sandbox as
  the machine's user, with the owner's login environment, only after the owner allowed the digest
  of its files on the machine (`capybara-device services list | allow | revoke`). Host services
  outlive suspensions, machine stops and new instances and a lost network connection, and stop on
  a revoke or when the program ends: on every terminal end of its connection (the device deleted or
  disconnected, a refused credential, replaced, a new login, stop, drain, SIGTERM / SIGINT) the
  program stops every host service before it exits. `service.ensure` answers `consent_needed` and the new `service.consent` op reports the
  consent; the hello announces the `hostServices` feature on macOS host devices. Host services
  also need the owner's `outsideSandbox` ceiling: turning it off stops them and refuses new starts.
  A host service may send events through the unix socket named by `CAPYBARA_SERVICE_EVENT_SOCKET`:
  the device numbers them per service (from 1), keeps each on disk until the deployment
  acknowledges it (`service.event` / `service.event.ack`), and resends what is kept on every
  connection.

### Patch Changes

- 5effdcb: Fix host service event resend backoff resetting to the initial wait when a resend timer fires on
  time or within wall-clock rounding of the previous send. Track resend eligibility by timer epoch
  rather than comparing wall-clock timestamps against `Date.now() - delayMs`, and arm the resend
  timer only while unacknowledged events exist.

## 0.1.0-rc.53

### Patch Changes

- 3061731: Wait for Docker to finish removing a cancelled helper container and report removal failures.

## 0.1.0-rc.52

### Patch Changes

- cacb766: Negotiate generation-bound project reach over dial-in and apply it to local device work. Keep
  protocol 6 interoperable when the deployment uses the default machine ceiling.

## 0.1.0-rc.51

### Patch Changes

- 8f9b70e: Default new local device connections to project-path reach with an empty list.
- 1d72888: Remove release-candidate sandbox retirement, cloud snapshots, and device retirement proof.
  Keep managed task recovery on exact operation references and confirmed instance destruction.
  
  Treat `device_instance_destructions` rows created before migration 0206 as unconfirmed. The 0207
  confirmation migration also leaves every existing row unconfirmed. Revocations supported only
  by those rows stay unverified and cannot settle until exact provider evidence is available.
  
  Stop automatic managed revocation retries after the delivery budget is exhausted. A dead letter
  preserves the exact revocation for operators, and affected tasks show an unknown end status with
  a prompt to check the device directly.

## 0.1.0-rc.50

### Patch Changes

- b68a913: Add exact retirement receipts for earlier local device bindings and an optional dial-in provider proof query.

## 0.1.0-rc.49

### Patch Changes

- 0d6d1ff: The operation journal now drops a revoked operation once it is settled and an hour past its
  retention, like any other settled operation, and removes its control file after that commit. A
  revoked operation that never launched owes no stop; a revoked lost process stays until it is
  proven gone. A late delivery of a pruned operation is still refused as expired. Before, every
  revocation stayed in the journal for good and every commit rewrote all of them.

## 0.1.0-rc.48

### Minor Changes

- 8dcb5e2: Apply granted loopback ports to device services on macOS: `service.ensure` takes
  `network.loopbackPorts`, a changed set restarts the service, the owner ceiling bounds them, and the
  hello announces `loopbackPorts`.

## 0.1.0-rc.47

### Patch Changes

- cb6ea42: A revoked operation that never launched (or already completed) now stops for good instead of
  staying owed: the owner ceiling check, every two seconds, used to rewrite and fully sync the
  operation journal for each such entry, which queued every other operation behind it (minutes per
  call on a Mac with a few dozen of them). A lost process's owed stop is no longer rewritten at every
  check, checks no longer stack when one runs long, and an admission that lapses while the device is
  busy is reported as "nothing ran, retry" instead of a scope refusal that sent agents outside the
  sandbox.

## 0.1.0-rc.46

### Patch Changes

- 5e7c6bb: Device service installs move to a machine-wide cache (capybara-hq/plugins#311): a service file
  `capybara-install-key` (`DEVICE_SERVICE_INSTALL_KEY_FILE`, lower case, such as the browser revision)
  keys the install, so a plugin upgrade that keeps the key, and every other device of the same
  deployment (URL origin and path) and OS user, reuse the sealed install instead of downloading it
  again. capybara-device keeps it under `~/capybara-device/.install-cache` (0700), scoped by the full
  sha256 of the deployment, platform, architecture and the launcher's install variant. An install is
  staged privately and published only once its service exits sealed: every link resolved inside the
  tree, no hard link, no special file; it is digested and renamed into place under a fresh name
  under a cross-process lock (generation files, holders named by pid and start time). Every reuse
  verifies the digest and installs again on a mismatch. Entries no running service uses are removed
  beyond the two most recently used per service, best effort and outside the lock.

## 0.1.0-rc.45

### Patch Changes

- 428474e: A device service that removed its socket and is still exiting no longer fails requests with
  `connect ENOENT`: an ensure or request waits (bounded) for the old process to exit, starts the
  service again and waits for its socket.

## 0.1.0-rc.44

### Patch Changes

- 6f19220: Step 3 of the runtime change for #907: `SANDBOX_RUNTIME_SOURCE.files` is the current
  `native-files.py` again (it answers `NOT_REGULAR_FILE` for a FIFO, device or other special file)
  and the staged copy is gone; `accepted` keeps the earlier helper's digest for one revision so
  device containers made from an earlier device-docker image stay available until they are
  recreated. The bootstrap manifest pins device-docker 0.1.0-rc.33 at plugins 5cb8d1f (the restaged
  image), the compose sandbox build contexts follow, and capybara-device's docker mode pins the
  sandbox image 0.1.0-rc.33.

## 0.1.0-rc.43

### Patch Changes

- 489b49b: The SDK's current `native-files.py` answers a read or write of a FIFO, device or other special file
  with `NOT_REGULAR_FILE` (a `NotRegularFile` error), mapped by `nativeFailureText` (core#907). Step 1
  of the runtime change: `SANDBOX_RUNTIME_SOURCE.files` keeps the staged helper byte for byte
  (`sandbox-native-staged-runtime-source.ts`), `current` and `accepted` carry the new digest.
  capybara-device, which always runs `current`, recognizes the error by its class.

## 0.1.0-rc.42

### Patch Changes

- 506de30: A failed native file operation names its cause (#907): the SDK's `nativeFailureText(code)` maps a
  native helper's error code (`NOT_REGULAR_FILE`, `ENOENT`, `ENOTDIR`, `EISDIR`, `ENOSPC`, …) to
  actionable English text, keeping the generic text for unknown codes. capybara-device's native
  helpers answer `NOT_REGULAR_FILE` for a read or write of a FIFO, device or other special file, and
  its macOS and Linux operation backends throw the mapped text instead of one generic message.

## 0.1.0-rc.41

### Patch Changes

- f5ff495: Pin the docker-mode sandbox image to ghcr.io/capybara-hq/capybara-sandbox 0.1.0-rc.31 by digest (ripgrep in
  the image, egress proxy refusals reported with their reasons).

## 0.1.0-rc.40

### Patch Changes

- a984249: A restricted command on Linux and in the local Docker mode reports the hosts its operation proxy
  refused, with the same layers as on macOS. The forwarder answers each refusal with the macOS
  proxy's reason as the 403 status phrase ("host is not on the allow list", "address is …",
  "resolved to …"), which `sandboxProxyRefusalLayer` reads, and the exec result carries its refusals
  as `network.blocked`: a name resolving to a private address gets the address note, a host off the
  allowlist the network ask. Both modes now announce `networkReport`.
- 6984d37: Refused network hosts carry the layer that refused them end to end.
  
  - SDK: `ctx.deviceAccess.reportBlockedHosts(call, hosts)` takes `ServiceBlockedHost[]`
    (`{ host, layer }`) instead of host names, and `sandboxProxyRefusalLayer(reason)` reads the layer
    from the device sandbox proxy's refusal reason (a closed address is `address`, a host off the
    allowlist `device`).
  - Kernel: a device service's refused host gets the note of its layer: a host refused for its
    private or local address gets the address note, never a network ask or the "an organization
    admin adds it" note. A host reported twice keeps its most restrictive layer, and an IP literal is
    always `address`, so a report never makes a host grantable.
  - capybara-device: a restricted command on macOS reports the hosts its operation proxy refused
    (`network.blocked`, which the protocol 2 removal had left unwired), so a sandboxed `curl` to a
    name resolving to a private address gets the address note instead of nothing.
- e0a320f: Device service rolls (an extension upgraded while its service runs), follow-ups:
  `deviceServiceFilesDigest` caches per files object, and `DEVICE_SERVICE_FILES_DIGEST_VECTOR` pins the
  digest for every implementation (capybara-device now uses the SDK's). The kernel never rolls a
  service to the files of a draining instance, of another package than the replica runs or than the
  deployment enabled, and keeps a service that answers the new roll check (`DEVICE_SERVICE_ROLL_CHECK`,
  `parseRollCheck`, `isRollCheck`) busy. A provider that keeps the old files after the start is
  refused with the cause instead of every later call being reviewed again. The
  `device.service_started` audit row says `reason` (`start` or `files_changed`), the files digest and
  what a roll replaced, and a call that finds the row of the same start writes none.
  A busy answer holds a roll onto the same files for at most an hour, and the holds apply at the
  re-check after the review too.

## 0.1.0-rc.39

### Patch Changes

- 449d337: A device service keeps running after its extension is upgraded no longer: the provider reports the
  files a running service was started from (`DeviceServiceStatus.filesDigest`, the new
  `deviceServiceFilesDigest`), and `ctx.deviceAccess.ensureService` treats a service running other
  files like a stopped one: the start is reviewed, then the provider restarts it on the new files.
  capybara-device restarts a running service whose ensure names other files (its `filesDigest`, or
  the digest of the files sent) and reports the digest in its status. Providers that report no digest
  keep the old behaviour; device-local passes it through from its next release.

## 0.1.0-rc.38

### Patch Changes

- ecff88f: `capybara-device` removes the bare-name service entries from before service ids once per device directory (a `svc/.ids-v1`
  record), so a later change of the id rule never wipes what services keep.
- 1cd5adb: A device service on macOS may register and look up Chromium's rendezvous server
  (`com.google.chrome.for.testing.MachPortRendezvousServer.*`), so the full Chromium build starts under the local sandbox
  (core#843); the profile's app-shim listener (`…apps.*`) stays closed. The launcher tells the service with
  `CAPYBARA_SERVICE_MACH=chromium` (`DEVICE_SERVICE_MACH_ENV`, `DEVICE_SERVICE_MACH_CHROMIUM`). Agent commands get none of it;
  the service's file and network confinement is unchanged. The bundled sandbox runtime patch gains `allowMachRegister` (names
  of at least three dotted labels).

## 0.1.0-rc.37

### Patch Changes

- c245a0d: A background task's stop is durable intent. The kernel records it (`cancel-pending`, who asked) before the device is asked and gives one attempt at most 20 s; when the device's machine is offline or does not answer, the stop stays owed and the poller delivers it once the device answers. `TaskStop` and the stop button return promptly: the tool says the stop is requested, and the panel says why the recorded stop still waits ("停止已记录，等待设备执行", "等待设备响应后停止", "设备未能停止，将自动重试"; `stopWaiting` and `stopFailure` on the task view) instead of spinning. The poller delivers owed stops per device side by side, so one silent machine never delays another device's stops. On the device, an operation's private supervisor whose sandbox runtime teardown hangs (a proxied connection the remote never closes) is killed 5 s after its stop, with the command's process group, so the machine answers the stop.
- dd481a3: An owed background stop is labelled unreachable for every connectivity failure, including a request that was never sent and a restart wrapped as the cause of an unknown outcome. The device kills a late supervisor's command group only while the command may still hold processes, never after its leader was seen to end.
- e2ca2ff: A device's first tool call no longer hangs in silence until the tool's time limit:
  
  - `ToolSpec.timeoutMs`: an extension tool can declare its own time limit, from 1 s to 10 min
    (`TOOL_TIMEOUT_MIN_MS`, `TOOL_TIMEOUT_MAX_MS`). It replaces `tools.timeoutMs` for that tool and is
    cut to the new deployment setting `tools.maxTimeoutMs` (default 10 min). It is not part of the
    tool's definition fingerprint.
  - A tool call that times out while `ctx.deviceAccess.ensureService` is still starting the device,
    before the call sent anything to a device service, says that the device was still starting and
    nothing reached the target. It no longer uses the generic "may or may not have completed" text.
  - The dial-in relay adds the reconnect grace only while the machine is disconnected. A connected
    machine is given up at the deadline plus a margin (at least the device lease TTL). It fails with
    `DeviceRequestNotSentError` when the request was never taken, and with the new SDK error
    `DialInAnswerTimeoutError` (`isDialInAnswerTimeoutError`, code `device.answer_timeout`) when the
    outcome is unknown. Tools show the outcome-unknown text for it. A slow machine is never reported
    as a refused open network or a failed create. `capybara-device` now answers an expired lifecycle or operation
    request with a typed `unknown` error instead of staying silent.
  - The sandbox logs each lifecycle step (resume, create, recreate) with its duration and outcome.
    It also logs relay give-ups and aborted lease or relay waits.
  - A device service launch is reviewed by its own rule, `allow.service` ("Starts a device service
    declared by the extension, from its code directory."), instead of `allow.dev`.
- c9a563b: Device services are namespaced per extension (core#817): a device provider now receives every service
  by its id `<extension>.<name>` (`DEVICE_SERVICE_ID_RE`, `deviceServiceId`) in `ensureService`,
  `stopService`, `serviceStatus`, `serviceRequest` and `openStream`, never by the extension's bare name,
  so two extensions declaring the same service name never start, stop or reach each other's process.
  `ctx.deviceAccess` keeps the extension's own names and maps statuses back. `capybara-device` accepts
  service ids only (a machine on an older version refuses them: update it with the deployment), and the
  device service conformance starts `conformance.echo`.
- c9a563b: `capybara-device` gives every device service an install directory (`<device dir>/svc-install/<id>`,
  named by `CAPYBARA_SERVICE_INSTALL`, `DEVICE_SERVICE_INSTALL_ENV`): the service may write it until it
  creates the regular file `.sealed` there (`DEVICE_SERVICE_INSTALL_SEAL`), and from its next start on
  reads it only, so nothing the service later runs can replace what it installed (the browser plugin's
  Chromium, capybara-hq/plugins#209). It is emptied at every start that does not find it sealed under the service's current files, and
  agent operations can neither read nor write it.
  Entries of `svc/` and `svc-files/` kept under bare service names from before ids (an old browser profile) are removed at the
  next service start: the person signs in to sites in the browser again once.
- 5a8031d: Dial-in stream data can travel as binary WebSocket messages. A machine's hello offers `transport.binaryStreamData` and the kernel's `ready` agrees; from then on both sides send `stream-data` as one binary message (`encodeDialInStreamData`: tag, stream id, the raw bytes) instead of base64 inside JSON, which cuts a quarter of the bytes of every device stream (the browser live view). `capybara-device` offers it; a machine that does not offer it stays on JSON, and a `capybara-device` whose offer an older kernel refuses (4400 before `ready`) reconnects without it, so the device and the deployment can be upgraded in either order. `FakeDialInMachine` takes `binaryStreamData` to test both.

## 0.1.0-rc.36

### Patch Changes

- 624a7a3: A `service.ensure` with `ifRunning` accepts the name-only spec device-local sends; the browser no
  longer fails on a local device with "spec.args must be a string array".
- 0f35a13: Service files of several megabytes (the browser daemon) no longer fail the base64 check with
  "Maximum call stack size exceeded".

## 0.1.0-rc.35

### Patch Changes

- b6acad0: Device services get `CAPYBARA_SERVICE_WORKSPACE` (the device's resolved workspace root). Service
  code lives apart from the service's state: the spec's files and their digest are written into a
  device-owned `<device dir>/svc-files/<name>` directory the service can only read, and the entry runs
  from there (the status's `codeDir`). `service.ensure` takes an optional `filesDigest` and may leave
  out `spec.files`: a start then reuses the stored files when they were written under the same digest,
  and otherwise answers `files_needed` (also when neither files nor a digest are sent).
- 74749a3: The program runs named device services and bridges dial-in streams to them (browser use). The
  relay's `service.ensure`, `service.stop`, `service.status` and `service.request` bodies start a
  service under the local sandbox on macOS host devices (Node is the program's own runtime; its code
  runs from the read-only code directory `<device dir>/svc-files/<name>`; writes only in its state
  directory `<device dir>/svc/<name>` and `<workspace>/downloads`; the device's network intersected
  with the owner's ceiling; restarted when ensured with another network; never restarted on its own),
  stop it, report it and send it one request. An `ifRunning` ensure reads only the service's name,
  starts nothing, and restarts a running service whose network changed from the spec it was launched
  with and its stored code, never the request's. A service whose owner ceiling changed (network or
  revision) is stopped at the next owner reconcile, and a new instance generation stops every
  service. Agent operations can neither read nor write the services' state and code directories.
  Files are written without following links a service planted. A `stream-open` naming a service opens
  a stream connection to its socket, carried as `stream-data` frames with per-stream credit. Linux
  host and docker-mode devices answer that services are unsupported for now.

## 0.1.0-rc.34

### Patch Changes

- 53a09aa: Docker mode no longer needs the host's `/usr/bin/python3`: the trusted helpers (background output
  spool, recovered-output finalization, skills preparation, the interpreter probe of the environment
  fingerprint) run in short-lived helper containers of the pinned sandbox image with no network, a
  read-only root, no capabilities and only the step's host paths mounted. The environment
  fingerprint moves to version 2 (docker mode fingerprints the image's interpreter and shell), so
  every docker device re-binds once after the upgrade; retained output of background tasks started
  before the upgrade reads as lost (spools now live in the connection's `output` directory). The
  `host_python_missing` login error is gone.
- e90bc58: Docker mode runs the sandbox image by a pinned digest instead of a tag and attests the device
  container's image against the pin at every bind (fail closed). `CAPYBARA_DEVICE_IMAGE_REPOSITORY`
  points the repository at a digest-preserving mirror. An architecture without a pinned image
  platform is refused at login and start (`docker_unsupported_architecture`).

## 0.1.0-rc.33

### Patch Changes

- 95d479c: Linux machine reach reads the files beside a denied path. The SDK's restricted Linux launcher
  accepts exact file read roots (`roots.readFiles`, exec mode only): each an O_PATH, no-follow
  descriptor the consumer pinned, re-checked on that descriptor as a regular file with its recorded
  identity (a link, directory, FIFO or other type is refused; one renamed, deleted or given a second
  name since the pin is skipped), and granted file reads only, without directory
  listing or execution. The device's read carve now grants the non-denied regular files directly
  inside each directory it expands (for example `~/.bashrc` when `~/.ssh` is denied,
  `~/.cargo/config.toml` beside `~/.cargo/credentials`); the agent pins each without following links
  and grants nothing for one that changed type or has a second name. Directories alone above 4096
  refuse machine reach; files fill the rest of the cap and the agent's open-file budget, and the
  rest are dropped. Comparisons with denied paths are case-insensitive for directories too, and
  canonical forms of denied paths are read as bytes. The device deny list adds database, X11 and
  other credential files (`~/.pgpass`, `~/.my.cnf`, `~/.Xauthority`, `~/.ICEauthority`,
  `~/.config/hub`, `~/.boto`, `~/.dockercfg`, `~/.smbcredentials`, `~/.terraformrc`,
  `~/.yarnrc.yml`, `~/.databrickscfg`, `~/.passwd-s3fs`, `~/.erlang.cookie`, `~/.curlrc`,
  `~/.wgetrc`, `~/.claude.json`) and more shell, REPL and editor histories.
  `SANDBOX_RUNTIME_SOURCE` now has three parts so a runtime change no longer has to land in step
  with the images that stage it: `files` (the staged set, unchanged: still the `linux-sandbox.py`
  released images stage, so device-docker keeps working), `current` (the newest bytes, which
  `capybara-device` runs; this launcher declares `features: ["fileReadRoots"]`) and `accepted` (by
  name, every digest a staged copy may have). The device sends file roots only to a launcher that
  declares them; otherwise the files stay unreadable as before. New types `SandboxRuntimeFile` and
  `SandboxRuntimeFeature`.

## 0.1.0-rc.32

### Patch Changes

- 8dafd84: Docker mode checks for the host's /usr/bin/python3 at login and at start, and refuses with what is
  missing, why it is needed and how to install it; a refused login stores nothing.
- bcc7da3: Linux: every operation start reads `/proc/self/mountinfo` and denies each path where another mount
  shows a denied directory or something inside it (a bind mount, a mount of an ancestor's subtree,
  covered content, a file system mounted inside it and elsewhere, an overlay layer, a loop image),
  under every project reach, so the carve no longer leaves a bind mount of `~/.ssh` readable. Mounts of
  unknown content (an automount point with nothing on it, an unresolvable overlay layer, an unreadable
  loop image) are denied wholesale. A mount table it cannot read or decide refuses machine project
  reach with the cause (fixing it restores machine reach); `ceiling` shows the cause.

## 0.1.0-rc.31

### Minor Changes

- d68c9fc: A new connection's owner ceiling allows running outside the sandbox (aligned with Claude Code):
  commands still run in the sandbox, and a call that asks to run outside it runs only as the
  conversation's permission profile decides. Existing connections keep their stored ceiling; `login`
  prints how to turn it off (`capybara-device ceiling set -c <device id> --outside-sandbox off`).

### Patch Changes

- 21c1852: `DEVICE_DENIED_SECRET_PATHS` denies mise's whole config directory `~/.config/mise` (config files
  with `[env]` sections, the sops age key) and the config files mise loads from the home
  (`~/.config/mise.toml`, `~/.config/mise.local.toml`, `~/.mise.toml`, `~/.mise.local.toml`,
  `~/.mise`, `~/mise.toml`, `~/mise.local.toml`, `~/mise/config.toml`, `~/mise/config.local.toml`,
  `~/mise/conf.d`, the legacy `~/.rtx.toml` and `~/.rtx.local.toml`; globbed names such as
  `~/mise.<env>.toml` cannot be listed and stay readable), and the Maven and Gradle credential files
  (`~/.m2/settings.xml`, `~/.m2/settings-security.xml`, `~/.m2/settings-security4.xml`,
  `~/.gradle/gradle.properties`, `~/.gradle/develocity/keys.properties`,
  `~/.gradle/enterprise/keys.properties`). Sandboxed work on a local device never reads them, and the
  kernel never proposes an approval for them. A sandboxed Maven or Gradle build no longer gets those
  settings: on Linux it sees the files exist but cannot open them and may fail (Maven: "Non-readable
  settings"); on macOS they look absent. Gradle init scripts and a moved `GRADLE_USER_HOME` are not
  covered. On Linux under `machine` reach, files directly in `~/mise`, `~/.m2` and `~/.gradle` become
  unreadable too.
- 0d22a21: A project root spelled through the macOS data volume firmlink (`/System/Volumes/Data/...`) into
  another connection or a denied secret path is refused as `project_refused` when it is chosen, as
  its plain spelling already was, instead of only failing inside the sandbox at run time.
  `capybara-device policy add projectPaths` also prints its note about denied directories inside the
  path for such a spelling.
- 205603c: Every follow-up command a message names now carries `-c <device id>` (service install / start /
  restart / stop, ceiling set, policy add, login output), so it can be copied on a machine with more
  than one connection.
- 7361985: On Linux, a sandboxed operation whose granted roots exceed the agent's open-file limit (machine
  reach carving many directories beside a denied path) is refused with that reason and how to narrow
  the reach (`capybara-device ceiling set --project-reach paths`), instead of claiming a granted root
  is not a directory.
- 5e0847e: A relative `XDG_CONFIG_HOME` is ignored (the XDG Base Directory spec calls it invalid): the state
  stays under `~/.config/capybara-device` and the login service gets no relative value. `login`
  refuses a new connection's working directory that contains or lies inside another connection's
  working directory or the machine directory (`work_dir_overlap`). In Docker mode an idle operation
  checks the container is still there and running, so a `docker rm` or a daemon restart no longer
  fails every operation until the program restarts.
- 6c699f2: A restricted command on a Linux host gets its own temporary directory, as on macOS: a fresh
  `op-<pid>-…` directory (0700) in a 0700 parent beside the device's roots
  (`<workDir>/capybara-op-<deviceId>/`), exported as TMPDIR, TMP and TEMP, granted read and write for
  that command only and removed when the operation ends (a crashed device's leftovers are swept by its
  next operation). TMPDIR is no longer the first write root, so temporary files stay out of the
  project. The directory is private to the device (other connections cannot read the working
  directory; under `machine` reach other operations of the same device can read it). A restricted
  grant whose write root covers or lies inside that parent is refused: on Linux a project at `~` or
  any directory containing the working directory is refused for all restricted work (native file
  operations included), and the private temporary
  directories are removed without following links (macOS too). The parent's overlap check also
  compares the canonical forms of the denied paths.

## 0.1.0-rc.30

### Minor Changes

- 620f3db: Each connection records the project directories it used (`projects.json` in its connection
  directory, most recent first, at most 256). A directory another connection on the same machine also
  uses stays allowed and is marked: `status` adds "(N project directories also used by another
  connection on this machine)" to the connection's line and `status --json` gives `sharedProjects`;
  the hello's and the `policy` event's policy summary carry `sharedProjectRoots`, sent again when
  they change, with only the shared directories the owner listed in that connection's
  `projectPaths` (never one the deployment picked itself). The other connection is never named.
  
  A `--connection` selector shaped like a device id (a UUID) matches a device id only, never a device
  name or host, so `-c <deviceId>` never acts on another connection when that device was logged out.

## 0.1.0-rc.29

### Minor Changes

- a325666: Every command except `login` takes `--connection <selector>` / `-c <selector>` (a device id, device
  name or host) and runs against that connection's directory; with one connection it is implied, with
  several a command that needs one refuses and lists them. `logout -c` removes only that
  connection's credential and login service (its policy, logs and working directory stay),
  `service` acts on that connection's login service, and `start -c` of a connection that is not
  logged in exits 0, which leaves its service stopped. `login` refuses a symlinked `connections/`
  before creating anything, and never follows a symlinked `credential.json`.
- a6b0ca0: Per-connection state layout: each connection to a deployment lives in
  `<stateDir>/connections/<deviceId>/` (credential, policy, `pid`), `machine.json` records the
  layout version, and the control socket of a connection is `<stateDir>/run/<hash>.sock` (a short,
  fixed-length name in a 0700 directory). New exports `listConnections`, `resolveConnection`
  (device id, device name or host), `connectionDir`, `connectionsDir`, `DEVICE_ID_PATTERN` and
  `ConnectionInfo`; a credential may carry `deviceName` and `orgName`.
- 6ce2186: Sandboxed reads cover the machine minus secrets and other connections; project reach is a
  per-connection setting `machine|paths|workspace` (with `projectPaths`); device protocol 6; policy
  format 4.
  
  Upgrading: a version 3 `policy.json` is refused when the program starts. Run
  `capybara-device ceiling set ...` once: it rewrites the file from the closed policy (workspace
  reach, allowlist network, nothing outside the sandbox, keep-awake off) and prints what it reset.
  Allowed domains, credentials, resource limits and keep-awake must be set again.
  
  Sandboxed work also never reads the default state path `~/.config/capybara-device` (when
  `XDG_CONFIG_HOME` moves the state elsewhere) or the default working directory of a logged-out
  connection; `login` prints the project reach.
- fd38ff8: `login` adds a connection instead of refusing when the machine is already logged in: each
  deployment device gets its own `connections/<deviceId>/`. Logging in again into a device this
  machine already serves replaces its credential in place, keeping its working directory, mode and
  policy (a differing `--dir` / `--mode` is not applied, and login says so); the same device id
  from another deployment URL or organization fails with `device_id_in_use` and stores nothing
  (log that connection out first). A device id from the
  deployment that is not a safe directory name fails with `invalid_device_id` and stores nothing.
  The JSON `done` event carries `replaced`; the credential stores the device and organization
  names when they are not empty. The old flat `credential.json` is never read, moved or deleted.

### Patch Changes

- 4210c85: The login service is now per connection: one launchd agent `top.capybara.device.<deviceId>` or one
  systemd instance `capybara-device@<deviceId>.service` (of a shared template) runs
  `start --connection <deviceId>`, so two connections of one machine start, stop and uninstall
  independently. The old single `top.capybara.device` agent and `capybara-device.service` unit are
  never touched: their plain `start` (no `--connection`) says how to upgrade and exits 0, so the
  service manager leaves them stopped. `service uninstall|status -c <deviceId>` also work for an
  installed service whose connection has lost its credential.
- 16c5f88: `capybara-device status` lists every connection of this machine (text and `--json`), names the ones it cannot read, and reports each connection's control socket path.

## 0.1.0-rc.28

### Minor Changes

- d1d0861: `capybara-device` speaks protocol 5 over the dial-in envelope: it sends
  `X-Capybara-Device-Protocol: capybara-device/5` (`DEVICE_DIAL_IN_PROTOCOL`), names that protocol
  when it signs in, and wraps every frame in the envelope (`hello` with the program facts and the
  frame capacity, `req` / `res` / `event` with a device protocol body, the kernel's `ready`,
  `cancel` and `stop`). The kernel's `ready` names the connection's effective frame capacity
  (`maxFrameBytes`, at most what the machine announced); the program sends no larger frame on that
  connection. A kernel `stop` with reason `drain` drains the program and exits it; reason `stop`
  stops the owned work at once and exits with the reason the kernel's close names. The hello body (`DeviceHello`) no longer carries the program facts, the
  recent policy ops or the `policyOp` / `policyOpId` features. The deployment can no longer change
  a machine's policy: the `policy` and `policyStatus` operations, `DevicePolicyArgs`,
  `DevicePolicyResult` and `DevicePolicyStatus` are removed, and the device keeps no policy op log;
  a change the owner makes on the machine is still pushed as an event. `parseDeviceFrame(body, kind)`
  parses one body; `parseDialInKernelFrame` parses a kernel frame on the machine. A 426 names the
  protocol the deployment serves the device with, and the program says which side to update.

### Patch Changes

- c69c0f0: The device protocol frames (`parseDeviceFrame`, `DeviceFrame`, `DeviceHello`, ...) move from the
  package root to the subpath `@capybara-hq/plugin-sdk/device-protocol`. The `list` / `scan` bounds
  of the `device-provider@1` contract stay at the root: `MAX_DEVICE_LIST_ENTRIES` now lives with the
  scan bounds in the device-provider module (one definition, which the protocol subpath imports), so
  providers built against the previous SDK still load.

## 0.1.0-rc.27

### Minor Changes

- 78fe943: An operation scope's filesystem is now `{ kind: "scoped", projectRoot, writeRoots }`: the scope
  names the project root (null in free mode) and the roots the operation may write, and no longer
  carries read roots; what a sandboxed operation may read is the device provider's rule. The scope
  parser refuses a `readRoots` key. Device protocol goes to 5 (`DEVICE_PROTOCOL_VERSION`), and a
  protocol 4 program is refused with 426 ("Update capybara-device"). `capybara-device` derives its
  read roots from the write roots, the project root (the workspace in free mode) and its skills root;
  an approved read outside the project is not conveyed to a local device for now. The permission
  conformance suite sends the fixture root as the project root.

### Patch Changes

- f4c2ae8: Rename the `sandbox@2` extension point to `device-provider@1`, a multi-provider point: several
  device providers can be loaded side by side. `SANDBOX_EXTENSION_POINT` becomes
  `DEVICE_PROVIDER_EXTENSION_POINT` and `SandboxProvider` becomes `DeviceProvider`. The
  `sandbox-docker` bootstrap pin is removed.

## 0.1.0-rc.26

### Patch Changes

- 05eba7f: The device protocol gains the error kind `unsettled`: a device reports earlier work that has not
  settled (a new instance or a supervisor close refused) as `SandboxWorkUnsettledError`, a subclass of
  `SandboxPermissionUnsupportedError`, so every existing definite-refusal check still applies.
  `isSandboxPermissionUnsupportedError` now matches any subclass by its inherited tag. Upgrade the
  kernel before devices: a kernel that predates this kind answers a protocol error to that request.

## 0.1.0-rc.25

### Patch Changes

- aca4be6: Date every line `capybara-device start` writes to stdout and stderr (the service log), and its
  uncaught exceptions, with a local ISO-8601 timestamp and offset. Other commands stay plain.
- a659f7f: On macOS the device settles work an earlier run of the program left behind, so a crash or restart
  no longer refuses every later operation with "Earlier work on this device is not settled". Each
  unknown journal entry with a recorded launch is checked against the process table: a process that
  is gone, or whose pid now belongs to a process that started after the launch, settles the entry; a
  process proven to be the one launched (its own group leader, started by the launch time read at
  the spawn) is stopped and killed with its whole tree first, descendants that left its group
  included. Nothing that cannot be proven ours is signalled or settled. A native operation that fails
  after its helper launched (a skill marker written onto a directory, for one) settles the same way.

## 0.1.0-rc.24

### Patch Changes

- 8f684ad: A local device's hello names its program run (`programRunId`, random per process). When the machine
  reconnects as a new run before answering a request, the kernel ends that request's wait at once with
  a tool error saying capybara-device restarted and the result is lost, instead of waiting out the
  command's whole timeout plus the reconnect grace.
- 8b9a6d6: A send to an operation worker that has just exited no longer crashes the whole device program
  (an unhandled EPIPE took every running command down); teardown no longer waits for an exit it
  already saw.

## 0.1.0-rc.23

### Patch Changes

- ff64a43: Each restricted operation checks the staged sandbox runtime copy with concurrent `lstat` calls
  instead of one after another (about 75–240 ms down to about 15 ms per operation on macOS). The
  operation journal drops settled entries an hour past their retention instead of keeping one entry
  per operation forever, which every commit rewrote and which would stop admission at 10,000.
- ff64a43: A native read whose read root is a single file works: the device pins the file's parent directory
  and the native helper reaches only that one name through it (macOS and Linux). A kernel read of a
  project narrows `AGENTS.md` to itself, and the device refused it with `ENOTDIR`, so a project's
  `AGENTS.md` never reached a run.

## 0.1.0-rc.22

### Patch Changes

- 1331f58: The device creates the XDG base directories and `Library/Caches` of its sandbox home before each
  sandboxed command: the sandbox may not create a directory leading to a protected entry (`.config`,
  `.local`, `Library`), so pnpm found no data directory there and put its store in the repository.

## 0.1.0-rc.21

### Patch Changes

- 95525fa: A sandboxed command's `HOME` (and `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
  `XDG_STATE_HOME`) is now the device's own home `<dir>/home` instead of its working directory, so
  tools no longer write their per-user state (such as a `.pnpm-store/`) into a project's repository.
  The directory is kept across commands and writable only inside the command's sandbox; asdf's global
  `~/.tool-versions` is linked into it. Escalated calls keep your own environment.

## 0.1.0-rc.20

### Patch Changes

- dbbd95b: A completed operation whose retention expired stays settled: the retention sweep drops its retained
  payload but no longer marks it unknown, which refused every later `bindInstance` ("Earlier work on
  this device is not settled") and left the device unusable after an upgrade. Journals already on
  disk recover: an earlier generation's entry past its retention with no launch identity and no
  uncleaned output is no retirement obligation. Work of a lost process keeps its launch identity past
  retention and still blocks.

## 0.1.0-rc.19

### Patch Changes

- 0e36abe: The device's owner ceiling now describes the sandbox for every profile: `outsideSandbox` (whether
  one approved call may run outside the sandbox), `network` (`open` public internet or the
  `allowedDomains` allowlist) and the project reach. Full access no longer means no sandbox: an
  ordinary Full access call gets scoped roots and the denied read roots like the other profiles, and
  only an escalated call runs outside the sandbox, within `outsideSandbox`. A new install gets
  `outsideSandbox: false` with the open network. `policy.json` moves to version 3 and an old file is
  converted once, never wider (Full access allowed becomes outside the sandbox with the open network;
  denied keeps the allowlist, and `start` prints `capybara-device ceiling set --network open`). The
  CLI is `capybara-device ceiling set --outside-sandbox on|off --network open|allowlist
  [--project-reach workspace|os-user]`; `--full-access` is gone. The wire stays device protocol 3
  until the protocol 4 cutover.
- 23bee16: The device protocol carries a scope validation failure as its own typed kind (`invalid`): the
  device answers a scope the contract refuses (such as the environment network without the device
  filesystem) with it, and the kernel raises it as a `SandboxScopeValidationError` instead of an
  untyped machine error.
- 9429b63: Linux open network (approval-only profiles).
  
  - Device: a sandboxed Linux command with the open network reaches any public name or address
    literal on any port through its operation's proxy. The proxy dials only resolved addresses the
    SDK's address-class table calls public (its Python copy is kept equal by a test), that Python
    also calls global, and that are not this host's own (nor, on a local-Docker device, the host's
    interface addresses, passed into the container). Private and LAN ranges, CGNAT, ULA,
    link-local and metadata addresses (Azure's `168.63.129.16` too), loopback, NAT64 and the
    reserved ranges stay closed, by name, literal or IPv4-mapped form; a refusal is a 403 before any
    connect, for the allowlist too. The proxy serves at most 128 connections at once. The Linux and
    local-Docker backends report `openPublic: true`. An escalated call starts from the owner's
    environment without `CAPYBARA_*` variables (`hostCommandEnv` replaces `hostBaseEnv`).
  - Protected home locations: at operation start the worker resolves each protected location under
    the home component by component (`protected-targets.ts`, shared by the platform workers),
    following dangling links, and denies every link on the chain and the final target, anchored.
  - Fake-IP resolvers: when the system resolver answers a name with an address in `198.18.0.0/15`
    (a router running a fake-IP proxy such as OpenClash), the forwarder re-resolves it through
    DNS-over-HTTPS and checks and dials the real address; if encrypted DNS fails the request is
    refused with a 403 naming the fake-IP resolver, and the fake address is never dialled. SDK:
    `SANDBOX_FAKE_IP_DNS` (RFC 8484 at `1.1.1.1`, `1.0.0.1`, `8.8.8.8`, `8.8.4.4`; one 5 s
    deadline per name; cache TTL cap 300 s, at most 256 names, complete answers only).
  - SDK (`linux-sandbox.py`): no sandboxed connect reaches a loopback listener, the command's own
    included (clients outside the sandbox reach it). `SO_REUSEPORT` and `SO_ATTACH_REUSEPORT_*`
    are refused by seccomp, and the broker never binds or listens a socket with `SO_REUSEPORT` set.
    A `symlink` named for a proper prefix of a multi-component write deny is refused. A directory
    move into a guarded prefix first renames the directory to a reserved staging name beside it,
    which no sandboxed process may write, lists and checks it there and renames it into place with
    NOREPLACE; a refused or failed step moves it back, and when that fails too it goes to a
    quarantine name and the operation ends, reported. The move holds an exclusive lock against the
    operation's other writes, waiting at most 5 s (then EBUSY). New request field `writeDenies`
    (absolute paths denied like the system spools).
  - SDK write policy: an ancestor of an anchored deny (a system spool, or a consumer's resolved
    target) never moves away, and `SANDBOX_RESERVED_NAME_PREFIX` (`.capybara-staging-`, the broker's
    staging and quarantine names) is denied to every sandboxed write, folded.
- 75d8984: macOS restricted operations now enforce the sandbox network on the resolved address: the
  operation's own proxy decides every connection and dials the address it checked. Private and LAN,
  CGNAT, ULA, link-local, cloud metadata (Azure `168.63.129.16` included), NAT64, loopback (another
  process's localhost port, `localhost` itself) and this host's own addresses stay closed in the open
  network and in the allowlist alike, for names and IP literals (an allow-listed literal gets no
  carve-out; the patched sandbox runtime's `resolvedAddressStrict`). The device reports
  `openPublic: true` on macOS; a runtime without the network patch is refused. Behind a fake-IP
  resolver (a router answering every name with `198.18.0.0/15`), the proxy re-resolves the name
  through DNS-over-HTTPS (RFC 8484) at the SDK's new `SANDBOX_FAKE_IP_DNS` endpoints, judges the real
  answer, and refuses when that lookup fails. Listening stays refused on macOS. The write rules gain
  the system persistence paths (`SANDBOX_SYSTEM_WRITE_DENIES`, now exported by the SDK) and, at
  operation start, every symbolic link on the way to a protected home location plus its final target
  (a dotfile manager's `~/.zshrc` chain), with no move of their ancestors. Only the escalated pair
  runs unwrapped, and an escalated call's environment drops every `CAPYBARA_` variable.
- f0112ea: macOS: a sandboxed command can no longer create, write, remove or rename into a path with a
  component starting with the reserved staging prefix (`.capybara-staging-`, any case), matching the
  shared SDK write policy the Linux broker enforces.
- 8bfe8f3: A logged-in machine without `policy.json` (set up before rc.58, whose `login` wrote none) no longer
  widens from no reachable host to the open network: `start` writes outside-the-sandbox off and the
  allowlist network with no host, and prints how to open it (`capybara-device ceiling set --network
  open`). Every reader (`ceiling show`, `policy show`, `status`, the running policy store) treats a
  missing file as that closed ceiling; the strict reader and the owner report still refuse it. New
  installs keep the open default.
- 0c0f51f: Device protocol 4 (approval-only profiles), a paired kernel and device release with no fallback.
  
  - SDK (breaking): `SandboxPermissionSupport` is version 2 (`boundary`, `network`, `outsideSandbox`
    instead of `fullAccess`), `DeviceOwnerCeiling` is version 3 (`outsideSandbox`, `network`,
    `allowedDomains`), `DeviceOwnerCeilingNarrowing` narrows each of them, and the strict parsers are
    `parseSandboxPermissionSupport`, `parseOwnerCeilingReport` and `parseOwnerCeilingNarrowing` (the
    interim `…V2` / `…V3` names are gone). `SandboxLimits.mode` is removed: lifecycle create and update
    carry resources and the outer network only, and `list` / `scan` take no `limits`. The policy
    summary has no `mode`, the `mode` feature is gone, and a `policy` op that adds hosts or carries a
    `mode` is refused (`POLICY_ADD_REFUSED`: widening happens only on the machine).
    `DEVICE_PROTOCOL_VERSION` is 4 and `LEGACY_DEVICE_PROTOCOL_VERSION` 3.
  - Device: the hello, `policy` frames and answers carry the version 3 owner report and the version 2
    support report; the `policy` op refuses `add` and `mode` and writes nothing; `status` shows the
    sandbox network and the outside-sandbox setting; the login token field is `outsideSandbox`. A
    protocol 4 program facing an older deployment says the deployment must be upgraded.
  - Kernel: refuses protocol 3 programs with 426 and an update instruction; reads the new owner and
    support reports (a machine without a protocol 4 report fails closed); never sends `add` to a
    local device: the device page's add is refused with the machine command, and an approval's
    "always allow" for a host becomes a grant for the run. The facts field `fullAccessCeiling` is
    `outsideSandboxCeiling`.
  - Testing: the conformance suite reads `outsideSandbox` and accepts the scope contract's refusal of
    a restricted environment-network operation.
- 4a137ef: README: describe the approval-only profiles (the device sandbox, the ceiling CLI and protocol 4).
- ca6929a: Linux restricted execution: a directory move into a guarded place (`.claude`, `.config`, …) can no
  longer slip between another operation's write check and its effect.
  
  - Every restricted operation of a device now shares one files lock: an `flock` on a private file
    outside every sandbox (the device's state directory on a host, the container's `/dev/shm` for a
    local-Docker device). Each brokered write holds it shared from its check to its effect; a guarded
    directory move holds it exclusively (still EBUSY after 5 s). The launcher takes the lock as an
    inherited descriptor (`filesLockFd`, optional for other consumers) and refuses one inside a
    granted root; the restricted command never holds it.
  - After each descriptor-relative create or rename (mkdir, mknod, open with O_CREAT, symlink, link,
    rename, the staged move's final rename) the broker checks where the parent sits now; an entry
    that landed at a denied path is undone and refused, and an undo that fails ends the operation.
    Truncation (O_TRUNC, truncate) waits for that check.
  - Restricted native writes (Write, Edit) the device's Linux agent makes itself take the same lock
    shared from their check to their effect, and the native helper checks every directory and file
    it creates again at its parent's current place (Linux), undoing and refusing one that landed at a
    protected path.
- 62e0943: The macOS backend reports running outside the sandbox as runtime support only, like the Linux
  backends: the owner's `ceiling set --outside-sandbox` switch reaches the deployment in the owner
  report. Before, an owner who kept it off saw escalations refused as a runtime limit (and the device
  page showed the cloud text), and turning it on took effect only after the program restarted.
- b3efd57: A restricted macOS command sends private, link-local and loopback destinations to the operation's
  proxy too (the sandbox runtime's `NO_PROXY` is unset inside the sandbox), so a LAN request gets the
  proxy's 403 instead of a bare "Couldn't connect to server" from a connect Seatbelt refused.
- b3efd57: A restricted macOS command trusts what the system trusts: the sandbox lets it look up the per-user
  `com.apple.TrustEvaluationAgent`, which Apple's LibreSSL (`/usr/bin/curl`, the Command Line Tools'
  `python3`) asks when `/etc/ssl/cert.pem` lacks a chain's anchor. Sites anchored at newer roots
  (example.com) no longer fail with "unable to get local issuer certificate". `trustd` stays closed.
- 2a99a98: Sandboxed commands no longer read mise's configuration directory (`~/.config/mise`, whose
  `config.toml` may hold tokens); a mise-managed tool still runs from its data directory with a
  project pin or the global `~/.tool-versions`.
- 7f7db5f: The sandbox never writes the PATH-shim directories a later shell runs programs from:
  `~/.local/bin` and `~/.cargo/bin` join `SANDBOX_MANDATORY_WRITE_DENIES`, and the new
  `SANDBOX_HOME_WRITE_DENIES` (`~/bin`, anchored at the owner's home, checked with
  `isSandboxHomeWriteDenied`) is denied by the device workers and never proposed by the kernel.
  `cargo install` and similar installs into those directories need a per-call escalation.
- 7f7db5f: A sandboxed command no longer reaches another process's UNIX socket inside its write roots. The
  Linux broker connects a pathname UNIX socket only when the operation bound it itself (its dev and
  inode recorded at the brokered bind), so a user D-Bus, a rootless `docker.sock`, ssh-agent or tmux
  in a granted directory, or `~/.docker/run/docker.sock` under a project bound at the home, stays
  unreachable. As defence in depth the kernel's candidate builder and admission and the device's root
  check refuse a write root that is a system runtime or socket directory (`/run`, `/var/run`,
  `/private/var/run`, `/dev`, `/proc`, `/sys`, `/tmp` and `/private/tmp` themselves, known socket
  directories such as `/tmp/tmux-<uid>`): new SDK `sandboxRuntimeDirectoryOf` and
  `SANDBOX_RUNTIME_DIRECTORIES`. The permission conformance gains the `foreign-unix` check.

## 0.1.0-rc.18

### Minor Changes

- bd2ac1a: A running `capybara-device` answers on a local control socket (`<stateDir>/control.sock`, mode
  0600): live status, running operations, status events, drain and stop. `status --json` adds
  `control` and `live`.
- 10e7317: `login --json`, `ceiling show --json` and `service status --json` print machine-readable output so
  a desktop app can drive the CLI. `login --json` writes one JSON event per line to stdout (human
  lines go to stderr) and opens no browser.
- 0a56636: Keep-awake: `policy.json` gets `keepAwake` (`off`, `while-busy` default, `connected`). While it
  applies, the program holds an idle-sleep assertion (`caffeinate` on macOS, `systemd-inhibit` on
  Linux). New command `capybara-device keep-awake [show | off | while-busy | connected]`; the live
  status adds `keepAwake` and `lastWakeAt`, and a wake from sleep is logged.

## 0.1.0-rc.17

### Patch Changes

- ecaf6da: File transfers no longer slow down or fail as reads accumulate. The operation journal keeps a
  native read's outcome without its bytes (a retry after a restart reports an unknown outcome); the
  read bytes held in memory for retries are bounded at 64 MiB, the oldest given up first; and a
  write's admission hash takes its bytes as one sha256. `CAPYBARA_DEVICE_DEBUG_TIMINGS=1` prints
  per-stage transfer timings to stderr.

## 0.1.0-rc.16

### Patch Changes

- 387c309: macOS: a command's process group that holds only dead members (zombies not yet reaped) no longer
  fails the call or the stop. Darwin answers the group signal with EPERM there instead of ESRCH; the
  worker now checks for a live member before treating EPERM as a failure, so an aborted or finished
  command completes and a stop reports `stopped` instead of `cancel-pending`.

## 0.1.0-rc.15

### Minor Changes

- 7f86c80: Permission profiles are active: the kernel and `capybara-device` speak device protocol 3 only,
  every builtin enters a device through the managed operation route, and each run records its
  permission context. A restricted profile also reads the instance's staged skills root
  (read-only); the working root comes from the held instance's committed roots; an instance gone
  after a dispatched operation keeps the outcome unknown and is rebuilt for the next call; a run
  another member triggers in an owner's conversation runs without the owner's device. A
  `GenerateImage` call with `file_path` takes the same permission review as `Write`: an outside
  directory is asked about (or reviewed) and granted for that call only. The testing helpers run on
  the activated kernel.
  
  The old public permission inputs are gone. The config key `devices.autoMode` and
  `CAPYBARA_DEVICES__AUTO_MODE` now fail validation with a message that names `devices.fullAccess`
  and `capybara config migrate-permissions`. The admin settings no longer read or write
  `devicesAutoMode`, and the org settings no longer read or write `autoMode` (including
  `deployment.autoMode`); use `devicesFullAccess` and `fullAccess`. The refusals are renamed
  `org.full_access_not_allowed` and `deployment.full_access_not_allowed`. Stored old keys are still
  converted by the permission configuration publication.
  
  Kernel: the old background launcher is gone. A background `Bash` task starts, is polled, stopped
  and read only by its exact device reference; no session-id script runs any more. Tasks left from
  the old launcher are handed to the legacy retirement and never signalled or read live. A refused
  background start, and an old task's failed launch, are reported in actionable words instead of
  the device's raw message.
  
  `capybara-device` drops its protocol 2 surface: the old connection and dispatch (`killTagged`,
  `killAll` and unscoped operations are refused as unknown), the host and switching executors, the
  daily `capybara-device mode` command (use `capybara-device ceiling set`), the Docker executor's
  own commands and its startup marker reaper (the container now only hosts permission operations),
  and the last-good fallback of a broken `policy.json` (it is refused until fixed).
  Under protocol 3 the local `commands.log` records each exec and background start again (tag,
  account, conversation, restricted or full isolation, exit code, the grants' source; never the
  command or its environment) and every policy change from the deployment or the CLI.
  Upgrading from a protocol 2 `capybara-device`: processes the old auto mode left running are not
  searched for; restart the machine or kill leftovers from before the upgrade. A Docker-mode
  device's old container is recreated at its first operation (a container format version), and a
  container found without its bridge is recreated, never reconnected.
  
  The kernel never kills device work broadly any more: a crashed holder's operations are revoked
  exactly (owed in the outbox before its record is forgotten, so a failed revoke is retried), and a
  resumed, failed-update or quarantined instance revokes its started-or-unknown operations instead of
  `killAll`; no stored background session id is signalled after a resume or a rebuild.

### Patch Changes

- c30ec7c: `commands.log` records an approved per-call sandbox escalation as `isolation: "full"` with
  `grantSource: "call approval"` (decided by the operation's reach, never the command text).
- 86b1422: `capybara-device`: on macOS, a restricted command whose write root contains an owner-denied path
  (a project bound at the home directory, an approved `cd ~`) can no longer write the denied secret
  paths (`~/.ssh`, `~/.aws`, `~/.netrc`, …) or the device's own state directory: their files cannot
  be written, created, renamed or deleted, and the directories cannot be moved, removed or replaced
  by a symbolic link. Before, those paths were only hidden from reads. On Linux such a grant stays
  refused, and the refusal now names the root and the denied path and says to run from a narrower
  directory.
  
  A `capybara-device` newer than its deployment no longer tells the person to upgrade the program
  when the deployment refuses it as outdated (HTTP 426): it reads the deployment's device protocol
  from the refusal and, when the deployment's is older, says to upgrade the deployment first.
  
  The macOS restricted self-check first proves that a granted file reads: a read probe that fails
  for any reason no longer counts as a refused read.
- 0ce1ab0: `capybara-device`: an aborted or timed-out restricted command on macOS always completes. A
  descendant that left the command's process group (`fork` + `setpgid`) could hold its output pipe
  open, so the call never ended and the operation worker, its proxy and its private temporary
  directory stayed behind. Cancellation now stops and kills the command's descendants found by
  parent pid (including those in another group or session; one already reparented to launchd is
  not found), and once the owned group is gone the worker closes the pipes after a short grace.
- 413c495: `capybara-device`: restricted commands and file operations on macOS (Request approval, Approve
  for me) can no longer read files outside what they were granted. Before, every parent directory
  of a granted root, `/` included, was opened for reading with its whole subtree, so a restricted
  command could read almost any file of the machine except the denied secret paths. Reads are now
  limited to the granted roots, the system and developer tool directories (`/System`, `/usr`,
  `/bin`, `/sbin`, `/private/etc`, Homebrew, Xcode and the Command Line Tools, `/Library/Apple`,
  `/Library/Frameworks`, installed JDKs, the time zone data), the version managers' data and a few
  exact paths (`/tmp`, `/var` and `/etc` links, the random and terminal devices, the Xcode
  selection, license and tool cache); parent directories can still be passed through but not
  listed. The restricted self-check now also proves that an ordinary file it never granted stays
  unreadable, and reports restricted execution unavailable otherwise.
  
  Restricted commands and background tasks on macOS also get a working temporary directory again:
  each gets its own empty, private one (`TMPDIR`, `TMP`, `TEMP`), removed when it ends (a crashed
  device's are removed at the next launch). The runtime used to point `TMPDIR` at a shared
  `/tmp/claude` the device refuses, so `pnpm`, `cc`, Python's and Node's temp files failed. `mktemp`
  without a template still writes to macOS's shared user temporary directory, which stays closed:
  pass `"$TMPDIR/x.XXXXXX"`.
- cba5078: `capybara-device`: restricted commands on macOS and Linux hosts find version managers again
  (asdf, nvm, pyenv, rbenv, mise, volta, sdkman, rustup). Their variables are set from the device's
  real home and environment, as the protocol 2 OS sandbox did, and the directories they name are
  granted read only, with asdf's global `~/.tool-versions` as a single read-only file; nothing
  that is `/`, is, lies under or holds an owner-denied path is granted.
  Commands in the local-Docker container keep the image's home.
- 3cb0cf5: Kernel: the `device.auto_mode_not_allowed` refusal is gone with the protocol 2 machine-mode check
  (a protocol 3 device's owner ceiling refuses with `device.full_access_not_allowed`). A device held
  by the legacy retirement (`device.unavailable`, `device.restart_required`,
  `device.recreate_required`, `device.replace_required`) now tells the model what clears it instead
  of the inactive-provider text. Messages that named the removed `capybara-device mode` command name
  `capybara-device ceiling set` instead.
  
  `capybara-device`: unused protocol 2 helpers (the sandbox-runtime config, the network violation
  parser, host file access) are removed. Design: the `KeycapCommand` example names
  `capybara-device ceiling set`.
  
  The device sign-in token response names its field `fullAccess` (was `autoMode`; same values
  `allowed` / `off`), and `capybara-device login` reads it to say that the org does not allow Full
  access. A kernel and a device program upgrade together.

## 0.1.0-rc.14

### Minor Changes

- 429e837: Stage durable permission operation admission, fresh native operation facades and validated protocol adapters. Protocol activation remains gated on the coordinated caller and background migration.
- 9777d14: Replace the local policy's `mode` with a version-2 owner ceiling (`ownerCeiling: {fullAccess,
  restrictedProjectReach}`): old `mode: auto` converts exactly to Full allowed with OS-user reach,
  `mode: sandbox` to neither; `start` converts once under the policy lock and any write converts.
  The strict reader only trusts a version-2 file. New `capybara-device ceiling show|set`: setting
  needs both fields, narrowing applies directly, widening needs `--yes` or a confirmed prompt.
  Stage authenticated owner reports for protocol 3: the `owner-report.json` sequence sidecar,
  `parseOwnerCeilingReportV3`, and the report on policy frames, policy answers and applied policy
  statuses; a staged `policy` op may only narrow the owner ceiling and reconciles live work before
  answering. Protocol 2 and its `mode` summary are unchanged.
- 7a4762b: Stage a private macOS operation backend with strict owner-ceiling intersection, immutable workers,
  pinned native helpers and durable exact-execution supervision. Keep wire version 2 and current
  executors unchanged; restricted capability remains unavailable pending adapter acceptance and
  coordinated protocol, policy-reconciliation and background activation.

### Patch Changes

- 2256b24: The device hello can carry the host's OS boot identity (`bootId`; SDK `DEVICE_BOOT_ID_RE`,
  `isDeviceBootId`): `capybara-device` reports Linux's `boot_id` or macOS's boot session UUID (nothing
  otherwise) on the active and the staged hello. The kernel records it per machine from
  authenticated hellos only (a hello without one clears it); a local legacy retirement obligation keeps the boot its machine last
  reported and resolves once a current machine of the device (a re-login counts) reports another boot
  (the computer restarted). An obligation without a recorded boot never resolves by itself; the same
  boot from a new credential, a stale or replayed boot and a revoked machine are no evidence. A local device waiting for that restart
  answers `device.restart_required` ("Restart this computer to finish the upgrade").
  One whose computer never reported a boot identity answers `device.replace_required` (delete the
  device and connect the computer as a new one).
- 527c6a3: The published device package is now self-contained: packing bundles its whole runtime closure
  (the SDK, the patched sandbox runtime, ws and their dependencies) into `dist/node_modules`, byte for
  byte, and declares no dependencies, so an install gets exactly the bytes its runtime manifest names.
  The pack scripts run with `node --experimental-strip-types`.
- 124eb1f: Staged protocol 3: the device binds an instance generation only through the authenticated
  `bindInstance` request. It checks its stored previous binding, verifies the installed manifest and
  refuses while another generation's work is live or uncertain, then writes the binding durably
  before enabling that generation's operation backend. An unbound session admits no operation; a
  restart recovers the same generation's journal only when the installed runtime is unchanged. The
  kernel names as previous binding only one the current machine acknowledged.
- 427f193: Linux and local-Docker operation backends for permission profiles (dormant: reachable only through
  the staged protocol 3 path). On Linux hosts the device runs restricted commands through the SDK's
  Landlock and seccomp-broker launcher on pinned root descriptors, with every filesystem write
  brokered and the mandatory write denies refused, and network none or an allowlist served by a
  token-protected proxy owned by the operation (CONNECT to ports 80 and 443 and plain requests to
  port 80 only, globally routable addresses only). Native file work uses the SDK helper on pinned descriptors and refuses
  owner-denied paths (compared by real path too), link targets and the mandatory write denies; Full
  access runs as the OS user without restricted filters. The agent runs from inline source and
  executes the SDK runtime only from sealed memfds whose digests it checked. Background work,
  retained output and exact cancellation share the macOS supervisor; cancellation works without
  pidfds too, an abort escalates like a cancel, and a lost agent's recorded session (SID and start
  time) is reaped, also by the next device process. Restricted support is the launcher's own probe:
  an unsupported kernel, ABI, architecture or Python below 3.9 fails closed. A local-Docker device
  runs the same agent in its container. The macOS worker now enforces the same write policy through ordered Seatbelt regex rules (the
  pnpm patch of `@anthropic-ai/sandbox-runtime` accepts `writeRegexRules`): case-insensitive denies,
  the gitdir allowlist, no bare-repository `HEAD`, no forged repository, no `.git` and no directory
  holding a kept `HEAD` moved away, each write root matched in every spelling Seatbelt may see; git keeps working inside submodules,
  and the worker removes an empty `.git/sequencer` after a restricted command.
  The README recommends `git config --global safe.bareRepository explicit` as defence in depth.
- e6c338b: The macOS operation backend accepts the runtime bundle that also carries the Linux launcher and
  picks the native helper by name.
- 2b2e132: A restricted macOS worker no longer loads the sandbox runtime from the install by path. The
  verification a binding relies on (`verifyInstalledRuntime` with `stageIn`) copies the exact bytes
  it hashed into a private, content-addressed directory of the state directory and seals that copy;
  workers import only from it, and only when its runtime hash is the one the binding attested (the
  backend's `runtimeHash`). Each launch checks that the installed closure still holds the verified
  bytes and that the copy is untouched: a changed byte, a replaced file, an added file or a link swap
  (an in-place `npm update` while the service runs, say) refuses the launch with a typed unsupported
  error until a restart or rebind verifies the runtime again. Sandboxed JVMs get the staged proxy
  agent, and a runtime package declaring peer or optional dependencies is refused at verification.
- f241880: The device package now ships a canonical installed-byte manifest (`dist/runtime-manifest.json`,
  written by `tools/runtime-manifest.ts` at pack time from the emitted modules, the inline helper
  sources and the installed sandbox runtime closure) and a private verifier that re-hashes the
  installed bytes and the interpreter environment before attesting a runtime identity. Nothing uses
  it on the active protocol 2 path yet.
- 000b0fe: Prepares the device side of protocol 3 (dormant: protocol 2 still runs until the protocol constant
  changes). `start` builds the instance binder with one operation backend per bound generation
  (macOS, Linux or the device's container), attested to the binding's runtime hash and verified with
  the runtime staged in the state directory; one session state per machine credential with the
  credential's reconnect grace; a drain that waits for the owned work and the held answers; every
  end of the program (stop, machine stop, revoked, replaced, outdated) exact-stops the owned
  operations and names any stop still pending. A bind that passed its other checks, or a create,
  exact-stops the older generation's background tasks. macOS reports restricted support only after a
  real worker on the verified runtime passes a write, read and network self-check, retried after a
  transient failure; a docker-mode device attests its container's image id.
- a4eea48: The dormant protocol 3 session keeps one state per machine credential (a credential change drops
  the old state and its held answers), requires the reconnect grace explicitly, holds at most 64
  answers while no socket is ready (expired ones are swept on each hold), and refuses `bindInstance`
  while draining; status, reads, tails and stops are still served. Protocol 2 stays the live wire.
- cdf5abd: Staged instance binding (fix round 1): one operation supervisor owns a device's journal at a time,
  so binding a new generation drains the old backend, re-checks unsettled work after its last await
  and disposes the old supervisor before the new one reads the journal. Bindings are stored per
  device with the machine credential; the kernel names as previous the last binding it committed for
  the machine, so a lost answer, a re-login or a shared state directory no longer deadlocks the
  chain. Old binding records are pruned; the environment fingerprint covers every module the Python
  helpers import.
- e366658: Staged instance binding (fix round 2): a binding compares the environment fingerprint with the
  device's latest installed binding, so an environment change across a generation whose answer was
  lost still resets Full consent; a binding committed before a re-login follows the active machine
  before it is sent. The bundled device runtime carries the Apache-2.0 modification notice of the
  patched sandbox runtime and refuses optional or platform-specific packages.
- Complete dormant managed output transport with strict positional ranges, authenticated connection capacity negotiation, and original admitted execution grant provenance. Protocol 2 remains active pending the coordinated runtime cutover.
- 28ff1e5: Owner report fixes: a late, lower-sequence report from a policy frame, answer, status or bind
  answer is ignored instead of blocking the device (only a hello regression or a conflict blocks);
  unblocking with the same Full permission resets no consent; every carrier records its connection.
  The cloud owner-ceiling PATCH is refused until the device's permissions are migrated, and widening
  also checks the provider. Platform, org and publication Full-off writers revoke running restricted
  work outside the machine's roots; working roots outside the workspace follow the project reach.
  `capybara-device login` resets the owner-report sequence; `ceiling set` decides widening under the
  policy lock; `ceiling show` and `mode` explain the project reach on the current protocol.
- d174573: Retain managed macOS background output in an exact-reference private spool and a separate ordinary artifact, with bounded positional reads, durable checkpoints, explicit output credit, and sticky collector-failure cancellation.
  
  Preserve immutable read snapshots, exact cancellation ownership, conservative journal recovery after failed publication, and the restricted worker's artifact write exclusions.
  
  Require durable final journal decisions before acknowledgment and independently validate and finalize indeterminate commits during recovery, preserving sticky faults and cancellation tombstones.
  
  Merge cancellation evidence monotonically and keep owned stop/revocation and failure-credit release independent of blocked journal and deferred fault-control writes.
- 3ef9ae9: Stage graceful drain for the protocol-3 session: a draining device refuses new admissions but keeps
  serving exact status, output reads, tails, stops, revocation and retries of already admitted
  operations. The drain finishes only when in-flight requests and everything the supervisor owns
  (acknowledged tasks whose start request already answered, output collectors, pending exact
  cancellations and deferred persistence) have settled; a timed-out drain reports what is pending and
  the device is not reused. The owner watcher now also stays on while an exact cancellation settles.
  Protocol 2 is unchanged.

## 0.1.0-rc.13

### Patch Changes

- fb9afe0: Carry current mode ceilings on local stat and readFile requests so project context loads before
  any command and reads cannot inherit a stale wider command decision. Device protocol v2 requires
  a matching kernel and device upgrade; existing credentials and device files remain valid.
- Updated dependencies [5408b24]
- Updated dependencies [fb9afe0]
- Updated dependencies [5408b24]
- Updated dependencies [5408b24]
  - @capybara-hq/plugin-sdk@0.1.0-rc.25

## 0.1.0-rc.12

### Minor Changes

- 19506a3: The device answers `list` (one directory's entries) and `scan` (directories holding `.git` or
  `AGENTS.md`, at most two levels down) so the deployment can offer a device's projects, announces the
  `projects` feature, and reports the owner's home in its hello. Each request is read in the mode it
  would run in now (the owner's choice cut to the ceiling the request carries): auto mode reads with
  the owner's rights, sandbox mode reads only the workspace through the sandboxed helper (killed with
  its process group when the request is cancelled, even while it is still being spawned), and a
  docker-mode device reads only its container's workspace. A scan reads at most 500 directories, skips
  hidden directories and the SDK's `DEVICE_SCAN_SKIPPED_DIRS` / `DEVICE_SCAN_SKIPPED_BASE_DIRS`, and
  follows no symbolic links. Both work while the device directory is gone (null / `[]`), and neither
  recreates a removed workspace, so a lost workspace stays gone. The device keeps no project list of
  its own.

### Patch Changes

- Updated dependencies [ed795c4]
  - @capybara-hq/plugin-sdk@0.1.0-rc.24

## 0.1.0-rc.11

### Patch Changes

- 58a1594: The login service tells the truth. Exit 0 now means a deliberate stop (logout, a revoked
  credential, drain, not logged in) and the macOS agent restarts only failing exits (`KeepAlive {
  SuccessfulExit: false }`); a deployment that needs a newer program (426) exits 1, so an upgrade in
  place recovers. `stop` refuses only when the service runs the program it would signal, `service
  start` refuses next to a terminal program, and a pid file is trusted only when `ps` shows this
  program started before it. `service status` separates not installed, not loaded, exited (see
  `service.log`) and running, and compares with the package the service file runs; `service
  stop|restart` report a service that stayed loaded or did not come back. The policy summary reports
  the owner's mode, file operations without the OS sandbox wait for a fresh command decision, and
  `login` checks the OS sandbox before writing a sandbox policy and words its lines for Docker.

## 0.1.0-rc.10

### Minor Changes

- 529b01e: `capybara-device service start|stop|restart` control the login service without knowing launchctl or
  systemctl, and `service status` now names the version the running program uses: when it is older
  than the installed package (a daemon left over from before an upgrade) the third line says
  `installed <v> — restart it: capybara-device service restart`. `stop` unloads the service instead of
  signalling a program the restart policy would bring back, so the top-level `stop` now refuses while
  a login service is installed. The pid file records the running version (`{pid, version,
  startedAt}`); one written by an older program reads as version unknown.

## 0.1.0-rc.9

### Minor Changes

- f3c29f5: Auto mode: a device runs commands in one of two modes, `auto` (the default for a new login when the
  organization allows it: as the owner, with every command reviewed by the deployment; a fresh login
  in an auto-forbidden organization writes sandbox mode) or `sandbox` (today's strict
  `sandbox-runtime` profile). `capybara-device mode [auto|sandbox]` shows or switches it; `policy`
  loses `set tier|isolation|localhost|remoteGrants` and keeps `show` and the allowlist commands;
  `status` prints the mode. In auto mode file operations reach any absolute path on the machine. A
  legacy `policy.json` (`isolation: none` or `tier: open`) migrates to auto, anything else to
  sandbox, and `start` says so once. The policy op may only narrow to `sandbox`; a deployment may
  never turn auto mode on. When the OS sandbox is unavailable the device still serves auto mode, and
  sandbox mode refuses every command with the reason (and refuses the `mode sandbox` switch) instead
  of running unsandboxed.

### Patch Changes

- Updated dependencies [caa4575]
  - @capybara-hq/plugin-sdk@0.1.0-rc.22

## 0.1.0-rc.8

### Patch Changes

- f77f60c: A restarted kernel or web no longer leaves the device offline until someone bootstraps the login
  service by hand. The macOS launch agent now uses unconditional `KeepAlive` with a 30 s
  `ThrottleInterval`, so a clean exit restarts the program instead of leaving the agent down. The
  reconnect loop backs off exponentially with jitter, capped at 60 s, never gives up on a connection
  failure, resets after a connection stays up, and reports each distinct failure once instead of
  every attempt (the same failure at most once a minute). `capybara-device service install` boots an
  existing agent out before writing the new plist and bootstraps it afterwards, so a reinstall picks
  up the new file; `capybara-device service status` reports whether the agent is loaded and the
  program running.
- Updated dependencies [f78281b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.21

## 0.1.0-rc.7

### Minor Changes

- 76828c0: Device policy ops carry an op id. The device protocol's `policy` op now requires `opId` (non-empty,
  no `:`, at most 128 characters); the new `policyStatus` op asks a device what became of an op id
  (`applied`, `refused`, `started` or `unknown`, with its policy summary now); a hello may carry
  `recentOps`, the outcomes of the latest 100 policy ops; the new feature `policyOpId` announces all
  three. `capybara-device` logs each policy op in `policy-ops.json` next to `policy.json` (`started`
  before the change, then `applied` or `refused`; the last 100 kept), answers a repeated op id from
  that log without applying it again, and reports the log in every hello. The kernel sends its op id
  with each `policy` op.
  
  The SDK's hello parser keeps one `recentOps` entry per op id (the last one listed). `capybara-device`
  keeps a refusal's message in the log cut to 500 characters, never logs an applied op as refused
  when releasing the policy lock fails after the write, and keeps an op the log already says was
  applied as applied.

### Patch Changes

- a6d073a: A background task on macOS keeps its launch's network permissions until its process group ends; it lost them (proxy 403) as soon as the launch returned.
- Updated dependencies [76828c0]
  - @capybara-hq/plugin-sdk@0.1.0-rc.20

## 0.1.0-rc.6

### Patch Changes

- d3f5836: At tiers `dev` and `open`, sandboxed commands may write `.git/config`, so `git init`, `clone`,
  `config` and `remote add` work in OS mode. `.git/hooks` stays unwritable at every tier (now also
  when the program runs from a directory that does not contain the device's roots), init and clone
  use an empty template, and `strict` keeps `.git/config` unwritable.
- 873dc2c: Sandboxed commands no longer get `npm_config_store_dir`, which made every npm command warn
  `Unknown env config "store-dir"`; pnpm 10 has no other variable for its store, so it stays at
  pnpm's default under the command's HOME.
- 67e6ad5: A local OS-sandboxed device now kills what a foreground command leaves running (`server &`,
  `nohup …`) when the command ends, by its process group and by a per-command marker for processes
  that left the group. Inside the sandbox no later command could signal them, so they leaked. A
  background task launch, whose command starts with the new `BACKGROUND_LAUNCH_LINE`
  (`@capybara-hq/plugin-sdk`), keeps what it starts. The `Bash` description tells the model to use
  `run_in_background` for servers and watchers.
- cb0be5f: `capybara-device service install` on macOS waits until `launchctl bootout` has really removed the
  old agent before `bootstrap`, and retries a bootstrap that fails with error 5 (Input/output error),
  with a clear message when it keeps failing. On Linux a reinstall restarts the unit. `drain --wait
  [--timeout <seconds>]` returns once the program has exited.
- Updated dependencies [67e6ad5]
- Updated dependencies [e76028b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.18

## 0.1.0-rc.5

### Patch Changes

- 8471657: A local policy change made on the machine (`capybara-device policy ...` while the service runs, a
  flipped localhost proxy guard, a new tier ceiling) reaches the deployment at once: the device
  pushes its new summary in a `policy` frame (new in the device protocol), and the kernel stores it
  as it stores the hello's, so the device page and the next `device_paths` line show it.
- 204a7ed: Version managers work inside the OS sandbox: asdf, nvm, pyenv, rbenv, mise, volta, sdkman and
  rustup get their data directories under the real home (read only) instead of the workspace HOME.
- Updated dependencies [8471657]
- Updated dependencies [a3ca5ef]
  - @capybara-hq/plugin-sdk@0.1.0-rc.17

## 0.1.0-rc.4

### Minor Changes

- 99d2fe8: Sandbox tiers in OS and Docker mode. A command runs at the device's tier (`policy set tier
  strict|dev|open|default`) cut to the organization's ceiling: `dev` adds the dev hosts preset to
  the network, package caches under `<dir>/cache/`, and on macOS local servers (unless a local
  forwarding proxy is detected; `policy set localhost allow` overrides) and unix sockets under the
  device's directories and a short socket directory that `TMPDIR` and `MAC_CHROMIUM_TMPDIR` point
  at; `open` reaches anything the organization allows and needs `--yes`. A tier change reaches the
  sandbox at the next command. Docker mode sizes `/dev/shm` per tier and opens the bridge only for
  explicit local domains or tier `open`. The proxy guard runs again every 30 seconds (before the next
  command) and, on macOS, counts a check that fails as a proxy found. A local tier change turns the
  sandbox back on for a device set to run without one. `policy show` says what the tier gives on this machine, and
  `start` prints a notice for a legacy `network: "open"`.
- 579b956: Accept owner-approved network changes from the deployment. `policy.json` gains `network`
  (`allowlist` default, or `open`: commands reach what the organization allows) and `remoteGrants`
  (`owner` default, or `off`: the device refuses every widening from the deployment). The new `policy`
  operation adds or removes allowed domains and switches `network` (narrowing always accepted, every
  host validated, written under the lock); a run's or task's granted hosts join a command's list
  within the organization's egress. In OS mode exec results report the refused hosts; the hello
  announces `networkReport` / `policyOp` and a summary of the local policy. The local command log
  records each change from the deployment, refused attempts and each command's grants. A
  Docker-mode device refuses widening from the deployment (it cannot limit single domains).
- 6cd651b: `capybara-device policy set network open` turns off the device's own network limit (commands
  reach what the organization allows) after printing the risk: it needs `--yes`, or an answer of `y`
  on a terminal; without a terminal and without `--yes` it exits with status 2 and a hint.
  `set network allowlist` is always accepted. `policy set remoteGrants owner|off` decides whether
  the device owner may widen the network from the deployment.
- 8fa0e32: `policy.json` replaces `network` with `tier` (absent = the organization's default), `isolation`
  (`sandbox` by default) and `localhost` (`auto` by default). The old keys `network`,
  `allowLocalBinding` and `allowUnixSockets` are ignored and dropped on the next write; a policy with
  tier `open` behaves as the old `network: "open"`, every other tier as before.
- 5d6f865: A device in OS mode runs commands without a sandbox when its owner sets it on the machine
  (`capybara-device policy set isolation none`, with tier `open`; the risk text is shown and needs
  `--yes` or a `y` at the prompt). Below tier `open`, or when the deployment does not allow the
  command to run unsandboxed (`limits.allowUnsandboxed` not `true`), such a device refuses commands,
  naming why; a command whose sandbox is turned back on while it starts is refused too, and an
  invalid `policy.json` turns the sandbox back on. The
  deployment can never turn the sandbox off: the `policy` op accepts only `isolation: "sandbox"`, and
  a higher tier only under `remoteGrants: "owner"`. The hello announces the `tiers` feature, the
  policy summary reports the tier the device runs at, and the local command log records each
  command's tier and isolation.

### Patch Changes

- 4ce2efa: Explain blocked network access: in OS mode a refused domain gets a reason from the proxy, and each
  command's stderr ends with a trailer naming every refused host and the layer that refused it (this
  device's allowed domains, the organization's allowlist, or a private address). Local policy changes
  apply at the next command without a restart (an invalid `policy.json` keeps the last valid policy),
  writes take `policy.json.lock`, and `capybara-device policy add|remove allowedDomains <host>` edits
  the list one host at a time.
- Updated dependencies [2682d5f]
- Updated dependencies [2e52ca1]
- Updated dependencies [8fa0e32]
- Updated dependencies [95fc4b0]
  - @capybara-hq/plugin-sdk@0.1.0-rc.16

## 0.1.0-rc.3

### Patch Changes

- 7f14dc0: After `capybara-device login`, say to run `capybara-device start` (or `service install`) to bring
  the device online; the upgrade message names the `next` dist-tag before 0.1.0.

## 0.1.0-rc.2

### Patch Changes

- ec79610: One name: devices. The program says device everywhere: `credential.json` holds `deviceId` (a file
  from an older version is unusable: run `capybara-device logout` and log in again), the default
  directory is `~/capybara-device/<deviceId>`, the sign-in follows the kernel's `device_sign_in.*`
  error codes, and `status` prints `device`. SDK doc comments say device instead of environment.
- Updated dependencies [ec79610]
- Updated dependencies [d495d7d]
- Updated dependencies [18defa0]
- Updated dependencies [0a35407]
- Updated dependencies [cf93278]
- Updated dependencies [199f895]
  - @capybara-hq/plugin-sdk@0.1.0-rc.9

## 0.1.0-rc.1

### Minor Changes

- 812318c: New package `@capybara-hq/device`: the `capybara-device` program with `login`, `logout`, `status`, `start`, `stop`, `drain` and `policy`: the connection to the deployment, operation dispatch, results kept across reconnects, a local command log, and the OS sandbox mode (every command inside `@anthropic-ai/sandbox-runtime`: writes only under the environment directory, secret paths unreadable, network limited to the local policy intersected with the environment's egress). The plugin-tools dependency check can hold a package to the plugin-sdk-only boundary (`deviceDirs`).

### Patch Changes

- 616cc33: `capybara-device` gains Docker mode (commands run with `docker exec` in one container per environment from the published sandbox image, the environment directory mounted at `/workspace`, `/skills` and `/tmp`; no network unless the effective egress allows some, with no domain allowlist) and `service install|uninstall` (a launchd agent on macOS, a systemd user unit on Linux).
- Updated dependencies [c505b45]
- Updated dependencies [ebbfeb5]
  - @capybara-hq/plugin-sdk@0.1.0-rc.6
