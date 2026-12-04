# Out-of-process extension tier (Batch 4)

Status: Draft for maintainer review. Tracks [#1196](https://github.com/capybara-hq/core/issues/1196)
(`extension-trust-not-tiered`, step 3 of the 2026-11-30 design review). Builds on
[Database roles and tenant isolation](2026-12-01-db-roles-tenancy-design.md) (Batch 3,
[#1175](https://github.com/capybara-hq/core/issues/1175)), which established the
`ExtensionDbIdentity` seam and schema-scoped ownership transfer for the in-process tier.


The [2026-12-04 extension permission model](2026-12-04-extension-permission-model-design.md) supersedes the
publisher-based tier selection and the infrastructure-provider exclusions below. The target
removes `config-source@1` and `secret-store@1` from the point registry. Configuration and secret
custody belong to the kernel, and `object-store@1` has a planned isolated provider contract.

## Goals and non-goals

In-process extensions run inside the kernel Node.js process with full memory access: package
approval is governance, not a sandbox. Batch 3 separates extension SQL from kernel SQL via a
shared `capybara_extensions` PostgreSQL login, but in-process code still shares the kernel's
address space, environment, and other plugins' schemas.

This design introduces a second execution tier — **out-of-process extensions** — so third-party
and untrusted plugins can run without sharing kernel memory, kernel credentials, or another
extension's database role:

- **Process isolation:** an extension runs in a separate worker process (or container) managed by
  an extension host supervisor, outside the `api`, `worker`, and `gateway` processes.
- **Per-extension PostgreSQL identity:** each out-of-process extension authenticates to PostgreSQL
  with its own dedicated login role owning only its `plugin_<name>` schema, behind Batch 3's
  `ExtensionDbIdentity` interface.
- **Scoped, capability-enforced `ctx` RPC:** every `ctx.*` call crosses an authenticated RPC
  boundary where the kernel enforces declared permissions and verified org/account scope.
- **No distributed transactions:** kernel transactions never span an extension RPC; retries rely
  on idempotency keys and intent-first outbox semantics.

**Non-goals:**
- Replacing the in-process tier for platform-trusted bootstrap/core infrastructure plugins
  (`config-source@1`, `secret-store@1`, `object-store@1`).
- Changing the `@capybara-hq/plugin-sdk` author-facing API (`defineExtension`, `ctx`): existing
  plugins that follow the multi-replica discipline should move between tiers with zero or minimal
  code changes.
- Sandboxing arbitrary OS-level kernel exploits without container/microVM isolation (process
  isolation is the contract; operators may back each worker with a container or gVisor/Kata
  runtime).

---

## Execution tiers

| Tier | Where it runs | PostgreSQL login | Trust model | Intended plugins |
| --- | --- | --- | --- | --- |
| **Tier 1: In-process** | Inside kernel replicas (`api`, `worker`, `gateway`) | Shared `capybara_extensions` (Batch 3 D3) | Platform-trusted; full process access | Bootstrap & infrastructure plugins (`config-source@1`, `secret-store@1`, `object-store@1`), latency-critical platform plugins approved for in-process |
| **Tier 2: Out-of-process** | Dedicated worker process per extension under extension host supervisor | Dedicated `capybara_ext_<id>` role owning only `plugin_<name>` | Untrusted code; isolated memory, env, and DB schema; kernel enforces all `ctx` capabilities | Third-party, community, and org-scoped plugins; official plugins that do not require Tier 1 |

A plugin's tier is a **deployment governance decision**, not a self-declared bypass:
- A plugin manifest may declare `runtime.tier: "out-of-process"` (default for new third-party
  imports once Batch 4 ships) or `"in-process"`.
- Requesting `"in-process"` surfaces a high-severity approval item in `capybara extensions review`
  and requires explicit super-admin approval.
- A deployment may restrict `"in-process"` to an allowlist (e.g., bootstrap plugins only).

---

## Architecture and process topology

### Separate extension host

Kernel replicas (`api`, `worker`, `gateway`) no longer `import()` Tier 2 extension code. Instead,
an **Extension Host** runs as a separate process (or deployment role `extension-host`):

```
┌───────────────────────────┐       mTLS / signed gRPC (HTTP/2)       ┌───────────────────────────────┐
│ Kernel replica            │ ──────────────────────────────────────► │ Extension Host Supervisor     │
│ (api / worker / gateway)  │ ◄────────────────────────────────────── │                               │
│                           │     scoped ctx.* callback RPCs          │  ┌─────────────────────────┐  │
│ - ExtensionHost proxy     │                                         │  │ Worker: plugin A        │  │
│ - Permission enforcement  │                                         │  │  - Node.js process      │  │
│ - Org/caller verification │                                         │  │  - capybara_ext_<a> DB  │  │
│ - Outbox / BullMQ / RLS   │                                         │  │  - scoped ctx proxy     │  │
└───────────────────────────┘                                         │  └─────────────────────────┘  │
                                                                      │  ┌─────────────────────────┐  │
                                                                      │  │ Worker: plugin B        │  │
                                                                      │  │  - Node.js process      │  │
                                                                      │  │  - capybara_ext_<b> DB  │  │
                                                                      │  │  - scoped ctx proxy     │  │
                                                                      │  └─────────────────────────┘  │
                                                                      └───────────────────────────────┘
```

- **One worker process per loaded extension instance** (pinned to `(extensionName, version, configHash)`).
  Two extensions never share a Node.js heap, event loop, or environment variables.
- **Minimal worker environment:** workers receive only their own sealed extension config, their own
  per-extension PostgreSQL connection string (when `permissions.db` / migrations are declared), and
  a short-lived, extension-bound RPC bearer token to call back into the kernel. They never receive
  `CAPYBARA_MASTER_KEY`, `db.url`, `db.migrationUrl`, `db.extensionsUrl`, or Redis credentials.
- **Kernel proxy registration:** at load time, the worker runs `setup(ctx)` against a local SDK
  shim that records declared tools, hooks, UI handlers, setup checks, HTTP routes, queue handlers,
  and extension-point implementations, then sends the static registration table back to the kernel.
  The kernel validates every registration against the approved `PermissionSet` before marking the
  extension ready.
- **Multi-replica convergence:** multiple `extension-host` replicas may run behind internal load
  balancing; `ExtensionInstalls` and `ReplicaStatusStore` track desired vs active digests per
  replica just as in-process hosts do.
- **No-restart lifecycle:** upgrade/reload spawns a new worker for the new `(version, configHash)`,
  runs `setup` and readiness checks, atomically swaps routing in the kernel proxy, drains in-flight
  RPCs on the old worker (up to `CLOSE_LIFECYCLE_WAIT_MS`), sends `Revoke` (aborting the worker's
  `ctx.signal`), and terminates the old worker process.
- **Crash and resource containment:** each worker has configurable memory (`--max-old-space-size` /
  cgroup limit) and concurrency limits. An uncaught exception or OOM kills only that extension's
  worker; the supervisor restarts it with exponential backoff, marks it degraded in
  `ReplicaStatusStore`, and trips a per-extension circuit breaker so a crash-looping plugin cannot
  starve kernel replicas.

---

## Per-extension PostgreSQL credentials and provisioning

Batch 3 introduced `ExtensionDbIdentity.resolve(extensionName)` returning the shared
`db.extensionsUrl` login (`capybara_extensions`). Batch 4 replaces that resolver for Tier 2
extensions with **per-extension logins**.

### Role specification

For each Tier 2 extension `<name>`, the provisioner creates a dedicated PostgreSQL role
`capybara_ext_<hash>` (deterministic identifier derived from canonical extension name, within
PostgreSQL's 63-byte identifier limit, with the canonical name stored in `COMMENT ON ROLE` and
tracked in a kernel table `extension_db_identities`):

- **Role attributes:** `LOGIN`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`,
  `NOBYPASSRLS`, `NOINHERIT`, bounded `CONNECTION LIMIT`.
- **Schema ownership:** owns only `plugin_<name>` and all objects inside it (tables, sequences,
  functions, migration journal).
- **Grants:**
  - `CONNECT` on the database (no `CREATE` on database — cannot create new schemas).
  - `USAGE` on `public` for `pgvector` only, subject to Batch 3's `pg_depend` object-privilege
    verification (no `CREATE` on `public`, no access to non-pgvector objects).
  - Zero privileges on `capybara` or any other `plugin_*` schema.

### Provisioning and credential lifecycle

Serving kernel processes and the extension host **never hold `CREATEROLE` or superuser
credentials**. Provisioning runs through a separate privileged boundary:

1. **Provisioning step:** triggered during catalog install/enable of a Tier 2 extension with DB
   access (or during one-shot `capybara migrate` / operator reconciliation):
   - Uses a dedicated `db.provisionerUrl` credential (held only by the migrator/provisioner job,
     or delegated to an external operator/Vault DB secrets engine in managed deployments).
   - Creates `capybara_ext_<hash>` with a freshly generated high-entropy password, creates
     `plugin_<name>` owned by it, and installs the schema's per-plugin RLS predicate helper.
   - Seals the credential with the kernel keyring (or external `secret-store@1`) and records its
     version in `extension_db_identities`.
2. **Tier migration (Batch 3 -> Batch 4):** when an existing extension moves from shared
   `capybara_extensions` to a dedicated login, the provisioner runs Batch 3's validated
   schema-scoped ownership transfer (`ALTER SCHEMA` + owned tables/sequences/functions/types +
   migration journal), refusing unexpected objects and preserving migration checksums. The kernel
   drains and closes the old pool before activating the new identity.
3. **Credential rotation:** `capybara extensions rotate-db-key <name>` generates a new password,
   updates the role, reloads the extension worker (draining the old pool), and verifies health.
4. **Uninstall / deprovisioning:** once an extension is uninstalled and its schema retention window
   elapses, the provisioner revokes `CONNECT`, terminates active backends for `capybara_ext_<hash>`,
   drops `plugin_<name>` (if purged), and drops the role.

### Migration boundary

- Extension migrations run inside a **one-shot migration worker** authenticated as
  `capybara_ext_<hash>` with `search_path = plugin_<name>, public`, holding the existing
  `capybara.plugin-migrate:<name>` advisory lock.
- Because the role has zero privileges outside `plugin_<name>` (and no `CREATE` on database or
  `public`), PostgreSQL itself enforces the isolation boundary — complementing `capybara-plugin
  check`'s static foreign-schema lint.
- A failed migration rolls back its transaction, leaves the extension inactive, and does not
  publish the new install digest.

---

## Scoped context calls (`ctx.*`)

Every invocation from the kernel to an extension worker carries an authenticated **CallContext**
envelope:
- `invocationId`: unique UUID for tracing and idempotency.
- `extensionName` + `instanceDigest`: verified against the worker's identity.
- `scope`: `{ kind: "org", orgId } | { kind: "platform", reason }` (never supplied by the extension).
- `caller`: optional `{ accountId, role }` when triggered by a person.
- `deadlineMs`: absolute deadline; kernel sends an RPC cancel frame on abort, which aborts the
  handler's `AbortSignal`.

### Mapping `ctx` surfaces across the RPC boundary

| `ctx` surface | Tier 2 execution model | Enforcement |
| --- | --- | --- |
| `ctx.db` | Direct PostgreSQL pool inside the worker using `capybara_ext_<hash>` | Worker host wrapper sets `SET LOCAL app.rls_mode` and `SET LOCAL app.org_id` from the signed `CallContext.scope` on every connection checkout and transaction (same scoped dialect as kernel). PostgreSQL RLS + per-role grants enforce tenant and schema isolation. |
| `ctx.kv`, `ctx.lock`, `ctx.bus`, `ctx.queue` | RPC to kernel | Kernel prefixes keys/topics/queues with `<extensionName>` and enforces TTLs, permissions, and org scope. `ctx.queue.define` registers a worker callback invoked by kernel's BullMQ consumer. |
| `ctx.secrets`, `ctx.storage`, `ctx.models`, `ctx.net` | RPC to kernel | Kernel validates `permissions.*`, checks `orgId` matches `CallContext.scope` (or org enablement for platform jobs), enforces SSRF/network allowlists (`ctx.net`), and records usage (`model_usage` / `usage.report`). |
| `ctx.triggers`, `ctx.inbox`, `ctx.agents`, `ctx.conversations`, `ctx.people` | RPC to kernel | Kernel enforces declared permissions, subject ownership, and signed opaque `causeOf` handles (preventing forged cause/chain depth). |
| `ctx.http` | Kernel terminates HTTP -> RPC to worker | Kernel enforces `permissions.http` (`public`/`embed`/`member`/`admin`), verifies embed tokens, resolves `RouteCaller`, and forwards bounded request/response frames (size-capped, streaming optional). |
| `ctx.ui` (`view`, `action`, `query`, `invalidate`, `verifyEmbedToken`) | Kernel -> worker RPC for `view`/`action`/`query`; worker -> kernel RPC for `invalidate`/`verifyEmbedToken` | Kernel enforces `UI_LIMITS` byte caps and org/slot authorization before returning to web clients. |
| `ctx.tools`, `ctx.setup.check`, `ctx.hooks` | Kernel -> worker RPC | Kernel enforces tool policies, timeouts, output archiving, redaction, and fail-closed policy hooks. |
| `ctx.deviceAccess`, `ctx.dialIn`, `ctx.devices` | RPC to kernel | Kernel enforces owner-only device access, loopback/site-access grants, and command review. |
| `ctx.extensionPoints` | RPC to kernel | Kernel brokers non-brokered `requires`/`optional` calls; Tier 2 extensions never receive direct JS object references to another extension. |
| `ctx.config` | Pushed by kernel on load and on hot-config updates | Worker getter returns the latest validated snapshot; non-hot changes trigger worker reload. |

---

## Transactions, idempotent callbacks, and failure semantics

### No cross-process transactions

The kernel **never holds an open PostgreSQL transaction while awaiting an RPC to a Tier 2
extension**. This preserves the existing multi-replica rule (intent-first external calls +
transactional outbox):

1. Kernel commits its intent (e.g., tool call started, automation run claimed, outbox row written)
   in a short `@Transactional()` method.
2. Kernel invokes the extension worker over RPC with `invocationId` and a bounded timeout.
3. Kernel commits the outcome in a second transaction (or retries via BullMQ on transient RPC
   failure).

Inside the worker, `ctx.db.transaction(...)` runs a normal local PostgreSQL transaction on the
extension's own pool. A worker cannot join a kernel transaction.

### Idempotent callbacks and retry safety

Because RPCs and worker restarts have at-least-once delivery semantics under network faults:

- **Kernel -> worker calls:** every RPC carries `invocationId` (stable across retries of the same
  BullMQ job or outbox delivery, e.g., `jobId` or `toolCallId`). Workers can deduplicate in their
  own `plugin_<name>` tables using `invocationId`.
- **Worker -> kernel callbacks:** side-effecting `ctx` RPCs (`ctx.triggers.emit`, `ctx.inbox.post`,
  `ctx.queue.add`, `ctx.models.embed`, `ctx.models.generateImage`) include `(invocationId,
  clientSeq)` or a caller-provided idempotency key. The kernel deduplicates retries within a
  bounded window (Redis/outbox unique key) so a worker crash after the kernel committed a callback
  but before the worker received the ACK does not emit duplicate triggers or inbox items.
- **Cause propagation:** `ctx.triggers.emit` from a queue job must present the signed, opaque
  `causeOf` token issued by the kernel during the originating tool call; the kernel verifies the
  MAC and enforces chain-depth limits server-side.
- **Timeouts and cancellation:** when the kernel aborts an invocation (user stop, tool timeout,
  shutdown), it sends an RPC cancel frame. The worker aborts the handler's `AbortSignal`; if the
  worker does not settle within a grace period, the kernel fails the call immediately and the
  supervisor tracks leaked in-flight handlers (restarting the worker if leaked count exceeds budget).

---

## Latency-sensitive and streaming extension points

Each registered extension point in `EXTENSION_POINTS` (`packages/plugin-sdk/src/extension-point.ts`)
and `ctx.hooks` falls into one of three categories for Batch 4:

### 1. Tier 1 only (must stay in-process)

- **`config-source@1`**: runs during kernel bootstrap before the extension host exists.
- **`secret-store@1`**: resolves master/connector secrets on the critical path; moving it out of
  process would create a circular credential dependency.
- **`object-store@1`**: high-throughput binary blob streaming and presigning on the core storage
  path; remains Tier 1 unless a dedicated streaming sidecar is introduced later.

### 2. Streaming and long-lived connection points (Tier 2 with streaming RPC)

- **`model-provider@2`**: server-streaming RPC yielding token/tool-call chunks and usage events;
  kernel enforces `streamIdleTimeoutMs` on the RPC stream directly, with no retries inside the
  extension.
- **`device-provider@1`**: bidirectional streaming RPC for `exec` (stdin/stdout/stderr/abort);
  long-lived `dial-in` WebSockets remain terminated on the `gateway` role and multiplexed to the
  provider over RPC.
- **`channel@1`**: webhook inbound dispatches as request/response RPC (ack only after `onEvent`
  resolves); long-lived IM gateway connections run in the gateway-paired extension host with
  leader election preserved via `ctx.lock`.
- **`file-preview@1`**: bounded byte-range streaming RPC with strict size caps.

### 3. Request/response points (first wave for Tier 2)

- **`connector@1`**, **`web-search@1`**, **`web-fetch@1`**, **`push-provider@1`**,
  **`identity-source@1`**, **`directory@1`**, **`context@1`**, **`trigger-source@1`**,
  **`counter@1`**, plus **`ctx.tools`**, **`ctx.ui`** (`view`/`action`/`query`),
  **`ctx.setup.check`**, and **`observe` hooks**.
- **`policy` hooks** (`tool.before`, `model.request`): supported in Tier 2 with a strict per-hook
  timeout budget (e.g., 500 ms default) and **fail-closed** semantics — if the worker times out,
  crashes, or is circuit-broken, the policy hook denies the call. Deployments requiring
  sub-millisecond policy hooks may approve specific policy plugins for Tier 1.

---

## Rollout phases

1. **Phase 4.1 — RPC protocol, worker runtime, and supervisor (request/response):**
   - Define the versioned internal RPC protocol (protobuf/gRPC over UDS or mTLS HTTP/2) and the
     worker-side SDK `ctx` proxy.
   - Implement the Extension Host supervisor (process spawn, health, reload/drain, memory/crash
     circuit breaker) and kernel-side proxy adapters for `ctx.tools`, `ctx.ui`, `ctx.setup.check`,
     `ctx.http`, and request/response extension points.
   - Add dual-tier conformance tests using `fake-tools-ui` and `fake-connector` running in both
     Tier 1 and Tier 2.
2. **Phase 4.2 — Per-extension PostgreSQL identity and provisioner:**
   - Implement `extension_db_identities`, the `db.provisionerUrl` role provisioner, credential
     rotation, and schema-scoped transfer from `capybara_extensions` to `capybara_ext_<hash>`.
   - Wire `ExtensionDbIdentity.resolve(extensionName)` to return per-extension credentials for
     Tier 2 workers and one-shot migration runners.
   - Prove with container tests that extension A's worker cannot `SELECT` from `capybara` or
     `plugin_b`, and that RLS enforces org isolation on `plugin_a`.
3. **Phase 4.3 — Streaming extension points and policy hooks:**
   - Add streaming RPC framing for `model-provider@2`, `device-provider@1`, `channel@1`, and
     `file-preview@1`, plus strict-timeout fail-closed `policy` hooks.
   - Benchmark p95 RPC overhead for `model-provider@2` streaming and `policy` hooks against Tier 1
     baselines.
4. **Phase 4.4 — Governance default and hardening:**
   - Default newly imported third-party plugins to Tier 2 (`out-of-process`), require explicit
     super-admin approval for Tier 1 (`in-process`), and document container/cgroup hardening for
     `extension-host` in `docker/README.md`.

---

## Pending maintainer decisions

Before writing the implementation plan, confirm:

- **D1. RPC transport:** gRPC over mTLS HTTP/2 (standard streaming, cross-host ready for
  Kubernetes) vs JSON-RPC/CBOR over Unix domain sockets (simpler for single-host Compose, requires
  TCP/mTLS wrapper for multi-host). *Recommendation: gRPC over HTTP/2 (UDS locally, mTLS TCP in
  multi-host).*
- **D2. Worker isolation unit:** one OS process per extension (Node.js child process with cgroup
  limits) as the default, with optional per-worker container runtime plug-in, vs container-only
  from day one. *Recommendation: OS process per extension by default; container runtime optional.*
- **D3. Provisioner model:** built-in `capybara provision-ext-db` job using `db.provisionerUrl` vs
  requiring an external operator / Vault DB engine. *Recommendation: built-in provisioner job for
  Compose/self-hosted, with an external-credential hook in `ExtensionDbIdentity` for enterprise
  Vault/operator setups.*

---

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- **Extensions:** replace "in-process, full trust" with the two-tier model (Tier 1 in-process
  platform-trusted vs Tier 2 out-of-process isolated), document per-extension PostgreSQL logins
  via `ExtensionDbIdentity`, and note that Tier 2 calls never run inside a kernel DB transaction.
- **Config:** document `db.provisionerUrl` (secret, non-hot, provisioner-only) and extension host
  RPC endpoint/TLS settings.
- **Multi-replica discipline:** document `extension-host` as a scalable stateless worker role and
  idempotency keys on `ctx` callbacks.
