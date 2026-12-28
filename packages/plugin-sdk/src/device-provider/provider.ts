import type { HostServiceStop, ServicePlacement, TreeStop } from "../device-controls.js";
import type { LowerCeiling, MachineConsent, OperationRules } from "../device-rules.js";
import type { ServiceAdmission } from "../device-service.js";
import type { DialInHandler } from "../dial-in.js";
import type {
  ServiceNetworkAck,
  ServiceNetworkRoute,
  ServiceNetworkSnapshot,
} from "../service-network.js";
import type { ExecRequest, ExecResult, ExecStatus, ExecTail } from "./exec.js";
import type {
  DeviceFence,
  DeviceProviderDeclarations,
  FileSystemHandle,
  SandboxHandle,
  SandboxLimits,
} from "./handles.js";
import type { DeviceRef, DeviceReport } from "./report.js";
import type { DeviceServiceSpec, DeviceServiceStatus, DeviceStream } from "./service.js";

/**
 * The `device-provider@2` implementation (provided by a device plugin such as Docker, E2B or the
 * local machine relay).
 *
 * **Declarations.** {@link DeviceProvider.declarations} says what the provider enforces; the kernel
 * checks it at registration and shapes every call's rules to it.
 *
 * **Rules.** Every work call (`exec`, `startBackground`, `readFile`, `writeFile`, `stat`) carries
 * its {@link OperationRules}, and the provider enforces them: writes only under
 * `rules.writeRoots` (or anywhere in the instance for `"instance"`), the private hosts named in
 * `rules.privateHosts` and no other private address, the public network as `rules.publicNetwork`
 * says. A provider without an owner may refuse string `rules.writeRoots` it cannot enforce (it
 * fails closed with {@link SandboxScopeDeniedError}); the kernel sends such a provider `"instance"`.
 * Whatever the rules say, it closes cloud metadata (`DEVICE_METADATA_CIDRS` and the
 * metadata host names) for the whole instance and keeps loopback open inside the instance, so a
 * listener one command starts is reached from the next. A platform that serves metadata the
 * provider cannot close is an explicit residual the provider documents (for example device-e2b
 * and E2B's MMDS: design §6.5, the documented residual of `denyOut`).
 *
 * Reads are not governed by rules: a device without an owner is readable instance-wide, an owner
 * device as far as the machine's fixed deny list allows. Among the file calls only `readFile`,
 * `writeFile` and `stat` carry rules; `list` and `scan` carry none.
 * File operations reject `outsideSandbox`.
 *
 * **Instance network.** Rules reach the provider with `create`, `resume`, `ensureService` and every
 * work call. The public network must never exceed the rules of the latest committed
 * generation. Arrival order does not establish authority.
 *
 * - Every provider declaring `egressAllowlist: true` MUST require the existing `fence` on
 *   `create` and {@link SandboxHandle.networkFence} on every subsequent rules-bearing call
 *   (`resume`, `ensureService`, `exec`, `startBackground`, `readFile`, `writeFile`, `stat`).
 *   Require a non-negative safe integer token, including when the network is open.
 * - At publication atomically compare the token against the persisted high-water mark for
 *   the device, install the network and advance the mark. Preserve the mark across restarts
 *   and instance replacement. Checking only on receipt cannot fence delayed publication.
 *   Reject a missing or invalid fence and throw {@link StaleFenceError} for a lower token.
 *   Failure must leave both policy and mark unchanged. Never retry unfenced or fail open.
 * - A current narrowing carries the current committed fence. Accept equal tokens so that
 *   rejecting older calls cannot block that narrowing. Providers without `egressAllowlist`,
 *   including fixed-open owner providers, need no network fence.
 *
 * - Timing: `create`, and a `resume` that re-creates the instance, apply `rules` before any process
 *   in the instance (image entrypoints included) can open a connection. After a restart of the
 *   provider's own process, until it receives new rules, it must not widen the network beyond the
 *   last successfully fenced policy. Provider review and the provider's own tests prove the restart
 *   behaviour; the conformance suite does not.
 * - Narrowing the public network cuts open connections: when the call carrying a narrower
 *   `rules.publicNetwork` returns, new connections to destinations no longer allowed are refused,
 *   and established connections to such destinations have been terminated within that same call.
 *   Terminated means both endpoints observe the connection closed (FIN or RST) before the call
 *   returns; silently dropping its packets does not count. This holds for everything already
 *   running in the instance, background commands and device services included. Ending the work
 *   is a valid way to satisfy a narrowing: a provider that cannot narrow what runs in place (a
 *   creation-time allowlist such as E2B's `denyOut`) may end the running commands and services
 *   instead, which then answer `exited`; nothing may reach a destination the narrowing removed.
 * - Private hosts: a provider may apply the union of the `rules.privateHosts` it was sent per tag
 *   or to the whole instance or connection (design §6.2). When a private host is revoked, the
 *   kernel enforces it by `kill({ tags })` of the tags that hold it, so the provider need not cut
 *   connections to it one by one.
 *
 * **File systems and instances.** `createFileSystem` makes a device's files; they live until
 * `destroyFileSystem` (the device is deleted). `create` makes an instance attached to an
 * existing file system; `destroy` / `destroyByName` drop the instance only and keep the files, and
 * `suspend` keeps them too. When the file system is gone, `create` must throw
 * {@link FileSystemGoneError} and never create an empty one in its place (a Docker provider checks
 * its volumes exist before mounting them, because Docker would otherwise create empty volumes).
 *
 * **Gone instances.** When the instance is definitely gone, `resume` returns `gone`.
 * `exec`, `startBackground`, `backgroundStatus`, `backgroundTail`, `readFile`, `writeFile` and
 * `stat` throw {@link SandboxGoneError}. So does {@link DeviceProvider.kill}, except after
 * confirmed destruction of the entire E2B file system. `suspend` and `destroy` succeed as usual.
 *
 * **Auto-start**: when the instance still exists but is stopped or paused (for a reason outside the
 * kernel: host or daemon restart, a process in the sandbox stopping its init, an idle sweep that
 * stopped the instance before recording `suspended`...), `exec`, `startBackground`, `readFile`,
 * `writeFile` and `stat` must start it transparently first (like `resume`, files kept) and then
 * run, never fail: the kernel trusts only the `running` it recorded itself. Auto-start must be
 * idempotent under concurrent calls. `backgroundStatus`, `backgroundTail` and `kill` never start a
 * stopped instance: nothing runs in it.
 *
 * **Time limits apply inside the sandbox too** ({@link ExecRequest}): when a kernel replica
 * crashes, the provider-side timer goes with it, and a dropped connection does not end the
 * command; the in-sandbox limit keeps it from running indefinitely.
 *
 * **Abort**: every method must respond to `signal` promptly (fail at once when already aborted, end
 * with the abort reason as soon as possible when aborted mid-way): the kernel relies on it to stop
 * on lock loss, run abort or timeout. An aborted `exec` must kill its running command (and the
 * processes it spawned), not just stop waiting for its output; an `exec` aborted after its command
 * started resolves normally with `exitCode: null`, `timedOut: false` (and the output collected so
 * far), it does not reject. An `exec` called with an already aborted signal rejects at once.
 * Aborting `startBackground` only stops waiting for the start; the command is stopped by `kill`.
 *
 * **Concurrent use**: the sessions of one device share its instance, so the kernel calls the work
 * methods concurrently on one instance; they must be safe to call concurrently. Each command is
 * labelled with its `tag`, and aborting or killing one tag touches only that tag's command.
 *
 * **Fencing** (device update fencing design §4): `create`, `destroy` and `destroyByName` get a
 * {@link DeviceFence} from the kernel. A provider that keeps per-instance state it can update
 * conditionally must store the highest token it applied next to that state, compare and store in
 * one atomic step, and throw {@link StaleFenceError} for a lower token (an equal token is the same
 * holder and is accepted); `create` seeds the new instance's token and should refuse when the
 * instance it would replace carries a higher one; `destroy` / `destroyByName` should refuse an
 * instance carrying a higher token. A provider that cannot (no conditional write in its backend)
 * states the residual lifecycle race in its README. This exception never permits an
 * `egressAllowlist` provider to skip network fencing. `null` (destroy only) means the
 * kernel has no fence for the call (no device record): destroy without a check.
 */
