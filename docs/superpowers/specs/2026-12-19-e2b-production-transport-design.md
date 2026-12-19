# E2B production transport for isolated device-e2b

For #1519, 2026-12-19. The maintainer ruled today that the E2B and Docker cloud production
transports belong to #1519. This spec covers E2B only. Docker shares the in-VM supervisor
(§4.3) and the cloud ledger (§5), and gets its own spec.

Everything here stays behind the isolation test seam (`deviceProviderFixture`) until 5.3a marks
`device-provider@2` isolatable. This spec makes E2B *eligible* for that marking. It does not mark
it.

## 1. Where we are (verified on origin/main `af9b5bc76`, plugins `fc18dc52`)

The kernel already has fixture-level scaffolding for cloud devices. None of it is reachable in
production.

| Piece | State |
| --- | --- |
| Host transport `sandbox/provider-transports/e2b.ts` (`e2bTransport`, `e2bCleanup`) | Fixture only ("No production registration until provider review"). Only `create`, `report`, `resume`, `suspend`, `exec`, `readFile`, `writeFile` and `serviceStatus`. Deny-all network only. It drives `/opt/cap/supervisor`, which no image ships. |
| Credential resolver `extensions/isolated/device-provider-credentials.ts` | `DeviceCredentialStore` is a read-only fixture interface with no production implementation. It has no write, rotate, list, recovery or delete operation. |
| Allocation ledger (0279: `device_provider_allocations`, `device_provider_stop_evidence`) | Guards and RLS exist. `reserveDeviceAllocation` has no production caller. No production code writes stop evidence with an `allocation_id`. |
| Create intents and cleanup (0282: `device_cleanup_routes`, `device_cleanup_credentials`, `device_create_intents`, recovery, lookups, orphans) | Production inserts exist only for the digest keys and the staging and recovery rows that act on rows already present. There is no producer for routes, credential versions or intents. `request_digest` is never written. |
| `CloudErasureHost` (`erasure/cloud-recovery.ts:93`) | Stub. `lookup` and `inspect` return nothing; `stop` and `remove` throw. Every production recovery retries and is then abandoned. |
| `DeviceStopHost` cloud branch (`sandbox/provider-emergency-stop.ts`) | Reachable only through test overrides. Tree and host-service stops take the cloud branch only for `device-local`. |
| Isolated device calls (`extensions/isolated/revision.ts:1901`) | `effective` is hard-coded to the device-local engine and no credential store is passed, so a `device-e2b` revision fails `requireBound` before any send. |
| Admission (`admission.ts` `unbrokeredSecretFields`) | `apiKey` is a secret that no broker names, so the revision needs trusted execution and isolated admission refuses it. This is today's fail-closed skeleton. |
| Plugin `device-e2b` (plugins repo) | About 5.8k lines of E2B driver in the extension: exec wrapper, network ordering, services, background supervisor, and the history tables `instances`, `commands` and `stop_receipts`. It calls E2B with the raw key through `ctx.net.fetch`. |

The earlier findings, checked:

- **"A brokered E2B key is impossible."** Confirmed, for a stronger reason than missing
  credential operations. An E2B key carries **team-wide** authority: list, connect, pause and
  delete every sandbox of the team, across all orgs of the deployment. A credential placement
  (`credentialPlacements`, as for web fetch) would let an isolated child serving org A pause or
  delete org B's sandbox. It would also receive `envdAccessToken`s in responses, which are
  per-sandbox root capabilities. A safe placement would need a protocol-aware E2B proxy that
  binds every path to an allocation. That proxy is the host transport under another name.
- **The list of production needs** (lost-create and erasure gates, retained credential
  lifecycle, create finality, CloudErasureHost, an independent PG work digest, stream-level
  binding, a worker bind report) is confirmed. Each item is designed below.
- **"Design 1 d plus implementation 5–8 d."** Too low. Several things are not written at all:
  the supervisor, the network ordering moved host-side, the services and streams over envd, the
  stop resolvers and the erasure adapter. §10 gives 10–14 d of implementation.

## 2. Decision

