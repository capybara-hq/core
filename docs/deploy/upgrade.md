# Upgrading Capybara

Read the release notes of every version between yours and the target first. While Capybara is on
0.x, the plugin SDK and the HTTP API may change in breaking ways, and the release notes say how to
migrate.

## How an upgrade runs

1. **Pull the new images first.**
2. **Migrate and bootstrap.** Run `capybara migrate`, then `capybara bootstrap` (the compose `init`
   container does both, or a Kubernetes Job; `capybara bootstrap` needs Redis as well as PostgreSQL)
   and wait for it to finish. The bootstrap step installs or
   upgrades the plugins the new image pins, downloading them from npm or taking them from the
   offline directory (see [Bootstrap plugins](README.md#extensions)); it does nothing when the
   manifest didn't change.
3. **Roll `api`, `worker` and `gateway`** (and `web`) onto the new version.

Kernel migrations are normally expand-only and forward compatible by one version: the previous
version's code keeps working on the migrated schema, so old and new replicas can run side by side
during a rolling update. When you skip versions, old replicas may run against a schema two or more
versions ahead of them. In that case, stop them before migrating, or accept errors on them until they
are replaced. A version note below says when a release breaks this rule and can't be rolled.

Extension upgrades need no restart and are separate from kernel upgrades. Install the new version from
the admin console or with `capybara extensions install`. See
[.agents/skills/writing-extensions](../../.agents/skills/writing-extensions/SKILL.md).

### Permission configuration rollout

`sandbox.limits.egress`, `orgHosts` and `allowHosts` require restart. `devices.outsideSandbox`,
`devices.network.default` and `devices.network.ceiling` are hot; watching a mixed hot/restart payload
publishes only the locally effective network plus the new hot values. Watching a restart-only change never activates it.

1. Prepare the intended source and environment. On a mismatch, inspect the nonsecret `activeHash`
   and `candidateHash` diagnostic. A normal stale restart changes no authority.
2. Start one replica with `capybara start --activate-permission-config <expected-active-hash>`.
   The candidate is that process's validated startup configuration. If another writer won first,
   the command fails before extensions or roles start; review the new active hash before retrying.
   An empty deployment must first start normally, without the activation flag.
3. Roll the remaining replicas onto the same configuration. Old replicas immediately fail future
   permission admission after activation; matching replicas continue. Revocation obligations and
   semantic permission revisions commit together, without waiting for provider calls.

A committed activation survives a subsequent bootstrap/start failure. Retry the same candidate and
expected hash: an already-active candidate is a no-op, including after a lost commit acknowledgment.
An uncertain transaction diagnostic is not proof of rollback. To intentionally restore an earlier
configuration, start it with the **current** active hash. Applicable semantic revisions advance again;
old Full consent is not restored, and users must renew consent when its scope changed.

Startup activation uses a private PostgreSQL session: a 30-second absolute work limit, session
statement/lock/idle-transaction timeouts of 500 ms, and at most 1,500 ms cleanup within startup shutdown
drain. Contention or slow scans may require a deliberate retry. Protocol cancellation needs no SQL
backend-signaling privilege; server or network failure may leave the remote commit outcome uncertain.
These bounds do not change ordinary hot publication or migration timeouts.

### Conversation history cutover (0210)

Use a maintenance window for the first release that applies 0210. Keep the existing PostgreSQL
database, Redis and object storage. Back them up in place using the deployment's normal backup
procedure. Complete this sequence before running any command that starts migration, including
Compose `init` (also started by `docker compose up`) and `capybara admin-create`.

1. Prepare the pinned reader in a separate worktree. Use `--preview` with a read-only connection
   in `CAPYBARA_DB__URL` that can see every org and a new private output directory outside the
   repository. This writes a preliminary export for inspection. The selection covers unmarked
   device-path events, permission and approval events that still fail validation after the former
   reader's normalization, and depth-zero sub-agent histories whose ancestry cannot preserve the
   former request. Descendants are included recursively. The #1180 inventory found 36 direct
   matches in production and 24 in local dev, all with unmarked device paths.

   ```bash
   git worktree add --detach /tmp/capybara-0210-reader 7f9219a073776ac42cf142fb6e11200065a2c7ad
   pnpm --dir /tmp/capybara-0210-reader install --frozen-lockfile
   pnpm exec tsx --conditions=@capybara-hq/source packages/kernel/scripts/export-0210-history.ts \
     /tmp/capybara-0210-reader "$preview_dir" --preview
   ```

2. Block new traffic and keep the old API, workers and relevant device clients running for cleanup.
   Use the existing run abort and permission revocation paths for the selected conversations and
   their descendants. Have the owner delete each selected chat through the web UI or
   `DELETE /api/v1/orgs/{orgId}/conversations/{id}`. This soft-deletes the chat and owes its
   `conversation_deleted` notice to the bound device. A root's notice also clears its descendants'
   state. Keep the devices reachable and wait for the notices to drain from
   `capybara.device_conversation_notices` for those chat IDs. Confirm delivery during the window,
   before the notice expiry. Wait for sandbox operation revocations and their acknowledgments,
   background task cleanup and share revocations.

   Use each transcript's `deviceIds` in the preview manifest to identify devices that will not
   receive a notice, including those attached to a selected child of a retained chat. The list
   includes device bindings on the candidate and its ancestors and devices from the candidate's
   sandbox operations. Before migrating, close the selected conversations' tabs and clear their
   saved per-conversation state on those devices. If the service cannot clear that state
   separately, stop the old service instance and set aside its restore state so it cannot be
   loaded again. Re-pair each affected connected device with fresh service session state before
   letting it resume. Use the provider's equivalent service reset for a managed device.
   Preserve device workspaces and backing storage. A fresh credential alone cannot clear
   restored tabs. Once the old service state cannot be restored there is no state left for a
   notice to clear. Leave any retained chat in place. If cleanup cannot be confirmed, postpone
   the migration.

3. Stop **all** writers, including API, worker, gateway, device clients and any other database
   writers. Keep them stopped through migration. Take a **full PostgreSQL dump** of the existing
   database using `pg_dump` (for example `PGSERVICE=capybara pg_dump --format=custom --file="$dump_path"`,
   where the configured libpq service points at the deployment database). Store it privately and verify its readability with
   `pg_restore --list "$dump_path"`. Record the previous image versions alongside the dump.
   Take the dump before running the final exporter or any migration.

   Next run the exporter again with a new output directory and without `--preview`. Set
   `CAPYBARA_DB__URL` for the **same database**, using the migration role with access to all orgs
   and permission to create or update the receipt table in `capybara`.

   ```bash
   pnpm exec tsx --conditions=@capybara-hq/source packages/kernel/scripts/export-0210-history.ts \
     /tmp/capybara-0210-reader "$export_dir"
   ```

   Set `export_dir` to `/var/backups/capybara/0210-history` on production and
   `${HOME}/Library/Application Support/Capybara/ops-backups/0210-history` on local dev.
   The transcript queries run in a read-only snapshot. After checking transcript counts and
   hashes and writing the operator-only `manifest.json`, the exporter records its absolute path
   and exact conversation IDs in `capybara._history_export_0210`. Check the final IDs against
   the prepared set, check the direct count and reasons against the approved inventory, verify
   the files can be retrieved and record the actual export paths in the release notes. Have the
   maintainer approve any change in scope before migrating. A failed exporter run has no new
   receipt. Use a new directory for a new export run.

4. Apply the migration on the existing database with `capybara migrate` before bringing up the
   new replicas. 0210 refuses a missing receipt for a nonempty deletion set, any mismatch between
   recorded and SQL-selected IDs, unsettled sandbox operations and pending device notices.
   Resolve the reported condition and repeat the applicable preparation and final export.
   Bootstrap and start the API, worker, gateway and device clients after migration. Open and
   continue a retained conversation and check its replay. Use the same sequence for a standalone
   slice 5 release.

If an upgrade must be rolled back after 0210 applies, stop the new writers, restore the **full
PostgreSQL dump from step 3** into the original deployment, and restart the previous images with
their original configuration. 0210 also rewrites retained conversations, so restoring the
transcript export alone cannot roll it back. Keep Redis and storage in place and use the normal
coordinated backup procedure if they also need to be restored.

### Docker Compose

Each release tags its commit `v<version>` (GitHub release), and the `compose.yaml` at that tag
defaults `CAPYBARA_VERSION` to that version. So the usual upgrade moves the compose file and the
images together. In a clone used as in the README quick start:

```bash
git fetch --tags
git checkout v<version>      # compose.yaml and .env.example of the new release
cd docker
docker compose pull
docker compose run --rm init && docker compose up -d
```

Compare your `.env` with the new `.env.example` before `up`. If you pinned `CAPYBARA_VERSION` in
`.env`, change or remove it: a pinned value wins over the compose default. Running new images with an
old compose file (only setting `CAPYBARA_VERSION`) works when the release notes say the compose file
didn't change; otherwise take the compose file of the release too.

**Run `init` on its own first.** A plain `docker compose up -d` replaces `api`, `worker`,
`gateway` and `web` with new containers before the new `init` has run: compose recreates every
changed service first and only then waits for `init` to complete. If `init` then fails (a
migration, or a bootstrap package that can't be downloaded), the new containers never start and
the deployment is down until you fix it or roll back. `docker compose run --rm init` runs the new
image's migrations and bootstrap step in a one-off container while the old containers keep
serving; only when it exits 0 does `up -d` replace them. That `up` runs `init` once more, which
finds the migrations applied and the bootstrap done and needs no network. If `run --rm init`
fails, nothing was replaced: read its output, fix the cause (the registry, a mirror in
`CAPYBARA_PACKAGES__NPM_REGISTRY` or the offline directory, see
[Bootstrap plugins](README.md#extensions)) and run it again. Old replicas run against the migrated
schema in the meantime, which the one-version compatibility rule above allows; when you skip
versions, stop them first as described there.

The bootstrap step retries each package download a few times (about 8 seconds per package) when the
registry fails transiently (a dropped connection, a timeout, HTTP 5xx); a 404, a refused connection
or a package that differs from its pin fails at once.

### Kubernetes

Run the migrate Job (`capybara migrate`, then `capybara bootstrap`) with the new `capybara-api` image,
wait for it to complete, then update the Deployments. Kernel replicas also apply pending kernel migrations at startup, under the same advisory
lock, so a replica that starts before the Job finishes is serialized with it rather than racing it.
Only `capybara migrate` checks the PostgreSQL version, though, so keep the Job.

## Migration locking

- Kernel migrations take a session-level advisory lock (`capybara-migrate:capybara`) for the whole
  run. Concurrent migrators (the Job, `init`, starting replicas) wait for it instead of running twice.
  Extension schemas have their own lock.
- **Each migration file runs in its own transaction.** A failure rolls back that file and stops the
  run. The files before it stay applied, and the next run continues from the failed file.
- Kernel migrations set **no `lock_timeout` and no `statement_timeout`**. A migration that needs a
  lock held by a long-running transaction waits for it. While it waits, its own lock request queues
  ahead of new readers and writers of that table, so the table stalls. Before upgrading, check for
  long transactions in `pg_stat_activity`.
- Extension migrations run by an install or upgrade at runtime are bounded by
  `extensionHost.migrationTimeoutSeconds` (default 300). That bound sets `statement_timeout` and a
  `lock_timeout`. `lock_timeout` only limits waiting for a lock, not the work done after the lock is
  taken, such as building an index.

## Version notes

Notes for upgrades that need more than the steps above. Before 0.1.0 Capybara keeps no
compatibility layers for its earlier builds: the kernel reads only the current formats, and the
migrations rewrite stored data once where they can.

### Scheduled tasks are renamed to automations (migrations 0188 and 0189)

Migration 0188 renames the scheduled task tables (to `automations`, `automation_runs` and
`automation_grants`) and rewrites the stored values that name the feature. Migration 0189 (event
automations) ships in the same release and runs right after it. Neither can run beside old
replicas: old code looks for the old table names, and after 0189 an old replica's run insert
fails, because its conflict target (the tick's unique index) is gone and it leaves the now required
`automation_runs.trigger_key` empty. Stop the old `api`, `worker` and `gateway` replicas before
migrating, then start the new ones.

- **Rename the kernel config group `schedules.*` to `automations.*` before starting the new
  version**: in the environment (`CAPYBARA_SCHEDULES__*` becomes `CAPYBARA_AUTOMATIONS__*`, the same
  field names), in the config file and in Nacos. The config schema is strict and refuses the old
  key, so a kernel that still has it does not start.
- **Jobs already queued are dropped.** `sched-fire` and `sched-settle` jobs in Redis are for the
  old queue names. The ticks those jobs carried are lost; their pending runs are settled when the
  automation next fires. A `once` automation has no next tick, so its run may stay pending (delete
  or re-create such automations if needed).
- **API names changed** (no compatibility routes): the routes `/schedules` are `/automations`, and
  the builtin tools `Schedule*` are `Automation*`. Update clients, agents that name these tools in
  their allow lists, and anything that calls the old routes.

### Local devices move to the device-local plugin (migration 0177)

The kernel no longer serves local devices itself: its `@local` provider is gone, and a local
device is served by the `device-local` plugin (`device-provider@1` over the dial-in channel).
Migration 0177 drops what the kernel kept for local machines (`device_machines.features`,
`local_policy`, `owner_report`, `pending_policy_ops`, `home`, `roots`, `mode`,
`session_isolation`, the tables `device_machine_boots` and `device_instance_bindings`) and
`devices.source`, and removes the `@local` instance rows (the former provider held nothing of its
own; no provider could ever destroy them). A device stays bound to its provider for life, so an existing local device keeps
the provider `@local`, which no longer exists: it is unavailable from now on (`device.unavailable`;
its files stay on the machine) and is never moved to `device-local`. Its owner deletes it on the
devices page and connects the machine again with a `capybara-device` that signs in to the
`device-local` provider (installed and on in the org). Upgrade only to a release that pins
`device-local`. The error codes `device.policy_refused`,
`device.policy_unsupported` and `device.owner_report_stale` are gone, as are the device page's
narrowing route (`POST …/devices/:id/policy`) and `device.ceiling_on_machine`: a device's network
is its own setting for every provider.

The dial-in settings move from `devices.local.*` to `devices.dialIn.*`: rename any of
`CAPYBARA_DEVICES__LOCAL__*` you set to `CAPYBARA_DEVICES__DIAL_IN__*` (the same field names); the
old keys are rejected by the config schema.

### Profiles govern every approval: upgrade the kernel first, then devices

**Behavior change: tool asks under Approve for me and Auto no longer raise person cards.** A
conversation's permission profile now decides every approval addressed to the person who owns it
(platform operations, connector and extension tools, schedule writes), not only device crossings:
Request approval asks, Approve for me lets the review model decide (and asks when it is unsure or
unavailable), Auto (renamed from Full access; the identifier `full-access` is unchanged) runs and
records. Approvals addressed to another role or account, policy denies, fixed denies, ceilings,
unattended runs and tools that require a person to act (`requiresUserInteraction`) are unchanged.

- **Existing conversations** keep their stored profile, so every conversation on Approve for me or
  Auto stops showing cards for its tool asks from this release. People who want every card choose
  Request approval in the composer.
- **Conversations from chat apps** (IM) have no profile picker and default to Approve for me, so
  their tool asks now go to the review model. Open the conversation on the web and choose Request
  approval to see every card.
- **Secret fields are a separate secure input request** (approval kind `secure_input`, migration
  `0175`), asked under every profile after the call's own consent; the web is the only place to
  submit it. The desktop and mobile clients follow in a later release and cannot submit it yet.
- **Reveal routes changed.** The initial password and the invitation link are read by call:
  `POST /api/v1/orgs/:orgId/conversations/:conversationId/runs/:runId/calls/:callId/initial-password`
  and `.../invitation-link` replace the approval-keyed routes (no compatibility routes). Clients that
  call the old routes must follow.
- **Upgrade order: kernel first, then devices.** A device on this release reports the new error kind
  `unsettled`; a kernel that predates it answers a protocol error to that request. Upgrade the
  kernel and run the migration before upgrading `capybara-device` installs.
- A device without scoped operations no longer blocks choosing a profile: all three stay selectable
  and only its device tools refuse, with the cause (an outdated sandbox plugin or runtime).

### Approval-only profiles (device protocol 4): upgrade kernel, devices and providers together

Permission profiles now only choose who approves a crossing; every command runs in the device's
sandbox under every profile, Full access included (see [Devices and sandboxes](../guide/sandbox.md)).
The settings that described "Full access" now describe the device sandbox.

**New config keys** (all hot, covered by the permission configuration fingerprint):

| Key | Environment | Values | Default |
|---|---|---|---|
| `devices.outsideSandbox` | `CAPYBARA_DEVICES__OUTSIDE_SANDBOX` | `allowed` / `off` | `allowed` |
| `devices.network.default` | `CAPYBARA_DEVICES__NETWORK__DEFAULT` | `open` / `allowlist` | `open` |
| `devices.network.ceiling` | `CAPYBARA_DEVICES__NETWORK__CEILING` | `open` / `allowlist` | `open` |

**Cloud devices.** Migrations `0165` and `0167` add `devices.network_mode` / `network_hosts` and copy
an allowlist outer network snapshot into them (an empty or unreadable list ran closed and becomes
`network_mode: none`). A cloud device that followed its org on the allowlist (for example under
`sandbox.limits.orgHosts: within`) keeps the allowlist. A cloud device has no outside of its
sandbox: an escalation there is refused, and `owner_full_access` no longer decides anything a cloud
device may do. The kernel-only mode is recorded with an instance's limits;
that mode never decides a provider update, so toggling the platform's or an org's
`outsideSandbox` updates no running cloud instance. A later release drops the column. `PATCH …/devices/:id`
no longer takes `mode` or `ownerCeiling` (the codes `device.mode_on_device`,
`device.mode_requires_session`, `device.full_access_not_allowed`,
`device.owner_ceiling_confirmation_required` and `device.permission_not_migrated` are gone); it
takes `network` (`{ mode: open | allowlist | none | null, hosts? }`), which an API token or the
Platform tool (`devices.set-network`) may only narrow.

**Local devices.** `capybara-device` converts nothing: it reads only the current `policy.json`
format and refuses an older file when it starts (see "Device protocol 6" below: `capybara-device
ceiling set ...` rewrites it from the closed policy). A missing file never reads as the open
network. New installs (`login`) get outside-the-sandbox off, the open network and `machine`
reach. The CLI is `capybara-device ceiling set [--outside-sandbox on|off] [--network
open|allowlist] [--project-reach machine|paths|workspace]`; `--full-access` is gone. The
deployment cannot change a local device's ceiling (`POST …/devices/:id/policy` and
`device.ceiling_on_machine` were removed; see "Local devices move to the device-local plugin"
above).

**Upgrade order.** This is device protocol 4, a paired release with no fallback:

1. Upgrade the kernel (all replicas) first. It refuses a protocol 3 `capybara-device` with 426
   "Update capybara-device"; a protocol 4 program facing an older deployment says the deployment
   must be upgraded.
2. **Upgrade the cloud sandbox providers with the kernel.** `sandbox-docker` and `sandbox-e2b` must
   report permission support version 2 (`boundary: "instance"`) and must not require `limits.mode`
   (lifecycle limits carry resources and the outer network only). A provider of an older release
   reads unprobed and admits no operation, so cloud devices stop working until it is upgraded. The
   bootstrap manifest of the release pins matching versions: run `capybara bootstrap` before rolling
   the replicas.
3. Upgrade every `capybara-device` on the people's machines.

**Running Docker cloud containers keep their old network until their next suspend or resume.** A
container started before the upgrade keeps the network and egress proxy it was created with; the
new sandbox network (the open public network with private ranges closed, or the device's
allowlist) applies when the instance is next resumed or created. Restart cloud devices (suspend and
resume, or reset their files) after the upgrade so every container runs the new network.

**Offline or pinned-image deployments must rebuild the sandbox and egress images.** The released
`sandbox-docker` expects the sandbox and egress proxy images of the same release. A deployment that
builds them locally (`docker compose -f docker/compose.dev.yaml --profile sandbox build`), mirrors
them, or pins their tags must rebuild or re-pull both before rolling the replicas: images of an
earlier release do not carry this release's sandbox network rules.

**Full access consent resets once.** The consent fingerprint changed, and a stored owner report
from a protocol 3 device cannot be read, so every conversation on Full access reads as Approve for
me after the upgrade (a local machine fails closed until its upgraded program reports again).
People choose Full access again, with the new shorter confirmation, once their device is upgraded.
The next run records a permission context with the sandbox block (`device_sandbox_changed` in
replays, zero drift). Started work keeps its starting grant.

### Upgrading across 0130 / 0131 (auto mode): stop the old replicas first

Auto mode replaces the sandbox tiers. `0130_auto_mode.sql` drops `devices.tier` and deletes the
`deployment_settings.sandboxTiers` row; `0131_device_mode.sql` adds `devices.mode`.

**This step is not a rolling update.** A deployment that runs more than one replica must drain or
stop every old replica (`api`, `worker`, `gateway` and `web`) before applying the migration set: old
code still reads the removed `devices.tier` column and the `sandboxTiers` setting, so after the
migration its device queries fail and its settings read as the new default (auto mode allowed) until
every replica runs the new build. Stop the old replicas, run `capybara migrate` (and
`capybara bootstrap`), then start the new version.

**Check the auto mode settings after the upgrade.** 0130 maps the stored tiers by their `max`
only: the platform's `sandboxTiers` with `max: "open"` or no `max` becomes `devicesAutoMode:
allowed`, anything lower `off`; an org's `sandboxTier` with `max: "open"` becomes `autoMode:
allowed`, any other stored `sandboxTier` `off`. `allowUnsandboxed` is not read, and the source keys
are deleted, so no later migration can recover it. If you set `allowUnsandboxed: false` (open
egress, but no command outside the sandbox), auto mode is now allowed where you had kept the
sandbox on: after upgrading, turn running outside the sandbox off for those orgs (org settings,
`outsideSandbox: off`) or for the platform (`devices.outsideSandbox: off`, or the admin console). Leftover `sandbox.tiers`,
`sandbox.limits.devHosts` or `sandbox.limits.egress: "open"` in the config file, Nacos or the
environment now stop the kernel at startup with an error: remove them and set
`devices.outsideSandbox`, `devices.network.*` and the org's `deviceNetwork` instead.
If the database contains retired permission settings, let affected device work finish or confirm
its stop while the old replicas are still running. Stop those replicas and device clients before
applying `0208_convert_stored_permission_settings.sql`, which converts the retired keys and
inherited allowlist snapshots to current settings while preserving the narrower restrictions.

### Org sandbox networks follow the platform (migration 0134)

An organization's sandbox network no longer replaces the platform's `sandbox.limits.allowHosts`
with a copy. It stores what it adds and drops (spec
`docs/superpowers/specs/2026-11-15-org-egress-ceiling-design.md`), so a change to the platform list
reaches every organization that follows it. Approving a network request adds only the requested
hosts.

- **Migration 0134 keeps every organization's current list exactly.** An organization that had its
  own list (including the copy an earlier approval made) keeps it, as "only these hosts"; it does
  not pick up later platform changes until an org admin chooses 「跟随平台」 (follow the platform)
  in the sandbox settings.
- **Rolling upgrade.** An old replica still running after 0134 may write the old shape when it
  approves a network request or saves the sandbox settings; the new kernel reads that value as an
  empty allowlist (never wider). Avoid org network edits and approvals during the rollout, or re-save
  the organization's network afterwards.
- **A ceiling for the super admin.** `sandbox.limits.orgHosts: within`
  (`CAPYBARA_SANDBOX__LIMITS__ORG_HOSTS`) makes `allowHosts` the ceiling: organizations cannot add
  other hosts, per-call host grants stay within it, and their admins cannot approve network
  requests for hosts outside it. It limits hosts only: set `devices.network.ceiling: allowlist` to
  keep devices off the open network as well. The default `extend` keeps today's behaviour.

### Moving config-declared extensions to install records

Extensions listed in the startup config's `extensions` (`CAPYBARA_EXTENSIONS`) still load. Their source is
`config`. But the admin console shows them read-only: they can't be installed, upgraded or disabled
there, changing the list needs a restart, and installing an extension with the same name returns 409
`extension.config_declared`. The kernel doesn't convert them automatically. To move one:

1. Get a package of the **same npm package**: a version from npm, or `capybara-plugin pack <dir>`
   (`pnpm pack-plugin plugins/<name>` in a core checkout) from a checkout. An extension name belongs to the npm package that first used it, and a different
   package name is refused (`extension.name_conflict`).
2. Remove it from `extensions` and do a rolling restart. The extension stops loading. Extensions that depend on
   it unload too and show `dependency`, and they reload once it is back.
   - Its deployment config in `extensionConfig` can stay and still applies. You can also move it to the
     admin console.
3. Install the package (admin console, or `capybara extensions install …`) and enable it. The extension
   schema, secrets, org config and approval record carry over. If the new package asks for no
   permissions beyond the approved ones, it loads right away.

## Device protocol 6: local read model and per-connection project reach

`capybara-device` now speaks device protocol 6 (`capybara-device/6`), a paired release with the
kernel and no fallback: upgrade the kernel first, then the programs.

- **Reads.** Sandboxed work reads the whole machine minus a deny list (secret paths, the program's
  state directory, every other connection's state and working directory) under the `machine`
  project reach, only the listed project paths under `paths`, and the device's roots under
  `workspace`. `os-user` is gone; `--project-reach` takes `machine|paths|workspace`, and project
  paths are managed with `capybara-device policy add|remove projectPaths <dir>`.
- **Wire.** The owner report carries `projectReach`; a browse of a path the reach does not cover
  answers `project_refused` with a `refusal` code; the deployment's narrowing of the owner ceiling
  is deleted.
- **Policy file.** `policy.json` is now format 4. A format 3 file is refused when the program
  starts. Run `capybara-device ceiling set ...` once: it rewrites the file from the closed policy
  (workspace reach, allowlist network, nothing outside the sandbox, keep-awake off) and prints what
  it reset. Set the allowed domains, credentials, resource limits and keep-awake again, and widen
  the reach if you want it.
- **Linux.** Under `machine` reach, a directory on the path to a denied one cannot be listed, and
  a bind mount of a denied directory stays readable. The first protocol 6 release also left the
  files directly inside such a directory unreadable (`~/.bashrc` when `~/.ssh` is denied,
  `~/.cargo/config.toml` beside `~/.cargo/credentials`); a later `capybara-device` grants each
  non-denied regular file there as an exact file read. See the device README.
- **Old temporary directories.** Earlier versions left flat temporary directories
  `capybara-op-<pid>-*` in the user temp dir (`getconf DARWIN_USER_TEMP_DIR` on macOS); this version
  no longer sweeps them. Remove them by hand once no older `capybara-device` runs.
