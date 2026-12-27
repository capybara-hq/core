# writing-device-providers: Provider contract, command identity, and owner consent

Part of [SKILL.md](../SKILL.md).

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
with [no time limit](../../../../docs/superpowers/specs/2026-12-15-device-grants-without-duration-design.md).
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