**The kernel drives E2B; the child declares and relays.** This is the same boundary as 5.1b
device-local ("the child relays, it never sees the work") and the `object-store@1` S3 precedent
(the host's `S3Transport` holds `accessKeyId` / `secretAccessKey`).

- `device-e2b` registers a brokered provider, `ctx.provide(DEVICE_PROVIDER_EXTENSION_POINT, {
  transport: "e2b", declarations })`. It is parsed like `{ transport: "s3", execute }` in
  `child-registration.ts`. A plain `DeviceProvider` object from an isolated `device-e2b` is
  refused at registration.
- The host builds every E2B request from the kernel's own call and the reviewed config. The
  child receives the method and a one-use `{ step, localIds }` ticket, and the host settles only
  on an exact echo (`device-provider-broker.ts`, as today). Commands, file bytes, environment,
  output, the API key and envd tokens never reach the child.
- **Admission names the key.** For a revision whose only `provides` is `device-provider@2` and
  that registers `transport: "e2b"`, `unbrokeredSecretFields` treats `apiKey` as brokered.
  `reviewedE2bConfig(deploymentSchema, value)` is the E2B analogue of `reviewedStorageConfig`:
  - every field (`apiKey`, `apiUrl`, `domain`, `template`, `timeoutSeconds`, `domainAllowlist`)
    is platform-only;
  - `apiKey` is the only secret, and its schema and manifest marks agree;
  - any other field, or a mismatch, refuses the store.

  Any other secret field keeps forcing full access.
- **The in-process tier loses E2B.** Production `device-e2b` runs only isolated, with the
  kernel transport. An in-process `device-e2b` revision is refused once this lands. That matches
  object-store, and pre-0.1.0 needs no compatibility layer. The plugin's E2B driver and its
  three tables are removed (§9). **Ordering:** the thin plugin (P1) is published only with the
  5.3a marking of `device-provider@2`. Until then the released in-process plugin stays as it is,
  so production E2B never has a window without a working tier.

What the review discloses for `device-e2b` (permission model, `device-provider@1` "Review
exposure"): the kernel holds the E2B key and runs the devices. The plugin chooses nothing beyond
its declarations and its config schema.

## 3. The E2B key: where it lives, sealing, rotation, revocation

### 3.1 Where it lives

1. **The live key** is `device-e2b`'s platform-only deployment config field `apiKey`. It is
   stored as every `secret()` field is: `capybara.secrets`, scope `_deployment`, namespace
   `kernel`, key `plugin-deployment-config:device-e2b:apiKey`, enveloped under the deployment DEK
   (`deployment-config.ts` 558–567). Only super admins write it, through the existing config
   routes. The child gets `withoutSecrets` config, as today.
2. **Retained versions** are what the transport actually uses: `device_cleanup_credentials`
   (0282), with `credential_origin = 'platform'`. Each row is wrapped under the master keyring
   with `cleanupPlatformAad(route_version, version_id)` (`CloudKeys.sealPlatform`). Master-key
   rewrap already covers this table (`MASTER_KEYED`). The sealed plaintext is
   `{ apiKey }`. `userAuth` is dropped: it is the fixed envd user's Basic header, derived, not a
   secret.
3. **The route** is a `device_cleanup_routes` row: provider `device-e2b`, `engine_id`,
   `deployment_id`, and `endpoint_digest = sha256(apiOrigin, domain)`. `engine_id` is a kernel
   UUID minted for each distinct endpoint digest. Changing `apiUrl` or `domain` mints a new route.
   Old allocations keep their old route.

Every allocation pins one route and one version (`cleanup_credential_ref`, and in the intent
`platform_version`). Work and cleanup for an allocation use only its pinned version. They never
use the "current" key (`resolveCloudCredentials`, unchanged in spirit).

### 3.2 Snapshot (no new write path for plaintext)

The transport snapshots the live key into a version **lazily**, inside the create-intent
transaction (§5.1), never on config save:

- A new migration adds `fingerprint bytea` (32 bytes, unique per route) to
  `device_cleanup_credentials`. The fingerprint is an HMAC-SHA256 of the key under the current
  `device_cleanup_digest_keys` version, so equal keys dedupe without a plaintext comparison.
- The intent transaction reads the live key and computes the fingerprint. It reuses the newest
  version with that fingerprint, or inserts a new one. A row lock on the route serializes this.
- No other code path seals an E2B key. The fixture `DeviceCredentialStore` becomes the
  production `CloudCredentials` (in `erasure/cloud-keys.ts`). It is read-only outside that
  transaction, and its `open` checks the allocation pin as `resolveCloudCredentials` does.

### 3.3 Rotation

A super admin changes `apiKey` in the plugin config. The next create pins a new version. A
device created before keeps its old version until **adoption**:

- On the next work call for an allocation whose pinned version is not the route's newest, the
  host first tries the newest key: `GET /sandboxes/{id}` must return the exact sandbox id,
  marker, template and domain (`assertE2bStopIdentity`).
- If it proves that, one transaction re-pins the allocation forward, and the intent or recovery
  row with it. The migration relaxes the 0279 trigger only for this: `cleanup_credential_ref`
  may move to a newer version of the same route, never back. The transaction also records an
  audit event `device.credential_adopted`.
- If the newest key cannot see the sandbox (a key of another team), the allocation stays on its
  old version. The device page shows "created with a previous E2B key".
- A version no allocation, intent, recovery or lookup references is deleted by
  `CloudSweep.release`, which already exists.

### 3.4 Revocation

The kernel cannot revoke a key at E2B. Revoking means the operator revokes it in E2B's console,
then rotates here.

- Work on devices still pinned to the revoked key fails authentication. The host reports the
  device as lost (`FileSystemGoneError` semantics are wrong here: the files may exist). It uses a
  new `device.engine_unauthorized` refusal, shown on the device page as "the E2B key that created
  this device no longer works; delete the device".
- Stops and erasure on those devices keep retrying with the pinned version. After 20 failures or
  168 h, `CloudRecovery` abandons them into `device_orphan_records`, which the super admin sees,
  as today.
- **A forced drop** is a super-admin route, "retire E2B key version". It refuses while any bound
  allocation pins the version. Otherwise it deletes the version, and the pending lookups and
  recoveries that pin it become abandoned orphans in the same transaction. It is a Platform
  exclusion: a destructive security action, web handoff.
- Uninstalling or disabling `device-e2b` does **not** drop versions. Stops, erasure and the
  inventory sweep run without the plugin (`StopTransport` is "independent of registration,
  revision, ordinary admission and work credentials").

## 4. The kernel host transport and its authority

### 4.1 Authority per call

Every host E2B exchange carries one authority, and `session.check()` re-reads the allocation row
before and after each send (`e2b.ts`, kept):

| Caller | Authority | Methods |
| --- | --- | --- |
| A tool, run or page call through the isolated child | `BoundDeviceCall` minted by the kernel for that call, bound to org, device, instance generation and allocation | the work methods (§4.2) |
| The maintenance worker | `WORKER_AUTHORITY` with a one-call **shared lease** (≤ 10 s) | `kill`, `stopTree`, `service.stop`, `suspend`, `destroy`, `report` (bind report, §6.3) |
| Erasure | the terminal erasure pass (`CloudRecovery`) | inspect, pause, delete, lookup |
| Inventory sweep | platform scope, `// org-filter: deployment-wide` | list by deployment marker only, never work |

There is no fourth path. The child cannot pick a sandbox, a route, a version or a method beyond
its ticket.

### 4.2 Methods

These cover `device-provider@2` as `SandboxService` calls it, limited to methods with real
callers (5.1b trim rule).

- **Lifecycle.** For E2B the file system is the sandbox: one `instance` allocation per
  file-system lifetime (0282 allows only `instance` for non-Docker).
  - `createFileSystem` performs the cloud create (§5).
  - `create` and `resume` connect (`POST /v2/sandboxes/{id}/connect`, with `memory: false` when
    paused).
  - `suspend` and `destroy` close the network, then pause without memory.
  - `destroyFileSystem` deletes.
  - The `*ByName` variants resolve through the ledger, never through metadata alone. The plugin
    already refuses deletion without a visible binding.
- **Work.**
  - `exec` and the background calls (`startBackground`, `backgroundStatus`, `backgroundTail`):
    the supervisor (§4.3) over envd `process.Start`.
  - `kill({ tags })`: the supervisor's tagged kill, with the plugin's settlement rules moved
    host-side. Tombstones even while paused, never resume for a kill, settle stops before work on
    resume.
  - `readFile`, `writeFile`, `stat`, `list`, `scan`: the supervisor, plus the envd `/files`
    upload into a root-only staging path, never directly to the target.
- **Network.** `OperationRules.publicNetwork` (`open` or an allowlist) through `PUT
  /sandboxes/{id}/network`. The plugin's ordering (README "Ordering across replicas") moves into
  a kernel table `device_e2b_network` (org-scoped, RLS). It keeps the policy ticket, the writer
  reservation, "narrowing kills first, update, kill again", a closed network before pause, and
  the `DENIED` / `OPEN_DENIED` lists from the SDK.
- **Services and streams.** `ensureService`, `stopService`, `serviceStatus`, `serviceRequest`
  and `openStream` through the supervisor's service manager as `capybara-svc`. Streams are
  host-held (5.1b T14) and bound per stream (§6.4).

### 4.3 The in-VM supervisor

One root-owned program, `/opt/cap/supervisor`, holds the behaviour that today lives in the
plugin's shell and Python scripts:

- the exec wrapper (`setsid`, the in-VM `timeout`, the `CAPYBARA_EXEC` marker);
- the tagged kill and stop barriers;
- the background spool and receipts;
- the file calls as the sandbox user;
- list and scan;
- the service manager and the relay.

Its argv contract is the one `e2b.ts` and `docker.ts` already freeze (`exec <tag> <timeoutMs>
<command>`, `readFile`, `kill <tag>`, `service.status`, …), extended for the methods above.

- **Source and integrity.** The source lives in core (`packages/kernel/assets/device-supervisor/`,
  Python 3 standard library only, `-I`). The kernel bundles it with its sha256.
- **Installation.** The kernel installs it itself, so the image and the kernel never have to
  match versions. At `createFileSystem`, while the network is still closed, it uploads the file
  as root to `/opt/cap/supervisor.<sha>` (envd `/files`, `username=root`). It then verifies it
  as root and swaps a root-owned symlink. On every connect it compares the recorded digest
  (`device_e2b_network.supervisor_digest`) and reinstalls on mismatch before any work.
- **What protects it.** `/opt/cap` is root 0700. The sandbox user (uid 1000) cannot write it.
  The template must keep it that way: the template check (§5.4) requires the image conventions
  the README lists.
- **Shared with Docker.** The Docker transport uses the same supervisor. Whichever transport
  lands first owns the module; the other reviews it.

## 5. Create, lost-create and erasure finality

### 5.1 Create (intent first)

E2B's `POST /v2/sandboxes` has no idempotency key and no conditional write. A lost reply leaves
the outcome unknown. **A create is never retried.**

1. **Intent transaction** (`@Transactional`, org scope):
   - `reserveDeviceAllocation` (state `reserved`), and the route and credential version (§3.2);
   - a `device_create_intents` row: phase `pending`, `request_digest`, a fresh `dispatch_lease`,
     and `dispatch_until = now + CREATE_SEND_BUDGET_MS` (60 s);
   - in the same transaction, an outbox job `device-create-reconcile-<allocationId>` on
     `cap-kernel-maintenance`, delayed to `dispatch_until + CREATE_FENCE_MS` (120 s). The id is
     deterministic and contains no `:`.
2. **One dispatch claim.** `UPDATE … SET dispatched_at = now() WHERE dispatched_at IS NULL AND
   dispatch_lease = $lease AND now() < dispatch_until RETURNING`. Only the committed winner gets
   `claim() === true` (`E2bAction.create.claim`, kept). The HTTP send is aborted at
   `dispatch_until`.
3. **The request** carries:
   - the metadata marker `capybara-sandbox-name = cap-alloc-<allocationId>` (`e2bAllocationMarker`);
   - `capybara-deployment = <deploymentId>`, for the inventory;
   - `autoPause: true`, `autoPauseMemory: false`, `secure: true`, and a closed network.
4. **A definite reply** (2xx with a sandbox id that parses and the exact template and domain).
   One transaction:
   - sets the intent to `identified` and the allocation to `bound`;
   - deletes the outbox job's row if it is still pending (the job is a no-op on a resolved
     intent anyway).
5. **A definite refusal** (an E2B-format 4xx before any effect, or `DeviceRequestNotSentError`)
   sets the intent to `no_effect` and retires the allocation.
6. **Anything else** (timeout, 5xx, reset, a reply that does not parse) leaves the intent
   `pending`. The caller gets `SandboxOperationOutcomeUnknownError`, and the device shows
   "creating" until reconcile settles it.

### 5.2 Lost-create reconcile

`device-create-reconcile-<allocationId>` runs as the worker, after the fence:

- **Lookup** lists by the allocation marker (`state=running,paused`, paginated: at most 64
  tokens, as in `lookup()`).
  - **Exactly one match** whose inspection proves the exact template, domain, both markers and
    `request_digest` (recomputed from the inspected projection): adopt it, `identified` then
    `bound`, with its id.
  - **More than one match:** bind none. All of them go to `device_cleanup_resources` for
    deletion, and the device fails creation.
- **No match** at `dispatch_until + CREATE_FENCE_MS`: phase `no_effect`, but the
  `device_cleanup_lookups` row is **kept** for a late-arrival watch (§5.3). A create E2B accepted
  late is an orphan, never a device.
- A lookup that fails (auth, 5xx) retries with `CloudRecovery`'s backoff and caps. On
  exhaustion the intent goes to `abandoned_unresolved`.

The fence is 120 s past a 60 s abortable send. It rests on one assumption: E2B does not create a
sandbox more than 180 s after receiving the request. E2B does not document this. The inventory
sweep (§5.3) catches it if it is false, and the residual is cost, never a wrong binding.

### 5.3 Inventory sweep (the backstop)

`@LockedCron("*/10 * * * *", { name: "device-e2b-inventory" })` runs per route with a retained
version:

- It lists `metadata=capybara-deployment=<deploymentId>`, running and paused, bounded to
  `E2B_INVENTORY_MAX` (5000) sandboxes per run.
- It compares the list with an **independent PG work digest**: the set of `(allocation marker,
  sandbox id)` pairs for `bound` and `retiring` allocations of that route, read under
  `asPlatform`.
- Any listed sandbox whose marker has no bound or retiring allocation becomes a
  `device_orphan_records` row. After a second sweep confirms it (two observations ≥ 10 min
  apart), it is deleted through `CloudErasureHost` (§5.4), with an audit event.
- A sandbox without our deployment marker is never touched.
- The digest is computed from PG alone. It never trusts E2B metadata to decide that something is
  ours, only to decide that something is *not* bound.

### 5.4 Erasure finality: `CloudErasureHost` for E2B

The stub's methods get an E2B adapter, `E2bCloudErasure`, chosen by `provider`:

| Method | E2B evidence |
| --- | --- |
| `lookup` | Marker list, as in §5.2. Receipt `identified` with an exact inspection, or `no_effect` only when the intent is past its fence, unclaimed or settled, and the list is empty. `lateSendExcluded = now > dispatch_until + CREATE_FENCE_MS`. |
| `inspect` | `GET /sandboxes/{id}`. `fresh` means requested after the attempt started. `authenticated` means the key was accepted. `absent` only on an E2B-format 404 with `documentedMissing`, plus an inventory pass that shows no ownership match (`inventory: "e2b_running_and_paused"`). |
| `stop` | Close the network, pause without memory, then inspect `paused`. `futureStartsExcluded`: the allocation is `retiring`, so the ledger refuses every connect. |
| `remove` | `DELETE /sandboxes/{id}`, after the `Stopped` handle is consumed. Then inspect, which must show `absent`. |

`Observation.dependenciesCleared` is true when no stop evidence for the allocation is unsettled
(E2B has no separate volumes). Only `absent` after `remove` settles the debt, and confirmed
destruction acknowledges every owed tag with an empty `killed` (plugin rule, kept).

### 5.5 Stop evidence and the production resolver

- At the authoritative stop transition, `recordStop` gets a cloud origin. It writes
  `device_provider_stop_evidence.allocation_id` with the debt and the outbox job in one
  transaction (the #2067 gate).
- `DeviceStopHost` gets the production cloud resolver. It builds the route from
  `device_cleanup_routes` and the allocation, and the credential from the pinned version,
  independently of the plugin. The same `DeviceCleanupAllowance` instance is used everywhere
  (the 2-permit pool).
- Tree and host-service stop owners route `device-e2b` to the executor, as `device-local` does
  today (the T11-followup gate).

## 6. Multi-replica behaviour

### 6.1 State

All state lives in PG and Redis:

- PG holds the ledger, intents, network ordering, versions, the inventory digest and stop
  evidence.
- Redis holds only the existing leases.

No process memory survives a call except the memoised template ensure (§7). A crash at any
point leaves a PG row that a deterministic job or a locked cron finishes.

### 6.2 Effects and jobs

| Effect | Mechanism | Id |
| --- | --- | --- |
| Lost-create reconcile | Outbox row in the intent transaction, BullMQ delayed | `device-create-reconcile-<allocationId>` |
| Template build | Outbox row when a create finds the alias missing; one build per profile | `device-e2b-template-<profileDigest>` |
| Owed stops | Existing operation revoke and stop owners | existing ids (`…-cutoff-<obligation>`) |
| Cloud recovery and erasure | Existing `@LockedCron device-cloud-recovery` and the `device-erasure-due-…` outbox | existing |
| Inventory | `@LockedCron device-e2b-inventory` | — |

Template builds take `LockService` on `device-e2b-template-<profileDigest>`. Two replicas never
build the same alias at once, which fixes the plugin's "both may build" waste. No lock is taken
inside a transaction. External calls write their intent first.

### 6.3 Bind report as worker

`report` refreshes what the device page shows (running or paused, plus the residual note). It
runs as the worker under a short **shared** lease (one call, ≤ 10 s), so it never blocks or
waits behind work leases. It writes only `device_instances` report fields, in a transaction that
re-checks the allocation is still `bound` with the same generation. A report never changes the
allocation, the network or the credential pin.

### 6.4 Stream-level binding

Each host-held envd stream (exec output, `openStream`, background tail) is bound to:

- the allocation id and generation;
- the sandbox id;
- the envd access token seen at open;
- the call's lease.

Every frame is delivered only after a cheap synchronous check of that binding. At most every
5 s, and on every lease-loss or authority signal, a PG re-check confirms that the allocation is
still `bound` at that generation and that the token has not changed. Any mismatch closes the
stream with `SandboxOperationOutcomeUnknownError` and kills the relay by pid. A stream never
migrates to another replica: a replica that dies leaves the relay residual the plugin README
already documents, which `stopService` or a pause clears.

### 6.5 Leases

Work uses the existing device lifecycle and work leases. Stops use the one-call shared lease
(5.1b). Leases are never held across a cloud create's fence wait: the reconcile is a job.

## 7. Limits

| Limit | Value | Source |
| --- | --- | --- |
| Create send budget | 60 s, abortable | new `CREATE_SEND_BUDGET_MS` |
| Create fence | 120 s after the budget | new `CREATE_FENCE_MS` |
| Unary control-plane call | 30 s | permission model table |
| Stop attempt | 10 s | `e2bCleanup` |
| Owed stop start | 5 s after the durable obligation | #2067 |
| List pagination | 64 page tokens of at most 512 chars; at most `E2B_INVENTORY_MAX` (5000) sandboxes per inventory run | `lookup()`, new |
| Recovery | ≤ 20 failures, 168 h, backoff `min(21600, 60·2^n)` s | `CloudRecovery` |
| Concurrent creates per route | 4 per replica, through the lane's preflight slots | new; the E2B team's running-sandbox limit answers a vendor 429, mapped to a definite refusal before effect |
| Sandbox timeout | 60–86 400 s (`timeoutSeconds`) | plugin config, unchanged |
| Exec capture | `timeoutMs` + margin + 30 s, 60 s–24 h | 5.1b exec budget |
| Bytes | 8 MiB per message in 64 KiB chunks; tail 64 KiB; output `maxOutputBytes` | 5.1b / 5.1e |
| Lane | 32 ordinary, 40 narrowing | 5.1b |
| Template build | 30 min, polled every 1 s, aborted with the job | plugin, moved |

The memoised template result is per replica and per profile digest. It is read-only knowledge
that the alias is ready. A miss only costs a `GET`.

## 8. Fail-closed rules

1. Without `deviceProviderFixture`, an isolated `device-e2b` registers nothing. With it, without
   a production `CloudCredentials` and route, every call refuses before any send.
2. A missing or mismatched pin, an unknown route, a version that does not open, an allocation
   that is not `bound` (or not `reserved` for create), a changed endpoint or a template that does
   not match all refuse before any send.
3. After a send that may have reached E2B, only a definite reply settles. Everything else is
   `SandboxOperationOutcomeUnknownError`, and the job owns the outcome.
4. A narrowing network change that cannot be confirmed leaves the instance unavailable, never
   wider (plugin rule).
5. No E2B response field selects a sandbox, a version or a route. Only the ledger does.
6. The key, envd tokens, command text and output are never logged, audited or put in errors.
   Failures record only the stage (`recordFailure`).

## 9. Plugins side

- `device-e2b` becomes declarations, config schema, report text, guide and icon. Its provider is
  `{ transport: "e2b", declarations }`.
- Its migrations get a contract step that drops `instances`, `commands` and `stop_receipts`
  (pre-0.1.0, with the destructive-statement exemption comment). Devices made by the in-process
  plugin read as unavailable and are recreated, as the rename did.
- The README moves to a short "how the kernel runs E2B" page that points at the kernel docs.
- A changeset on `@capybara-hq/plugin-device-e2b`.
- The kernel side gets changesets on `@capybara-hq/kernel` / `@capybara-hq/capybara`, and on
  `@capybara-hq/testing` for the fake.

## 10. Test plan and PR split

Every step is red first. Container suites run one at a time with `CAPYBARA_TEST_WORKERS=2`.
Every new unit or container test joins its list in the same PR.

**The fake.** `startFakeE2B` (`packages/testing/src/fake-e2b.ts`) gains:

- `GET` and `PUT /sandboxes/{id}/network`, which move in from the plugin's proxy;
- metadata listing with pagination;
- running and paused states, `memory: false` connects, and E2B-format versus bare 404;
- envd `process.Start` running the **real supervisor** in a temp root;
- fault switches:
  - drop the reply after commit;
  - delay the create commit past the fence;
  - lag the list behind a create;
  - 409 on resume;
  - 401 for a revoked key;
  - a second team (a key that cannot see the first team's sandboxes).

| PR | Scope | Key evidence |
| --- | --- | --- |
| 1 | Credentials: fingerprint migration, lazy snapshot, `CloudCredentials`, forward-only re-pin trigger, adoption, retire route | Two orgs, two keys, rotation with adoption, a key of another team staying pinned, release after the last reference, forced drop refused while bound; no plaintext outside the intent transaction (grep canary) |
| 2 | Supervisor module and its install and verify; the fake's envd runs it | Tagged kill and barriers, background spool, file calls as the sandbox user; tampered digest triggers a reinstall before work |
| 3 | Brokered registration `{ transport: "e2b" }`, `reviewedE2bConfig`, admission naming `apiKey`, host route and profile from effective config (seam-gated) | Admission parity: the key is brokered only for this shape; any extra secret refuses; the child never sees the key or a token (frame canary) |
| 4 | Create finality: intent producer, dispatch claim, reconcile job, adoption, `no_effect`, inventory sweep | Lost reply then adopt; late commit then orphan then delete; two matches bind none; claim race on two replicas (container) |
| 5 | Lifecycle and work methods, network ordering host-side | Most recent rules win across two replicas; narrowing kills; closed before pause; `runDeviceProviderConformance` on the isolated E2B through the kernel |
| 6 | Services and host-held streams, stream binding | Stream closes on re-pin or generation change; relay killed; viewer caps |
| 7 | Stops and erasure: `recordStop` cloud origin, production `DeviceStopHost` resolver, tree and host-service owners, `E2bCloudErasure`, bind report | Owed kill within 5 s with the plugin uninstalled; erasure from pending, identified and bound, through to absent; revoked key leads to abandonment and an orphan record |
| 8 | Container evidence: two replicas, a real isolated child, the full flow, revocation mid-call | `test/…/isolated-device-e2b.dual.test.ts` in the `container` project |
| P1 | plugins: thin `device-e2b`, drop the tables, README, changeset | plugins CI on the isolation harness; live suite |

**Live tests** run only with `CAPYBARA_TEST_E2B_API_KEY`, plus optionally
`CAPYBARA_TEST_E2B_TEMPLATE`, `_API_URL`, `_DOMAIN` and `_HELD_URL` / `_HELD_PORT`. They cover:

- the plugin's existing live list, through the kernel transport;
- the unconfirmed assumptions this spec adds: the create-to-commit bound (§5.2), list
  consistency after create, `memory: false` connects, and the supervisor install as root
  through `/files`.

Without the key they are recorded as not run, never passed.

**Estimate.** Implementation 10–14 days across the eight core PRs and the plugins PR. PRs 1, 3,
4, 7 and 8 are security-relevant and get the coordinator's review.

## 11. Open points for review

- **Assumed vendor bound.** E2B creating a sandbox more than 180 s after receiving the request
  is treated as possible but rare. The inventory sweep makes that cost, not a wrong binding. If
  that is not acceptable, the only stronger option is to never create from a replica that can
  lose the reply, which E2B's API cannot provide.
- **Who owns the shared supervisor** (§4.3) if Docker starts first.
- **5.3a marking** stays with the coordinator. This spec supplies evidence for it and does not
  enable it.

## AGENTS.md rules touched

- **Extensions:** the revision runs isolated under its own grant with no in-process fallback.
  An in-process `device-e2b` is refused. Both tiers fail closed. Org calls carry effective
  config: the host reads the platform config, and E2B has no org fields.
- **Plugins and the catalog:** URLs go through the guarded sender (`net` with the `e2b`
  private-endpoint alias for self-hosted E2B).
- **Multi-replica:** no process-memory state beyond one call and the read-only template memo.
  The create intent is committed before the external call. Owed work is an outbox row in the
  same transaction, with deterministic job ids without `:`. Periodic work uses `@LockedCron`.
  Locks are `LockService`, never inside a transaction. Every kernel read is org-scoped or
  `asPlatform` with the `// org-filter: deployment-wide` marker.
- **Migrations:** new SQL migrations (credential fingerprint, forward-only re-pin trigger,
  `device_e2b_network` with RLS enabled and forced in the same file). The plugins drop of three
  tables carries the destructive exemption comment.
- **Sandboxes:** each device stays bound to its provider for life. Per-call `OperationRules` set
  the network. Private hosts are refused. Every outside write is reviewed. Fail closed, kill on
  abort.
- **Device access:** owed stops are transactional, including the cloud stop evidence.
- **Platform tool:** "retire E2B key version" is an operation exclusion, because it is a
  destructive security consent and goes through a web handoff.
- **Tests:** container tier for dual-replica evidence, no fixed sleeps, live tests only behind
  `CAPYBARA_TEST_E2B_*`.
- **Before 0.1.0:** no compatibility layer. The plugin's tables and in-process driver are
  removed, not bridged.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
