# Extension isolation and durable delivery

Status — Draft incorporating the maintainer decisions of 2026-12-03. Batch 4 includes the
isolated host. [Implementation plan](../plans/2026-12-03-extension-isolation.md).

Batch 4 covers step 3 of `extension-trust-not-tiered` and `collab-reimplements-outbox` from the
November 30 design review. [The earlier Batch 4 issue](https://github.com/capybara-hq/core/issues/1196)
and the [tenancy design](2026-12-01-db-roles-tenancy-design.md) establish the prerequisites.

## Baseline on origin/main

Original evidence from core `72107d54550a` and plugins `28d1cfdacc69`. The release workflow
and tenancy sequence were rechecked on core `e7bb671f860b`.

- The org upload service passes the owner into platform import preparation and confirmation. Both
  enforce the declarative-only gate introduced in [#1184](https://github.com/capybara-hq/core/pull/1184).
  [Org upload service](../../../packages/kernel/src/catalog/org-plugin-uploads.ts#L71)
  [Import prepare](../../../packages/kernel/src/catalog/plugin-import.ts#L839)
  [Import confirm](../../../packages/kernel/src/catalog/plugin-import.ts#L1332)
  [Org upload rules](../../../.agents/skills/writing-plugins/SKILL.md#L269)
- The extension skill still describes full trust and the raw SQL search path. The host passes
  `KernelDb.pool` to `ctx`, which applies Kysely `withSchema`. The pool authenticates with its URL.
  The catalog migration path opens a separate migration session with the kernel URL, and the
  config-declared host path uses the same credential. The original RLS decision 9 excluded plugin
  schemas. The later tenancy design supersedes that exclusion and defines D3.
  [Trust](../../../.agents/skills/writing-extensions/SKILL.md#L47)
  [Raw SQL](../../../.agents/skills/writing-extensions/SKILL.md#L173)
  [Host](../../../packages/kernel/src/extensions/host.ts#L750)
  [Context](../../../packages/kernel/src/ctx/create-ctx.ts#L1132)
  [Pool](../../../packages/kernel/src/db/pool.ts#L56)
  [Catalog migration](../../../packages/kernel/src/extensions/migrate-lock.ts#L75)
  [Declared migration](../../../packages/kernel/src/extensions/host.ts#L1780)
  [Original RLS decision](2026-11-23-postgres-rls-design.md#L252)
- [#1251](https://github.com/capybara-hq/core/pull/1251) provisions the identities and adds
  `db.extensionsUrl`. The current host still uses `db.url`. The earlier tenancy probe found that
  cross-schema SQL was a confirmable warning. Treat static lint and the reviewed digest as review
  controls and enforce schema privileges in PostgreSQL.
  [Configuration](../../../packages/kernel/src/config/schema.ts#L375)
  [Tenancy probe and D3](2026-12-01-db-roles-tenancy-design.md)
- Collab writes `event_outbox` with the domain change. Its org/minute drain retries from one minute
  to one hour and gives up after 24 hours. Decision hooks enqueue before commit and flush after it.
  The notice sweep marks older owed activity as notified before scanning younger activity.
  [Table](https://github.com/capybara-hq/plugins/blob/28d1cfdacc69af3ed2020622d973c681e9f7fc10/plugins/collab/migrations/0001_init.sql#L212)
  [Emitter and ladder](https://github.com/capybara-hq/plugins/blob/28d1cfdacc69af3ed2020622d973c681e9f7fc10/plugins/collab/src/events/emitter.ts#L14-L30)
  [Request-side drain scheduling](https://github.com/capybara-hq/plugins/blob/28d1cfdacc69af3ed2020622d973c681e9f7fc10/plugins/collab/src/events/emitter.ts#L62-L75)
  [Decision follow-ups](https://github.com/capybara-hq/plugins/blob/28d1cfdacc69af3ed2020622d973c681e9f7fc10/plugins/collab/src/decisions-queue.ts#L104-L145)
  [Notice sweep](https://github.com/capybara-hq/plugins/blob/28d1cfdacc69af3ed2020622d973c681e9f7fc10/plugins/collab/src/notices.ts#L373-L395)
- Import parses provenance for display and treats failures as informational. The official release
  job publishes the checked-out main commit with provenance and allows a token fallback.
  [Current parser](../../../packages/kernel/src/packages/provenance.ts#L6)
  [Install lookup](../../../packages/kernel/src/extensions/installs.ts#L384)
  [Core publish step](https://github.com/capybara-hq/core/blob/e7bb671f860b9ab11d672a641a3353f5161a5b94/.github/workflows/release.yml#L207-L217)
  [Plugins publish job](https://github.com/capybara-hq/plugins/blob/28d1cfdacc69af3ed2020622d973c681e9f7fc10/.github/workflows/release.yml#L110-L160)

## Trust admission and process boundary

The first release selects execution by the reviewed shipped bootstrap pin or the verified
official marketplace revision. It sends extra-manifest, local and other sources through isolated
admission. Omit extra manifests from the shipped-pin class when operating that release. Runtime
bootstrap checks the pin and matching bytes offline. The required and optional builtin startup
rules continue to apply.

The [2026-12-04 permission model](2026-12-04-extension-permission-model-design.md) supersedes
source-based execution selection. Every revision follows the same purpose-backed approval
review. An isolation-compatible capability always runs through isolation. A server or browser
capability beyond that contract requires explicit, audited full access for the applicable realm
and exact revision. A host configured without isolation needs explicit approval of the kernel's
`host.no-isolation` reason. A configured but failing supervisor fails closed. Once the supervisor
can serve the revision, drain to isolation and retire the host exception. Publisher proof is
review evidence. It can substantiate grant continuity for the same publisher, with additional
realm and forcing-key checks for full access. The operator confirms the exact bootstrap batch
against shared PostgreSQL from the new image, with a deployment-approved offline review hash.

Org uploads remain declarative-only. Only vetted built-in fixtures may bypass production
admission in test harnesses.

A Linux supervisor runs dedicated sandboxed processes per extension and revision, with separate
org lanes. Each process has its own user, PID, mount and network namespaces, a read-only
package/runtime filesystem, a bounded
scratch directory and no host mounts, container socket, inherited environment or privileged
file descriptors. Enforce hard memory and CPU limits on each sandbox, a file-descriptor limit
on its process, and aggregate budgets per extension across its org lanes. Bound kernel queue
size, concurrent calls, and requests and bytes per time window per extension. Reject excess
work before unbounded allocation or kernel service dispatch. Only the private RPC transport
and a PostgreSQL endpoint restricted to that extension are reachable. PostgreSQL access is a database-only transport, preferably a private
socket or fixed local tunnel that cannot route arbitrary traffic. Deny all other raw egress,
including DNS and loopback services. `ctx.net` is the sole outbound request API. Enforce the declared
destination or org endpoint policy, redirects, TLS and private-address rules at the kernel broker.
Refuse isolated activation when the required OS isolation is unavailable. Apply the reviewed
host exception only when the host is configured without isolation. A subprocess on its own,
`worker_threads`, `vm` and the Node permission model do not establish this boundary.

Bind the private channel to the supervisor's extension, package digest, generation and serving
role. Enforce readiness and manifest comparison before registration. Reuse the existing extension
registry, role ownership, reconciliation and generation drain. Stop admissions before draining on
disable, upgrade, revocation and shutdown. Cancel calls, then forcibly terminate within the drain
budget and close sockets and pools. A replacement must pass its own admission. Treat package
tier changes as a drained cutover. A failing isolated process cannot fall back to in-process load.

### Per-extension database identities

Keep the tenancy design's internal `ExtensionDbIdentity.resolve(extensionName)`. Replace its
shared implementation with a mapping from canonical plugin name to an individually authenticated
login for both tiers. The deployment's one-shot bootstrap/owner process provisions the logins and
stores their credentials in a restricted operator-managed secret store. Serving replicas resolve
only the selected credential and pass only that credential into the child. Keep provisioning and
kernel credentials outside the child. Set `CONNECTION LIMIT`, `statement_timeout`,
`idle_in_transaction_session_timeout` and `temp_file_limit` during role provisioning for each
extension login. Size the connection limit
against the aggregate budget across serving roles, replicas, org lanes, migration and relay
access. Verify the role settings and enforce the connection cap. Treat per-role session
timeouts as defaults a hostile SQL client can alter. The PostgreSQL role can also change its
own password, which can disrupt its own reconnects until the operator reconciles the credential.
Keep execution and idle watchdogs outside the child. A trusted database control plane terminates over-budget sessions for extension
logins only. Serving kernel connections keep their unprivileged runtime role.
Verify that one extension cannot exhaust the shared pool or hold open idle transactions
indefinitely.

Under the tenancy migration lock, drain writers and pools, validate actual schema, relation,
routine, sequence, type and journal ownership, then transfer only objects owned in the selected
schema. Retain the migration journal and checksums. Grant only required database connect, own
schema ownership and audited pgvector access where required. Revoke shared grants and sessions
after transfer and verify effective privileges, including inherited PUBLIC grants. Use neither
role switching nor cluster-wide reassignment. Reuse this procedure for credential rotation with
generation fencing. An extension login has no kernel or other plugin schema access or role/DB
creation privileges. A plugin schema owner can grant access to its own schema. Such grants cannot
deny another extension a connection, and the operator reports and revokes them during provisioning.
Core provisioning and upgrade coordination use separate kernel sessions.
Execute the approved migration SQL with the target extension login, in a bounded session, and
mark the approved digest migrated only after success. Reserve host-owned contract object names
before running package migrations and verify them at activation.

Use the scoped dialect and FORCE RLS per the tenancy plan. The sandbox protects kernel data and
other plugins. An extension principal that owns its schema can change its own policies and can
retain data it legitimately saw. Same-extension tenant rows therefore receive an application and
RLS backstop against mistakes. A guarantee against a malicious schema owner would require separate
tenant execution and storage principals and is outside this batch.

## RPC and latency

Use a versioned, length-delimited protocol over the private local transport. Validate schemas and
bound sizes, concurrency and rate at both ends. Register callbacks with typed IDs. Route calls
through the existing kernel guards, org context and manifest permissions. Derive principal, org,
role and call authority from a kernel-issued invocation bound to the channel. Reject mismatches
before service dispatch. Encode errors as safe typed codes. Reserve binary frames for bytes and
streams. Represent signals as cancellation/deadline frames, with EOF cancelling in-flight work.
Exchange invocation data and effective decrypted config only when required. Never put credentials
or config in manifests, durable messages, telemetry, crash dumps or general logs. Stage setup with
static review first, then validate the exported contract in the sandbox. Resolve config and
`needsConfig` before invoking code. Require a supported declarative config schema for isolated
packages that declare config. An unsupported schema blocks admission of that revision. Invalid
values yield `needsConfig` for the affected scope while kernel startup continues. Run any
package-specific validation in isolation.

Replicas cache broker grants by active instance and org. Catalog eligibility changes publish a
hint after commit. On receipt, the replica fences the affected org's cached checks and requires
a fresh PostgreSQL decision before its next admission. A denied decision retires the affected
lanes. Platform-wide changes recheck all cached org grants, including grants whose eligibility
comes through a dependency. Periodic reconciliation and grant expiry cover missed hints.

| Isolated capability | First release contract |
| --- | --- |
| `db`, `signal`, `config`, `log` | Local scoped Kysely pool, scoped cancellation, current effective config and filtered log RPC. Use one isolated process per org invocation lane for decrypted org config, with no reassignment to another org. Run deployment-only setup work separately and include only config permitted for that entry point. |
| `kv`, `bus`, `queue`, `lock` | Namespaced RPC. TTL for KV. Queue handlers run only on worker replicas. `queue.add` on the extension's own defined queue is owed through the kernel outbox under `permissions.queue` alone, as in process; `permissions.outbox` governs only `ctx.outbox`. Lock calls hold a bounded lease with cancellation and fencing tied to the invocation. |
| `net`, `storage`, `models`, `secrets` | Permission-checked broker methods for net, model purposes and scoped storage. Stream bytes under credit. No raw presigned storage URL access or arbitrary secret-store enumeration. Disable `ctx.secrets` in this tier initially. |
| `tools`, `ui`, `setup`, `hooks` | Tools, schema views/actions/queries, read-only setup checks and observe hooks. No client bundles, embeds or policy-hook registrations. Observe hooks keep the existing bounded/drop behavior. |
| `triggers`, `inbox`, `outbox`, `agents`, `conversations`, `people` | Existing permission and authority checks through RPC. Durable effects use the contract below. |
| `provide` | Explicit per-point codecs and allowlist. Initial point surface is `trigger-source@1`. Model-provider streaming has a defined protocol below and remains disabled for this tier. Other points, dynamic HTTP routes, `devices`, `dialIn` and `deviceAccess` require a separate reviewed contract. Unsupported declarations fail before activation. |

The table records the first release's surface. The
[permission model](2026-12-04-extension-permission-model-design.md#isolated-extension-points-and-what-they-see)
defines the subsequent broker contracts for secrets, outbound connections, declared routes,
client UI and the other providers. A capability awaiting its isolated contract remains
available through the reviewed full-access path.

The org lane prevents a later org's invocation from sharing a process with the previous org's
decrypted config. Bound warm lanes with idle eviction and admission quotas. Bootstrap registration
uses metadata and callback IDs. Org lanes repeat setup against that registration contract with no
deployment-wide secret access. Setup checks run with a read-only, ephemeral capability set and
receive neither OAuth client secrets nor member tokens. Withhold DB credentials, queues and other mutating
RPC methods during a check. For checks needing an external probe, expose the kernel's typed
read-only probe surface instead of generic outbound requests.

**Hot paths.** The initial isolated contract excludes policy hooks and model provider
registration. As their isolated contracts land, use the same `hooks.timeoutMs` end-to-end
deadline as in-process policies, with bounded queues and fail-closed handling of missing,
unavailable, late or invalid decisions. At the target load, measure added overhead against
5 ms p95 for a no-op policy chain with the same effective-config work on both sides. Keep
that overhead target separate from the execution deadline.
[Current hook dispatcher](../../../packages/kernel/src/extensions/hooks.ts#L218)

**Model stream contract for a later gate.** One invocation ID, ordered typed `ModelDelta` frames,
and one terminal completion or typed `ModelError`. The kernel grants byte and event credit and
renews on consumption. The producer waits for credit. Cancellation stops the iterator and
upstream request by the caller deadline, with termination when the child does not settle.
Disconnect or missing terminal frame is a provider failure. Keep usage, stop reason, tool call
ordering and opaque provider data lossless. Preserve media references, replay and the kernel's
existing error, timeout and retry rules. Never replay a partial stream at the RPC layer.
[Provider types](../../../packages/plugin-sdk/src/model.ts)

**Transport measurement.** A local Node 24.15.0 Unix socket echo on Apple M5 Pro arm64 used
separate processes, newline-framed JSON, one outstanding echo, 1,000 warmups and 10,000 samples
per payload size. Both ends parsed the received JSON and the child serialized its response.
The local control parsed, serialized and parsed in one process. Times are microseconds.
This measures a transport floor. The deployed Linux sandbox, real codecs, backpressure,
queueing, concurrent org lanes and end-to-end provider behavior still need measurement.

| Payload | IPC p50 / p95 / p99 | Local JSON p50 / p95 / p99 |
| --- | --- | --- |
| 256 B | 9.42 / 14.42 / 28.46 | 0.63 / 0.83 / 1.00 |
| 4 KiB | 13.83 / 20.75 / 33.87 | 4.37 / 4.92 / 6.04 |
| 16 KiB | 50.33 / 81.83 / 95.17 | 13.67 / 16.75 / 17.13 |

Compare in-process and isolated no-op tool, setup and broker round trips on Linux at one and
32 concurrent calls. Report p50, p95, p99, resource use, and saturation behavior.

**Maintainer ruling, 2026-12-04.** At 32 concurrent unary calls the budgets are **≤5 ms added
p95 for warm calls with a cached grant** and **≤20 ms added p95 on a cold grant, including the
PostgreSQL grant read and effective-config resolution**. Compare against the in-process path
with the same effective-config work. Report misses as benchmark alerts and keep them advisory
for CI and rollout.

The [implementation measurement](https://github.com/capybara-hq/core/pull/1302) used Linux
arm64, Docker 29.10.1 with user namespaces and cgroup v2, Node 24.22.1, PostgreSQL 15.20, and
Valkey 8.1.10. Each arm ran 768 unary calls with a real 256-byte KV read, eight concurrent
callbacks on each of four already-running org lanes. Warm grants used zero PostgreSQL reads.
The cold run cleared cached grants while leaving the lanes running.

| Effective config | Warm isolated p95 (ms) | In-process p95 (ms) | Added warm p95 (ms) | Cold isolated p95 (ms) | In-process p95 in cold run (ms) | Added cold p95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Follows platform | 13.772 | 3.188 | 10.584 | 83.975 | 2.397 | 81.578 |
| Org copy with encrypted secrets | 23.552 | 18.873 | 4.679 | 231.915 | 67.636 | 164.279 |

The platform-following path exceeded the warm budget. Both paths exceeded the cold budget.
Against direct in-process KV without config resolution, added p95 was 13.208 ms warm and
83.379 ms cold for platform-following config, and 23.212 ms warm and 228.390 ms cold for org
copies. The cold run for org copies had elevated tails across its control arms as well.

**Callback follow-up, 2026-12-04.** The tool caller resolves effective config once and passes it
to the adapter. The adapter still resolves config for callbacks that arrive without it. The
Linux benchmark used the same 32 concurrent callbacks and 768 samples per arm, with catalog
sources and analyzed PostgreSQL tables. Both in-process and isolated callbacks include one
config resolution. Cold measurements start with a grant miss and already-running lanes.
The four orgs coalesced each batch into four grant reads. Warm calls made zero grant reads
and resolved no config in the adapter.

| Effective config | In-process p95 (ms) | Warm isolated p95 (ms) | Added warm p95 (ms) | Cold isolated p95 (ms) | Added cold p95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Follows platform | 2.313 | 9.539 | 7.226 | 16.130 | 13.817 |
| Org copy with encrypted secrets | 16.557 | 17.831 | 1.274 | 29.024 | 12.467 |

Both cold paths met the 20 ms budget with the pool under the benchmark's usual load. Direct KV
without config resolution had p95 of 0.536 ms for platform-following config and 0.702 ms for org
copies. Two warm-only repeats put the added p95 at 8.548 and 8.102 ms for platform-following
config and 6.963 and 4.609 ms for org copies. Platform-following calls exceeded the 5 ms budget
in all three runs. Org copies met it in two.

A separate cold-grant profile ran 80 checks per scenario using the ten-connection kernel pool.
For the catalog-backed path, total p95 was 11.560 ms with an idle pool and 25.111 ms when all
ten connections were held for 20 ms. Checkout p95 increased from 4.884 to 20.800 ms, while the
scoped database round trip was 5.737 ms and 4.233 ms, respectively. These are marginal
percentiles. PostgreSQL reported 0.888 ms planning and 0.405 ms execution at p95 on the
analyzed fixture. Before `ANALYZE`, PostgreSQL selected JIT, and execution p95 was
118.502 ms, including 115.672 ms of JIT work. This reproduced the high cold latency in the
initial synthetic fixture.

Prototype stream framing in the benchmark only. Record time to first frame, per-frame delay,
throughput, memory under a slow reader and cancellation latency. A future model-provider
admission review requires at most 10 ms added p95 time to first delta and 5% throughput loss at
that load with bounded buffering.

## Durable extension effects

An extension transaction always uses an extension connection. A kernel transaction always
uses a kernel connection. Reuse the kernel's `OutboxService` and worker relay. For an effect
with no extension write, the broker persists its receipt and effect or outbox job in one
kernel transaction before acknowledging. For an effect owed by a plugin-domain write, the
following handoff preserves commit atomicity without sharing a connection or using 2PC.

1. The SDK accepts an optional local extension transaction, `tx`, on `ctx.outbox.add`,
   `ctx.triggers.emit` and `ctx.inbox.post`. Pass a stable `idempotencyKey` in the durable options.
   The SDK and kernel support the one-argument direct trigger and inbox calls for one release.
   The kernel derives their keys from the normalized effects and logs a deprecation warning.
   A repeat of an identical legacy inbox post returns its stored receipt, including when the caller
   left out `dedupeKey`. `ctx.outbox.add` accepts only a job on a declared queue owned by the
   extension, or a typed inbox resolution by recipient and post key. It accepts an
   absolute `runAt` for genuine delayed jobs. Direct trigger and inbox calls keep returning
   their existing committed result. The transaction-bound overload returns a staged receipt
   with a stable key and no delivered-result claim. Reuse existing trigger and inbox dedupe
   identities as effect keys wherever already present. The options do not enter job payloads.
2. In the transaction-bound form, the kernel validates the intent and signs an envelope with
   the `extension-outbox-signing-key` keyring, a kernel-only secret in the existing deployment
   secret store (`_deployment` scope, `kernel` namespace), shared across replicas. Sign the key ID,
   kernel-assigned `issuedAt`, normalized payload hash, extension identity, org, principal, kind,
   idempotency key and verified authority. For a `causeOf` handle, include its verified validity
   interval from the stored `created_at` and `expires_at`, and its cause and depth. At receipt the relay verifies
   the signature and checks that `issuedAt` falls within that interval and is no later than
   the relay clock plus allowed replica skew. Use the signed snapshot for later delivery,
   including delivery after the original handle expires. New signatures use the active key ID.
   Publish the keyring and its active ID atomically. Once a key is inactive, the kernel retires
   it only after in-flight writes and all unsettled handoffs, including parked rows, release it.
   A missing provisioned table defers key retirement until the relay can read its envelopes again.
   The envelope contains no secret config or bearer capabilities. The SDK writes it through the exact local transaction. The transaction stays
   local to the extension. A rollback erases both the plugin write and the intent. A copied or
   edited envelope cannot gain scope, change its payload or select another destination.
3. A kernel-owned relay reads committed envelopes through a deployment-provisioned narrow
   read/settle grant on the contract table only. The deployment contract owner holds the
   table, and extension logins receive insert only. An extension may remove its own schema
   and disrupt availability, so the relay reports a missing provisioned table as a health fault
   once per outage across replicas. A claimed name alone never implies a table. A revision refused
   before activation emits one redacted diagnostic with a remediation step. The worker keeps
   provisioned tables in its durable inventory after unload and uses bounded batches and one claimed relay
   per extension. It treats all table contents as untrusted and verifies the
   envelope before using it. Persist a unique kernel receipt keyed by extension, org, effect
   kind and idempotency key. Check normalized payload hash on duplicates and surface a
   conflict for mismatched effects. The receipt and application of the trigger/inbox change or
   insertion via `OutboxService.add` commit together. Acknowledge the handoff only after the
   kernel commit. A crash between commits repeats the receipt lookup. The relay can process
   the table when the extension process is absent. A wake after commit is an optimization.
4. Recheck org enablement, permission, target scope and recipient eligibility at delivery.
   Keep an owed item visible during temporary failure or disablement. Park exhausted or
   permanently refused work in existing admin dead-letter handling with classified diagnostics
   and a per-extension cap. Park the source row ID, payload hash and size. Redrive loads the
   original envelope from its extension table and verifies it again. On org removal, record
   a terminal cancellation. Permission at delivery is the revision's current grant, checked
   through the same lease as the request-time check (within the 5 s grant epoch), on both tiers:
   a trigger its type's key, an inbox post or resolution `permissions.inbox`, a queue job
   `permissions.outbox`. A key revoked after staging records a terminal `permission_revoked`
   cancellation and is never retried; a retried handoff of a cancelled effect (a relay that
   stopped before settling it) finds the cancellation and is never applied, even once the key is
   served again. The grant is that of the revision serving the extension now: after an upgrade to
   a revision that no longer declares the key, the effect is cancelled (fail closed). Revocation
   takes effect within the 5 s grant epoch plus milliseconds: a lease that has not yet seen it, or
   a revocation between the check and the commit of the apply. A grant that cannot be confirmed is
   refused as at request time (`grant_unconfirmed`); it spends no attempt, is retried every 30 s,
   and is parked 24 h after staging, counted apart (`capybara.extension.effects.parked` with
   `reason=grant_unconfirmed`). No age-based disappearance. Keep receipt tombstones through source
   replay and migration, then remove the org's receipts during final erasure. Verify tenant
   isolation in receipt policies.
   A queued callback can execute more than once, so handlers remain idempotent. Inbox
   resolution by post key is monotonic. If resolution delivers first, record a tombstone so
   a delayed post cannot recreate the actionable item. For new durable posts, the receipt
   dedupes even resolved and expired items. Preserve account/plugin ownership and inbox
   action re-authorization.

This introduces one generic commit handoff for writes across identities. Delivery, dispatch and
redrive use existing kernel infrastructure. There is no plugin-owned drainer or retry ladder.
Expose operational state through extension status and existing outbox admin operations.
Activation and migration use the existing HTTP surface. Any route introduced during
implementation requires a Platform operation with the route's exported schemas or an explicit reasoned exclusion in the same PR.
[Kernel outbox](../../../packages/kernel/src/infra/outbox/outbox.service.ts#L99)
[Trigger identity and cause](../../../packages/kernel/src/automations/events/trigger-events.service.ts#L140)

## Collab migration and cutover

The SDK and kernel publish the durable options and the one-release bridge for existing direct calls.
Update all plugins-repo callers in the Collab release before the bridge is removed. Those callers are
`plugins/collab/src/notices.ts`, `plugins/collab/src/decisions-queue.ts`, and
`plugins/collab/src/events/emitter.ts`. Move the emitter's calls to mutation-time staging as
part of its removal. Keep existing trigger and per-recipient inbox dedupe identities and
preserve decision generation keys. Update the published minimum kernel/SDK version and verify
the Collab cutover against the published versions. Each deployment switches Collab writers and
kernel together at the cutover. Any old Collab drain runs on the old kernel/SDK pair.

Each new mutation stages trigger and assignment, handoff and watcher notices with the domain
change. Stage decision posts in the transaction that creates or re-addresses the decision and
resolve them by recipient and post key on close or re-address. Continue to resolve legacy
posted item IDs stored as domain state. Reminder, escalation and expiry are actual domain
timers. Keep their current payloads and schedule them durably. Their handlers check current
decision state and stage effects with their write. Remove the notify/resolve catch-up jobs,
immediate flush, minute buckets and decision delivery flags used only by the retired machinery.

1. On the last old Collab release, stop admission of new writes across replicas and wait for
   in-flight mutations. Keep its existing drain, notice and decision follow-up workers
   available until owed events, activity notices and notify/resolve jobs have settled.
   Inspect undelivered and failed event rows. The old drain excludes `failed_at` rows and
   normally gives up after a day. Remediate failures with the old release and its existing
   delivery operations under the original dedupe keys, with verified delivery before marking
   a row settled. Keep the rollout blocked while outstanding rows remain. Account for all
   legacy obligations before old pruning can hide them. Previously pruned events and activity
   marked notified by the old age cutoff may already be unrecoverable.
2. Once the drain is verified, fence all old writers and consumers. On the new release, the
   first migration uses plain SQL to assert every legacy `event_outbox` row has
   `emitted_at IS NOT NULL AND failed_at IS NULL`. Add and validate a named CHECK constraint
   on the legacy table in the same journaled migration transaction. An empty table passes.
   Either pending or failed rows abort activation and leave the schema and migration journal
   unchanged. Run the check across all orgs under the tenancy migrator's explicit platform
   scope. Keep the table during the switch. Finish removing retired queue entries while old
   workers are fenced, retaining delayed reminder, escalation and expiry entries. One release
   runs the new code with the old storage still present.
3. In a later release, verify that every serving revision has switched and no remaining code
   or jobs depend on the retired state. Drop the retired table and delivery-only columns using
   a new, reviewed contract migration with the required destructive exemption and reason.
   Keep applied SQL immutable. Amend the Extensions rule from “migrations expand-only” to
   “expand during version overlap, contract in a later reviewed migration after every reader,
   writer and worker of the old format has drained.” This applies the existing two-release
   migration convention to extension tables. The spec template requires this rule for retiring
   the old delivery format.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

## Official release and rollout

**Release governance decision — 2026-12-03.** Publish official packages automatically from
protected main using GitHub Actions OIDC and npm provenance. Remove `NPM_TOKEN` fallback and
token-based publish access in both plugins and core. Bind the npm trusted publisher to the
official repo and workflow. Require OIDC enrollment before an official package can enter this
release train. When a second maintainer exists, turn on two-reviewer protection for official
code and release-version PRs.

At pin creation, make `check:bootstrap` and CI verify the npm provenance for each new or changed
official pin against the tarball's SHA-512 and exact package identity. Use the bundled trust
root and signed publisher rules below. Record the verified evidence in the pin review. Require
the online check for pin changes, including automation-generated updates. Runtime bootstrap
uses the reviewed SHA-512 and the existing artifact source rules, so required builtins can
start with mirrored or cached artifacts when the attestation service is unavailable.

At official marketplace import and upgrade, verify the npm provenance bundle signature,
transparency inclusion and signed publisher identity against the bundled trust root when
proof is expected. Bind the issuer, repository/owner, release workflow, ref, artifact digest,
name and version to the actual tarball and registry attestation. Persist the verification
result with the review.

The first release's `officialPublisherProof` setting defaults to `require` and carries over
to a mirror of the official marketplace. The `pin-only` setting still requires exact package
identity and SHA-512. It records no verified publisher. The current selector can refuse an
official install for that absence. Correct it in the
[permission-model rework](2026-12-04-extension-permission-model-design.md#defects-included-in-the-rework).
Under that design, the digest-matched revision goes through common review, and requires fresh
approval when publisher continuity is unavailable. Publisher evidence grants no
execution privilege. Offline bootstrap keeps using reviewed pins and approvals, with online
verification at pin authoring.

Refresh the bundled trust inputs with `pnpm gen:sigstore-root`. The scheduled trust check compares
them with the authenticated Sigstore TUF targets and fails when coverage falls short of 30 days.
[npm provenance](https://docs.npmjs.com/generating-provenance-statements/)
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

Tenancy §3a is merged in #1251. Batch 2 owns §3b, then §3c and §4. Batch 4 builds individual
logins on the §3b `ExtensionDbIdentity` resolver and scope-aware pools. Coordinate §3c's
toolchain and §4's plugin releases and bootstrap pins, and exercise tenancy §5 with the
per-extension logins and final policy packages before isolated production admission. Land
the durable API on the trusted tier first. Release the SDK, matching kernel and Collab caller
changes in the same train. Verify published npm versions, SHA-512 and provenance when bumping
bootstrap pins. Move Collab's marketplace release independently where it has no pin. The
release train includes the isolated host. Production activation follows the enforcing suite
and sandbox readiness. A missing isolated identity prevents activation.

## AGENTS.md rules touched

- **Terms**, replace “an extension is the in-process code” with code in a plugin that runs in its
  assigned host tier.
- **Extensions**, replace the opening full-trust rule with isolated admission and review-backed
  full access as specified in the [permission model](2026-12-04-extension-permission-model-design.md). Amend “migrations expand-only” to allow a later reviewed contract after all old readers,
  writers and workers have drained. Amend the builtin “may fail without stopping the start”
  clause to distinguish required builtin integrity checks from later builtin imports that may fail
  softly. Both use reviewed pins at startup. Amend the trigger, inbox, hook and setup-check lines
  for durable admission and tier limits.
- **Config**, retain “invalid extension config never fails startup”. Require a supported declarative
  schema when an isolated package declares config. Unsupported schemas block that package revision
  and invalid values yield `needsConfig`.
- **Tests**, register new unit and container tests in their portfolios and run dual-replica
  scope, rotation, drain and activation cases in the container project.
- **Migrations**, specify schema-scoped per-extension ownership and the one-shot transfer.
  Keep the tenancy phase rule for RLS activation and applied SQL immutable.
- **Multi-replica discipline**, extend “Writes run in `@Transactional()` methods” with the
  extension-local handoff and kernel-only outbox transaction. Keep deterministic job IDs.
- **Plugins and the catalog**, extend “downloads always verified against recorded integrity”
  with pin-time and marketplace publisher verification. Keep org uploads code-free.
- **Model providers**, record the first release's execution limits and the isolated streaming
  contract in the permission model.
- **Platform tool**, retain the parity rule for any route added by implementation.
- **Public API reports**, apply the existing SDK report and changeset rule to the durable API.
- **Before 0.1.0**, applies to the API switch and retirement of the old Collab delivery format.
