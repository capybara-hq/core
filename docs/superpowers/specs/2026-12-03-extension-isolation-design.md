# Extension isolation and durable delivery

Status — Draft for coordinator and maintainer review. [Implementation plan](../plans/2026-12-03-extension-isolation.md).

Batch 4 covers step 3 of `extension-trust-not-tiered` and `collab-reimplements-outbox` from the
November 30 design review. [The earlier Batch 4 issue](https://github.com/capybara-hq/core/issues/1196)
and the [tenancy design](2026-12-01-db-roles-tenancy-design.md) establish the prerequisites.

## Baseline on origin/main

Core `72107d54550a`, plugins `28d1cfdacc69`.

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
  [Official publish job](https://github.com/capybara-hq/plugins/blob/28d1cfdacc69af3ed2020622d973c681e9f7fc10/.github/workflows/release.yml#L110-L160)

## Trust admission and process boundary

Boot-pinned official packages and packages selected by a super admin from the official marketplace
may execute in process after an exact npm package/version, SHA-512 and publisher proof check.
Only the kernel's shipped pin catalog and configured official marketplace identity backed by the
same kernel-owned publisher policy can confer trust. `bootstrap.extraManifest`, local/config-declared
entries, third-party marketplaces and other sources go through isolated admission, even if they
reuse an official name. Org uploads remain declarative-only. An explicitly official import with
a failed proof is rejected. Existing artifacts must pass proof again before new tier enforcement.
Only vetted built-in test fixtures may bypass the production admission path in test harnesses.

A Linux supervisor runs dedicated sandboxed processes per extension and revision, with separate org lanes. Each process has
its own user, PID, mount and network namespaces, a read-only package/runtime filesystem, a bounded
scratch directory, resource limits and no host mounts, container socket, inherited environment or
privileged file descriptors. Only the private RPC transport and a PostgreSQL endpoint restricted to
that extension are reachable. PostgreSQL access is a database-only transport, preferably a private
socket or fixed local tunnel that cannot route arbitrary traffic. Deny all other raw egress,
including DNS and loopback services. `ctx.net` is the sole outbound request API. Enforce the declared
destination or org endpoint policy, redirects, TLS and private-address rules at the kernel broker.
Refuse activation on deployments without the required OS isolation. A subprocess on its own,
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
kernel credentials outside the child. Reserve a per-extension pool budget across roles and replicas.

Under the tenancy migration lock, drain writers and pools, validate actual schema, relation,
routine, sequence, type and journal ownership, then transfer only objects owned in the selected
schema. Retain the migration journal and checksums. Grant only required database connect, own
schema ownership and audited pgvector access where required. Revoke shared grants and sessions
after transfer and verify effective privileges, including inherited PUBLIC grants. Use neither
role switching nor cluster-wide reassignment. Reuse this procedure for credential rotation with
generation fencing. An extension login has no kernel or other plugin schema access or role/DB
creation privileges. Core provisioning and upgrade coordination use separate kernel sessions.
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
`needsConfig` before invoking code. For isolated packages require a declarative config schema
supported by the kernel. Run any package-specific validation in isolation.

| Isolated capability | First release contract |
| --- | --- |
| `db`, `signal`, `config`, `log` | Local scoped Kysely pool, scoped cancellation, current effective config and filtered log RPC. Use one isolated process per org invocation lane for decrypted org config, with no reassignment to another org. Run deployment-only setup work separately and include only config permitted for that entry point. |
| `kv`, `bus`, `queue`, `lock` | Namespaced RPC. TTL for KV. Queue handlers run only on worker replicas. Lock calls hold a bounded lease with cancellation and fencing tied to the invocation. |
| `net`, `storage`, `models`, `secrets` | Permission-checked broker methods for net, model purposes and scoped storage. Stream bytes under credit. No raw presigned storage URL access or arbitrary secret-store enumeration. Disable `ctx.secrets` in this tier initially. |
| `tools`, `ui`, `setup`, `hooks` | Tools, schema views/actions/queries, read-only setup checks and observe hooks. No client bundles, embeds or policy-hook registrations. Observe hooks keep the existing bounded/drop behavior. |
| `triggers`, `inbox`, `outbox`, `agents`, `conversations`, `people` | Existing permission and authority checks through RPC. Durable effects use the contract below. |
| `provide`, `extensionPoints` | Explicit per-point codecs and allowlist. Initial point surface is `trigger-source@1`. Model-provider streaming has a defined protocol below and remains disabled for this tier. Other points, dynamic HTTP routes, `devices`, `dialIn` and `deviceAccess` require a separate reviewed contract. Unsupported declarations fail before activation. |

The org lane prevents a later org's invocation from sharing a process with the previous org's
decrypted config. Bound warm lanes with idle eviction and admission quotas. Bootstrap registration
uses metadata and callback IDs. Org lanes repeat setup against that registration contract with no
deployment-wide secret access. Setup checks run with a read-only, ephemeral capability set and
receive neither OAuth client secrets nor member tokens. Withhold DB credentials, queues and other mutating
RPC methods during a check. For checks needing an external probe, expose the kernel's typed
read-only probe surface instead of generic outbound requests.

**Hot paths.** Policy hooks and `model-provider@2` registrations stay trusted-only in this
release. Retain the existing `hooks.timeoutMs` deadline and fail-closed admission when an approved
required policy is missing, unavailable, times out or returns an invalid verdict. Refuse an
isolated policy declaration before activation and preserve the required-policy check during
reclassification. For any future policy RPC, require an end-to-end 50 ms cap inclusive of
serialization, broker and handler, bounded admission with no unbounded waiting, and a denial on
transport failure or malformed response. It must add at most 5 ms p95 to a no-op policy chain
under the target load to qualify for review. [Current hook dispatcher](../../../packages/kernel/src/extensions/hooks.ts#L218)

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

Before isolated rollout, compare in-process and isolated no-op tool, setup and broker round
trips on Linux at one and 32 concurrent calls, measure cold/warm latency and resource use,
and require at most 5 ms added p95 for warm unary RPC at 32 calls. Record p50/p95/p99 and
saturation behavior. Prototype stream framing in the benchmark only. Record time to first frame,
per-frame delay, throughput, memory under a slow reader and cancellation latency. A future
model-provider admission review requires at most 10 ms added p95 time to first delta and 5%
throughput loss at that load with bounded buffering.

## Durable extension effects

An extension transaction always uses an extension connection. A kernel transaction always
uses a kernel connection. Reuse the kernel's `OutboxService` and worker relay. For an effect
with no extension write, the broker persists its receipt and effect or outbox job in one
kernel transaction before acknowledging. For an effect owed by a plugin-domain write, the
following handoff preserves commit atomicity without sharing a connection or using 2PC.

1. The SDK accepts an optional local extension transaction, `tx`, on `ctx.outbox.add`,
   `ctx.triggers.emit` and `ctx.inbox.post`. Each requires a stable `idempotencyKey` through
   its required durable options. `ctx.outbox.add` accepts only a job on a declared queue owned
   by the extension, or a typed inbox resolution by recipient and post key. It accepts an
   absolute `runAt` for genuine delayed jobs. Direct trigger and inbox calls keep returning
   their existing committed result. The transaction-bound overload returns a staged receipt
   with a stable key and no delivered-result claim. Reuse existing trigger and inbox dedupe
   identities as effect keys wherever already present. The options do not enter job payloads.
2. In the transaction-bound form, the kernel validates the intent and signs an envelope
   covering the normalized payload hash, extension identity, verified org and principal, kind,
   idempotency key, authority and any trigger cause/depth. The broker resolves `causeOf` at
   admission while valid. The later delivery uses that verified snapshot. The signed envelope
   contains no secret config or bearer capabilities. The SDK writes the envelope to a reserved
   handoff table using the exact local transaction. The opaque transaction never crosses RPC.
   A rollback erases both the plugin write and the intent. An envelope copied or edited in
   extension SQL cannot gain scope, select another destination or change its payload.
3. A kernel-owned relay reads committed envelopes through a deployment-provisioned narrow
   read/settle grant on the contract table only. The deployment contract owner holds the
   table, and extension logins receive insert only. An extension may remove its own schema
   and disrupt availability, so the relay treats a missing contract table as a health fault. The worker uses the host inventory of qualified tables, bounded batches and one
   claimed relay per extension. It treats all table contents as untrusted and verifies the
   envelope before using it. Persist a unique kernel receipt keyed by extension, org, effect
   kind and idempotency key. Check normalized payload hash on duplicates and surface a
   conflict for mismatched effects. The receipt and application of the trigger/inbox change or
   insertion via `OutboxService.add` commit together. Acknowledge the handoff only after the
   kernel commit. A crash between commits repeats the receipt lookup. The relay can process
   the table when the extension process is absent. A wake after commit is an optimization.
4. Recheck org enablement, permission, target scope and recipient eligibility at delivery.
   Keep an owed item visible during temporary failure or disablement. Park exhausted or
   permanently refused work in existing admin dead-letter handling with safe diagnostics and
   redrive, or record an explicit terminal cancellation on org/target removal. No age-based
   disappearance. Keep receipt tombstones through source replay and migration and apply the
   org data lifecycle to their retention. Verify tenant isolation in receipt policies.
   A queued callback can execute more than once, so handlers remain idempotent. Inbox
   resolution by post key is monotonic. If resolution delivers first, record a tombstone so
   a delayed post cannot recreate the actionable item. For new durable posts, the receipt
   dedupes even resolved and expired items. Preserve account/plugin ownership and inbox
   action re-authorization.

This introduces one generic commit handoff for writes across identities. Delivery, dispatch and
redrive use existing kernel infrastructure. There is no plugin-owned drainer or retry ladder.
Expose operational state through extension status and existing outbox admin operations.
Activation and migration use the existing HTTP surface. Any route introduced during implementation requires a Platform
operation with the route's exported schemas or an explicit reasoned exclusion in the same PR.
[Kernel outbox](../../../packages/kernel/src/infra/outbox/outbox.service.ts#L99)
[Trigger identity and cause](../../../packages/kernel/src/automations/events/trigger-events.service.ts#L140)

## Collab migration and cutover

After core publishes the durable API in the SDK and deploys a kernel that serves it, publish
Collab with an explicit minimum SDK/kernel contract. Keep its stable trigger and notice dedupe
keys. Each mutation stages trigger and assignment, handoff and watcher notice intents with
the domain change. Build the notification inputs from the matching mutation state. Retain
recipient validation and current action authority. For decisions, stage notification posts in
the same transaction that creates or re-addresses the decision. Stage resolutions by recipient
and post key when closing or replacing an address generation. Preserve legacy posted IDs
through the conversion so outstanding old actions are resolved. Reminder, escalation and expiry
are actual domain timers. Keep them on the existing payload and schedule them durably. Their
handlers check current decision state, then stage any owed effects with their write. Remove
the notify/resolve catch-up jobs, immediate flush, minute buckets and decision delivery flags
used only for the retired machinery.

Run a one-time contract conversion under the plugin migration lock with all old Collab writers
and consumers paused and drained across replicas. Run the converter as an approved Collab
migration entry in the new host under its own identity and a narrowly scoped migration RPC.
Declare the converter and its package digest in the static migration review. SQL handles
expanding and contracting tables. The converter uses the same signed handoff
contract because SQL alone cannot mint verified authority. Journal per-row progress and the
completion marker under the migration, so a crash resumes until the invariant holds.

- Convert every unacknowledged event, including recoverable `failed_at` rows still present.
  Preserve source keys, actor, subject, audience and facts. Reuse an already received event
  if its effect key exists. Validate legacy cause using the approved kernel path. Report
  unverifiable causes and unconvertible rows for explicit review. Previously pruned events
  and activity marked notified by the old age cutoff without distinguishing evidence may
  already be unrecoverable.
- Reconcile owed assignment, handoff and watcher activity, including partial deliveries,
  with legacy per-recipient keys. Reconcile open decision generations and closed or replaced
  generations, including partially posted and stale inbox IDs. Seed durable receipts from
  retained legacy matches, including resolved and expired items. The existing inbox dedupe
  only finds open unexpired items. Use the resolution tombstone to handle reordering. Reconcile real timers
  against persisted decision state and existing deterministic IDs.
- Verify source inventory counts against staged, already delivered, and explicitly parked
  records. After the handoff is durable, remove old drain and notify/resolve queue entries
  while workers are fenced, preserving reminder/escalation/expiry entries. Then remove the
  old handlers, queue, ladder, sweeps and event tables in the contract release after verifying
  the converter. Applied SQL stays immutable. The one-off cutover converter retires after
  convergence. A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

## Official release and rollout

Require two distinct authorized reviewers for official code and release-version merges,
with stale approvals dismissed and no author self-approval or direct publish path. Use a
protected npm publish environment with a separate, non-initiator approval of the exact
main SHA. Restrict publishing to GitHub OIDC with the official repository/workflow/environment
and disable token-based publishes for established packages. A new package's initial publish
uses a separately reviewed package-specific bootstrap and enrollment. Block trust until it
passes the same evidence checks. Audit the environment gate and approval records in GitHub.

At import, verify the npm provenance bundle signature, trusted root, transparency inclusion,
and signed publisher identity. Pin the GitHub Actions OIDC issuer, immutable repository/owner
identity, exact release workflow identity and main ref. Bind the attested subject digest and
name/version to the actual tarball and npm registry publish attestation. Keep the verified
identity and evidence digest with review and the installed revision. Marketplace metadata,
the SLSA predicate's repository strings and a valid SHA-512 alone cannot confer trust. Apply
the same rule to every admission route, bootstrap included. On a protected official upgrade
failure keep the prior verified revision where policy allows. Reverify bootstrap pins before
enforcement, and stop required bootstrap activation if proof is missing. Apply the trust rule
to fresh packages and update checks before running any package code or SQL.
[npm provenance](https://docs.npmjs.com/generating-provenance-statements/)
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

Sequence after tenancy plan §3b/3c for the identity resolver, scoped pools and migration lint.
Land the durable API on the trusted tier first. Publish the SDK/toolchain, then the plugins
repo release containing Collab's converter and the official publisher gate. Coordinate the
tenancy plan §4 plugin policy releases and §5 enforcing suite against per-extension logins,
before allowing isolated packages in production. Confirm protected publisher proofs for all
built-ins and optional official pins. Bump published npm versions and SHA-512 bootstrap pins
in core after release, and exercise fresh install and the fenced cutover in CI. Update Collab's
marketplace release independently where it has no bootstrap pin. Production isolation begins
after replica readiness, enforcing tests and platform approval. Never route a package into
the shared login or trusted loader while waiting for an isolated identity.

## AGENTS.md rules touched

- **Terms**, replace “an extension is the in-process code” with code in a plugin that runs in its
  assigned host tier.
- **Extensions**, replace the opening full-trust rule with the official and isolated admission
  rules, including extra manifest handling and the supported RPC capabilities. Amend the
  `ctx.triggers`, `ctx.inbox`, hook and setup-check lines for durable admission and tier limits.
- **Migrations**, specify schema-scoped per-extension ownership, the one-shot transfer and
  the immutable conversion/contract sequence. Keep the tenancy phase rule for RLS activation.
- **Multi-replica discipline**, extend “Writes run in `@Transactional()` methods” with the
  extension-local handoff and kernel-only outbox transaction. Keep deterministic job IDs.
- **Plugins and the catalog**, extend “downloads always verified against recorded integrity”
  with the signed official publisher check. Keep org uploads code-free.
- **Model providers**, add the initial trusted-only requirement for provider registration.
- **Platform tool**, retain the parity rule for any route added by implementation.
- **Public API reports**, apply the existing SDK report and changeset rule to the durable API.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