export interface DeviceProvider {
  /** What the provider enforces (static; passes {@link assertDeviceProviderDeclarations}). */
  readonly declarations: DeviceProviderDeclarations;
  /**
   * What the provider tells about the device: a description, the owner's home, limits and whether
   * files can be reset ({@link DeviceReport}). Shown to people only; the answer passes
   * {@link parseDeviceReport}. Must respond to `signal`.
   */
  report(device: DeviceRef, signal: AbortSignal): Promise<DeviceReport>;
  /**
   * The dial-in side of the provider, for an extension declaring `permissions.dialIn`: the kernel
   * hands it the hellos and unsolicited frames of the machines serving its devices.
   */
  readonly dialIn?: DialInHandler;
  /**
   * Required for owner devices. On the matching enrollment, persist a reduction at the next
   * revision and stop affected work before replying with the full resulting local maxima.
   * Acknowledge an already applied reduction on retry. Never raise either switch remotely.
   */
  lowerCeiling?(
    device: DeviceRef,
    lower: LowerCeiling,
    signal: AbortSignal,
  ): Promise<MachineConsent>;
  /**
   * Required for host services. Fence this placement and tree durably against late starts,
   * even when unseen. Track each tree individually. Require receipts for that exact placement
   * and tree proving queued work is cancelled and every descendant has exited before echoing
   * the tree, including on retries. A `tree_ended` notice cannot discharge this stop.
   * Persist exact tombstones across restarts without time or count eviction, even after
   * expiry, idle or deletion. At the placement limit seal against new launches and keep
   * processing stops. Compact only after verified retirement and installation of a new
   * placement. The old placement must durably refuse all launches and still acknowledge
   * repeated stops.
   * Never stop the daemon or infer that descendants exited because the daemon restarted.
   */
  stopTree?(h: SandboxHandle, tree: TreeStop, signal: AbortSignal): Promise<TreeStop>;
  /**
   * Creates a device's file system. `name` looks like `cap-device-<deviceId>`. If a file
   * system with this name already exists, return it.
   */
  createFileSystem(args: {
    name: string;
    limits: SandboxLimits;
    signal: AbortSignal;
  }): Promise<FileSystemHandle>;
  /** Deletes the file system and its files. Succeeds when it does not exist. */
  destroyFileSystem(fs: FileSystemHandle, signal: AbortSignal): Promise<void>;
  /**
   * Deletes the file system made under `name` by `createFileSystem`; succeeds when there is none.
   * The kernel uses it when it has no handle (`createFileSystem` finished on the provider's side
   * but the kernel stopped before recording the handle).
   */
  destroyFileSystemByName(name: string, signal: AbortSignal): Promise<void>;
  /**
   * Creates an instance attached to `fileSystem`. Without `image` the provider uses its own
   * published image. Throws {@link FileSystemGoneError} when the file system is gone.
   *
   * `rules`: the instance's network baseline (see "Instance network"), so a provider whose egress
   * is fixed at creation applies it from the start. Reject `outsideSandbox`.
   *
   * `fence`: the new instance starts with this token stored; a provider should throw
   * {@link StaleFenceError}, leaving everything as it is, when an instance it would replace under
   * `name` carries a higher token.
   */
  create(args: {
    name: string;
    image?: string;
    limits: SandboxLimits;
    rules: OperationRules;
    fileSystem: FileSystemHandle;
    signal: AbortSignal;
    fence: DeviceFence;
  }): Promise<SandboxHandle>;
  /**
   * Starts a suspended instance again, files kept. `gone` means the provider no longer has this
   * instance. `rules` is the network baseline the restarted instance applies (a resume may restart
   * the instance's egress components, which then apply these rules, never older ones).
   * Enforce the same baseline restrictions as `create`. Reject `outsideSandbox`.
   */
  resume(
    h: SandboxHandle,
    args: { rules: OperationRules },
    signal: AbortSignal,
  ): Promise<"resumed" | "gone">;
  /** Files must be kept. Succeeds when the instance does not exist. */
  suspend(h: SandboxHandle, signal: AbortSignal): Promise<void>;
  /**
   * Drops the instance only; the file system and its files are kept. Succeeds when it does not
   * exist. `fence`: a provider should throw {@link StaleFenceError} when the instance carries a
   * higher token; `null` when the kernel has no fence for the call (nothing to compare).
   * A claimed legacy snapshot that requires cold replacement on the same files throws
   * {@link DeviceReplacementRequiredError}. This leaves destruction and stops unconfirmed.
   */
  destroy(h: SandboxHandle, signal: AbortSignal, fence: DeviceFence | null): Promise<void>;
  /**
   * Drops the instance made under `name` by `create` (instance only, files kept); succeeds when
   * there is none. The kernel uses it when it has no handle (`create` finished on the provider's
   * side but the kernel stopped before recording the handle). `fence` as for
   * {@link DeviceProvider.destroy}.
   */
  destroyByName(name: string, signal: AbortSignal, fence: DeviceFence | null): Promise<void>;
  /** Runs a foreground command and waits for it. Refuse any background fields. */
  exec(
    h: SandboxHandle,
    req: Omit<ExecRequest, "background">,
    signal: AbortSignal,
  ): Promise<ExecResult>;
  /**
   * Starts a command in the background under its rules and returns once it runs, with the ISO 8601
   * time it started. A repeated start of a retained tag that already ran answers the first start's
   * `startedAt` and starts nothing. Follow it with {@link DeviceProvider.backgroundStatus},
   * {@link DeviceProvider.backgroundTail} and {@link DeviceProvider.kill} on the same tag.
   */
  startBackground(
    h: SandboxHandle,
    req: ExecRequest,
    signal: AbortSignal,
  ): Promise<{ startedAt: string }>;
  /**
   * The state of the command run under `tag`, for **any** tag the provider ran on this instance,
   * foreground (`exec`) or background (`startBackground`): the kernel asks it to learn that an
   * aborted command ended and to settle a call whose outcome it lost.
   *
   * For `exec` and `startBackground`, refuse any tag other than a lowercase UUIDv7 and
   * any issue time beyond the provider clock plus {@link CLOCK_SKEW_MS}. Keep records across
   * suspend and resume. Before evicting a completed record, durably advance a monotonic
   * watermark through its issue time in milliseconds. Keep live records. Consult retained
   * records first. For an absent tag issued at or before the watermark, return `too_old`
   * and refuse to start it, even after restart or clock rollback. Return `unknown` only
   * with proof the tag never started. Never rerun a command whose record was evicted.
   * A `too_old` status alone never proves a command stopped.
   *
   * On a suspended or paused instance it may answer
   * `{ state: "exited", exitCode: null }` when it cannot tell more: outcome unknown, never re-run.
   * A gone instance throws {@link SandboxGoneError}. A read only: it never starts or resumes the
   * instance.
   */
  backgroundStatus(
    h: SandboxHandle,
    args: { tag: string },
    signal: AbortSignal,
  ): Promise<ExecStatus>;
  /**
   * A window of a background command's retained output. `fromByte` and `nextByte` count bytes of
   * the combined output (stdout and stderr in the order the provider received them); the window's
   * bytes come back split by stream, at most `maxBytes` of them (from
   * {@link DEVICE_BACKGROUND_TAIL_MIN_BYTES} to {@link DEVICE_BACKGROUND_TAIL_MAX_BYTES}), ending
   * early rather than splitting a UTF-8 character. The bytes are decoded as UTF-8, an invalid
   * sequence replaced by U+FFFD. At or past the end, and for a tag the provider has no record of,
   * both strings are empty, `nextByte` is `fromByte` and `truncated` is false (the kernel tells
   * the two apart with {@link DeviceProvider.backgroundStatus}). A gone instance throws
   * {@link SandboxGoneError}. A read only: it never starts or resumes the instance.
   */
  backgroundTail(
    h: SandboxHandle,
    args: { tag: string; fromByte: number; maxBytes: number },
    signal: AbortSignal,
  ): Promise<ExecTail>;
  /**
   * Stop the requested commands and their process trees, matching whole tags only
   * ({@link SANDBOX_TAG_RE}). Leave unrelated commands running. Serialize cancellation with
   * admission so even a delayed first delivery cannot start a cancelled command.
   *
   * `killed` lists live commands this call actually stopped, for information only. Include a
   * tag in `stopped` only once the command is no longer running and can never start again on
   * this instance. Persist tombstones even for unseen tags until the durable watermark
   * covers them. A retry after a lost reply must acknowledge those tags again in `stopped`.
   * The kernel still owes cancellation for every tag missing from `stopped`.
   *
   * A gone instance throws {@link SandboxGoneError}. E2B alone must return an empty
   * `killed` and exactly the requested tags in `stopped` once it has confirmed destruction
   * of the entire file system and its VM. This holds on every retry, including after a
   * provider restart. A pause, missing binding alone or transient failure proves no stop.
   *
   * Each array holds at most 1,000 tags. Respect negotiated frame limits. The caller checks
   * both arrays are subsets of the request for this authenticated org, device and instance.
   */
  kill(
    h: SandboxHandle,
    args: { tags: string[] },
    signal: AbortSignal,
  ): Promise<{ killed: string[]; stopped: string[] }>;
  /**
   * Reads a file under the call's rules (at most `maxBytes`; longer files are truncated and
   * `truncated` is true). Returns null when it does not exist or is a directory.
   */
  readFile(
    h: SandboxHandle,
    args: { path: string; maxBytes: number; rules: OperationRules },
    signal: AbortSignal,
  ): Promise<{ data: Uint8Array; truncated: boolean } | null>;
  /**
   * Writes a file under the call's rules; parent directories are created. A path outside
   * `rules.writeRoots` throws {@link SandboxScopeDeniedError} and writes nothing.
   */
  writeFile(
    h: SandboxHandle,
    args: { path: string; bytes: Uint8Array; rules: OperationRules },
    signal: AbortSignal,
  ): Promise<void>;
  stat(
    h: SandboxHandle,
    args: { path: string; rules: OperationRules },
    signal: AbortSignal,
  ): Promise<{ size: number; isDir: boolean } | null>;
  /**
   * Lists one directory's entries — each entry's `name` and whether it `isDir` — sorted by code
   * unit (locale-independent), at most `limit` of them; `truncated` is true when the directory has
   * more. Entries only: never file contents, never a recursive walk. A `name` is never `.` or `..`;
   * `isDir` follows symbolic links (stat semantics: a link to a directory is `true`, a dangling link
   * `false`, and so is a link whose target the device cannot reach). Returns null only when the
   * path does not exist and the device could reach it; a path it cannot reach throws (a policy
   * refusal), as does a path that is a file or a directory that cannot be read.
   *
   * It carries no rules: reads are not governed by rules (see "Rules" above).
   *
   * Optional: a provider without it (or without {@link DeviceProvider.scan}) offers no projects,
   * and its conversations stay in free mode.
   */
  list?(
    h: SandboxHandle,
    path: string,
    opts: { limit: number; signal: AbortSignal },
  ): Promise<{ entries: { name: string; isDir: boolean }[]; truncated: boolean } | null>;
  /**
   * Looks for project-like directories, read as for {@link DeviceProvider.list}. Every provider
   * traverses the same way:
   *
   * - Candidates are `base` itself and the directories at most {@link MAX_DEVICE_SCAN_DEPTH}
   *   levels below it that hold a `.git` entry (directory or file) or an `AGENTS.md` file.
   * - The walk does not follow symbolic links and does not enter hidden directories (names
   *   starting with `.`); a candidate does not stop the descent (a monorepo's sub-projects are
   *   candidates too). It never enters a directory named in {@link DEVICE_SCAN_SKIPPED_DIRS}, at
   *   any depth, nor one named in {@link DEVICE_SCAN_SKIPPED_BASE_DIRS} directly under `base`;
   *   every provider skips exactly these. Paths under `base` the device cannot reach are skipped,
   *   never an error.
   * - A directory whose basename does not satisfy {@link isDeviceProjectName} is not returned as
   *   a candidate (never with a changed name), but it is still traversed.
   * - Directories are visited breadth-first, each level in code-unit order of `path`, `base`
   *   counting as the first visit (visiting a directory reads its entries; one that cannot be read
   *   still counts as a visit); the walk stops after {@link MAX_DEVICE_SCAN_DIRS} visits, so a
   *   huge tree answers what was found by then.
   * - Each candidate is its absolute `path` and its basename as `suggestedName`; the candidates
   *   found are sorted by `path` in code-unit order and cut to the first
   *   {@link MAX_DEVICE_SCAN_RESULTS}.
   *
   * Directory entries only, never file contents. A `base` that does not exist answers `[]`; a
   * `base` that is a file, cannot be read, or lies outside what the device reaches throws.
   * Optional, like `list`.
   */
  scan?(
    h: SandboxHandle,
    base: string,
    opts: { signal: AbortSignal },
  ): Promise<{ path: string; suggestedName: string }[]>;
  /**
   * Starts the named service in the instance, or finds it running (optional, with
   * {@link DeviceProvider.stopService} and {@link DeviceProvider.serviceRequest}). Every service
   * method names the service by its id (`spec.name`, `name`, `target.service`:
   * `<extension>.<name>`, {@link DEVICE_SERVICE_ID_RE}), never by the extension's bare name.
   * It writes `spec.files` into the service's code directory, then runs `spec.entry` with Node, the
   * service socket and state directory named in its environment (`DEVICE_SERVICE_SOCKET_ENV`,
   * `DEVICE_SERVICE_STATE_ENV`). A service already running under the name is kept as is, unless
   * it runs other files than the spec's: then it is stopped and started on them. The kernel has
   * passed the launch through the command review before it calls this.
   *
   * `opts.rules` carries the same network baseline as `create`. Reject `outsideSandbox`.
   * The machine checks this with `parseDeviceServiceRules`. A running
   * service must apply a narrower network at once, restarting if needed. The service never
   * inherits a calling conversation's authority, even when another conversation reuses it.
   *
   * A host start requires the machine's local maximum and server consent for the exact
   * service and files digest. The machine cannot grant server consent. Require the kernel's
   * `opts.placement` on every host start, including retries. Forbid it on sandbox services
   * and with `ifRunning: true`. Relay it as the flat `placement` field of `service.ensure`.
   * Never take it from `spec`, the environment or a service request.
   *
   * Verify the start under the current enrollment and service fence. Persist the generation
   * across restarts and reject stale starts. The same generation requires the same ID and
   * is idempotent. Install a higher generation only with a fresh ID after verified retirement.
   * The supervisor injects the active ID as `DEVICE_SERVICE_PLACEMENT_ENV` at startup.
   *
   * With `opts.ifRunning` it never starts anything and reads only `spec.name` (the kernel sends
   * `{ name, runtime: "node", entry: "", args: [], files: {} }`, which must not be refused): a
   * running service is kept and answers its status (with its `filesDigest` when known, so the
   * kernel reviews a start on new files before calling this without `ifRunning`); a stopped one
   * answers its `stopped` status (with `stateDir`, and `codeDir` where kept apart) and stays
   * stopped.
   */
  ensureService?(
    h: SandboxHandle,
    spec: DeviceServiceSpec,
    opts: { rules: OperationRules; ifRunning?: boolean; placement?: ServicePlacement },
    signal: AbortSignal,
  ): Promise<DeviceServiceStatus>;
  /**
   * Owner providers only. Relay the kernel's full replacement as flat
   * `{ op: "service.network", ...snapshot }` on the authenticated enrollment.
   * Never widen the service baseline. Require a matching receipt after enforcement
   * and teardown. A missing method or uncertain receipt cannot authorize routing.
   */
  syncServiceNetwork?(
    h: SandboxHandle,
    snapshot: ServiceNetworkSnapshot,
    signal: AbortSignal,
  ): Promise<ServiceNetworkAck>;
  /**
   * Relay flat `{op:"service.stopHost", ...stop}` only on the original enrollment.
   * Pin the connection and require an exact receipt after verified exit of that
   * installation or proof of its retirement. Refuse unknown placements.
   */
  stopHostService?(
    h: SandboxHandle,
    stop: HostServiceStop,
    signal: AbortSignal,
  ): Promise<HostServiceStop>;
  /** Stops a sandbox service only. Never use a name alone to stop a host installation. */
  stopService?(h: SandboxHandle, name: string, signal: AbortSignal): Promise<void>;
  /**
   * The named service's state in the instance, without starting it (optional; the kernel's
   * status reads). Whether a launch is reviewed is decided by `ensureService` with
   * `ifRunning`, which is race-free.
   */
  serviceStatus?(h: SandboxHandle, name: string, signal: AbortSignal): Promise<DeviceServiceStatus>;
  /**
   * One `request` connection to the named service's socket: sends `body`, resolves the service's
   * one answer. Throws when the service is not running, on timeout and on abort.
   */
  serviceRequest?(
    h: SandboxHandle,
    name: string,
    body: Uint8Array,
    opts: {
      timeoutMs: number;
      signal: AbortSignal;
      /** Kernel-only first-message context, separate from the plugin request body. */
      admission?: ServiceAdmission;
      /** Kernel-only sandbox route. Never combine with host admission or take from body. */
      route?: ServiceNetworkRoute;
    },
  ): Promise<Uint8Array>;
  /**
   * Opens a `stream` connection to the named service's socket (optional; the browser's live view
   * needs it). The target is always a service of the device, never a general port forward.
   * `signal` bounds the opening only; the stream lives until either side closes it.
   */
  openStream?(
    h: SandboxHandle,
    target: { service: string },
    signal: AbortSignal,
  ): Promise<DeviceStream>;
}
