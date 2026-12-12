---
name: writing-device-providers
description: 'Use when changing the kernel side of device-provider@1 or anything that drives a sandbox from the kernel: the contract as the kernel relies on it (devices, file system versus instance lifecycle, gone versus ordinary errors, abort, in-sandbox time limits, killTagged, exec tags, list / scan), permissionSupport v2 (boundary operation / instance), the device sandbox and its network (effectiveDeviceSandbox, open-public and the closed address classes, the fake-IP DNS fallback, no limits.mode, update, limitsApplyAt), protected write chains and the reserved staging prefix, per-call escalation, the SandboxService lifecycle keyed by device id (leases, holder records, path leases, fencing generation, idle suspension, inactivity destruction, rebuild and notices), the socket proxy config and compose sandbox profile core ships, and kernel tests on the device-fake fixture. To write a device provider extension (device-docker, device-e2b) see writing-device-providers in capybara-hq/plugins.'
---

# Sandboxes: the kernel side of `device-provider@1`

Work happens in **devices** (spec `docs/superpowers/specs/2026-11-07-environments-design.md`): a device is one instance plus a file system, shared by all
conversations bound to it (and their sub-agents). Instances are disposable, files are not: suspension and destruction act on the instance, and the files stay until the
device is deleted. The kernel's sandbox tools (`Bash` / `Read` / `Write` / `Edit` / `Glob` / `Grep` / `Deliver`),
attachment sync and `Skill` all use it through `SandboxService`. `device-provider@1` is a **multi, brokered, org-scoped** extension point: several device providers load side by side and serve one org at once, each device on its own; only the kernel consumes it (`requires` orders loading and grants no access). For the extension host see `.agents/skills/writing-extensions`; for the tools side see `.agents/skills/writing-tools`.

