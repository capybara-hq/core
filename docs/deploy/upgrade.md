# Upgrading Capybara

Read the release notes of every version between yours and the target first. While Capybara is on
0.x, the plugin SDK and the HTTP API may change in breaking ways, and the release notes say how to
migrate.

## Local agent service recovery

Keep migration 0331 in place on rollback. Older replicas can still stop services and revoke
access. They cannot replace a placement with a pending recovery record. An approval on an old
replica may fail and roll back. Retry it on an upgraded replica. New workers ask the original
computer to confirm any missing stop receipt. If it cannot confirm, recovery remains blocked.

## Drain older versions before enabling direct chat

The [deployment setting](../config.md) `directChat` defaults to `false`. It applies to every
organization and takes effect at startup. The web app reads availability from the API. There
is no separate web flag.

1. Leave the setting off. Apply the release's migrations and upgrade **all** API, worker,
   gateway and web instances. Drain old replicas, including workers still processing jobs.
   Refresh open browser tabs before enabling direct chat.
2. Pause incoming traffic while changing the setting. Set `CAPYBARA_DIRECT_CHAT=true` in
   the kernel environment (in Compose, use the new Compose file and set it in `.env`).
   For Helm set `config.directChat` to `true`. Restart or recreate every kernel role with
   the same value. Changing a file alone has no effect.
3. Verify the session-only `GET /api/v1/orgs/:orgId/direct-chat` returns `enabled: true` on
   every API instance. A missing model can still make `available` false. Resume traffic.
   Open direct threads pick up the setting when their streams reconnect.

For a personal deployment, run `./docker/personal.sh stop` before changing the setting.
Start again with `CAPYBARA_DIRECT_CHAT=true ./docker/personal.sh` to enable it or
`CAPYBARA_DIRECT_CHAT=false ./docker/personal.sh` to disable it. The launcher keeps the
data volumes and private state. Supply the setting on each start. Omitting it selects
the default, `false`.

Once direct conversations exist, keep the upgraded binaries even when turning the feature
off. Older APIs can expose the hidden identity as an ordinary Bot. Older workers can mix
memory between people. Older inbox pages can fail to render when the agent is null.

### Suspend and restore direct chat

Pause admission and drain workers with the old setting before switching roles together.
Set `CAPYBARA_DIRECT_CHAT=false`, restart or recreate all kernel roles and wait for workers
to start with the queue hold in place. Verify `enabled: false`, `available: false` and
`reason: "disabled"` before restoring traffic. A mixed deployment
cannot enforce a consistent cutover.

- New direct chats and writes to existing direct threads return HTTP 409
  (`conversation.direct_disabled`). A retry can still retrieve an already committed first
  message receipt without starting work again.
- People can read, search, rename, archive and delete their threads. A turn already in progress may
  finish its work, including sub-agent follow-ups and background results, or be stopped.
  Pending questions and approvals can still be answered.
- After you re-enable direct chat, a background command or sub-agent result that arrived
  while it was off may wake the conversation for another turn. Queued user messages stay
  on hold and never send automatically. Only the owner can resume them by choosing
  **Continue sending**.
- Existing direct threads keep unsent text and inline references in the same browser tab
  across a refresh when session storage is available. The draft is scoped to the account,
  organization and thread. Signing back in as the same person after session expiry
  preserves it. Switching accounts or signing out clears it. Unsaved local files do not survive a reload.

## Name an object store that browsers reach directly

Pages now connect only to the web origin (`connect-src 'self'` in the document policy). Check where
the browser sends an upload:

