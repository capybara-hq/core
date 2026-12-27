# writing-device-providers: SandboxService lifecycle and security

Part of [SKILL.md](../SKILL.md).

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