This skill covers what core owns: the contract as the kernel relies on it, `SandboxService` (leases, fencing, suspension, destruction), the builtin sandbox tools (`Bash`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `Deliver`),
the socket proxy config and compose sandbox profile, and the kernel tests on the `device-fake` fixture. **Writing a device provider extension** (its code, README, Docker / E2B
specifics and tests) is in [writing-device-providers in capybara-hq/plugins](https://github.com/capybara-hq/plugins/tree/main/.agents/skills/writing-device-providers).

Implementations:

- `packages/kernel/test/fixtures/plugins/device-fake`: the minimal shape (a local directory + `/bin/sh`, **no isolation, for tests only**); every kernel sandbox test runs on it.
- The official [`device-docker`](https://github.com/capybara-hq/plugins/tree/main/plugins/device-docker) (one container per device, runc or gVisor's runsc, Docker only through
  a socket proxy, an egress proxy container per instance) and [`device-e2b`](https://github.com/capybara-hq/plugins/tree/main/plugins/device-e2b) (E2B cloud or self-hosted)
  plugins in capybara-hq/plugins; their READMEs list every platform trade-off.

## Rules from AGENTS.md

AGENTS.md keeps one line per rule below and points here; this is the full text a change in this area must keep and a reviewer applies.

- **Device access (`ctx.deviceAccess`):** only the conversation's owner on their own device.
  On a device with an owner every widening approval is signed by the person's key and checked
  on the machine. Automatic approvals act only inside a signed delegation for the conversation
  or task. A device service launch passes command review as it runs and fails closed. Viewer
  tickets are single use. Remote site actions use the owner's device and a declared
  `permissions.deviceAccess.siteAccess` capability. The kernel binds a one-time approval to the
  exact action, canonical origin and tool call. Explicit web approval may remember one action for
  that origin and root conversation for up to 24 hours. Unattended runs never use these approvals
  or grants. A viewer stream starts with the kernel's viewer context message (the
  ticket's conversation and its root), never one from the panel; stream frames never pass through
  Redis or PG; a deleted conversation is refused, and only the kernel's conversation-deleted
  notice (owed in the deleting transaction, kept owed until the device's services ack it or the
  restore window passes) reaches its device. Host services (`DeviceServiceSpec.host`, listed in
  `permissions.deviceAccess.hostServices`) run unsandboxed, only for platform plugins (an
  org-owned one is refused at import and at admission), only on the owner's own device, after
  the machine's switch and a per-service dialog on it, or a consent the person signed. Consent
  binds the exact files digest. A signed consent can enable host services and allow the first
  start together. It cannot override `hostServices: "never"`, which the kernel refuses with
  `host_consent_missing` without calling the provider. A headless machine accepts
  `capybara-device prompts allow <id>`. A start may wait up to 90 s for the dialog, so a tool
  that starts host services declares `timeoutMs` of at least 120 s and the provider's start
  request allows at least that. The machine verifies signed authority before the dialog and
  spends a call nonce only on admission. Host starts bypass command review. Each new process
  is audited as `device.host_service.started`. Only the host methods reach these services.
  The ordinary service path refuses host specs and names. A tool handler passes
  `{ call, deviceId }` and acts for the conversation's owner (`not_owner` for anyone else).
  Unattended calls need a covering signed delegation for automatic approval. Before a conversation
  exists, a page action or query passes the kernel-issued `DevicePersonScope` handle. An extension
  cannot build its own.
  Record the start intent in `device_host_services` first. Owe a stop in the same transaction
  when the plugin or provider is switched off, consent is withdrawn (including the machine
  reporting host services `never`), the device is deleted, the person is removed or their account
  is disabled. Keep the stop owed across reconnects until the machine confirms it. A sweep owes
  it again while the machine stays connected. Only a deleted device's stop is settled unconfirmed.
  `capybara-device` stops every host service on each terminal end (4003, 401, replaced, a new
  login, stop, drain, SIGTERM or SIGINT). On 4004 it stops them and keeps reconnecting with
  backoff so it can confirm the owed stops later. It keeps services running only across a network
  loss. Host services never receive the conversation-deleted notice.
  [browser use spec](../../../docs/superpowers/specs/2026-11-23-browser-use-design.md),
  [local agents spec](../../../docs/superpowers/specs/2026-12-01-local-agents-design.md),
  [device model spec §§5.4 and 6.10](../../../docs/superpowers/specs/2026-12-06-device-model-simplification-design.md)
- **Sandboxes:** work happens in devices (one instance + a file system kept until the device is
  deleted); a device is made on a chosen device provider (`device-provider@1`) and stays bound to
  it for life, with no demotion: a provider that is not loaded or not on in the org makes the device
  unavailable and changes nothing. The provider decides how operations are confined and reports it
  (`report`); writes stay in the project and workspace (an operation scope names the project root
  and write roots, reads are the provider's rule); the network (the open public internet, or an
  allowlist) is one kernel setting per device under the org and platform ceilings, and every
  provider enforces allowlists; private ranges, metadata and host services stay closed, except a loopback port granted to a device
  service for one conversation (`loopback-port`, decided like an outside-sandbox escalation and
  bounded by the device's outside-sandbox setting); minimal
  environment. The org can narrow the platform's allowed permission profiles and project reach.
  Restricted project reach also closes outside-sandbox and dependent loopback access. A profile
  chooses who approves ordinary approvals addressed to the person (person, review model, nobody).
  Fixed org asks require one-time human approval, and the profile never decides another role's
  approval or secure input;
  running outside the sandbox is a per-call escalation bounded by the device's outside-sandbox
  setting; every command and every write outside the workspace passes the command review, a kernel
  step that fails closed (a host service launch is admitted by the gate and the consent digest
  instead, audited; a local agent's own commands are its own permission mode's); abort must kill
  the command; locking, suspension, destruction and the per-provider sweeps are the kernel's;
  suspension covers sandboxed work, not host services; never publish the socket proxy on a host
  address.

## Contract: `device-provider@1` (`packages/plugin-sdk/src/device-provider.ts`)

`device-provider@1` replaces `sandbox@2` with no overlap (no compatibility before 0.1.0): the extension-point resolver
refuses an unknown point name, so a plugin still declaring `sandbox@2` fails to load. The point is **multi** (several providers
load side by side), **brokered** and **org-scoped**. A change here is an SDK change (API snapshot +
changeset) and must keep the official providers working; check them in capybara-hq/plugins.

```ts
interface DeviceProvider {
  createFileSystem({ name, limits, signal }): Promise<FileSystemHandle>;  // name = cap-device-<deviceId>
  destroyFileSystem(fs, signal): Promise<void>;          // not being there counts as success
  destroyFileSystemByName(name, signal): Promise<void>;  // no handle: a crash mid-create or device deletion
  create({ name, image?, limits, fileSystem, signal }): Promise<SandboxHandle>;  // an instance attached to the file system
  resume(h, signal): Promise<"resumed" | "gone">;
  suspend(h, signal): Promise<void>;          // files must be kept; an instance that is not there also counts as success
  destroy(h, signal): Promise<void>;          // the instance only, never the file system; not being there counts as success
  destroyByName(name, signal): Promise<void>; // the instance only
  killAll(h, signal): Promise<void>;
  readonly concurrentExec: true;              // required: exec / readFile / writeFile / stat run concurrently on one instance
  killTagged(h, tags, signal): Promise<void>; // required: kill only the exec commands labelled with one of tags
  readonly networkAllowlist: true;            // required static declaration: the provider enforces limits.network allowlists
  report(device: DeviceRef, signal): Promise<DeviceReport>;  // what a person sees about the device (below)
  exec(h, { command, cwd?, env?, timeoutMs, maxOutputBytes, signal, tag, actor }): Promise<ExecResult>;  // actor = { accountId, conversationId, runId? }
  // ExecResult.network?.blocked (optional): hosts the provider's egress refused, with the layer; the kernel
  // recomputes the org layer and may ask the device owner (network ask-to-allow spec §4)
  readFile(h, path, { maxBytes, signal }): Promise<{ data; truncated } | null>;  // missing or a directory → null
  writeFile(h, path, data, signal): Promise<void>;                               // parent directories are created automatically
  stat(h, path, signal): Promise<{ size; isDir } | null>;
  // optional, both or neither (project root spec §4.1); without them the device offers no projects
  list?(h, path, { limit, limits, signal }): Promise<{ entries: { name; isDir }[]; truncated } | null>;
  scan?(h, base, { limits, signal }): Promise<{ path; suggestedName }[]>;
}
```

Since the paired activation (device protocol 5) the kernel never calls the raw `exec` / `readFile` /
`writeFile` / `stat` / `list` / `scan`, `killAll` or `killTagged` for a tool: every builtin enters a device through the
permission-scoped surface (`packages/plugin-sdk/src/device-operation.ts`): `permissionSupport(h)`, `operation(h, scope)`
(the admitted `SandboxOperationScope`: its filesystem is `{ kind: "scoped", projectRoot, writeRoots }` or `{ kind: "device" }`, with
no read roots (what a scoped operation may read is the provider's own rule); network, actor and tag come only from it), `prepare` (trusted staging
of skills and attachments), `browse` (owner metadata only), `revokeOperation(h, ref)` and `background` (`start` / `status` /
`tail` / `readOutput` / `stop` by exact `SandboxExecutionRef`). A provider without that surface makes its devices
`unsupported`: missing operation support never falls back to the raw methods. The raw methods stay in the `device-provider@1`
signature for the lifecycle and the conformance suite.

**`networkAllowlist: true`** is a static declaration, not a probe: a provider that cannot restrict outbound hosts does not implement
`device-provider@1`.

**`report(device, signal)`** answers `DeviceReport` (`{ revision, description: {en, zh?}, home, limits[], reset, changeHint? }`, checked by
`parseDeviceReport` with the sizes in `DEVICE_REPORT_LIMITS`): what the device page shows (a description, the owner's home or
null, up to 8 limit lines `{ label, value }` whose label and value are both text `{en, zh?}`: words in a value get a zh form,
pure data such as a path may carry `en` only; whether the provider can reset the files, and `changeHint`: who changes the limits
and how, in the provider's words). It is shown to people and never used for enforcement. The kernel appends `changeHint.en` to every refusal
that cites the report (`escalationCeilingWhy` for the `provider` and `owner` layers, the device network refusal), worded
neutrally ("to change this, as the device's provider says: …"). The permission support's optional `limitedBy: { outsideSandbox?,
openPublic? }` (value `owner`, only on a closed crossing) makes `effectiveDeviceSandbox` name the `owner` layer instead of
`provider`; `deviceSideLayer` treats both alike (they clamp the sandbox network, never an org's per-call grants).
The kernel stores the parsed report in `devices.report` (`0176_device_report.sql`; `0179_device_report_limit_text.sql` turned older string limit values into `{en}`) and refreshes it under the exclusive lifecycle lease
after a create and a resume, through a bounded call raced against its deadline (a provider that ignores the signal is given up
at the bound); a failed or invalid report leaves the stored one and never fails the lifecycle step.

**`ProjectPathRefusedError`** (`isProjectPathRefusedError`, duck-typed): a provider's `list` / `scan` throws it with a `DeviceText`
reason when a project directory lies where it will not serve; the kernel answers `device.project_refused` (422) with the reason.

**`permissionSupport` is version 2** (approval-only profiles design, "SDK and protocol"; `parseSandboxPermissionSupport`):
`{ version: 2, boundary, restricted, network: { openPublic, allowlist, perOperationHosts }, outsideSandbox, background,
unavailableReason? }`. A report of any other shape reads unprobed and admits nothing.

- **`boundary: "operation"`** (a dial-in machine such as device-local's, a future Linux-runtime cloud provider): every operation gets its own
  restricted scope (`restricted` set), per-operation hosts are possible, and `outsideSandbox` says whether the runtime can
  run the escalated pair (`filesystem: device` + `network: environment`, recognized by `isFullExecutionScope`).
- **`boundary: "instance"`** (`device-docker`, `device-e2b`): the container or microVM is the sandbox. `restricted: null`
  is supported here: the scope is the whole instance, the provider's outer network is the sandbox network,
  `perOperationHosts` and `outsideSandbox` are `false` (a cloud device has no outside and no per-call host grants: a network
  ask offers only "add to this device's list", see **Network asks** below). All three profiles are offered; they differ only in who approves.
- **Availability never gates the profile.** A device whose provider cannot enforce scoped operations
  is `unsupported`, with a `cause` on the HTTP views (`provider-outdated` with plugin and version, or
  `runtime`); the recorded `permission_context` keeps only `{ state, reason }`. All three profiles stay
  selectable (Auto too, with no consent row on a conversation without a device). Admission refuses
  only the device tools, with a kernel-rendered text from the cause (`admissionUnavailableText`),
  never provider-written text.
- **Device error kind `unsettled`** (`SandboxWorkUnsettledError`, a subclass of
  `SandboxPermissionUnsupportedError`, so every definite-refusal check still applies): the device
  reports that earlier work blocks a new instance or a supervisor close. The kernel relay maps it to
  the class and `mapSandboxError` to `WORK_UNSETTLED_TOOL_TEXT`. Upgrade the kernel before devices.
- The profile in a scope is for audit only: providers never derive enforcement from it. Every profile's ordinary call is
  scoped (Auto included); only an escalated call carries `device` + `environment`, and only within the device's
  outside-sandbox ceiling.

Instance name: `cap-device-<deviceId>` for both the file system and the instance.

### File system versus instance

- The **file system** is the device's files (a volume, a template's persistent disk) and lives until the device is deleted. The **instance** is the process
  host attached to it: it is suspended when idle, destroyed after long disuse (`destroyAfterInactiveDays`), and recreated on the next use with the same files.
  `destroy` / `destroyByName` therefore never touch the file system; only `destroyFileSystem` / `destroyFileSystemByName` do.
- `create` with a file system that is gone throws **`FileSystemGoneError`** (duck-typed like `SandboxGoneError`; use `isFileSystemGoneError`) instead of making an empty one.
  A Docker provider must check that the volumes exist before mounting them, because Docker would otherwise create empty ones. The kernel reports it to the model and
  the device page rather than silently rebuilding: the files are lost.
- `image` is optional; without it the provider uses its own published image. The kernel passes one only when a device pins a custom image.
- `exec` carries `actor: { accountId, conversationId }` for audit and attribution; providers record it and must not use it for anything else in phase 1.

`glob` / `grep` / `edit` are composed by the kernel from `exec` + `readFile` / `writeFile`; the provider does not implement them. So the image must have GNU `find`
(`-print0`) and `grep` (`-rnHIE`, `--include`) and `timeout`. Background tasks need no shell tools of the image (below).

### Semantics the kernel relies on

Every provider must follow these; the kernel's behaviour below assumes them. How the official providers implement each one is in the plugins repository's skill.

- **Abort**: every method responds to `signal` promptly. Already aborted at call time → reject immediately; aborted in flight → end as soon as possible with the abort reason.
  The kernel relies on this to stop when the lock is lost, the run is aborted or times out; without it, you may operate on the same instance at the same time as a new lock holder.
  **An aborted `exec` must kill the command and its child processes**, not merely stop waiting for output; an `exec` aborted after the command has started resolves normally with
  `{ exitCode: null, timedOut: false }` (with the output collected so far) and does not reject. A timeout resolves `timedOut: true, exitCode: null`.
- **gone versus ordinary errors**: when the instance is **definitely** no longer there on the provider's side (container deleted, E2B sandbox expired), `exec` / `readFile` /
  `writeFile` / `stat` / `killAll` throw `SandboxGoneError` and `resume` returns `"gone"`. The kernel then recreates the instance on the same file system and retries once; the model sees a recreated notice (processes are gone, files are kept).
  Before rebuilding, the kernel uses `destroyForReplacement` under the exclusive lifecycle lease to
  destroy the exact instance with its fence token. A successful non-dial-in destroy records confirmed
  evidence in `device_instance_destructions`. For dial-in, a successful best-effort destroy leaves
  revoked work awaiting an exact stop or exit. A failed destroy fails the rebuild and keeps the old
  instance identity for the next attempt.
  In a managed operation the kernel records a dispatched operation that ends in `SandboxGoneError` as an **unknown outcome** (never retried under a new identity) and still rebuilds the instance.
  A provider that knows the instance is gone **before** the request reached the machine (#643: e.g. the machine's runtime changed) throws `DeviceRequestNotSentError` with the `SandboxGoneError` as its
  `cause`: the operation is a definite `not_sent` failure (the model is told nothing ran and may retry), and the instance is rebuilt at once (`goneBeforeSent` in `sandbox.service.ts`; tests
  in `managed-device-context.test.ts` and `sandbox.service.test.ts`).
  Losing the file system is a different error, `FileSystemGoneError` (above). If the instance is only temporarily unreachable (401, 5xx, network errors, a bare 404 returned by a proxy),
  throw an **ordinary error**; otherwise one network blip wipes the user's files. Use `isSandboxGoneError` to decide (duck-typed, compatible with an extension bundling its own copy of the SDK).
  Throw network errors as they come (node's `code` / `syscall`, or wrapped as `cause` / `AggregateError.errors`, as `fetch` does): `DeviceProviders`
  hands every provider out through `guardProviderConnection` (`sandbox/unreachable.ts`), which rethrows a connection failure (`ECONNREFUSED`,
  `ENOTFOUND`, any `connect` / `getaddrinfo` error → never connected; `ECONNRESET`, `ETIMEDOUT`, `EPIPE`, socket hang up → dropped) as
  `SandboxProviderUnreachableError` with the raw error as `cause`; the sandbox tools give it a fixed text. Never write model-visible text in a provider.
  E2B treats only E2B-format 404s (`{code: 404, …}`) as gone; failing to obtain the envd access token is also reported as gone (better to rebuild than to send a request without the token).
- **Auto-start**: when the instance still exists but is stopped / paused (host or daemon restart, the suspension sweep stopped it before it could record `suspended`, someone ran
  `docker pause`), `exec` / `readFile` / `writeFile` / `stat` / `killAll` first start it the way `resume` does and then proceed,
  without reporting an error. The kernel trusts only the `running` it recorded itself.
- **Command time limit inside the sandbox**: besides stopping the command on the provider side at `timeoutMs`, the command itself must run inside the sandbox through
  `timeout -s KILL <timeoutMs + a few seconds>`. When a kernel replica crashes, the provider-side timer disappears with it, and disconnecting does not end the command;
  this limit guarantees it cannot run indefinitely in parallel with the next lock holder's commands.
- **killAll**: kill every command started through `exec` that is still running (SIGKILL by process group and session); processes moved to the background in a new session are not guaranteed.
  The kernel no longer calls it (permission runtime cutover B-1): a resumed, failed-update or quarantined instance and a crashed holder are cleaned up by exact
  operation revokes (`revokeOperation`, see "Takeover per holder" below). The method stays in the `device-provider@1` signature. When the exec that kills processes cannot even start (process table exhausted),
  Docker falls back to `restart?t=0` and E2B falls back to pause + a `connect {memory: false}` cold start, which also end live siblings' commands; both log a
  warn and the call returns normally.
- **Concurrent use (`concurrentExec`, `killTagged`, `tag`; both required)**: all sessions of a device and their sub-agents share one instance, so the kernel calls
  `exec` / `readFile` / `writeFile` / `stat` concurrently on it. Those methods must be safe
  concurrently, and **auto-start must be idempotent under concurrent calls** (two calls that both find the instance stopped both start it without failing:
  Docker's `start` on a running container answers 304, E2B `connect` on a running sandbox only extends its timeout). Every `exec` gets the holder's `tag`
  (`SANDBOX_TAG_RE`, `^[a-z0-9-]{1,64}$`, checked by the provider before it goes near a command line): label the command with it (the official providers name
  the control file `/tmp/.capybara-exec-<tag>-<uuid>`), and implement `killTagged(h, tags)` to kill only those commands' process trees, matching the
  whole tag: `capybara-exec /tmp/[.]capybara-exec-<tag>-<uuid>( |$)` with the UUID's exact shape, because a tag may be a prefix of another (`ab` of `ab-cd`;
  the kernel's tags are UUIDs, but the contract allows any `SANDBOX_TAG_RE` tag). An aborted or timed-out `exec` still kills only its own command. A provider that does not declare `concurrentExec: true` and implement `killTagged` fails to load. Concurrent commands share the sandbox's pids and memory limits; say so in the README.
- **Same-name replacement**: `create` first deletes an old instance of the same name (never its file system) and then builds (the kernel may exit after the provider has built it but before it has recorded the handle). Likewise
  `createFileSystem` replaces nothing: it must fail or return the existing one if the name exists, and `destroyByName` / `destroyFileSystemByName` clean up by `cap-device-<deviceId>` when the kernel has no handle (device deletion, test cleanup).
- **Output**: `maxOutputBytes` is the **combined** limit on stdout + stderr; excess is discarded and `truncated` is set; truncation backs off to a full UTF-8 character boundary.
- **`/skills` is read-only**: mounted read-only for the sandbox user (or owned by root with 0755), and `writeFile("/skills/…")` is written by the provider as root,
  and must not be redirected elsewhere by a symlink the sandbox user places. The kernel's `/skills` write protection judges only the path string and can be bypassed by symlinks; the real
  defense is in the provider. Skill files have no executable bit, and `Skill` tells the model to run them with an interpreter (`sh /skills/x/run.sh`).
- **File operations resolve as the sandbox user**: permissions and symlinks are resolved as the non-root user, never as root through the daemon.
- Paths have already passed `validateSandboxPath` (only `/workspace`, `/skills`, `/tmp` are accepted); the working directory is `/workspace` and attachments are in
  `/workspace/attachments/<conversation>/` (the first 12 hex digits of the root conversation id).
- **`list` and `scan` (projects, project root spec §4.1, §4.2)**: the kernel keeps a device's projects itself (`device_projects`) and asks
  the provider only what it can read. Neither carries limits (the mode tier is gone): the provider answers what
  the device reaches (a cloud instance: its workspace; a dial-in machine: whatever its provider lets it read there). `list` is one directory's entries, sorted
  by code unit, at most `limit` (the kernel asks `limit: 1` as the existence check when a project is added and up to
  `MAX_DEVICE_LIST_ENTRIES` for the skills tree at run start), never `.` / `..`, `isDir` following links (a dangling one `false`), `truncated`
  when more; null only for a missing path the device could reach; a file, an unreadable directory or an unreachable path throws.
  `scan(base)` answers `base` and the directories at most `MAX_DEVICE_SCAN_DEPTH` (2) below it that hold `.git` or `AGENTS.md`, as
  `{ path, suggestedName }` with a name passing `isDeviceProjectName`, sorted by path, at most `MAX_DEVICE_SCAN_RESULTS` (50); one traversal
  for every provider so the suggestions agree: breadth-first in code-unit order, `base` first, at most `MAX_DEVICE_SCAN_DIRS` (500)
  directories read, no symbolic links, no hidden directories, descending past a hit, skipping (never renaming) a directory with an invalid
  name and paths the device cannot reach (`node_modules` and a macOS `Library` may be skipped); a missing `base` is `[]`. Entries only, never
  file contents. The kernel checks every answer again (shape, inside the base, the name rule, the bound). A cloud provider
  answers inside the container's workspace (the kernel scopes a cloud device's projects to it).
- **Background tasks** (`Bash` `run_in_background`, permission runtime cutover 8.2-8.4, `packages/kernel/src/background/managed.ts`):
  the kernel reserves the task row, writes the durable launch intent and calls `background.start(h, scope, { command,
  timeoutMs, maxOutputBytes, taskId, outputPath, retainUntilMs, instanceGeneration })` under the admitted operation scope; the
  output artifact is `${workingRoot}/.capybara/tasks/<taskId>.out` (never a caller path). The provider persists exact ownership
  before it acknowledges, returns a `SandboxExecutionRef` (a retry of the same generation, operation and input returns the same
  ref; the ref's `instanceGeneration` is the provider's own, e.g. device-local's bound machine generation, the kernel's only for a
  provider that keeps none, so the kernel matches the ref by operation id and handle id and pins the task to its own recorded
  generation, never the ref's: #765) and keeps the starting grants for the execution's lifetime. The poll, `TaskOutput` and `TaskStop` act only by that exact
  ref on its exact recorded generation, through `SandboxService.ifRunning` (a shared lease only on a running instance of that
  generation, never creating, resuming or rebuilding one): `status`, `readOutput` (an append-only prefix, at most 65,536 bytes
  a read), `tail` and `stop`. Before resuming a suspended instance, the kernel's `cancelBeforeResume`
  calls `background.stop` for owed exact stops. If the suspended instance cannot apply the stop
  immediately, the provider must durably record the request before returning `cancel-pending` and
  honor it before `resume` can run work. A task holds no lease while it runs and counts against
  `sandbox.background.maxTasks`. A revoked start without a reference is cancelled by operation ID
  (`revokeOperation`). Confirmed destruction of the exact non-dial-in instance can settle the revocation.
- **Cloud installed evidence** (B-15, `sandbox/permission-runtime-reports.ts`): a cloud device has no installed binding.
  Under the lifecycle lease the kernel reads `permissionSupport(handle)` (bounded at 30 s) from a just-created instance
  (recorded in the `commitHandle` transaction), after every resume, and whenever the recorded report is stale
  (`cloudReportOwed`), and records it with a kernel-built identity (`cloudRuntimeIdentity`: provider plugin and version,
  handle, generation, recorded applied limits, no image digest). A later record is written only while the row still
  holds the probed handle, generation and limits. Any of these changing makes the context and admission unprobed alike,
  and so do an `unapplied` record and applied limits more permissive than the effective desired ones (open public under
  an allowlist, a host the desired allowlist does not cover; spec §124). Narrower
  applied limits stand: the outer boundary is the applied network, and restricted hosts (base, accepted additions,
  proposals) are cut to it. A narrowing, host-only too, goes through the exclusive lease on the next use: it is applied
  (`update` or recreate) and recorded again, or, on a provider bound to its file system, recorded `unapplied` (unprobed
  until a file reset). A desired host the applied allowlist does not cover (`appliedLacksHost`: a host added to the
  device's, org's or platform's list) is applied the same way on the next use, once (the record then covers it); on a
  provider bound to its file system it waits for a file reset (`pendingFilesReset`). Resources and the mode alone never
  change a running instance. Readers never call the provider (a suspended instance reads as recorded). A failed read is logged
  once per generation and never fails the lifecycle step; after a resume it clears the recorded identity (unprobed),
  otherwise the evidence stays as it was. A cloud device without an instance is refused by admission but stays
  provisionable: provisioning is the lease's job, and the first operation is admitted only after it recorded the evidence.
  A cloud device never runs outside its sandbox: `effectiveDeviceSandbox` gives it no outside whatever the report says, and
  `cloudEnforceable` clears `outsideSandbox` from a report of an instance not applied as its own boundary.
- **Confirmed destruction and managed revocation.** The kernel records provider-confirmed
  destruction under the current lifecycle fence for the exact device, provider and generation.
  Only a record explicitly confirmed by the current writer can settle owed revocations.
  Dial-in providers may return from a best-effort destroy with prior work still unverified.
  That response cannot settle a background revocation. The current operation reconciler
  retries the exact revocation within its delivery budget. If the budget runs out before a
  verified end, the kernel records a dead letter and reports the end status as unknown.

### Limits and the device sandbox network (`SandboxLimits`)

- **The sandbox is a device setting, the same under every profile** (approval-only profiles design,
  "Settings model"). One pure function, `effectiveDeviceSandbox(platform, org, device, provider)`
  (`packages/kernel/src/sandbox/device-sandbox.ts`, read live by `PermissionFacts`), gives the
  boundary, the network mode and ceiling, the allowlist hosts, whether a call may run outside the
  sandbox and the layer that set each ceiling. The device mirrors it in `intersectOperation`.
  - **Outside the sandbox:** only when the platform (`devices.outsideSandbox`), the org
    (`outsideSandbox`) and the provider's permission support (`outsideSandbox`) all allow it; a
    provider without outside-sandbox support and an instance-boundary provider never do.
  - **Network ceiling:** the narrower of `devices.network.ceiling` and the org's
    `deviceNetwork.ceiling` (`allowlist` is narrower than `open`), clamped to what the provider
    can enforce; `sandbox.limits.egress: none` (the kill switch) closes it.
  - **Network mode:** the device's choice (`devices.network_mode`, the same setting for every
    provider; NULL follows the org), else the org default, else
    `devices.network.default`, clamped to the ceiling. `network_mode: none` is a closed cloud network.
    The owner sets a device's choice on the device page (`PATCH /devices/:id` `network:
    { mode, hosts? }`, `DevicesService.update` / `planNetwork`): within the ceilings and the org's hosts
    (`device.network_not_allowed`), under the ordered locks (membership, device row, the device's
    permission write lock). An API token or the Platform tool (`devices.set-network`) may only
    narrow, compared on the stored setting and on the effective sandbox. The view reports
    `pendingNextUse` / `pendingFilesReset` (`limitsApplyAt: "fileSystem"`) and the audit
    `device.network_changed` (`via: web | token | agent`).
  - **Hosts:** the org's effective hosts (`orgEffectiveHosts`: the platform's `allowHosts` minus the
    org's `excludedHosts` plus its `extraHosts`, or the extras alone under `base: none`; never a
    copy, so platform changes reach every org), intersected with the device's own list
    (`devices.network_hosts`, the same for every provider; an empty one follows the org). A device
    list only narrows.
  - **Per-call host grants** follow `hostGrantCeiling` / `hostGrantRefusal` (same file) under every
    profile: the org's `excludedHosts` never; an allowlist ceiling (platform or org) is hard (only
    the org's hosts; "an organization admin adds …"); `orgHosts: within` keeps grants within them
    ("a super admin adds the host"); nothing on an instance-boundary device, on an
    operation-boundary device whose provider does not report `perOperationHosts`, or on a closed
    network. The kernel reads no machine owner's list: a dial-in provider that keeps one enforces it
    on its side and reports what it then enforces through its permission support.
  - **Network asks** offer what the provider enforces (`networkAskOffer`, `deviceAskTerms` in
    `tools/network-asks.ts`, device-provider spec §6.3): "this run" (`once`, a run grant) only with
    per-operation hosts; "add to this device's list" (`always`) only when the device has a list of
    its own and every asked host passes `deviceListAddRefusal`, applying `next-command`
    (per-operation hosts), `next-use`, or `files-reset` (`limitsApplyAt: "fileSystem"`). Without
    per-operation hosts a host the list cannot take is never asked (its note names who adds it). An
    `always` decision adds the hosts with `DevicesService.addNetworkHostsIn` in the decision's
    ordered prelude (after `lockNetworkAddSubject`, before any conversation row: a widening locks
    the device's Full access roots), writes no run grant and never reruns the command. Without
    per-operation hosts a host the device's settings already allow (its own list, else the org's
    hosts it follows) but its instance has not applied is not asked again, its note says when it
    applies (`onList`); with per-operation hosts every operation carries the device's own list,
    so a refusal of a host on it is the device's own (`deviceBlocks`, e.g. a machine's local
    narrowing) and its note says so, never "it applies".
- **What a provider gets.** `SandboxLimits` carries resources and the outer network only:
  `network: { kind: "open-public" | "allowlist", hosts }`. There is **no `limits.mode`** (the tier
  was removed; the device's `exec` / `create` limits refuse unknown keys, and a provider must
  not require or read a mode). The provider enforces the `limits` it receives and never reads org
  settings or platform switches. A cloud instance's outer network is its sandbox network; a dial-in
  device's commands carry the device sandbox network, and the provider may narrow it further on the
  machine (device-local's owner settings live in its own skill, in `capybara-hq/plugins`).
  - `open-public` (开放挡内网): the public internet on any port. Closed, by resolved address and by
    IP literal alike (the SDK's one table, `packages/plugin-sdk/src/network-classes.ts`:
    `classifyAddress`, `ADDRESS_CLASS_RANGES`, `OPEN_PUBLIC_DENIED_CLASSES` /
    `OPEN_PUBLIC_DENIED_CIDRS`, checked against the kernel's `net/public-address.ts` and the Linux
    forwarder's Python copy): private and LAN ranges, CGNAT, ULA, link-local and metadata
    (`169.254.169.254`, `fd00:ec2::254`, Azure's `168.63.129.16`), loopback and the host's own
    addresses, multicast, broadcast, `0/8`, NAT64 and the reserved ranges. They are reachable only
    by running outside the sandbox. A cloud provider enforces this outside the container (Docker:
    the egress proxy; E2B: its network filter), never by an OS sandbox inside it.
  - `allowlist`: only `hosts` (`validateAllowHost` rejects IP literals, single-label names and
    `.local` / `.internal`; `*.example.com` matches subdomains, not the apex). The same closed
    classes hold: an allow-listed name resolving to a closed address is refused.
  - A provider that cannot allow by domain name must **refuse, or degrade to closed with a
    warning**, and never silently open up (E2B self-hosted `domainAllowlist: false`).
- `cpu` / `memoryMb` are the values **in effect for the org**: a super admin can override them per org in the admin console (deployment setting `sandboxLimitOverrides`,
  orgId → `{ cpu?, memoryMb? }`, cpu 0.25–64, memoryMb an integer in 256–262144, C19); the items given replace the deployment defaults of `sandbox.limits`, and items not given and `diskMb` keep the deployment defaults (kernel `effectiveSandboxLimits`); org admins see the effective values and their source read-only in org settings.
  The provider just enforces the `limits` it receives from `create`; a provider that cannot size each sandbox (such as E2B, where the template decides the size) must state in its README
  "org-level cpu / memory overrides do not take effect for this plugin"; a deployer who needs different sizes uses different templates.
- **The network follows running instances; the rest applies at create.** The kernel records the
  limits an instance was created with (`device_instances.instance_limits`; NULL reads as unknown, and
  an old `{ tier, egress }` record reads as unknown too). On use, when the effective network kind
  differs, the recorded network allows a host the desired one does not cover, or it lacks a desired
  host, it calls the optional `update(h, limits, signal)` under the exclusive lease: `"updated"`
  records the new limits (for a narrowing a provider answers it only once no connection to a removed
  host survives and no new one can open, the SDK doc of `update`; Docker applies allowlist changes
  in place, its egress proxy closing what the new list no longer covers); `"recreate"`, a gone instance, or a provider without `update` destroys and
  recreates the instance on the same files (the existing "recreated" notice). `update` carries the
  holder's fence token and its target is recorded as `pending` first, so a stale replica's late
  `update` cannot leave the instance wider than the record (see "Fencing token" under Lifecycle;
  providers that cannot fence, like E2B, state the residual race in their README and implement `appliedNetwork`, which
  closes it at the next lifecycle step). A non-gone `update`
  failure recreates on instance-bound providers; after an abort, or on a provider with
  `limitsApplyAt: "fileSystem"` (E2B: the instance is its file system), the instance is quarantined
  (suspended or killed) and the error rethrown. A `"fileSystem"` provider without a successful
  `update` keeps the old record, and the device view says `pendingFilesReset` (「重置文件后生效」): the
  record never claims more than is in force. Changes of `cpu` and `memoryMb` still reach only
  instances created afterwards, and `diskMb` only file systems created afterwards. When an
  item cannot be done, say so in the README (Docker's default local volume driver does not limit
  `diskMb`; E2B's cpu / memory / disk are decided by the template).
- **Provider refusals** (auto mode spec §4.2): a failed `createFileSystem` / `create` / `update`
  that is not an abort, gone, unreachable or kernel error is logged with the provider's error and
  replaced (`providerRefusal` in `sandbox.service.ts`); a cloud provider refusing the open public
  network becomes `sandbox.open_network_refused`, any other create `sandbox.create_failed`. The
  sandbox tools turn them into actionable text (`SANDBOX_OPEN_NETWORK_REFUSED_TEXT`,
  `SANDBOX_CREATE_FAILED_TEXT`); the provider's own message never reaches the model (it may name its
  settings). Test the refusal with `setFakeSandboxRefuseOpenEgress`.
- **Neither network prevents data exfiltration**: the open network and the allowlist close the
  internal network, but not data sent to a reachable host (`git push` to github.com, publishing
  packages). What a sandboxed command can send is bounded by what the sandbox can read (the scope,
  the minimal environment, the protected paths closed). The README must say so and recommend
  `deviceNetwork.ceiling: allowlist` / `sandbox.limits.egress: none` for sensitive orgs.
  Where a provider enforces more weakly, write it in the README (E2B looks only at Host / SNI and
  does not verify the destination IP, Ruling M14).

## Dial-in devices (`packages/kernel/src/dial-in`)

> Devices with an owner follow the device model simplification spec §6.1/§6.2
> (`docs/superpowers/specs/2026-12-06-device-model-simplification-design.md`); this section is
> rewritten in phase 4.

A provider whose machines connect to the deployment (device provider spec §5) declares
`permissions.dialIn: { protocol }` and implements `DeviceProvider.dialIn` (`onHello`, optional
`onFrame` / `onClose`, each called in the credential's organization scope. The connection
info carries `{ orgId, machineId, connectionId }`, so the first hello can write an owned row and
a `replaced` close still names the old machine);
providing the point is refused when one is declared without the other. The
kernel knows no device location: local devices are the `device-local` plugin's, and the kernel
treats a dial-in device like any other (its provider, report and permission support).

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
  extension intent with grant reach); a provider on but unconfigured (config invalid or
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
- **Tests.** The fixture `fake-dial-in` (`test/fixtures/plugins/fake-dial-in`, loaded as a bootstrap
  plugin with `fakeDialInPkg()`) relays every provider method as `{ op, args }`, the
  permission-scoped surface too (`operation`, `prepare*`, `browse*`, `background*`,
  `revokeOperation`, each with its scope); a machine refuses with `{ error: { kind, message } }`
  (`gone`, `fileSystemGone`, `refused`, `offline`, else ordinary). Its hello sets the support
  (`outsideSandbox`, `openPublic`, `background`, `perOperationHosts`) and the report's `home`.
  `FakeDialInMachine` (`@capybara-hq/testing`) or `EnvelopeMachine` (`test/helpers/dial-in-machine.ts`,
  for scripted hellos, raw frames and recorded requests) answers it.

## Device services and stream holds (browser use spec §5, §6.2)

- **Loopback ports (spec `2026-11-28-browser-loopback-port-grants-design.md`).** A provider that can
  open exact loopback ports for a service claims `network.loopbackPorts: true` in its permission
  support (only with `outsideSandbox`, operation boundary; otherwise `limitedBy.loopbackPorts:
  "device-update"`) and a dial-in device announces the `loopbackPorts` hello feature (`capybara-device`:
  macOS in `os` mode only). The kernel sends the whole sorted live set as
  `ensureService` opts `loopbackPorts` (`service.ensure` `network.loopbackPorts`, at most
  `LOOPBACK_MAX_PORTS_PER_SERVICE`, parsed by `parseLoopbackPorts`) only when the set is non-empty
  and nothing known refuses it (`knownLoopbackRefusal` in `DeviceServices`: the ceilings allow
  running outside the sandbox, and the support claims `network.loopbackPorts` or is not known:
  none, or one naming an `unavailableReason`); on a known refusal the key is absent; a provider
  forwards it only to a machine that announced the feature. A changed set applies like changed
  network limits (the device folds the ports into `networkKey`, so the service restarts), and
  absent or empty closes all. Only the exact hosts in
  `LOOPBACK_GRANT_HOSTS` on a granted port open; other loopback addresses, private ranges and
  metadata stay closed, and the owner's outside-sandbox ceiling bounds the effective set. Grants
  live in `device_loopback_grants` (24 hours); every ensure sends the live set, and the outbox job
  `device-loopback-refresh` (grant, revoke, ceiling narrowing, deleted conversation or device) and
  the expiry pass refresh a running service, retrying a failed send. A provider reporting a blocked
  loopback host gives `port` and `class` in `ServiceBlockedHost`.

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
  `refresh`, `stop`; `ensure` and `request` are uses like any tool call, so a suspended instance
  resumes; `status`, `refresh` and `stop` never resume one). `refresh` (after the allowlist changed
  outside a tool call: the panel's allow) sends an `ifRunning` ensure; only for a running service
  it applies the device's limits to the instance as a use's exclusive step does
  (`SandboxService.applyLimitsIfRunning`: exclusive lease with intent, deleted device re-checked,
  fence, `applyLimits` on its own budget, never the caller's wait signal; stream holds yield;
  `sandbox.busy` while a use keeps the device, then the next use applies), and once applied sends a
  second `ifRunning` ensure on its own budget (never the caller's spent signal); a provider without `update` is
  recreated there, which ends its services. Every status carries `stateDir`, the
  service's absolute state directory, also when stopped. `ensureService(h, spec, signal,
  { ifRunning: true })` reads only `spec.name` (the kernel sends the name-only spec
  `{ name, runtime: "node", entry: "", args: [], files: {} }`, `nameOnlySpec`; never refuse it),
  never starts anything, re-applies the device's current limits to a running service (a restart
  for that runs the spec the service was launched with and its stored code, never the request's)
  and answers a stopped one's status (implement it: the kernel calls it before every launch
  review, race-free, and after the device allowlist changes). A running service's status carries
  `filesDigest` (`deviceServiceFilesDigest` of the files it was started from) when the provider
  knows it: `ctx.deviceAccess.ensureService` treats a service running other files (an upgraded
  extension) like a stopped one, reviews the start, and the full ensure then stops the old process
  and starts the new files (a roll); without `filesDigest` a running service is kept as before.
  A roll is held (the service kept, rolled at a later ensure) when the calling extension instance
  is draining, is not the package this replica runs, or is not the package the deployment enabled
  (never a roll back to older files), and while the service answers the SDK's roll check
  (`DEVICE_SERVICE_ROLL_CHECK`, `{"busy":true}`: a person in control, a pending handoff), for at
  most an hour after the first busy answer for the same files (a Redis record with a TTL); both
  the first look and the re-check after the review apply these holds. A service must ignore a
  request body it does not know (the roll check reaches every service). A
  provider that reports the old digest after the full ensure is refused with an actionable error
  (no review loop). The audit row `device.service_started` says `reason: "start" |
  "files_changed"` with `filesDigest` (and `replacedStartedAt` for a roll), one row per start
  (a call finding the row of that `startedAt` writes none). Every implementation of the digest is checked against
  `DEVICE_SERVICE_FILES_DIGEST_VECTOR`; the SDK caches the digest per files object. The kernel refuses a spec before any provider call (`serviceSpecIssue`): entry and
  file keys relative with plain segments (no absolute path, `..`, `.`, empty segment, backslash,
  NUL), entry one of the files, no `NODE_*` / `PATH` / `SSL_CERT_FILE` / `SSL_CERT_DIR` /
  `OPENSSL_CONF` / `OPENSSL_ENGINES` / `LD_*` / `DYLD_*` / `CAPYBARA_*` / proxy variables in
  `env`. The review sees
  `env K=V … node <codeDir ?? stateDir>/<entry> …` in the state directory, so run exactly that.
  A provider that can keep code apart from state should, and reports that directory as the
  status's `codeDir`: `capybara-device` writes the files into a device-owned `svc-files/<id>`
  directory the service can only read (R30), so a service cannot rewrite the code a later
  digest-matched start runs; a service launch (never an agent operation) may also register and look up
  Chromium's rendezvous server (`MAC_SERVICE_CHROMIUM_MACH_NAMES`, the patched runtime's `allowMachRegister`;
  core#843; never its `apps.` listener) so the full Chromium build starts under the macOS sandbox, and the launcher
  says so with `CAPYBARA_SERVICE_MACH=chromium`; agent operations can neither read nor write `svc` (the profile)
  nor `svc-files`, and the machine withdrawing consent stops the services (`ServiceSupervisor.reconcile`).
- **Upgrades.** A plugin upgrade (new service files, a new digest) never restarts a running
  service: the old process keeps running until it stops on its own terms (the instance's idle
  suspension, a machine stop, `stopService`, a new instance) and the next start, reviewed again,
  runs the new files. No forced restart without a review.
- **Conformance.** A provider with services must pass `runDeviceServiceConformance`
  (`@capybara-hq/testing`) against one running instance, every `ifRunning` ensure with the
  name-only spec: an `ifRunning` ensure of a stopped service starts nothing and answers `stopped`
  with an absolute `stateDir` (and `codeDir` when reported), both stable, a normal ensure starts
  once, an `ifRunning` ensure keeps it running, the service's `process.argv[1]` is
  `<codeDir ?? stateDir>/<entry>` (`DEVICE_SERVICE_ARGV_PROBE`), requests round-trip its echo
  service, `stopService` stops it. A
  provider that starts a service on `ifRunning` would let a launch run unreviewed. The kernel runs
  it on device-fake (`sandbox/device-fake.test.ts`); every provider plugin runs it in its own
  tests.
- **Host services** (local agents spec, Part 1). A spec with `host: true` runs on the owner's
  personal machine outside the device sandbox, as the machine's user (a service listed in
  `permissions.deviceAccess.hostServices`). Only `HostServiceAccess` (`device-access/
  host-services.ts`) starts or reaches one: the ordinary path refuses a host spec
  (`DeviceAccessService.ensureService` and `DeviceServices.ensure`: `host_not_declared`) and a
  host service's name (`ensureService`, `request`, viewer tickets, loopback grants). Admission,
  in this order: `host_not_declared` (not listed, not a host spec, or the extension came from an
  org-owned catalog item; a host spec with `env` is `invalid_request`) → `invalid_request` (a
  scope the kernel did not issue: a tool handler passes `{ call, deviceId }` with the live call
  it received (the tool registry marks that object while the handler or watcher runs,
  `markCallLive` / `isLiveCall` in `tools/call-scope.ts`; a copy, a kept call or one built from
  strings is refused), a page action or query `{ person, deviceId }` with the `DevicePersonHandle` the kernel put on its args, live only
  while that handler runs, `device-access/person-handles.ts`) → `capability_missing` (extension
  off in the org) → `not_owner` (a tool call's trigger account is not the conversation's owner) →
  `not_personal_device` (the chosen device is not a live personal device of that person on a
  dial-in provider, `deviceHasOwner`) → `host_consent_missing` when the consent the machine last
  reported has `hostServices: "never"` (`HostServiceGate`, reading `device_machines.consent`
  under the shared permission authority locks with the provider call dispatched before they are
  released; the provider is never called) → the provider's `host_consent_missing`, mapped from
  its structured `DeviceAccessError.details` (`{ reason, prompt? }`, validated, the provider's
  message never read) to a fixed kernel text per reason (`hostConsentText`). The machine's
  consent is recorded by `MachineConsents.record` (`dial-in/machine-consent.ts`) from the hello
  and from mid-connection `consent` events (parsed by the gateway with the SDK parser before the
  provider's `onFrame`; an invalid one closes 4400): stored only when its revision is higher,
  audited `device.consent_reported`, the device epoch moved, and the stop owed for services it
  withdraws (gone from `services`, or `hostServices` leaving `on` or set to `never`). No command
  review runs; each new process is audited `device.host_service.started` (`{ deviceId,
  extension, service, digest, serviceId, startedAt }`, deduped like `device.service_started`).
  Placement is state, `device_host_services` (0222): the row is written before the machine is
  asked to start (intent first; the extension's enablement is read again after it), updated with
  the digest and start time, and deleted on a confirmed stop or a start refused before anything
  ran. Starts, explicit stops and owed-stop deliveries of one placement run under its
  `LockService` lock (`host-service-<device>-<ext>-<service>`, outside any transaction, one at a
  time). Writes never clear `stop_owed_at`: only a confirmed stop does (an ensure that finds a
  stop owed delivers it first and deletes the row only if the mark is the one it read; a
  switch-off always bumps the mark), and a start that finds the extension off afterwards marks
  it owed again. Every change that ends host services sets `stop_owed_at` on the rows it covers
  in its own transaction and owes the `device-host-services-stop` job (`device-access/
  host-service-stop.ts`): a switch-off (`OrgExtensionConfigs` in the org, `ExtensionAdminOps` on
  the deployment), the machine's consent withdrawing it (`MachineConsents`), the extension's
  revision grant no longer covering it (`ExtensionRevisionGrants.update`, the one writer of a
  grant's state and keys: a whole revocation, a revoked or retired
  `permissions.deviceaccess.host:*` key, any other transition out of `approved |
  partially_revoked`, or a scope replacement leaving an org out), a device's
  deletion (`DevicesService.remove`), a member's removal (`Offboarding.offboard`) and an
  account's disabling (`AccountsService`). The job stops each owed service and deletes its row,
  keeps the rows of a machine that is away (offline, provider off) or whose provider cannot run
  services (`capability_missing`, no retry, warned once per mark), and settles the rows of a
  deleted device without a confirmation (its machine is closed with 4003 or refused with 401, and
  `capybara-device` stops every host service on each terminal end and on SIGTERM / SIGINT:
  `serveStaged` disposes the device; only a network loss keeps them); `DialInMachines.recordConnect`
  owes the delivery again when an away machine connects, and `HostServiceStopSweepJob` (every 5
  minutes) owes it again for stops owed over 10 minutes on a machine seen in the last 3 minutes
  (a job that ran out of retries) and for deleted devices. Placement writes run in
  `@Transactional` methods; the placement lock is taken outside them. Every host call is a silent device use
  (`withDeviceServices`; the instance is resumed); a person scope holds it as `device-owner`.
  `personalDevices` reports `hostServices` as `null` while not known. What a
  provider must do: forward `host: true` on `service.ensure` (with `filesDigest` the SDK
  `deviceServiceFilesDigest` of the files) and throw `DeviceAccessError("host_consent_missing",
  …)` for the machine's `consent_needed` (`{ key, digest, reason, prompt? }`: the owner answered
  Not now or Don't ask again in the machine's dialog, nobody answered, or a headless machine queued
  `prompt` for `capybara-device prompts allow <id>`); an `ifRunning` ensure finds a
  running host service by its id. A host service's lifetime is not the sandbox's: suspension,
  `create` and the instance's other lifecycle steps leave it running; it ends on
  `capybara-device` exit, consent revocation, the machine setting host services to `never`
  (`ServiceSupervisor.hostHolds`, checked by the owner reconcile, the consent watch connected
  or not, and every request), an explicit stop, its extension switched off, the gate closing, or
  its device or person going (above). A descendant that leaves the process group (`setsid`, a
  detached spawn) escapes the group kills; that is the consented code's choice. Host services are
  not counted as declared device services for the conversation-deleted notice
  (`queryDeclaredDeviceServices`). Tests: `device-access/host-services.test.ts` on `fake-dial-in` with
  `fakeHostServiceHandler` / `setFakeHostConsent` (consent binds a digest) from
  `@capybara-hq/testing`.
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

> Devices with an owner follow the device model simplification spec §6.1/§6.2
> (`docs/superpowers/specs/2026-12-06-device-model-simplification-design.md`); this section is
> rewritten in phase 4.

The kernel owns it; the extension implements only primitives. **Do not do scheduling, timing or state tables in the extension**:

- **State** lives in the device's row (instance status `creating` / `running` / `suspended` / `destroyed`, instance handle, file system handle, owning provider), keyed by
  **device id**, never by conversation. The file system is created with the device; the instance is created lazily on the first sandbox tool call of any session.
  The old `sandboxes` table is no longer used (a later migration drops it).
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
  An instance is named by its handle **and** the row's `created_at` (set by the fenced write after each `create`): device-docker's handle is the instance
  name, the same after a rebuild, so the handle alone would make every holder rebuild in turn and wipe the instance the previous one had just built.
- **Takeover per holder**: each holder records itself in `capk:sandbox-holders:<env>` (TTL `maxCommandSeconds` + 10 min) before its provider calls,
  refreshes the record before every `exec`, and deletes it **before** releasing its lease. The operations a holder admits carry its lease token as
  their holder. Nothing is ever `killAll`ed or `killTagged` (permission runtime cutover B-1); cleanup is exact, by operation id:
  - **Crashed holder.** Every acquirer reads the records without a live lease (`SandboxLeases.deadHolders`, which leaves them in place), owes each
    token's revocation in an outbox row (`SandboxOperationIntents.oweHolderRevocations`, job `sandbox-holder-revoke-<deviceId>-<token>`), and only then
    forgets the records (`forgetHolders`). It then revokes the holder's admitted, dispatching and started-or-unknown intents inline (`revokeHolders`);
    if that fails, the maintenance worker's job retries it. If the outbox write itself fails, the record stays for the next acquirer. A record whose
    TTL lapses before anyone reads it is dropped unowed (its operations are past their device-enforced deadline).
  - **Incarnation nobody else holds.** Under the exclusive lease, on an instance just resumed from `suspended`, after a failed limits change on it,
    and in a `quarantine` that cannot suspend, `revokeIncarnation` revokes every admitted, dispatching and
    started-or-unknown intent of that provider and instance generation (no live dispatcher can exist). On a resume it runs before the row says
    `running`; if it fails, the instance is suspended again (best effort) and the use fails, so the next resume revokes again.
    `background-running` intents keep their starting grant.
  - **Revoked launches.** A revoked `backgroundStart` with no exact ref ends its task in the same transaction (`lost`, a model-readable reason),
    freeing its `maxTasks` slot; the exact revoke stays owed.
  - **Delivery.** Each revocation writes `sandbox-operation-revoke-<operationId>` outbox jobs, which deliver `revokeOperation` until acknowledged.
    The holder also delivers the owed revokes of the instance inline before it runs anything (after a resume, or when it found crashed holders).
    That inline delivery is best effort, as the old `killAll` was: at most 100 per call, nothing without `revokeOperation`, and a failure only
    warned. The owed jobs keep every revoke durable. A revoked exec, read or write whose incarnation no
    longer runs is acknowledged once that incarnation provably ended: its confirmed destruction is
    recorded (`device_instance_destructions`), or the operation is past its admission deadline plus
    `maxCommandSeconds` and a 10-minute margin (the in-sandbox time limit); otherwise it stays owed. A
    revoked start is acknowledged only after a verified end: a `lost` task record (a launch revoked or
    given up before its ref was known) is stopped by the late ref first.
  There is no single-holder path and no single "sandbox in use" marker (the `capk:sandbox-busy:<env>` key of earlier kernels is neither read nor written);
  the cap is always `sandbox.maxConcurrentCommands`.
- **Kernel file writes per path**: `Write`, `Edit`, attachment sync (its marker) and `Skill` copies (the skill's marker) take a per-path
  lease (30 s, renewed, waited for up to 30 s, then the tool error "Another sub-agent is writing this file; wait a moment and retry."). What shell commands write is not
  serialized; the `Bash` description says other sub-agents may run commands at the same time.
- **Fencing generation**: each lease acquisition (shared ones too) first increments `generation`, and later state writes (exclusive holders only; shared holders only move `last_used_at` forward with `GREATEST`) compare against it, so an old exclusive holder's writes necessarily fail (`SandboxLockLostError`).
- **Fencing token** (design `2026-11-23-device-update-fencing-design.md`): the record fence protects the kernel's row,
  not the provider's resources, so `update`, `create`, `destroy` and `destroyByName` made under the exclusive lease carry
  `{ token: fence.gen }` (`DeviceFence`): the generation the holder's own last fenced write committed, strictly higher for
  every later exclusive holder (`destroyRow` and `resetFileSystem` do a fenced increment before their destroys for that). Every fenced write on this path commits on its own before the
  provider call (no transaction around the lifecycle). A provider that can stores the highest token next to its state
  and throws `StaleFenceError`; the kernel handles it as `SandboxLockLostError` (`staleHolder`, warned once with both
  tokens), checked **before** the recreate fallback of `applyLimits`, and never recreates for it; when the holder's
  fenced no-op still succeeds, the provider is ahead of the record and `staleHolder` raises the generation past
  `StaleFenceError.current`, so the next use heals. Fenced writes run outside any ambient transaction. A record write that
  fails after `updated` is outside the `update` try (a stale holder must not fall into the recreate branch and destroy
  the newer holder's instance), and the recreate path does a fenced write before its `destroy`.
  **Intent first**: `applyLimits` writes the target as `instance_limits.pending` (fenced) before
  calling `update`; `updated` records it and clears `pending`, a recreate writes a fresh record, a provider answer that
  changed nothing restores the record, and a thrown or aborted update keeps `pending`. `mustApply` is true while
  `pending` is present (the next exclusive holder re-sends the desired limits with its higher token, which wins whatever
  the arrival order) and `limitsState` says `pendingNextUse`. Tests: the "device update fencing (two replicas)" cases of `test/sandbox/mode-limits.dual.test.ts` (the
  fake's `fencing: "ignore"` shows the race without the fence; `holdNextFakeSandboxUpdate` holds a call in flight) and
  the "fencing token and update intent" cases of `mode-limits.test.ts`.
  **Installed network** (issue #766): a provider that cannot fence its `update` (E2B) implements `appliedNetwork` (a
  read of what its backend enforces, never resuming the instance). Under the exclusive lease, on a resumed instance, a
  running one `ensure` holds, and a new instance of a `limitsApplyAt: "fileSystem"` provider (`createSettled`; an
  instance-bound provider's new instance got the desired limits at `create`), `installedNetworkWider` compares it with
  the recorded `applied` (`installedWider` in `modes.ts`): wider (open public over a list, or a host no recorded entry
  covers), null, or a failed read applies the desired limits again through `applyLimits` (intent, holder's token);
  equal or narrower changes nothing. A `limitsApplyAt: "fileSystem"` provider that cannot apply them then (`update`
  answers `recreate`) is quarantined with the intent kept, never recorded `unapplied` and used. An abort during the read
  on a running instance throws without quarantine. A shared use reads nothing, so a late stale call that lands while the instance
  keeps running is narrowed at its next resume or rebuild. Only asked when the provider also has `update`. Tests: the
  "installed network wider than the record (#766)" cases of `mode-limits.test.ts` (the fake's `reportsNetwork`,
  `setFakeSandboxNetwork`) and the red-proof case of `mode-limits.dual.test.ts`.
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
  conversation of the device shares, and nothing deletes an old one (there is no delete primitive in `device-provider@1`, and another conversation may still use that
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

## Security

- **Docker's socket proxy** (`docker/sandbox-proxy/haproxy.cfg`, the one config core ships; `docker/compose.yaml` inlines it as `configs.sandbox-proxy-haproxy.content`,
  kept equal line for line by `pnpm check:compose-haproxy`): allows only the endpoints `device-docker` uses, containers / volumes are recognized only by names starting with `cap-`,
  and request bodies are rejected by regex for privileged mode, `Binds`, `CapAdd`, non-ASCII keys (Go folds key names by Unicode, `Bindſ` = `Binds`) and so on. **This is only a backstop;
  the main defense is network position**: anything that can reach the proxy can nearly control Docker. **Never publish the proxy on any host address (127.0.0.1 included)**;
  in production, put it only on the internal network where the kernel runs, and do not attach sandboxes to that network. The dev compose publishes it on `127.0.0.1:2375` for the local machine only (Ruling M13); in that case never set the plugin's
  `openEgress: "direct"` (a direct open sandbox can reach the host loopback through `host.docker.internal`); the default `"proxy"` refuses private addresses.
- **The device program's control socket is local and owner-only** (`<machineDir>/run/<hash>.sock`, mode 0600, made only in 0700 directories owned by the user; see `packages/device/README.md`): it never listens on a network address and carries no credential, so it is not a remote surface of the kernel.
- **The proxy config has a copy in capybara-hq/plugins**: the `device-docker` tests start a real HAProxy from `plugins/device-docker/test/sandbox-proxy/haproxy.cfg` in that repository.
  `pnpm check:bootstrap --network` (rule `bootstrap-haproxy`) requires that copy, at the bootstrap manifest's `marketplace.commit`, to equal core's `docker/sandbox-proxy/haproxy.cfg` byte for byte.
  A change to the proxy rules therefore lands in both repositories: in capybara-hq/plugins with a violating case against the real proxy (proving it is rejected), then here with the
  `marketplace.commit` bump.
- **Sandbox images**: the compose `sandbox` profile builds `capybara-sandbox` and `capybara-sandbox-egress` from git contexts
  `https://github.com/capybara-hq/plugins.git#<marketplace.commit>:plugins/device-docker/image` (and `…:plugins/device-docker/egress-proxy`), pinned to the same commit
  (rule `bootstrap-compose-ref` of `pnpm check:bootstrap`). The images themselves (container hardening, the egress proxy that blocks DNS rebinding by checking every resolved IP)
  are the plugin's; see its skill.
- **SDK runtime files** (`SANDBOX_RUNTIME_SOURCE`: `native-files.py`, `linux-sandbox.py`). Two consumers with different
  release units: `capybara-device` sends the bytes of its own bundled SDK inline with every request (always
  `current`), while device-docker builds them into its image in capybara-hq/plugins and, running in the kernel,
  checks the staged copy against the **host** SDK (a mismatch makes every cloud device report "The staged … does not
  match its digest"). So the bundle has a staged set `files` (exactly what released images stage), `current` (the
  newest bytes; inline consumers run these and use a capability only when the file declares it in `features`) and
  `accepted` (by name, every digest a staged copy may have). A runtime change never edits `files` directly: it lands
  in three steps, described in [tools/checks/README.md](../../../tools/checks/README.md) ("Changing the SDK runtime
  sources"): (1) core changes `current` (new bytes in the runtime source file, the old ones kept byte for byte as
  the staged file), the kernel keeps accepting the staged digest and a consumer gates new launcher protocol on
  `features`, falling back to the old behaviour and never granting what the staged launcher cannot enforce; (2)
  after that SDK is released, device-docker restages from `current` and checks against `accepted`; (3) core promotes
  `current` to `files`, deletes the staged copy and moves `marketplace.commit` and the device-docker pin in one PR.
- Logs and errors carry no secrets and no other orgs' ids.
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

## Per-call sandbox escalation

> Devices with an owner follow the device model simplification spec §6.1/§6.2
> (`docs/superpowers/specs/2026-12-06-device-model-simplification-design.md`); this section is
> rewritten in phase 4.

Running one `Bash` call outside the sandbox (`sandbox: "escalated"` with a justification) is the `outside-sandbox`
crossing: Request approval asks the person, Approve for me the review model, Auto auto-grants it within the
outside-sandbox ceiling, except that a sub-agent's escalation or one carrying a credential consent goes to the review
model (`approverForCrossing`, writing-tools). It is also the only way to reach private, LAN, loopback, link-local and
metadata addresses, the Docker and kernel sockets and the protected paths. An admitted escalation gets the escalated
pair (`filesystem: device`, `network: environment`) for its command only (exec or backgroundStart; its native methods
keep the base scope), and only while the call holds an `outside-sandbox` grant and the snapshot's
`outsideSandboxCeiling` holds. `isFullExecutionScope` (`sandbox/operation-authority-types.ts`) recognizes the pair for
the provider support check (`held-operations.ts`) and the `outside-sandbox-off` revocation predicates
(`permission-ceiling-writes.ts`); a machine provider's own enforcement decides the same way. Admission (`resolveInvocation`) refuses an escalation without its grant under every profile, and when the
snapshot's `escalationRefusal` is set (running outside not allowed by a layer, a runtime without `outsideSandbox`, an
unattended run). An escalated call runs as the owner with the device program's environment minus every `CAPYBARA_*`
variable. The device's `commands.log` writes `isolation: "full"` and the grant source for such an operation, never the
command. A cloud device has no outside, so an escalation there is refused before any effect.

## Sandbox network and write rules on the device

> Devices with an owner follow the device model simplification spec §6.1/§6.2
> (`docs/superpowers/specs/2026-12-06-device-model-simplification-design.md`); this section is
> rewritten in phase 4.

The device workers enforce the sandbox; the kernel only computes the scope. What each worker must hold (the conformance
suite in `@capybara-hq/testing` checks it):

- **Open network on the resolved address.** Every sandboxed connection goes through the operation's own proxy (macOS:
  the patched sandbox runtime with `resolvedAddressStrict`; Linux and local Docker: the forwarder), which classifies the
  resolved address (IP literals too, no `localhost` carve-out) with the SDK's address-class table and dials exactly the
  address it checked, so DNS rebinding cannot swap it. The allowlist uses the same path. HTTP(S)- and SOCKS-aware clients
  work on any port; a proxy-unaware client (plain `ssh`) does not connect.
- **Fake-IP resolvers.** When the system resolver answers a name with an address in `198.18.0.0/15` (a router in fake-IP
  mode), the proxy re-resolves it through DNS-over-HTTPS (`SANDBOX_FAKE_IP_DNS` in `network-classes.ts`: RFC 8484 wire
  format at the IP-literal endpoints `1.1.1.1`, `1.0.0.1`, `8.8.8.8`, `8.8.4.4`; one 5 s deadline per name shared among
  them; complete answers cached for their TTL, at most 300 s and 256 names) and judges and dials the real address. When
  that fails the connection is refused naming the fake-IP resolver; the fake address is never dialled.
- **No own-listener connect.** No sandboxed client connects to a loopback listener, its own command's included (a
  listener cannot be told from another process's at the address dialled). On Linux a restricted command may bind and
  listen on loopback for clients outside the sandbox, and `SO_REUSEPORT` / `SO_ATTACH_REUSEPORT_*` are refused by
  seccomp; on macOS listening is refused (Seatbelt cannot restrict a bind to loopback). A dev server that must be reached
  runs through the escalation.
- **Minimal environment.** A sandboxed command never inherits the device program's environment: `PATH`, `LANG`, `HOME`
  and the XDG base directories (on a host, the device's sandbox home `<dir>/home`, kept across commands and writable
  only inside the command's sandbox, never the working directory: that may be the person's repository; in a local-Docker
  container, the working root), a private `TMPDIR` / `TMP` / `TEMP`, the detected tool homes, the proxy variables and the call's
  own `env`, under every profile.
- **Protected paths and chains.** The owner-denied secret paths (`DEVICE_DENIED_SECRET_PATHS`), the device state
  directory, the mandatory write denies and the OS persistence locations (`SANDBOX_SYSTEM_WRITE_DENIES`, LaunchAgents,
  systemd user units, autostart, the crontab spool) are closed under every profile. At operation start the worker
  resolves each protected home location component by component (`device/src/exec/protected-targets.ts`), following
  dangling links, and denies every link on the chain and the final target, anchored: an ancestor of an anchored deny
  never moves away. No directory grant covers a protected path.
- **Reserved staging prefix.** `SANDBOX_RESERVED_NAME_PREFIX` (`.capybara-staging-`, any case; `sandbox-write-denies.ts`)
  is denied to every sandboxed write on both platforms. The Linux broker moves a directory into a guarded prefix by
  renaming it to such a name first, checking it there and renaming it into place with NOREPLACE, under an exclusive
  lock against the operation's other writes (at most 5 s, then EBUSY).

## Known limitations (permission activation)

- **Local Docker mode runs its trusted helpers in helper containers.** A `capybara-device` in Docker mode
  needs no host interpreter: the output spool, recovered-output finalization, skills preparation and the
  environment probe run in helper containers of the digest-pinned sandbox image (no network, read-only
  root, no capabilities, only the step's host paths mounted at the same paths). Spec:
  `docs/superpowers/specs/2026-11-23-docker-device-without-host-python-design.md`.
- **Cloud providers must ship with the kernel.** A cloud provider that still reports `permissionSupport` version 1 or
  reads `limits.mode` reads unprobed against an R3 kernel and admits nothing: release `device-docker` / `device-e2b`
  with support v2 (`boundary: "instance"`) together with the kernel and its bootstrap pins.
- **Public addresses that lead inward** (hairpin NAT to the router's WAN address, a VPN routing public ranges inward,
  an operator NAT64 prefix) are not closed: the classes are decided on the address. Such a machine needs an owner
  allowlist instead of the open network.
- **Version managers are readable under `workspace` reach too.** A restricted exec on a macOS or Linux
  host reads the version manager directories of the device user's home (`TOOL_HOME_DIRS`) and asdf's
  global `~/.tool-versions` read only (`restrictedToolHomes`, never a path at, under or holding an
  owner-denied one), even when the owner limited the connection's project reach to `workspace`.
- **Local read model (capybara-device).** Project reach is per connection: `machine | paths | workspace`
  (`projectPaths` lists the directories `paths` reads); the wire carries it as `projectReach` in the owner report
  (protocol 6) and a refused project path answers `project_refused` with a `refusal` code (`other-connection`,
  `outside-reach`, `denied`; `PROJECT_REFUSAL_MESSAGES`). Reads are the whole machine minus the deny list under
  `machine` (`exec/read-model.ts`, `readStrictOwnerCeilingSync`); the deny list is secret paths, the state directory,
  every other connection's state and working directory and their private temps
  (`<userTemp>/capybara-op-<deviceId>/`). An unreadable other connection fails sandboxed work closed (escalated calls
  and the owner report proceed). macOS denies paths in the Seatbelt profile (`exec/mac-read-policy.ts`); Linux carves
  the denies out of `/` by granting siblings (`exec/linux-read-carve.ts`): subdirectories whole, and the non-denied
  regular files directly inside each expanded directory as exact file roots (the agent pins each O_PATH|O_NOFOLLOW,
  one name only; the SDK launcher's `roots.readFiles` re-checks S_ISREG and identity on the pinned descriptor, skips
  one renamed, deleted or hard-linked since the pin, and grants file reads only, never READ_DIR or EXECUTE). The
  worker sends file roots only when the launcher it carries declares `features: ["fileReadRoots"]`
  (`LinuxRuntimeBundle.fileReadRoots`); with a launcher that does not, the files stay unreadable (the launcher
  before core#742 ignored `readFiles` and closed every inherited descriptor before exec, proven on a real kernel while
  both shipped). An
  expanded directory cannot be listed, more than 4096 carved directories refuses machine reach, and files past the cap
  or the agent's open-file limit are dropped.
  Mounts that show a denied path again (a bind mount, a mount of an ancestor's subtree, covered content, a file system
  mounted inside it and elsewhere, an overlay layer, a loop image) are denied too, from `/proc/self/mountinfo` at each
  ceiling read (`exec/linux-mountinfo.ts`, `mountReexposedDenies`, every reach); mounts of unknown content (an
  unmounted automount point, an unresolvable overlay layer, an unreadable loop backing file) are denied wholesale; a
  table it cannot read or decide (`mountReexposureProblem`) refuses machine reach with `machineReachMountRefusal`,
  never a guess (paths reach then trusts the listed paths). `policy.json` is format 4; an older file is refused at start
  and rewritten from the closed policy by `ceiling set` (`PolicyVersionError`, `replacementPolicy`).
- **Packages that ship `.idea` / `.vscode` do not install in the sandbox.** The editor denies hold
  below `node_modules` too (a directory moved or linked out of it would carry the configuration
  into a folder the owner opens); pnpm's own tarball ships `iconv-lite/.idea`, so its switch to a
  pinned version needs the escalation or a global pnpm of that version.
- **`DockerContainer.ready` is not reset after a `docker rm` or a daemon restart.** The Docker provider keeps
  its readiness flag, so operations on that container fail closed until the provider (the kernel process)
  restarts.

## Tests

- **Kernel tests use the fake sandbox**: `packages/kernel/test/fixtures/plugins/device-fake`, deployment config `{ root }`; multiple replicas sharing one
  root share the same instances. Helpers: `readFakeSandboxOps` (operation counts), `removeFakeSandbox` (simulate gone),
  `setFakeSandboxDelays` (slow operations; `exec` holds a command open), `fakeSandboxState`; the fake declares `concurrentExec`, records each command's tag in
  `procs/<pid>` and logs `exec <id> <tag> <startMs> <endMs>` and `kill-tagged <id> <tags>` in `ops.log`. Concurrent holders: `packages/kernel/test/sandbox/concurrent.test.ts`,
  `concurrent.dual.test.ts`; the Redis protocol: `leases.test.ts`; takeover after killing the executing replica and recovery after suspension:
  `packages/kernel/test/sandbox/sandbox-artifacts.dual.test.ts`. See `packages/kernel/test/sandbox/*`,
  `packages/kernel/test/tools/sandbox/sandbox-tools.test.ts`, `packages/kernel/test/skills/m5-segment3.dual.test.ts` for cases.
- `@capybara-hq/testing` exports what provider tests in capybara-hq/plugins assert on (`SANDBOX_STARTED_NOTICE`, `SANDBOX_RESTARTED_NOTICE`, `SANDBOX_LOCK_TTL_MS`,
  `SANDBOX_SUSPEND_JOB`) and `startFakeE2B`; changing those texts or keys breaks the official providers' tests, so treat them as part of the contract.
- Real Docker, runsc and E2B are tested in capybara-hq/plugins; manual acceptance on real runtimes is in `docs/superpowers/plans/m5-live-acceptance-checklist.md`.