- To the web origin: nothing to do. Docker Compose and the personal deployment work this way.
- To another origin, such as an S3 endpoint: set `CAPYBARA_WEB_OBJECT_STORE_DIRECT_ORIGIN` on `web` to
  that origin, for example `https://files.example.com` (Helm: `web.objectStore.directOrigin`), in
  the same rollout as the new web image. Otherwise uploads and file previews fail, and the upload
  error names this variable. See [object storage](README.md#object-storage-on-the-web-origin) for the accepted values.

Client extensions can no longer call external services from the browser. Move such calls to the
extension's server code.

## Move Compose kernel and S3 secrets to files

For an existing split-role deployment, back up the database and `.env`. Keep the current
`CAPYBARA_MASTER_KEY` and `CAPYBARA_DEVICE_ENGINE_CALLER_SECRET` values in `.env` (mode 0600).
Keep `CAPYBARA_SETUP_TOKEN` nonempty. If it was missing or blank, generate a value with
`openssl rand -hex 16` and set it in `.env` before upgrading, even if setup already completed.
While a super admin exists, even a valid token cannot run setup again. Outside Compose,
the kernel still treats the setup token as optional.
Keep `CAPYBARA_S3_ACCESS_KEY` and `CAPYBARA_S3_SECRET_KEY` unchanged in `.env`.
Protect both `.env` and rendered Compose output as operator secrets. The keys leave the
kernel environment and `docker inspect` but remain in the rendered SeaweedFS identity
and in `/etc/seaweedfs/s3.json` inside the `seaweedfs-s3` container.
Keep the guard’s separate `secrets/device_engine_caller_secret` unchanged, mode 0400 and
owned by uid 10003. No setup script or new host secret files are required.

1. Copy the target release’s `docker/compose.yaml` and `docker/db-roles.sql` beside `.env`.
   Update any isolation overlays from the same release. Update or remove a pinned
   `CAPYBARA_VERSION` so every kernel image understands the file inputs.
2. Remove direct `CAPYBARA_MASTER_KEY`, `CAPYBARA_AUTH__SETUP_TOKEN`,
   `CAPYBARA_SANDBOX__ENGINE_GUARD__CALLER_SECRET`,
   `CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__ACCESS_KEY_ID` and
   `CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__SECRET_ACCESS_KEY` entries from service
   environment overrides. A direct value plus its file variable refuses
   startup. Keep the database variables unchanged. Init still checks the assembled URLs.
3. From the deployment directory, use the same Compose project, overlays and scaling options
   as before. Run `docker compose pull`, then `docker compose run --rm init`. Only after it
   succeeds, run `docker compose up -d`. The changed service definitions recreate the roles.
   Remove any obsolete stopped containers holding the previous environment after rollback
   is no longer needed.

Compose copies the keys into private files at container creation. Later changes to the values
require recreation. See [master key rotation](README.md#rotating-the-master-key).

## Move E2B devices to the isolated kernel transport

Upgrade the kernel and the thin `device-e2b` plugin together at the #2312 cutover.
Back up any files you need from old devices. Drain **every** replica running the
in-process provider and stop new device creation before switching providers.
The release containing [plugins#600](https://github.com/capybara-hq/plugins/pull/600)
drops `commands`, `stop_receipts` and `instances` in migration 0004. Complete the legacy
cleanup below **before upgrading device-e2b to that release**. Dropping the tables leaves
the sandboxes in place. Old devices become unavailable and must be recreated.

Use the new CLI with the original team's API key. Explicitly configure the platform's
`apiUrl` (HTTPS origin), `domain` (lowercase sandbox hostname) and `apiKey`. For a private
endpoint, keep the `e2b` alias and an enabled install with the approved grant during cleanup.
The CLI reads the effective deployment settings and needs database access. It never reads
the retired plugin tables. Before creating new devices, also set `template` to the reviewed
v2 template alias, `timeoutSeconds` and `domainAllowlist`. Configure the
[E2B marker secret](README.md#the-e2b-marker-secret).

Run the dry run first.

```sh
capybara devices e2b cleanup-legacy
```

Review the sandbox id, state and name on every line. The scan covers running and paused VMs
with a `capybara-sandbox-name` like `cap-device-<id>` and **no** `capybara-deployment` marker.
The CLI labels a VM `deletable` only if this deployment has a `device-e2b` device row
with that id. Other matches are `unattributed` and never deleted. Old `sandbox@1`
VMs named `cap-<conversationId>` are out of scope and require manual removal.

Keep legacy creation stopped. After reviewing the deletable VMs, substitute the printed
SHA-256 digest of their sorted sandbox ids below. Confirmation repeats the scan and
refuses any change to that set before deleting anything. The CLI rechecks each VM and
its device row before deletion.

```sh
capybara devices e2b cleanup-legacy --confirm <digest>
```

The command records `device.cloud_legacy_delete_requested` before each deletion and
`device.cloud_legacy_deleted` after E2B confirms it. A request without a success event
can mean a lost response or an already absent VM. Check the team inventory and audit trail
after an interruption. Repeat the dry run to review what remains. Repeating cleanup leaves
absent sandboxes alone.

After the dry run and confirmed cleanup, disable `device-e2b`, upgrade it without staging,
then enable it again. A staged upgrade refuses with
`Staged migration plugin_device_e2b/0004_drop_legacy_tables.sql must be expand-only`.

## Remove named Engine access

Permission catalog 21 removes `ctx.net.deviceEngine` and `permissions.net.deviceEngine`.
Before upgrading, replace any revision declaring that permission, including third-party
extensions with server full access or dial-in. A saved revision with the declaration
is unavailable even if its grant was approved. Update Docker to the reviewed
`device-docker` rc.46 or a reviewed successor with no named Engine declaration.
The official Docker and E2B providers use kernel brokers. Keep the existing guard
and Engine pairing settings.

Remove `net.deviceEngines` from YAML, Nacos and JSON overrides. Remove
`CAPYBARA_NET__DEVICE_ENGINES`, `CAPYBARA_NET__DEVICE_ENGINES__*` and its file variant from
every kernel role before starting it. These settings now fail configuration validation.
Run `capybara config check` with the new image and deployment settings. Use the release's
Compose bootstrap hashes or review the new catalog before approving custom pins.

## Breaking: object storage runs only isolated

The release that pins the isolated `object-store-s3` 0.1.0-rc.18 (permission catalog 15) runs the
required object store only in the isolated tier. A replica without `extensionHost.isolation`, or one that
cannot admit and ready the store, does not start. There is no migration path: data stored before
this release is not carried over. To upgrade:

1. Stop every replica.
2. Reset the deployment: drop the database and empty the bucket (or use a new database and a new
   bucket).
3. Configure the isolation host on every replica (`extensionHost.isolation`; Compose:
   `docker/isolation-host/setup.sh compose`).
4. Configure storage again: `extensionConfig.object-store-s3` and, for a private endpoint, the
   `object-store` alias ([Private endpoints](#private-endpoints-for-plugin-egress)).
5. Start the replicas on the new release.

The reset is the supported path, not a technical requirement: the release does not change the
object key layout. One deployment was upgraded in place to 0.1.0-rc.227, keeping its database and
bucket. Files stored before the upgrade still download, and new uploads and shares work. To do the
same, take a database dump and a bucket copy first, then:

- Run `docker/isolation-host/setup.sh engine` and then `setup.sh runtime` while the old release
  still serves. `runtime` refuses until the lane slices from `engine` exist.
- Stop every replica, then run `init`. It applies the migrations and then exits non-zero until the
  bootstrap review of the isolated `object-store-s3` is approved. Run
  `capybara bootstrap review`, approve that hash with `capybara bootstrap approve --review-hash <hash>`, then run `init`
  again so the bootstrap moves the pin.
- Recreate the extension Engine guard and its proxy on the new runtime **before** starting the
  kernel roles. A worker that starts against the earlier guard fails with `isolation_unavailable`,
  because the object store must be admitted isolated.
- Start worker, gateway, api and web. No cleanup of the earlier `object-store-s3` revision was
  needed.

## Check database role access before rolling the kernel

In enforce mode, startup refuses extra non-superuser members of the kernel schema owner or the
serving role, including indirect members and read-only analytics logins. Run this check as the
database administrator before rolling replicas. Substitute the actual serving role for
`capybara_runtime` on custom installations.

```sql
WITH allowed AS (
  SELECT nspowner AS id FROM pg_namespace WHERE nspname = 'capybara'
  UNION SELECT 'capybara_runtime'::regrole::oid
)
SELECT r.rolname AS member, a.id::regrole AS privileged_role
FROM pg_roles r CROSS JOIN allowed a
WHERE NOT r.rolsuper AND r.oid NOT IN (SELECT id FROM allowed)
  AND pg_has_role(r.oid, a.id, 'MEMBER');
```

Resolve every returned membership before the rollout. Review global owner defaults and
`capybara` schema defaults with `\ddp`, device cleanup table and column grants with
`\dp capybara.device_*`, and the seven routines created by migration 0282 with
`\df+ capybara.*device*`. Only the schema owner and runtime role may have those grants.
A null routine ACL includes PUBLIC EXECUTE. The standard split-role bootstrap in
`docker/db-roles.sql` restricts existing routines and future defaults. Preserve the runtime
role's execution rights when correcting custom grants. Cloud staging checks these privileges
even with RLS enforcement off.

## Check existing grants after upgrading

After migrations, run this once per deployment with the upgraded CLI and the deployment's
normal database configuration. A read-only database role with SELECT on
`capybara.extension_revision_grants` is sufficient.

```sh
capybara extensions check-realms
```

For Compose, run `docker compose exec api node /app/bin/capybara.mjs extensions check-realms`.
The command reads live grants, including partially revoked and currently uninstalled revisions.
It runs no migrations and changes no grants. It compares the original permission keys with the
recorded full-access keys and realm lists. It does not infer host configuration or undo revocations.

- Exit 0 with `[]` means no missing realms were found.
- Exit 2 returns a JSON array with plugin name, version, SHA-512, generation and missing realms.
  For each row, match the exact revision against the installed or pending package. Review its
  permissions and purposes with the super admin in the platform catalog. For an operator-managed
  install use `capybara extensions review`, or `capybara bootstrap review` for a bootstrap pin.
  Follow the approval command for the reviewed hash only if the listed full access is intended.
  Leave an unneeded revision disabled and revoke its obsolete grant through the permissions UI.
  Re-run the check after review. Never edit grant rows or restore revoked permissions to clear a finding.
- Exit 1 means the check could not complete. Verify database connectivity, permissions and schema version.

An automatic update that needs full access now waits for review. The approved revision remains
in place. A host service needs both server and device full access.

## How an upgrade runs

**Permission catalog 15** marks `object-store@1` isolatable: object storage runs only in the
isolated extension tier, and the host's S3 transport holds the store's `accessKeyId` and
`secretAccessKey`. A replica without `extensionHost.isolation` refuses its object store and does
not start, an `object-store@1` provider beside the required bootstrap store is refused, and the CLI
no longer sets up object storage (import plugins with files from `/admin/plugins`). The catalog
change gives the bootstrap batch a new review hash (`docker/bootstrap-preseed.json`).

**Permission catalog 14** isolates revisions whose only server full-access reasons were policy
hooks on hosts with isolation. This narrows authority and needs no new approval. During the
rollout, older replicas continue under their reviewed server grant. New replicas run the hooks
in isolation and deny protected actions if a decision is unavailable. Once every live replica
reports catalog 14 or later, the kernel retires the policy forcing reasons. Other reasons
continue to require server full access. The policy permissions themselves remain in force.

**Before moving from permission catalog 11 to 12**, check Jina installations outside the
shipped bootstrap, including `bootstrap.extraManifest`. Upgrade versions through
`0.1.0-rc.16` to `0.1.0-rc.17` or later and review and activate the reader placement before
upgrading the kernel. Check the platform reader URL. Older readers fail authentication when
isolated because the child receives no plaintext key. The shipped bootstrap pins rc.17.

While catalogs differ, pause approvals of new revisions providing or consuming `connector@1`
or `web-fetch@1`, declaring HTTP routes or serving UI embeds. Old replicas still require
the previous full-access reasons. New replicas can isolate compatible revisions immediately.
Once all live replicas report catalog 12 or later, the kernel retires those reasons and drops
server full access if no other reason remains. A rollback cannot restore retired authority
automatically. Review again before returning to in-process execution.

**Exception for migration 0286.** If this upgrade crosses 0286, use the
[offline device network cutover](../development.md#public-network-cutover-for-devices-without-an-owner)
in place of the rolling sequence below. Prepare the new configuration separately.
Stop old writers and watchers before changing shared sources or migrating. Never
run old and new versions together across this migration.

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
are replaced. Follow the release notes when a version requires a maintenance window.

Extension upgrades need no restart and are separate from kernel upgrades. Install the new version from
the admin console or with `capybara extensions install`. See
[.agents/skills/writing-extensions](../../.agents/skills/writing-extensions/SKILL.md).

### Upgrade capacity

Each replica shares one `extensionHost.capacity.servingLanes` limit across both revisions
of a plugin. Keep at least one lane for the serving revision and one free for the replacement.
Size for all warm targets. For example, three serving lanes and three replacement lanes
need a limit of at least six on that replica.

If the two sets cannot fit together, the replica refuses the upgrade before waiting for
prewarming. The old revision continues serving. There is no cold fallback. For a busy plugin,
raise `servingLanes` if the node has room, or wait for load to drop and idle lanes to retire
before retrying. A temporary wait for a retiring process can still use the upgrade budget.

For HTTP 409 `extension.cutover_blocked`, check `error.details` for the reason.

- `warm_capacity` gives the shortfall in `missingWarmTargets`. The platform audit event
  `extension.cutover_blocked` and replica log identify the reporting replica and the count.
- `timeout` means the warm-up deadline expired. `freeze_budget` means the final freeze
  expired. Check the attempt's platform audit event for the phase, participant count
  and pending receipts. The writer logs known blockers at the start of preparation.
  If a participant reports a failure after expiry, the audit detail preserves the
  original `cause` alongside the deadline `reason`.
- The grant epoch covers all plugins and orgs. If it changes during an authorization
  check, the replica rechecks the same attempt, grants and org eligibility once.
  Unrelated changes can pass. A second change stops the upgrade with `epoch_changed`.
  `recheck_failed` means the replica could not complete the recheck. `epoch_unavailable`
  means a replica could not confirm a fresh grant epoch. Check recent permission and
  configuration changes or database connectivity. For `authority`, review the grants.
- For `participant`, use the attempt ID and masked replica ID to find the failed step
  in the replica logs. Writer failures record `preparation` or `publication`.
- `unknown` means the attempt has no recorded cause. Check the writer logs for replica
  health at the time of the attempt. For `failing` or `not_configured`, restore the isolation
  checks or configure isolation. For `unknown_protocol`, finish rolling out compatible
  kernel versions. A later health reading cannot establish why the upgrade stopped.

The early check covers only the plugin's serving limit. Other plugins share the node's
sandbox memory and engine launch limits. Those resources can become available during
preparation, so the guard checks each launch. Contention can still cause a wait or timeout
even when the plugin has enough serving slots. Check node and engine usage before retrying.

### Policy hooks during an isolated upgrade

When a plugin runs several policy hooks for the same action, each replica lets an active
chain finish on the old version before freezing dispatch. This wait counts toward the
5-second freeze budget shared by all replicas. If any replica runs out of time, the writer
aborts the upgrade and the old version stays installed.

New chains wait for the decision. Waiting counts toward the first hook's `hooks.timeoutMs`
and any earlier caller deadline. A timeout denies the tool call or model request even if the
old version resumes. If an upgrade times out, check the writer logs and policy hook latency.
Retry during a quieter period. If the same plugin repeatedly exhausts the budget, shorten
its hook chain or reduce the time its hooks spend waiting on dependencies.

Each replica limits the backlog separately for each org and isolated extension. With
the `dev` and `standard` presets, 6 policy checks can hold release slots at once
(12 with `large`). Another `extensionHost.capacity.maxQueuedPerOrg` checks can wait for
a slot. This setting caps the release queue and the serving lane queue independently.
With the standard defaults, the first `maxQueuedPerOrg + 6` requests (256 + 6 = 262)
fit. While all slots and queue entries are occupied, the replica immediately denies
further requests with `release_queue_full`.

Size the queue for the busiest org on a single replica. At 40 requests per second for
one extension, a 5-second freeze can collect 200 requests. At 60 per second it can
collect 300. Raise `maxQueuedPerOrg` before upgrading if the expected backlog exceeds
the available slots and queue space. A larger queue does not extend hook or caller
deadlines.

### Extension admission

The `0.1.0-rc.166` changelog summarizes extension isolation as *"Trusted bootstrap and verified
official marketplace extensions continue to run in the kernel process"*. **"Trusted bootstrap"
means only the kernel's shipped `bootstrap.json` pins**, not `bootstrap.extraManifest`.

Starting with `0.1.0-rc.165` (announced in the `rc.166` changelog), the following extension
sources require **isolated admission** — even when their package name is official:

- `bootstrap.extraManifest` pins
- local archives and config-declared extensions (`extensions` / `CAPYBARA_EXTENSIONS`)
- direct npm installs (`npm:...`)
- third-party marketplace entries

Isolated admission requires the Linux isolation supervisor (a dedicated Linux Docker Engine with
cgroup v2, the built-in seccomp profile, and user namespace remapping or rootless Docker with
systemd; see [Supervised third-party extensions](README.md#supervised-third-party-extensions) and
[host preflight](README.md#host-preflight)). On hosts without that supervisor (for example macOS,
or Linux hosts without cgroup v2 and the dedicated Engine), extensions from those sources **do not
load**. Even with a supervisor, the isolated tier uses a strict allow-list: it admits only
extensions that provide, require or optionally use at most `trigger-source@1`, with no client
code or `permissions.client`, no `permissions.secrets`, `http`, `dialIn`, `deviceAccess` or
`policyHooks`, view-only UI (`kind: "view"`), and a deployment config schema within the
declarative subset. In practice almost all official plugins need the trusted path.

- **Interim workaround (official plugins only):** remove the entry from `bootstrap.extraManifest`
  first (keeping `bootstrap.extraManifest` pointed at a file with empty `marketplaces` and
  `plugins` lists if no entries remain, then running `capybara bootstrap`) so the config-owned
  bootstrap entry does not keep the name, and then install or upgrade the same revision from the
  **official marketplace** (where kernel-verified publisher proof admits it to the trusted
  in-process tier). Check installed extension sources and status in the admin console
  (`Admin → Plugins`) or via `capybara extensions list`, and follow the
  [extension isolation promotion runbook](release.md#extension-isolation-promotion) if you need to
  enable supervised isolation.
- **Non-official code:** there is no interim workaround for non-official code on hosts without the
  Linux supervisor. The purpose-backed permission-model rework
  ([#1367](https://github.com/capybara-hq/core/issues/1367), design in
  [#1373](https://github.com/capybara-hq/core/pull/1373)) replaces this source-based admission
  split with a uniform revision-bound permission review across sources.

**Official marketplace installs from before publisher proofs.** The trusted tier admits an official
marketplace revision only with the publisher proof the kernel records when it imports or upgrades
it. Revisions imported before the kernel recorded proofs have none, so after upgrading across
`0.1.0-rc.165` they are refused at load with the status detail *"Publisher proof missing for this
revision; upgrade it from the official marketplace"*.

- **What the kernel does automatically:** a worker job (`extension-publisher-proof-recheck`, once
  per tick across replicas, at start and every 15 minutes) fetches the npm publish and workflow
  attestations of exactly the installed `name@version`, verifies them against the bundled trust
  root and the integrity recorded at import (the same check an import runs), and records the proof.
  Every replica then admits the revision to the trusted tier on its next convergence (within
  `extensionHost.reconcileIntervalSeconds`). A revision whose attestations are missing (versions
  published with a token, before trusted publishing), signed by another identity or made for
  another SHA-512 stays refused; the job checks it again after 6 hours. A network or registry
  failure (timeout, refused connection, HTTP 5xx) is retried on the next tick. Package bytes that
  do not match the recorded integrity are always refused.
- **Manual fallback:** upgrade the plugin from the official marketplace (`Admin → Plugins`) to a
  revision published by the release workflow; the upgrade records its proof.
- **Under `pin-only`:** the job fetches nothing and upgrades record no proof, so these revisions
  stay refused (status detail *"Publisher proof missing for this revision; pin-only admission
  records none"*). Switch the official publisher proof setting back to `require` to let the kernel
  verify them.

**Isolated runtime verification (`0.1.0-rc.181` and later).** Before marking a plugin to run in the
isolated tier, run its `setup` once in the isolated runtime rather than relying only on the computed
placement result. To disable or re-enable a plugin during rollout or troubleshooting, use
`POST /api/v1/admin/extensions/:name/disable` or `POST /api/v1/admin/extensions/:name/enable`
(requires a super admin session).

### device-docker defaults to gVisor (`runsc`)

The device-docker plugin now runs device containers under gVisor (`runtime: "runsc"`) by default.
Before you upgrade device-docker on a host whose Docker daemon has no `runsc` runtime registered
(`docker info --format '{{json .Runtimes}}'`), either install gVisor and register `runsc`, or set
device-docker's deployment config `runtime: "runc"` explicitly. Otherwise creating a device, or
recreating an instance, fails with an error that names the setting. Existing instances keep their
runtime until they are recreated. `runc` shares the host kernel across organizations.

The Compose files set `runtime: runc` for the bundled device-docker (device-docker 0.1.0-rc.38 and
later default to `runsc`), so a Compose deployment needs nothing unless it wants gVisor: install
and register `runsc`, then set `CAPYBARA_DEVICE_DOCKER_RUNTIME=runsc` in `.env`. **If a super admin
chose `runsc` in the admin console before**, set `CAPYBARA_DEVICE_DOCKER_RUNTIME=runsc` in `.env`
before upgrading: the environment wins over the stored value, so without it devices fall back to
`runc` when they are next created or recreated, and the console field becomes read-only. Any other
deployment (a config file, Nacos, Kubernetes) sets `extensionConfig.device-docker.runtime` itself
before upgrading the pin.

### PostgreSQL runtime connections

The kernel overrides PostgreSQL's server setting with `jit=off` for its runtime pool connections.
Other startup options in the database URL are preserved.

### Permission configuration rollout

For the first upgrade across migration 0286, follow the
[offline device network cutover](../development.md#public-network-cutover-for-devices-without-an-owner)
before resuming traffic. The rollout below applies to an initialized v4 publication.
The hot settings `devices.network.mode` and `devices.network.hosts` govern public access
for devices without an owner. A restart-only change by itself does not activate a policy.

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

### Private endpoints for plugin egress

Official plugins are moving their outbound requests onto the kernel's guarded client (`ctx.net`).
A request made for the platform rather than for an organization reaches public addresses only,
unless a `net.privateEndpoints` alias grants its origin to that plugin. Set the alias **before or
with** the upgrade that brings a plugin's `ctx.net` build whenever the platform points that plugin
at a private address: an internal S3 or MinIO, an internal model gateway, a self-hosted E2B or
Telegram Bot API server, an internal proxy for web search and page reading.

| Plugin | Platform setting that may be private | Alias |
|---|---|---|
| object-store-s3 (required bootstrap plugin) | `extensionConfig.object-store-s3.endpoint` | `object-store` |
| anthropic, openai, openai-compatible and the other model providers | the platform's base URL | `llm-gateway` |
| device-e2b | its custom API endpoint | `e2b` |
| telegram | its custom Bot API server | `telegram-api` |
| jina | its search and reader API URLs (an internal proxy for web search and page reading) | `web-gateway` |

**The alias name is fixed by the plugin.** Each plugin declares the aliases it may use in its
manifest (`permissions.net.privateEndpoints`), and its permission review lists them with the
origin your alias of that name points at (`capybara extensions review` prints it). The kernel admits
requests through an alias only while the plugin's revision declares it and its grant serves that
key. Configure exactly the names in this table (env `…__OBJECT_STORE__…` is the alias
`object-store`). If you configured an alias under another name, rename it before you upgrade to
the enforcing release: for example, move `net.privateEndpoints.minio` to
`net.privateEndpoints.object-store`, keeping its origin and plugins. The Compose files already use
`object-store`. The review (`capybara extensions review`) and the admin overview's private
endpoint list name every alias that lists a plugin which does not declare it. If aliases match
a plugin's origin but it declares none of them, the request is refused even when the origin
is public.

A kernel released before plugins could declare aliases refuses a plugin version that declares one
(unknown permissions key `net`; such versions require that SDK release). Upgrade the kernel first,
then the plugins. Upgrading a plugin that is not a bootstrap plugin to the version that declares
an alias needs a new approval even when the deployment configures no alias: its new permission key
holds the upgrade until a super admin approves it.

**Use object-store-s3 0.1.0-rc.16 or later for private endpoints.** The rc.15 build was the first
to use `ctx.net`. The rc.16 build first declares the `object-store` alias. The bootstrap preflight (which runs
while the bootstrap step of the new pins is not done yet: `capybara bootstrap`, init, or the first
start after the upgrade) **refuses** a deployment whose
`extensionConfig.object-store-s3.endpoint` is a private address without an `object-store` alias
that admits it (earlier pins only warned). The Compose files ship the alias for their bundled
SeaweedFS; a deployment with its own internal S3 or MinIO adds it before the upgrade (the lines
below). A loopback endpoint also needs `allowLoopback: true` on the alias.

**Model providers change with the kernel, not the plugin.** Plugins use the kernel's copy of the
SDK's `configUrlFetch`. From the release that adds `net.privateEndpoints`, it sends the platform's
own base URL through `ctx.net` instead of the global fetch, and this applies to the plugin versions
already installed. So before upgrading the kernel, add an alias for every model provider (for
example openai-compatible) whose platform base URL is a private address; otherwise its model calls
are refused ("the request … was refused by the platform's network rules"). URLs set by an
organization are not affected. To find them, `capybara bootstrap` and every kernel start log a
warning for each URL field of an enabled plugin's platform deployment config (the schema's URL
fields, e.g. model providers' `baseUrl` and openai-compatible's `endpoints[].baseUrl`, device-e2b's
and telegram's custom endpoints) that `ctx.net` would refuse without an organization: a private or
loopback address, plain http, or a host that does not resolve. The warning names the alias lines
to add, and the admin health overview lists the same. These warnings never stop a start.

An alias names one origin (scheme, host and port) and the plugins allowed to use it. Optionally, it
also names a path prefix (`pathPrefix`) and the allowed methods (`methods`):

```bash
CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ORIGIN=http://minio.internal:9000
CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__PLUGINS='["object-store-s3"]'
```

or in the config file (and Nacos):

```yaml
net:
  privateEndpoints:
    object-store:
      origin: http://minio.internal:9000
      plugins: [object-store-s3]
    llm-gateway:
      origin: https://llm.corp.internal:8443
      pathPrefix: /v1
      plugins: [anthropic, openai]
```

- When providers share `llm-gateway`, give each provider a distinct base URL path prefix
  under the alias's `pathPrefix` (for example, `/v1/anthropic` and `/v1/openai` above).
  Configure the gateway to route each prefix only to that provider's upstream and reject
  unmatched paths. Never forward one provider's API key to another upstream. The kernel
  checks the approved destination and prefix. The gateway controls forwarding beyond it.
- Alias requests connect directly and never use `net.httpsProxy`, so an alias host needs no
  `net.noProxy` entry. The kernel resolves and checks the host itself and pins the connection to
  the checked addresses.
- Link-local and cloud metadata addresses stay refused. Loopback (`localhost`, `127.0.0.1`) needs
  `allowLoopback: true`. No alias may use the port of the extension isolation Engine API
  (`extensionHost.isolation.engineUrl`), on any host. `net.allowInsecureLoopback` (tests and
  development only) lifts every loopback refusal by itself, so never set it where the Engine
  listens on loopback.
- Under a narrower `pathPrefix`, paths with encoded slashes or percent signs, `;` parameters or
  encoded dot segments are refused. With `methods`, method-override headers and a `_method` query
  parameter are refused. A `_method` field in a form body is not inspected, so don't rely on
  `methods` in front of a backend that honours it (Rails, Laravel, Symfony): narrow the path
  instead.
- object-store-s3 needs GET, HEAD, PUT, POST and DELETE on its endpoint path and bucket. With
  `forcePathStyle` (MinIO, SeaweedFS) its requests go to the endpoint's origin. Without it, they go
  to `<bucket>.<endpoint host>`, which is the origin the alias must name, except for an IP-literal
  endpoint, which stays path style.
- Redirects are not followed. An organization's own URLs (an org-overridden base URL) use that
  organization's allowed internal endpoints, never a platform alias.
- The shipped `docker/compose.yaml` already defines `object-store` for the bundled SeaweedFS. Keep
  its origin equal to `CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__ENDPOINT` if you change it.

**Host signing for brokered S3 providers.** The host uses its guarded network client only for
`endpoint` (including the configured bucket host for virtual hosting, or the regional S3 origin
when unset). Redirects are refused. Set the final origin directly. `publicEndpoint` is exclusively
for signing browser requests and is never contacted by the signer. Set both to root origins.
The host holds the credentials and sends the signed result only to the authorized caller.
The provider coordinates operations through handles. Object bodies stay between the kernel
and the host transport. This contract does not change the bundled provider pin.

The broker explicitly sets region, credentials, endpoint, standard defaults and retry mode,
one attempt and checksums only when required. FIPS, dual-stack, acceleration and region
redirects are disabled. The pinned SDK has no single client switch for all shared configuration
reads. Keep the kernel environment free of AWS client overrides (`AWS_*`) and shared AWS profiles
(`~/.aws/config`). Configure storage through the provider's platform settings.

**Required isolated storage at startup.** Each replica must start a deployment lane and list
at most one entry under the reserved readiness prefix before publishing the store. The kernel
checks again before opening queues, schedules and gateway connections. This read checks backend
access only. A fresh installation without saved or supplied settings can still open the admin
console for configuration. An invalid, unreadable or partially supplied configuration blocks
startup. Use `/admin/plugins` for imports that need isolated storage. The CLI cannot run its lane.

If a replica exits before it listens, inspect its startup log for the plugin, revision and
readiness phase. Check approval of that exact revision, split database login provisioning,
migration status and the local isolation supervisor and capacity. For a backend failure, check
the private endpoint allowlist, bucket, region, clock and list permission using the reported
HTTP status and S3 code. Keep keys and signed instructions out of diagnostics. Restore the
last approved package and matching settings if needed, then restart the failed replica.
After startup, a lost required store fails readiness on that replica until reconciliation
probes it successfully. Liveness remains independent. Check every replica before resuming
a rollout. Never enable full access as an automatic fallback.

**Upgrade a required store only through isolated cutover (#1919).** Keep the installed
revision pointer on the approved version until publication. Moving it to an unapproved
revision can make every replica unready and prevent new replicas from starting, even
while the old generation can still serve calls. If this happens, restore the previous
approved pointer through the deployment rollback procedure. Review the exact candidate
at `/admin/plugins/pending` before attempting cutover again.

A transient backend error fails that operation and triggers a local read-only check.
Concurrent checks join the same probe. The first probe starts immediately, then a
one-second minimum interval limits additional checks during throttling. Request counts
never fence a replica. For a healthy store, a transient probe failure gets one confirmation
after one second within the same deadline. Two failed probes fence it. Startup, lane loss,
invalid credentials, denied access, signature mismatch and missing buckets fail closed
immediately. For RequestTimeTooSkewed, check NTP on both the kernel and storage servers.
Clock skew invalidates subsequent signed requests too, so this also fences immediately.
Loss requests one local reconciliation. If immediate recovery fails, expect to wait for
periodic reconciliation unless another change triggers it sooner. A retryable error does not guarantee that a write
had no effect. Check the owning operation's intent before retrying a write.

**WebSockets and upgrades through an alias.** From the release that adds `ctx.net.websocket` and
`ctx.net.upgrade`, an alias also says which operations it admits with `operations`: `fetch` (plain
requests, the default, so existing aliases are unchanged), `websocket`, and `upgrade` (an HTTP/1.1
`Upgrade`, with the allowed tokens in `upgradeTokens`, e.g. `[tcp]`). A plugin that moves a long
connection onto `ctx.net` (Slack Socket Mode, Lark's long connection) needs no alias for a public
`wss:` endpoint; an internal one needs an alias with `websocket` before that plugin version is
installed. `limits` tightens the per-connection ceilings for the alias (`maxConnections` through
the alias per replica, `maxBytesIn`, `maxBytesOut`, `maxDurationSeconds`, `idleSeconds`):

```yaml
net:
  privateEndpoints:
    events:
      origin: https://events.corp.internal
      plugins: [slack]
      operations: [websocket]
      limits: { maxConnections: 4, idleSeconds: 120 }
```

The deployment-wide caps live in `net.upgrades` (handshake timeout 10 s, idle 5 minutes with a
kernel ping every 30 s, 1 MiB messages, 16 concurrent per extension instance and organization,
32 per extension and 64 per organization on each replica, 64 MiB per minute per extension). They
apply to upgraded connections only, never to plain `ctx.net.fetch`. A super admin may lower one
extension's share for one organization with its capacity override `maxUpgrades` (never above
`net.upgrades.perOrg`). A refused connection says `egress.upgrade_limit`. Isolated extensions use the kernel broker for upgraded connections. A handshake redirect is followed only on request and only within the same origin (at
most 3 hops, each authorized and checked); a cross-origin redirect is refused.

**In-process egress is metered.** From the same release, the bytes an in-process extension moves
through `ctx.net` for an organization (`ctx.net.fetch` bodies and upgraded connections) are counted
in `net_bytes_in` / `net_bytes_out` (`extension_usage`), not only an isolated extension's.

**HTTP response bodies use wire bytes.** For both isolated and in-process extensions,
`ctx.net.fetch` charges the calling organization and plugin for the encoded response body in
`net_bytes_in`. A gzip response counts at its compressed size. HTTP headers, transport framing
and RPC copies are excluded. In-process HTTP and isolated channel HTTP count transmitted
request bodies, including streamed chunks and multipart boundaries, in `net_bytes_out`. Ordinary
isolated fetches continue to count their encoded request body once in the broker.

`capybara bootstrap` (the compose `init` container) and a starting kernel check object-store-s3
before they install anything. If its platform endpoint is private and has no alias, they log a
warning while the pinned version still uses the global fetch. Once the pin moves to the `ctx.net`
build, they refuse and stop, so storage is not lost after the swap. They also refuse when an alias
exists but would not admit the plugin's requests (a missing method, a narrower path, a loopback
address without `allowLoopback`). An endpoint host that does not resolve where the check runs is
only a warning. Both print the exact variables
to add. The admin overview's health section shows the same gap and the lines to set.

### Single-login database mode removed

`db.mode` and `db.extensionProvisioningUrl` are gone: every deployment runs split database roles
(PostgreSQL 16 or newer), and the config refuses both keys. There is no conversion from a database
that still runs one login and no upgrade path: reset the deployment (a fresh database, or for
Compose new volumes) and install this release with split roles
([Prepare separate PostgreSQL logins](README.md#prepare-separate-postgresql-logins)). Remove
`CAPYBARA_DB__MODE` and `CAPYBARA_DB__EXTENSION_PROVISIONING_URL` from `.env` and any override.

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
didn't change; otherwise take the compose file of the release too. `db-roles.sql` sits beside
`compose.yaml` and moves with it: `docker compose run --rm init` runs the `db-roles` service first.

**External PostgreSQL and overrides.** A deployment whose `compose.override.yaml` points the
kernel at another database (prod's layout) gets these changes from the same release:

- `db-roles` now starts on every `up`, against the bundled `postgres` service (`PGHOST: postgres`),
  and `init` waits for it. Either run `db-roles.sql` yourself as that cluster's bootstrap
  administrator ([Prepare separate PostgreSQL logins](README.md#prepare-separate-postgresql-logins))
  and profile the service out, relaxing `init`'s dependencies:

  ```yaml
  # compose.override.yaml
  services:
    postgres:
      profiles: ["bundled-postgres"]    # when you don't run the bundled database either
    db-roles:
      profiles: ["db-roles"]
    init:
      depends_on:
        postgres: { condition: service_healthy, required: false }
        db-roles: { condition: service_completed_successfully, required: false }
  ```

  or point the service at your cluster (`PGHOST`, `PGUSER`, `PGPASSWORD` of its bootstrap
  administrator, and `postgres: { required: false }` as above). With another `PGHOST` it never
  closes that cluster's `postgres` database (only the bundled one, and only while
  `CAPYBARA_DB_CLOSE_POSTGRES_DATABASE` is `"true"`); close the other databases with their owners
  (the cluster rule).
- The database URLs: set `CAPYBARA_DB__URL` (the runtime login) in the override's environment of
  `init`, `api`, `worker` and `gateway`, and `CAPYBARA_DB__MIGRATION_URL` and
  `CAPYBARA_DB__PROVISIONER_URL` as whole URLs in `.env` (or in the override for `init` and the
  worker). URLs you supply need no `CAPYBARA_DB_*_PASSWORD` variables: interpolation never requires
  them. `init` refuses any of its URLs with an empty password (`user:@host`, which is what Compose
  builds from a missing password variable), naming the variable; a passwordless (trust) login needs
  a URL without the `:` (`postgres://user@host/db`), or is not supported on the Compose path.
  `POSTGRES_PASSWORD` still needs a value, as before (the `postgres` and `db-roles` services
  interpolate it).
- `CAPYBARA_DB__RLS=enforce` is now the default of every kernel role. A deployment that ran
  `db.rls` off or scoped starts in enforce unless it keeps its value in the override:

  ```yaml
  x-db-rls: &db-rls
    CAPYBARA_DB__RLS: "off"           # or scoped: the value you ran
  services:
    init: { environment: *db-rls }
    api: { environment: *db-rls }
    worker: { environment: *db-rls }
    gateway: { environment: *db-rls }
  ```

**Split database roles: init reconciles every login.** `init` needs
`CAPYBARA_DB__PROVISIONER_URL` (the `capybara_provisioner` login) and `CAPYBARA_DB__MIGRATION_URL` (`capybara_owner`); the worker needs
the provisioner URL too, `api` and `gateway` never get it. The Compose file builds them from the
passwords in the root-owned `.env` (mode `0600`); keep any URL you supply yourself there too: a URL
given with `docker compose run -e` applies only to that container, and the following `up -d` runs
`init` again. Every run of `init` ends with `capybara extensions db-login reconcile`, which
reconciles each extension login desired active, one at a time, so the replicas start with every
login ready. It prints one line per extension. A login that is not ready is a warning: that
extension stays off until its login is ready, the others serve, and `init` still succeeds. Only a
required bootstrap extension whose login is not ready fails `init`.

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

**The release that pins plugins with permission purposes changes the batch hash.** Its pins
declare a purpose for every permission, so the bootstrap review can grant them for the first time
(earlier batches showed **Republish with purposes** and granted nothing). The new `compose.yaml`
preseeds the new hash. A deployment with no live grant on an earlier revision of a pinned plugin
(every deployment that only ran the earlier preseed, which granted nothing) matches it, and init
grants the batch. One that approved earlier pins itself reviews and approves the new hash as below.

**The bootstrap review preseed matches fresh installs only.** Each release's `compose.yaml`
preseeds `bootstrap.approvedReviews` with the batch hash a fresh deployment of its pins has, and
`init` applies it (`capybara bootstrap approve`). The hash binds each plugin's previous approval: on
a deployment where a pinned plugin already has a live grant on another revision (an earlier release's approval), the
batch has another hash, so the preseed grants nothing. `init` prints that and goes on, and the
start logs the current hash with the command. Review and approve it yourself once `up -d` has
started the new api:

```bash
docker compose exec api node /app/bin/capybara.mjs bootstrap review
docker compose exec api node /app/bin/capybara.mjs bootstrap approve --review-hash <hash>
```

(or record that hash in `CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS` in `.env` as a JSON list). Until the
enforcing release this changes nothing about what loads; after it, a required plugin without a grant
keeps the deployment from serving. `CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS='[]'` turns the preseed off.
On an isolation host (`docker/isolation-host`), init has the isolation config like the serving roles, so it reviews and preseeds that host profile (the profile depends on isolation being configured, not on the supervisor's readiness; init never reaches the Engine). After upgrading an isolation host from an earlier release, rerun `docker/isolation-host/setup.sh compose` so it copies the current overlay: init refuses to start with the earlier one (it set `INIT_BOOTSTRAP_APPROVE` and left init without the isolation config). `extensionPermissions.autoApprove` is refused in the official images.

The bootstrap step retries each package download a few times (about 8 seconds per package) when the
registry fails transiently (a dropped connection, a timeout, HTTP 5xx); a 404, a refused connection
or a package that differs from its pin fails at once.

### Kubernetes

Run the migrate Job (`capybara migrate`, then `capybara bootstrap`, then
`capybara extensions db-login reconcile`) with the new `capybara-api` image, wait for it to
complete, then update the Deployments. Kernel replicas also apply pending kernel migrations at startup, under the same advisory
lock, so a replica that starts before the Job finishes is serialized with it rather than racing it.
Only `capybara migrate` checks the PostgreSQL version, though, so keep the Job.

## Restoring or cloning a database

A restored or cloned database keeps its E2B marker check value. Start it with the kernel config of
the deployment it came from only when it replaces that deployment, and only after every replica of
the old one is stopped: there is one live database per E2B team. A staging or test copy gets its own
`devices.e2b.markerSecret` (or its own E2B team); it then refuses every E2B call and can adopt,
match or delete none of production's sandboxes. Never reset the check value to make a copy accept a
new secret. See [The E2B marker secret](README.md#the-e2b-marker-secret).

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

## Moving config-declared extensions to install records

The startup config's `extensions` (`CAPYBARA_EXTENSIONS`) accepts local packed `.tgz` paths and file
URLs. These declarations use the [isolated tier](README.md#supervised-third-party-extensions) and appear read-only
in the admin console. A refused approved declaration fails startup and identifies the extension.
A runtime sandbox failure marks the extension failed and retries it on reconciliation.
Changing the list requires a restart. An install record for a declared name returns
`extension.config_declared`. To move one:

1. Get a package of the **same npm package**: a version from npm, or `capybara-plugin pack <dir>`
   (`pnpm pack-plugin plugins/<name>` in a core checkout) from a checkout. An extension name belongs to the npm package that first used it, and a different
   package name is refused (`extension.name_conflict`).
2. Remove it from `extensions` and do a rolling restart. The extension stops loading. Extensions that depend on
   it unload too and show `dependency`, and they reload once it is back.
   - Its deployment config in `extensionConfig` can stay and still applies. You can also move it to the
     admin console.
3. Install the package (admin console, or `capybara extensions install …`) and enable it. The extension
   schema, secrets, org config and approval record carry over. The package loads after its
   execution tier admits the revision and its permissions are approved.
