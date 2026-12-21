# E2B production transport for isolated device-e2b

For #1519, 2026-12-19. The maintainer ruled today that the E2B and Docker cloud production
transports belong to #1519. This spec covers E2B only.

- **Revision 2** folds in the security review of #2299 (M1–M12, N1–N11), the coordinator's
  rulings D1–D5 and the agreed `/opt/cap` agent contract.
- **Revision 3** folds in the delta review: E1 (no FK; retire marks and never deletes; nothing
  stranded), E2 (the head-version exception for late orphans), E3 (no passwordless sudo or
  unlocked account anywhere) and Docker N3 (uid-based kills, digest in every root frame). It
  also covers the should-fix items: `XactLock` for the caps, the check-value first write,
  `deployment.id`, 429 as assumed, and multi-match as abandoned.
- **Revision 4** replaces E3's "refuse the stock template" with the coordinator's ruling
  "option A". The kernel hardens each VM disk with `harden` and verifies it on every
  incarnation; the template is never changed. It records the H2 live evidence, and adds the
  envd token requirement and its probe from the P1a review (§4.3).
- **Revision 5** adds the `version` checks from the #550 review (supplementary groups, continued
  sudoers rules and `visudo`, the su/sudo PAM stacks, file capabilities and setuid files on every
  mount that is not `nosuid`, the boot window). It adds ptrace by construction, Yama absent →
  recorded, and the MMDS refusal text (§4.3).
- **Docker** has its own spec (#2298). Docker owns the shared agent contract (§4.3); this
  transport consumes it.

Everything here stays behind the isolation test seam (`deviceProviderFixture`) until #2312 marks
the `cloud` transport of `device-provider@2` isolatable. 5.3a marks only the `dial-in` transport
(coordinator ruling 2026-12-19, wiring design "The 5.3a marking"), so E2B keeps forcing after it.
This spec makes E2B *eligible* for its marking. It does not mark it.

## 1. Where we are (verified on origin/main `4dc31588e`, plugins `fc18dc52`)

The kernel already has fixture-level scaffolding for cloud devices. None of it is reachable in
production.

| Piece | State |
| --- | --- |
| Host transport `sandbox/provider-transports/e2b.ts` (`e2bTransport`, `e2bCleanup`) | Fixture only ("No production registration until provider review"). Supports `create`, `report`, `resume`, `suspend`, `exec`, `readFile`, `writeFile` and `serviceStatus`. Deny-all network only. It drives an `/opt/cap/supervisor` that no image ships. envd tokens are read fresh from `GET /sandboxes/{id}` on each call and never stored. |
| Credential resolver `extensions/isolated/device-provider-credentials.ts` | `DeviceCredentialStore` is a read-only fixture interface with no production implementation. It requires `resource_role = "workspace"` for `createFileSystem`, which 0282 forbids for E2B. |
| Allocation ledger (0279) | Guards and RLS exist. `reserveDeviceAllocation` has no production caller. `cleanup_credential_ref` is a plain uuid with no FK. No production code writes stop evidence with an `allocation_id`. |
| Create intents and cleanup (0282) | No producer for routes, credential versions or intents. `request_digest` is never written. `abandoned_unresolved` is allowed only for org-origin intents under terminal erasure authority. Lookup rows come only from `CloudStaging` (deleted orgs). |
| `CloudKeys`, `CloudSweep.release` | `register` treats the highest UUID as the newest key. `release` checks intents, recovery and lookups, not allocations. |
| `CloudErasureHost` (`erasure/cloud-recovery.ts`) | Stub. `CloudRecovery.inspect` accepts only `running`, `stopped` and `absent`, so an E2B `paused` would never verify. `retireCloud(…, "abandoned")` writes no orphan record for recovery rows. |
| `DeviceStopHost` cloud branch (`sandbox/provider-emergency-stop.ts`) | Reachable only through test overrides. Tree and host-service stops reach the executor only for `device-local`. |
| Isolated device calls (`extensions/isolated/revision.ts` ≈1905) | `effective` is hard-coded to the device-local engine and no credential store is passed, so a `device-e2b` revision fails `requireBound` before any send. |
| Admission (`admission.ts` `unbrokeredSecretFields`) | No broker names `apiKey`, so the revision needs trusted execution and isolated admission refuses it. This is today's fail-closed skeleton. |
| Plugin `device-e2b` (plugins repo) | About 5.4k lines of E2B driver plus the root scripts, the background supervisor and the root precheck. It owns the tables `instances`, `commands` and `stop_receipts`. It calls E2B with the raw key through `ctx.net.fetch`. Its sandboxes carry `capybara-sandbox-name=cap-device-<id>` and no deployment marker. |

The earlier findings, checked:

- **"A brokered E2B key is impossible."** Confirmed, for a stronger reason. An E2B key carries
  team-wide authority: it can list, connect, pause and delete every sandbox of the team, across
  all orgs. Responses also carry per-sandbox root `envdAccessToken`s. A credential placement
  would let an isolated child serving org A act on org B's sandboxes. Only a protocol-aware host
  transport that binds every path to an allocation is safe.
- **The production needs** are confirmed and designed below: the lost-create and erasure gates,
  the retained credential lifecycle, create finality, `CloudErasureHost`, an independent PG work
  digest, stream-level binding and a worker bind report.
- **The estimate** is in §10.

## 2. Decision

**The kernel drives E2B; the child declares and relays.** This is the same boundary as 5.1b
device-local ("the child relays, it never sees the work") and the `object-store@1` S3 precedent.
It also matches the permission model's "brokered engine endpoint".

- **Registration.** `device-e2b` registers a brokered provider:
  `ctx.provide(DEVICE_PROVIDER_EXTENSION_POINT, { transport: "e2b", declarations })`. It is
  parsed like `{ transport: "s3", execute }` in `child-registration.ts`. A plain
  `DeviceProvider` from an isolated `device-e2b` is refused at registration.
- **The child never sees the work.** The host builds every E2B request from the kernel's own
  call and the reviewed config. The child receives the method and a one-use `{ step, localIds }`
  ticket, and the host settles only on an exact echo. Commands, file bytes, environment, output,
  the API key and envd tokens never reach the child.
- **Admission names the key statically (M11).** At review time `unbrokeredSecretFields` treats
  `apiKey` as brokered only when all three hold:
  - the plugin name is `device-e2b`;
  - `provides` is exactly `[device-provider@2]`, with no requires;
  - the deployment schema matches `reviewedE2bConfig` exactly.

  The runtime registration check (only `transport: "e2b"`) is the second half. Any other secret
  field keeps forcing full access.
- **`reviewedE2bConfig`** is the E2B analogue of `reviewedStorageConfig`:
  - every field (`apiKey`, `apiUrl`, `domain`, `template`, `timeoutSeconds`, `domainAllowlist`)
    is platform-only;
  - `apiKey` is the only secret, and its schema and manifest marks agree;
  - `apiUrl` must be `https:`;
  - `apiUrl`, `domain` and `template` are required, with **no schema default**, so the plugin
    author never chooses where the kernel sends the key;
  - any deviation refuses the store.

  The plugin's `DeploymentConfig` changes to match: `apiUrl` https only, no defaults. The setup
  guide shows `https://api.e2b.app` and `e2b.app` as suggestions.
- **In-process `device-e2b` is refused, gated on the E2B marking in #2312 (D1, M1).**
  - Until that marking, the refusal exists only under the test seam, and the released
    in-process plugin keeps working in production. 5.3a does not change this.
  - The #2312 marking turns the refusal on for production, and the thin plugin (P1) is
    published with it.
  - The refusal is by plugin name, because the kernel owns `device-e2b`'s tables and identity.
    It is not a security boundary: a renamed fork with reviewed server full access stays under
    the normal full-access review.

What the review discloses for `device-e2b`: the kernel holds the E2B key and runs the devices,
on the configured API origin and domain, which are shown in the config view. The plugin chooses
nothing beyond its declarations and its schema.

## 3. The E2B key: where it lives, sealing, rotation, revocation

### 3.1 Where it lives

1. **The live key** is `device-e2b`'s platform-only deployment config field `apiKey`, a
   `secret()` that is not hot.
   - It is stored as every `secret()` field is: `capybara.secrets`, scope `_deployment`,
     namespace `kernel`, key `plugin-deployment-config:device-e2b:apiKey`, enveloped under the
     deployment DEK.
   - Only super admins write it, through the existing config routes.
   - The child gets `withoutSecrets` config.
2. **Retained versions** are what the transport uses: `device_cleanup_credentials` (0282), with
   `credential_origin = 'platform'`.
   - Each row is wrapped under the master keyring with `cleanupPlatformAad(route_version,
     version_id)` (`CloudKeys.sealPlatform`). Master-key rewrap already covers the table.
   - The plaintext is `{ apiKey }`. `userAuth` is dropped: it is derived from the fixed envd
     user, not a secret.
3. **The route** is a `device_cleanup_routes` row: provider `device-e2b`, `engine_id`,
   `deployment_id`, and `endpoint_digest = sha256(apiOrigin ‖ domain)`.
   - `deployment_id` is the kernel's `deployment.id` (`CAPYBARA_DEPLOYMENT_ID`, a UUID from the
     installer, platform-only, not hot). Docker uses the same setting (#2298), so both
     transports share one deployment identity. When it is unset, the transport refuses.
   - `engine_id` is a kernel UUID minted per distinct endpoint digest.
   - Changing `apiUrl` or `domain` mints a new route, and old allocations keep their old route.
   - Self-hosted E2B on a private address goes through the `e2b` `net.privateEndpoints` alias.
     The alias must list `device-e2b`, and the kernel transport sends under that plugin's grant
     (N7).

**The kernel-owned endpoint (N7, amended on PR 3).** One kernel `E2bEndpoint` sends every
host-side E2B request: the broker's work, the inventory sweep, the retire probe and, from PR 7,
erasure. The plugin and its child never send to E2B.

- **Who sends, and where.** The extension host owns the endpoint. On each request it re-reads
  `device-e2b`'s platform config for `apiUrl` and `domain`, without the revision's schema, so no
  secret is decrypted and it works after uninstall. It refuses unless `sha256(apiOrigin ‖ domain)`
  equals the route's retained `endpoint_digest`. After a config change, old routes are
  unreachable instead of retargeted: the sweep records
  `e2b_inventory_unavailable{reason="endpoint"}` and skips the route.
  - Requests go only to `apiOrigin`, or to `https://49983-<sandbox>.<domain>`.
  - The API key goes only to `apiOrigin`; envd tokens go only to an envd host.
  - Redirects are never followed.
  - The key comes only from `CloudCredentials`, by the allocation's pinned version, and is never
    logged.
- **Under which decision.** Requests use the kernel net, keyed to `device-e2b` and outside any org.
  - A public `apiOrigin` takes the ordinary public-address checks, with no decision needed. When
    `net.httpsProxy` is set and the origin is not in `net.noProxy`, the proxy resolves the host
    and owns DNS and SSRF protection for that origin, as for every other kernel egress.
  - A private one is reached only through the `e2b` alias, while that alias lists `device-e2b` and
    the decision still stands. For work, the decision is read on every request
    (`extensions/e2b-endpoint-host.ts`), and every step fails closed:
    1. The grant epoch must be fresh (the 5 s bound).
    2. Every `device-e2b` lease serving on this replica must allow
       `permissions.net.privateendpoints:e2b`. Their signals are linked, so an in-flight request
       aborts when any of them loses the key.
    3. On a replica that serves no `device-e2b` instance, the deployment-wide grant of the
       enabled `device-e2b` install decides. A worker without isolation, for example, still
       sweeps a private E2B while the plugin is installed and its decision stands (#2343 review
       item 4). Such a replica has no lease signal, so a revocation stops its next request, not
       one in flight. Each request is bounded by its call timeout (15 s in the sweep).
    4. With no enabled install (uninstalled, disabled, or a config-declared revision that serves
       nowhere here), the request refuses.
  - A revoked decision, or an alias that no longer lists `device-e2b`, refuses with no fallback.
    The job records the refusal and retries it.
- **Private envd hosts (approved by the coordinator on 2026-12-19; implemented with PR 5).**
  Work methods also reach `https://49983-<sandbox>.<domain>`, and on a private E2B those hosts
  are private too. They stay refused until PR 5, because the alias admits only its exact origin.
  - The rule: no general wildcard alias. The `e2b` alias that admits `apiOrigin` also admits
    exactly `https://49983-<[a-z0-9]{1,56}>.<domain>`, where `<domain>` is the pinned
    route's domain.
  - It applies under the same decision as `apiOrigin`, with the same methods and path prefix, and
    only to the kernel's own E2B endpoint, never to an extension's `ctx.net`.
  - Each envd host is resolved and pinned separately, and is refused when it resolves outside the
    addresses the alias may reach.
- **After uninstall.** No version is dropped (§3.4). At creation the kernel records the
  approved private alias policy digest on the immutable route. A different decision mints
  a different route. Cleanup of recorded allocations (inventory, inspection, tagged stops,
  closing the network, pause and removal) uses that decision only on the same endpoint
  under the same alias policy. Each host still resolves and pins independently. A missing
  record or changed policy refuses private cleanup. Work and reports require live grants.
- **Production stays closed.** No production path writes a `device-e2b` route yet. The sweep and
  the retire probe act only on routes, so they act on nothing in production.
  `test/sandbox/e2b-production-closed.test.ts` pins the route writers; each new writer must be
  reachable only through the fixture-gated `device-e2b` row.

A new migration:

- adds these columns to `device_cleanup_credentials`:
  - `seq bigint` (monotonic, per route, from a sequence);
  - `fingerprint bytea` (32 bytes);
  - `fingerprint_key_version uuid` (FK to `device_cleanup_digest_keys`);
  - `retired_at timestamptz` (§3.4);
- adds `credential_origin` (`org`, `platform` or `keyless`) to `device_provider_allocations`, and
  a stored generated `platform_credential_ref` (the pin when the origin is `platform`) with an
  **FK to the version, `ON DELETE RESTRICT`** (E1, ruled on PR 1). An org-origin pin names the
  org-sealed copy, not a retained version, so the FK covers platform pins only. Two companions:
  - the 0279 guard lets a pin go to NULL only on a `retired` allocation, and the CHECK allows a
    NULL pin on a `retired` row; `release` clears those pins before it deletes the version;
  - E2B allocations are always `platform`; a keyless pin is Docker only.
- adds the **insert check** in the kernel, not in a trigger: the reservation reads the version
  `FOR SHARE` under `asPlatform` in its own transaction and refuses a missing or retired one. The
  share lock blocks a concurrent retire, which then sees the committed allocation.

  `cleanup_credential_ref` stays nullable for Docker keyless routes.

Every allocation pins one route and one version, and work and cleanup use only that version.
There is one exception: the sweep's deletion of a late orphan (§5.3, E2).

### 3.2 Snapshot

The transport snapshots the live key **lazily**, inside the create-intent transaction (§5.1),
never on config save.

- The fingerprint is an HMAC-SHA256 of the key under the newest digest key, stored with that
  key's version.
- The transaction compares the live key with the route's **head** only, which is the row with
  the highest `seq`. It compares fingerprints under the head's own `fingerprint_key_version`, so
  a digest-key rotation cannot break the comparison.
- On a match it reuses the head. Otherwise it inserts a new row with the next `seq`. A → B → A
  therefore gives three rows, and the live key is always the head (M4).
- A row lock on the route serializes the snapshot. The route, credential and digest-key
  statements run inside `asPlatform("device-e2b credential snapshot")` sections with the
  `// org-filter: deployment-wide` marker. The intent itself stays org-scoped. The scoped
  dialect sets the scope per statement (N1).
- No other path seals an E2B key. The production `CloudCredentials` (in `erasure/cloud-keys.ts`)
  implements the read-only `DeviceCredentialStore`, and `open` checks the allocation pin as
  `resolveCloudCredentials` does.

### 3.3 Rotation (D2: no adoption in the first release)

A super admin changes `apiKey`. The next create pins a new head. Existing devices keep their
pinned version until they are deleted. There is no re-pin, no 0279 trigger relaxation and no
probe with another key.

- The device page shows "created with a previous E2B key".
- An operator who must stop using an old key recreates those devices.
- Rotation adoption is a later, separately reviewed change. It was cut from the first release
  with no loss of security.

**Release (M5, E1).** `CloudSweep.release` is the only code that deletes a version row. It
deletes one only when all of these hold:

- no `device_provider_allocations` row in a non-`retired` state names it;
- no `device_create_intents` row in **any** phase names it (`platform_version`, 0282 FK);
- no `device_cleanup_recovery` or `device_cleanup_lookups` row names it (0282 FKs).

Intents stay until terminal erasure, so in practice a version lives as long as the intent rows
that used it. A late orphan's pinned version therefore normally still opens (§5.3). Tests prove
that a pinned version survives release, and that release never trips an FK.

### 3.4 Revocation and retirement (D3, M6)

The kernel cannot revoke a key at E2B. The operator revokes it in E2B's console.

- **Work on a device whose pinned key is revoked** gets an E2B-format 401. The host refuses
  with the new code `device.engine_unauthorized`, and the page says "the E2B key that created
  this device no longer works; delete the device".
- **Stops and erasure** on such devices keep retrying with the pinned version, until
  `CloudRecovery`'s caps (20 failures or 168 h). The abandonment path is changed so that
  `retireCloud(…, "abandoned")` also writes `device_orphan_expiry` and `device_orphan_records`
  for **recovery** rows, as it already does for lookup rows.
- **Orphan records (0293, one model).** `device_orphan_records` names either an allocation (a
  lookup that never resolved, a revoked key) or a cleanup resource by its engine resource id
  (abandoned recovery), exactly one of the two, with a reason (`erasure_unresolved`,
  `erasure_abandoned`, `key_revoked`, `create_multiple`, `create_unresolved`). Records and their
  expiry are keyed by a surrogate `orphan_id`.
- **Listing versions is a Platform operation**, `devices.list-cloud-credentials`. For each
  version it returns id, route, `seq`, created time and pin counts by kind, never the
  fingerprint. It also returns a handoff card to the web retire page.
- **Retire is a `human-only` Platform exclusion.** The precedent is "Deletes the whole org".
  The route is `@SuperAdmin`, takes `SuperAdminLock` and is audited (`device.credential_retired`,
  ids and counts only).
  - **What it does:** it **never deletes**. It sets `retired_at` on the version. A retired
    version never opens for creates or work. Deleting the row is left to `release`, once
    nothing references it (E1).
  - **The tombstone (ruled on PR 1).** Retirement also writes the version's keyed fingerprint to
    `device_cleanup_retired_fingerprints`, which is never changed or deleted. A snapshot refuses
    a key that matches any tombstone of its route, so neither release nor a later key (A → B →
    A) brings a retired key back as a live version.
  - **The device.** Every device whose allocation the 401 path retires gets
    `engine_unauthorized_at`; every later use or create of it is refused with
    `device.engine_unauthorized` (delete the device).
  - **The probe** runs before the transaction, with the version's own key, only for an `https`
    endpoint whose digest the route retains. Only an E2B-format 401 (`{ code: 401, message }`)
    is proof. Its sender stays closed until the brokered registration (PR 3, N7) wires the
    reviewed host sender, so until then a pinned version cannot be retired.
  - **When it is allowed:** only in one of two cases.
    - **Nothing un-retired pins the version:** no `bound` or `retiring` allocation, no `pending`
      or `identified` intent, and no recovery or lookup row. The transaction only sets
      `retired_at`.
    - **The key is proven dead:** the retire request itself just received an authenticated
      E2B-format 401 for that key (`GET /v2/sandboxes?limit=1`). One transaction, under the
      route's row lock, handles everything that names the version and strands nothing silently:
      - each `pending` intent goes to `abandoned_unresolved`, with an orphan record (reason
        `key_revoked`). The guard permits this for a platform intent whose pinned version has
        `retired_at` set (0293). An `identified` intent **stays `identified`** (ruled on PR 1):
        its allocation is retired below, and the inventory sweep (§5.3) deletes the resource
        through the confined head-key path, so none stays stuck;
      - each `reserved`, `bound` or `retiring` allocation goes to `retired`, with an orphan record
        (reason `key_revoked`, plus one for its engine resource id when it has one), and its
        device is marked `device.engine_unauthorized` (`devices.engine_unauthorized_at`);
      - `retired` allocations are left as they are;
      - each recovery and lookup row is abandoned with orphan records (`retireCloud`, extended
        as above);
      - `retired_at` is set.

  Retiring access is not revoking it, so a live key is never retired while user data that only
  it can delete is still in E2B. After a proven-dead key, the orphan records list exactly what
  the operator must delete in E2B's console. A test covers a 401 retire with a pending intent, an
  identified intent, a `retiring` allocation and a `retired` allocation all pinning the version.
- **Uninstalling or disabling `device-e2b` drops no version.** Stops, erasure and the inventory
  run without the plugin.

## 4. The kernel host transport and its authority

### 4.1 Authority per call

Every host E2B exchange carries exactly one authority. `session.check()` re-reads the
allocation before and after each send.

| Caller | Authority | Methods |
| --- | --- | --- |
| Tool, run or page call through the isolated child | A `BoundDeviceCall` minted for that call (org, device, generation, allocation) | Work methods (§4.2) |
| Maintenance worker | `WORKER_AUTHORITY` with a one-call **shared lease** (≤ 10 s) | `kill`, `suspend`, `destroy`, `report` (§6.3) |
| Erasure | The terminal pass (`CloudRecovery`) | Inspect, pause, delete, lookup |
| Inventory sweep | Platform scope with `// org-filter: deployment-wide` | List by deployment marker, delete only under §5.3 |

No fourth path exists. The child picks no sandbox, route, version or method beyond its ticket.

### 4.2 Methods (first release)

These cover `device-provider@2` as `SandboxService` calls it, with real callers only.

- **Lifecycle.** For E2B the file system is the sandbox: one **`instance`** allocation per
  file-system lifetime, as 0282 requires.
  - `resolveCloudCredentials` takes the role per provider: `workspace` for Docker's
    `createFileSystem`, `instance` for E2B's (M8).
  - `createFileSystem` performs the cloud create (§5).
  - `create` and `resume` connect, with `memory: false` when paused.
  - The kernel schedules idle suspension first. Create and connect use the greater of the
    configured timeout and the idle interval plus two minutes for the minute sweep. Ordinary
    activity refreshes the timeout, allowing for the command duration as well. Refuse a
    required timeout above 86,400 seconds. The effective create timeout enters the profile.
  - `suspend` and `destroy` close the network, then pause without memory. Only a confirmed
    close and pause records a closed policy for this allocation. Finding an already paused
    sandbox without that proof leaves the network unknown.
  - Until paused policy updates are verified, close and read back the network immediately
    after connect. On a cold boot, any processes swept by `settle` or a failed boot-window
    check make that incarnation unusable. No work may run on it.
  - `destroyFileSystem` deletes.
  - The `*ByName` variants resolve only through the ledger.
- **Work.**
  - `exec` and the background calls (`startBackground`, `backgroundStatus`, `backgroundTail`)
    run through the agent.
  - `kill({ tags })` uses the agent's tagged kill and `kill.all`, with the plugin's settlement
    rules moved host-side: tombstones even while paused, never resume for a kill, `settle`
    before work on resume, and only verified deletion acknowledges every tag. The host
    accepts stops only for known launch records or command intents. It verifies the agent
    version and the complete receipt for both direct kills and replay.
  - P2 returns no eviction watermark. At settle the kernel keeps the newest 4,096 tags
    issued by the settle timestamp and all future tags. It refuses launch below the retained
    range and fails closed if replay would exceed 4,096 stops.
  - File work: `readFile`, `stat`, `list` and `scan` through the agent. `writeFile` uploads
    through envd `/files` into root-only staging, then `file.commit`.
- **Network.** `OperationRules.publicNetwork` (`open` or an allowlist) through
  `PUT /sandboxes/{id}/network`.
  - Domain allowlists permit DNS traffic to `8.8.8.8`. E2B allows all traffic to that resolver IP.
  - The plugin's cross-replica ordering moves into a kernel table `device_e2b_network`
    (org-scoped, RLS enabled and forced in its migration). It keeps the policy ticket, the
    writer reservation, narrowing as `kill.all` then update then `kill.all`, the closed network
    before pause, and `DENIED` / `OPEN_DENIED` from the SDK.
  - Private hosts are refused without asking, because E2B devices declare no `privateHosts`
    (the rule "private hosts require grants" holds trivially).
- **Sandbox services and host-held streams (PR 6, before P1).** Use the shared v2
  `service.*` contract in the [Docker spec §2.4](2026-12-19-docker-production-transport-design.md#24-the-agent-contract-under-optcap-image-contract-v2-shared-with-e2b).
  Each step is one framed supervisor invocation over the allocation's pinned envd endpoint
  with the existing 15 s request cap and any shorter remaining deadline. No public port,
  extra host or child network access. Apply the instance rules before launch and refuse
  unsupported routes and host admissions. Check the allocation UUID and live revision grant
  throughout the stream. Close never connects or resumes a replacement VM. Lost contact leaves
  the agent lease to reap the relay. Keep production gated until the image implements the verbs.

### 4.3 The in-VM agent: image contract v2 (owned by #2298)

The agent is baked into the operator's template from the published sandbox image, at
`/opt/cap`, behind one dispatcher `/opt/cap/supervisor <subcommand> …`. The contract table
(subcommand, user, frame fields, result) lives in the Docker spec #2298. E2B relies on these
agreed points:

- **Argv and stdin.** argv carries only the subcommand and opaque ids (tag, service id, staging
  id). Command text, secret env, file bytes and paths travel on stdin as one frame: a 4-byte
  big-endian length, then canonical JSON with `v`, capped at 8 MiB + 64 KiB.
- **Results.** Every stdout record is a length-prefixed frame typed `out`, `err` or `result`,
  and exactly one `result` comes last. stderr is never parsed.
- **Users.** Each subcommand names its user: `sandbox`, `capybara-svc` or `root`. The
  dispatcher refuses when its euid differs. The kernel never runs anything as E2B's stock
  `user`.
- **Pause without memory.** Durable state lives under `/var/lib/capybara`, and root-only data
  under `/var/lib/capybara/root` (0700).
  - A process identity is `{bootId, incarnation, pid, startTime}`.
  - The incarnation file is created only by root `settle`, in root-owned `/run/cap` (0755).
    Non-root calls refuse when it is missing.
  - On E2B every resume gives a new incarnation. The kernel calls `settle` on every resume
    before any work.
- **Kills and identity.** `kill.all` and `settle` (root, idempotent) find their targets by
  **uid**: every process of `sandbox` or `capybara-svc`, plus every descendant of the agent's
  subreapers. They never use the `CAPYBARA_EXEC` environment marker, which a process can clear
  (Docker N3). They return `{matched, remaining: 0}` only after a clean rescan. `proc.verify`
  confirms an identity for SIGKILL escalation.
- **File writes.** `file.commit <staging-id>`: the staging id is a lowercase kernel-minted
  UUIDv4 matched against an exact pattern. The staging file is opened with `O_NOFOLLOW`, and
  privileges drop to `sandbox` before the target is walked component by component without
  following links.
- **Integrity (M9, strict).**
  - `/opt/cap` is root-owned, with no group or other write and **no symlinks at all**.
  - **Every root frame carries the expected agent digest.** Before every root run, the root
    invocation re-hashes the on-disk agent tree inline and checks its ownership chain and modes
    against that digest. It refuses before doing anything else. This is the plugin's
    `ROOT_AGENT_PRECHECK`, kept.
  - The kernel never relies on a digest recorded in PG.
  - The shared contract in #2298 defines both the per-frame digest and the escalation check
    below. c47674ba is adding them (Docker N3).
- **VM hardening and the template check (E3, ruling "option A").** The template is never
  changed. The kernel runs `harden` in the first root sequence, right after `settle`, on
  create and every resume ([#2312 ruling](https://github.com/capybara-hq/core/issues/2312#issuecomment-7877817443)).
  The network stays closed throughout
  `settle` → `harden` → `version`. All three run as root. Only `settle` creates the incarnation
  record in `/run/cap`. It starts no non-root process. The host checks that `harden` confirms
  the same incarnation and that `version` confirms the pinned agent before allowing any
  `sandbox` or `capybara-svc` work. The shared /opt/cap verb `harden` performs these checks.
  - locks every account with an empty password in `/etc/shadow`, root included, and sets an
    empty `/etc/passwd` password field to `x`;
  - locks E2B's `user`, gives it the shell `/usr/sbin/nologin` and removes it from the `sudo`
    and `admin` groups. It empties `sudo`, `admin` and `wheel` in `group` and `gshadow`;
  - deletes every `NOPASSWD` (and `!authenticate`) rule in `/etc/sudoers` and
    `/etc/sudoers.d/*`;
  - removes `nullok` and `nullok_secure` from **every** file in `/etc/pam.d` (and
    `/etc/pam.conf`);
  - then runs the checks below.

  Then on **every incarnation**, `version` runs as root on the first call. It verifies that
  state without changing anything and must prove that nothing reachable from `sandbox` or
  `capybara-svc` leads to root:
  - the agent digest equals the kernel's pin;
  - no `NOPASSWD` or `!authenticate` rule exists anywhere in sudoers, for any user or group;
    sudoers includes nothing except `/etc/sudoers.d`; no rule names `sandbox` or `capybara-svc`;
  - no `NOPASSWD` or `!authenticate` line belongs to a rule continued with a backslash (`harden`
    refuses such a rule rather than editing it), and `visudo -c` passes when visudo exists;
  - no account has an empty password, `user` is locked with no login shell, and no uid 0 exists
    except root;
  - no PAM file has `nullok`. In the auth stacks of `su`, `su-l`, `sudo`, `sudo-i` and
    `common-auth` there is no `pam_permit` as `sufficient` (or `success=done`), no `pam_wheel`
    with `trust`, and no `pam_rootok` without `@include common-auth` or `pam_unix` after it.
    Stock Debian passes;
  - `sandbox` and `capybara-svc` are in **no supplementary group** at all (admin groups, `disk`,
    `shadow`, `docker`, `lxd`, gid 0 or any other), in `group` and in `gshadow`; each has its own
    primary group. The `sudo`, `admin` and `wheel` groups have no members;
  - no setuid or setgid file exists outside a pinned allowlist, and no regular file carries a
    `security.capability` xattr (`getcap`, else the xattr itself; no allowlist, since the
    template has none). The allowlist contains 14 paths including `sudo`. The
    [private template build](../../deploy/README.md#e2b-template) clears the setuid bits on
    `fusermount3` and `mount.nfs` after base provisioning. Both scans walk every mount in `/proc/self/mountinfo` that is not `nosuid`,
    except kernel pseudo file systems (proc, sysfs, devtmpfs, cgroup, cgroup2, mqueue, autofs,
    binfmt_misc, rpc_pipefs, securityfs, debugfs, tracefs, bpf, pstore, fusectl, devpts,
    configfs, efivarfs). On E2B the only mounts without `nosuid` are `/`, `/dev`, binfmt_misc
    (autofs) and rpc_pipefs. A missing mountinfo, or an escaped mount name, fails closed. The scans
    skip directories that are not root's or that anyone may write: only root makes a root-owned
    setuid or capability file there. They take about 50 ms on a VM;
  - **ptrace by construction.** Every /opt/cap dispatcher entry starts as root, the sandbox
    verbs included. It sets `PR_SET_DUMPABLE 0`, and only then forks and drops its credentials.
    A credential change keeps the process non-dumpable, so no window exists, with or without
    Yama or seccomp. `version` runs a self-probe: a dropped sandbox child tries `PTRACE_ATTACH`,
    `process_vm_readv` and reads of `/proc/<pid>/mem` and `environ` against a dropped
    non-dumpable process. If any of them succeeds, it refuses with `ptrace_possible`;
  - **Yama.** When `/proc/sys/kernel/yama/ptrace_scope` is absent, `version` records it and does
    not refuse. When it is present and writable, `harden` raises it to at least 1. When it is
    present, not writable and 0, the VM is refused. E2B's kernel (6.1.190, live 2026-12-19) has
    no Yama (`CONFIG_SECURITY_YAMA` unset; LSMs `capability,landlock`). There, a dumpable process
    can be traced by any process of the same uid, and a `PR_SET_DUMPABLE 0` process cannot:
    attach gives EPERM, `process_vm_readv` EPERM, `mem` EACCES and `environ` EACCES;
  - **the boot window.** On the first `harden` of a boot (no root-owned marker in `/run` holding
    this boot's id), a process of any login account (uid 1000 or more) means something ran as a
    user before the hardening. The host then cold-restarts the VM once and hardens the new boot.
    If it is still refused, the device is reported unusable, with "suspend and resume the
    device". Live, at the first command after create, only root, `systemd-network` and `_rpc`
    run; the template has no start command;
  - no file under another account's home is writable by `sandbox` or `capybara-svc`.

  A failed `harden` or `version` leaves the incarnation unusable. The host refuses non-root
  execution even on a later dispatch to another replica. After a cold pause the host requires
  the complete root sequence again. The idempotent `harden` also covers existing VMs.
- **Live evidence (H2 settled, 2026-12-19).** E2B's template build logs show a `[base]` stage
  (`DEFAULT USER user`) and a final `[config]` stage ("Create default user 'user'", "Add sudo to
  'user' with no password"). The `[config]` stage runs **after** the template's own build steps,
  so a lock done in a build step does not hold for `user`. A root lock does survive, because
  `[config]` doesn't touch root. On the production template `capybara-sandbox-0-1-0-rc-37`:
  - `user` is uid 1101, has an empty password and is in `sudo` (27);
  - `/etc/sudoers` has `user ALL=(ALL:ALL) NOPASSWD: ALL`;
  - root's password is empty;
  - `/etc/pam.d/common-auth` has `pam_unix.so nullok`.

  As the sandbox user, `su user` then `sudo -n id -u` printed `0`, and `su root` worked
  directly. After the runtime hardening both fail (`Authentication failure`). The hardening
  survives a pause without memory and a later connect. The probe stays in the live suite
  permanently, as a regression check, next to the envd and ptrace probes (plugins#550 and
  plugins#552 add them to the in-process plugin, which already enforces this list).
- **envd needs its token (P1a review).** envd runs as root on port 49983 inside the VM and is
  reachable from every uid. The host creates every sandbox with `secure: true`, so envd requires
  the access token, and a create answer without a token is refused (as `targetOf` does today).
  The token must never be visible to the sandbox user: not in its environment, not in files,
  not in envd's `/proc`. Live probe as the sandbox user, without the token:
  - `GET /files?path=/etc/shadow` with the root user, and with `username=root`: 401 (`missing
    signature query parameter`);
  - `process.Process/Start` as root: 401;
  - no token-like variable in the environment, and envd's `/proc/<pid>/environ` and `fd`: denied;
  - a root search for the token over the file system and every `/proc/*/environ` and `cmdline`:
    no match.

  E2B now issues a token and enforces it **even when `secure: false` is requested** (by the SDK
  and by `POST /sandboxes`), so a token-less envd could not be produced to test against. The
  host still asks for `secure: true` explicitly and refuses a token-less answer. **Residual:**
  any uid can get an MMDS v2 session token (`PUT /latest/api/token`) and read MMDS, which holds
  `accessTokenHash` (128 hex digits). That is a hash of a random token, not the token, and it
  gives no envd access. The live suite records the MMDS fields so a change is visible.
  An unauthenticated MMDS request answers 401 with Firecracker's fixed refusal text (113 bytes,
  no metadata); the live suite accepts only that or an empty body.
- **Templates are operator-built only (N8).** `template` is required. The host refuses creates
  when the alias or id is missing, public or not ready. The kernel builds no templates.

### 4.4 envd tokens (M9)

envd tokens are **never persisted**. Each one lives only in the memory of one call, or of one
host-held exec stream (§6.4). It is re-read from E2B (`GET /sandboxes/{id}`) and compared with
the previous read before each step. It never appears in logs, audit, metrics or errors.

## 5. Create, lost-create and erasure finality

### 5.1 Create (intent first)

E2B's `POST /v2/sandboxes` has no idempotency key and no conditional write. A lost reply leaves
the outcome unknown. **A create is never retried.**

1. **Caps (N3).** At most one pending intent per device and four per org. They are counted
   inside the intent transaction under a transaction-scoped advisory lock: the `XactLock`
   provider `device-e2b-create:<orgId>`, `pg_advisory_xact_lock`, released at commit. No
   `LockService` lock is held in the transaction. A create past a cap is refused before any
   effect. Orphans spend the team-wide running quota, so the caps bound one org's ability to
   exhaust it for others.
2. **Intent transaction** (`@Transactional`, org scope, with the §3.2 platform sections):
   - reserve the allocation (`reserved`, role `instance`) and snapshot the version;
   - write a `device_create_intents` row: phase `pending`, `request_digest`, a fresh
     `dispatch_lease`, and `dispatch_until = clock_timestamp() + CREATE_SEND_BUDGET_MS` (60 s);
   - add the outbox job `device-create-reconcile-<allocationId>` on `cap-kernel-maintenance`,
     delayed to `dispatch_until + CREATE_FENCE_MS` (120 s).
3. **The dispatch claim.** The one-use claim, enforced by the 0282 trigger, returns
   `dispatch_until - clock_timestamp()`. The send is aborted after that many milliseconds,
   never by the local wall clock (M7).
4. **The request** carries:
   - the **sandbox marker** `capybara-sandbox-name = m-<hex(HMAC-SHA256(markerSecret,
     "alloc\0" ‖ allocationId))[0..32]>`;
   - the **deployment marker** `capybara-deployment = d-<hex(HMAC-SHA256(markerSecret,
     "deploy\0" ‖ deploymentId))[0..32]>` (§5.5);
   - `autoPause: true`, `autoPauseMemory: false`, `secure: true` and a closed network.
5. **A definite reply** (2xx with a sandbox id that parses, and the exact template and domain):
   one transaction sets the intent to `identified` and the allocation to `bound`.
6. **A definite refusal** before effect (an E2B-format 4xx, or `DeviceRequestNotSentError`):
   the intent goes to `no_effect`, and the allocation to `retired`.
7. **Anything else** leaves the intent `pending`. The caller gets
   `SandboxOperationOutcomeUnknownError`, and the device shows "creating".

`request_digest` (N6) is sha256 over the canonical JSON of the fields an inspection echoes:
`templateID`, `domain` and both markers. The other request fields (`timeout`, `secure`,
`autoPause`, network) are not echoed by `GET /sandboxes/{id}`. They are not part of the digest,
and an adopted sandbox gets its network re-applied before any work.

### 5.2 Lost-create reconcile (M7, M8)

`device-create-reconcile-<allocationId>` runs as the worker.

1. **Gate in PG.** The job checks `clock_timestamp() >= dispatch_until + CREATE_FENCE_MS` in SQL.
   If that fails, it re-adds itself delayed by the remainder. BullMQ delay is never trusted
   under clock skew.
2. **Claim.** It takes the intent's `claim_generation` and `claim_until` (60 s), requiring phase
   `pending`. No lock is held during E2B calls.
3. **Lookup** by the sandbox marker (`state=running,paused`, 100 items per page, at most 10
   pages).
4. **Settle** in one transaction that holds `FOR UPDATE` on the intent and re-checks phase
   `pending` and the same `claim_generation`:
   - **Exactly one match** whose inspection gives the same `request_digest`: `identified`, then
     `bound`, with its id.
   - **More than one match:** bind none. Every match except the allocation's
     `engine_resource_id`, if a definite reply set one meanwhile, is written to
     `device_cleanup_resources` for deletion. The intent goes to **`abandoned_unresolved`** with
     an orphan record (reason `create_multiple`), not to `no_effect`: an effect did happen. The
     allocation goes to `retired`, and the device fails creation.
   - **No match:** `no_effect`, and the allocation goes to `retired`. A sandbox E2B commits
     later is caught by the inventory (§5.3), because its marker maps to a retired allocation.
     The lookup-row watch of revision 1 is dropped.
5. **Exhaustion.** Lookups that fail (auth, 5xx) retry with `CloudRecovery`'s backoff. After
   20 failures or 168 h, the intent goes to `abandoned_unresolved` and an orphan record is
   written (reason `create_unresolved`).
   - A new migration allows `abandoned_unresolved` for **platform-origin** intents in exactly
     three cases. The org-origin erasure path is unchanged.
     - From `pending`, with the reconcile's live `claim_generation`, at the failure cap or the
       time cap.
     - From `pending`, with the live claim, on the multi-match settle.
     - From `pending` or `identified`, when the intent's pinned version has `retired_at` set
       (the 401 retire, §3.4).
   - Reason: a platform-origin intent needs a terminal "could not tell" state. Without one it
     stays pending forever and keeps its version pinned.

**Frozen creates.** The ten-minute inventory backstop schedules create reconciliation for
retired platform allocations in `abandoned_unresolved` or `transferred`. After the dispatch fence,
the worker must complete the running and paused team listing filtered by the deterministic
allocation name under the original route and credential. It checks both markers. A single
match requires exact inspection against the request digest and any stored ID, followed by
confirmed confined deletion before recording `deleted`. Zero matches without a recorded ID
allow `no_effect`. For a transferred ID, zero matches also require an E2B-format 404 from
`GET /sandboxes/<id>` before recording `deleted` with that ID. Such a 404 proves absence only
under the per-allocation credential pin, which assumes the same E2B team. Partial or ambiguous
evidence and unavailable pins leave reset blocked.

**The vendor assumption (D4, H2).** The fence assumes E2B never commits a create more than
180 s after receiving it. This is **assumed**, and the live suite measures it:

| Measure (N = 20 creates, `CAPYBARA_TEST_E2B_*`) | p50 | p95 | max |
| --- | --- | --- | --- |
| send → definite reply | not run | not run | not run |
| send → first listing visibility by marker | not run | not run | not run |

If a measured max exceeds 60 s, the fence is reconsidered before 5.3a.

### 5.3 Inventory sweep (the backstop, M2)

`@LockedCron("*/10 * * * *", { name: "device-e2b-inventory" })` runs every 10 minutes for each
route with a retained version.

- **Listing.** It lists `metadata=capybara-deployment=<this deployment's marker>`, running and
  paused. Pages hold 100 items, with at most 50 page tokens (5,000 sandboxes) per run (N4).
  - A truncated run records `capybara.device.e2b_inventory_truncated` and alerts.
  - It processes what it saw. Deletion needs positive evidence, so truncation only delays
    cleanup.
- **The PG work digest.** It recomputes the sandbox marker of every allocation of that route
  from PG ids and the marker secret. Markers are never stored in PG. Each allocation is then
  classified:
  - **Alive:** `bound` or `retiring` allocations, and `reserved` allocations with a `pending`
    intent. The sweep never deletes these (M7).
  - **Dead (positive evidence):** `retired` allocations, and intents at `no_effect` or
    `abandoned_unresolved`.
- **Delete only on positive evidence.** A listed sandbox whose marker matches a **dead**
  allocation is a late-create orphan.
  - It is deleted through `CloudErasureHost` (§5.4) after a second observation at least 10 min
    later.
  - **The credential (E2).** The deletion uses the dead allocation's pinned version, which
    normally still opens because its intent row keeps it (§3.3). If that version is released or
    retired, **one confined exception** applies: the route's head version may send a single
    `DELETE /sandboxes/{id}` for this listed sandbox. It makes no other request and no envd use.
    It is allowed only when the marker recomputed from PG maps to a dead allocation of that same
    route. It writes its own audit `device.cloud_orphan_deleted_with_head` (ids only). No other
    path ever uses a version that is not the pin.
  - At most **20 deletions per org per run**. The rest wait for the next run.
  - Each deletion writes the audit `device.cloud_orphan_found`: org, allocation, sandbox id,
    and age since `dispatch_until`. Never a token or a key.
  - Each deletion increments `capybara.device.e2b_orphans{reason="late_create"}`.
- **Unknown markers are reported only.** A listed sandbox whose marker matches no allocation in
  PG is never deleted. It increments `capybara.device.e2b_orphans{reason="unknown"}`, with no
  per-sandbox row (there is no org to scope it to).
- **Alert (N5).** Any non-zero `e2b_orphans` alerts. A late create means the 180 s assumption
  broke. An unknown marker means another kernel uses our deployment marker.
- **Cost bound (N5).** A late orphan runs at most `min(effective create timeout, 20 min)`. It pauses
  itself when the timeout expires (`autoPause`), and stays as paused storage until the second
  sweep deletes it, at most 20 min after it first appears in a listing.

### 5.4 Erasure finality: `CloudErasureHost` for E2B (M8)

The stub's methods get an E2B adapter, `E2bCloudErasure`, chosen by `provider`.

| Method | E2B evidence |
| --- | --- |
| `lookup` | Marker list, as in §5.2. `identified` requires an exact inspection. `no_effect` requires all of: the intent is not `pending`; `clock_timestamp() > dispatch_until + CREATE_FENCE_MS`; the list is empty. Then `lateSendExcluded = true`. |
| `inspect` | `GET /sandboxes/{id}`. `fresh` means requested after the attempt started. `authenticated` means the key was accepted. A **memory-less `paused`** is reported as `state: "stopped"`, with `dependenciesCleared` true once no stop evidence for the allocation is unsettled. E2B has no other dependent resources. `absent` requires an E2B-format 404 (`documentedMissing`), a marker listing with no match (`noOwnershipMatches`, inventory `e2b_running_and_paused`) and `noOutstandingCreate`, proven in PG: the intent is not `pending` and its fence has passed. |
| `stop` | Close the network, pause without memory, then inspect: the result must be `stopped`. `futureStartsExcluded` holds because the allocation is `retiring`, so the ledger refuses every connect. |
| `remove` | `DELETE /sandboxes/{id}`, after the `Stopped` handle is consumed. Then inspect, which must show `absent`. |

Only `absent` after `remove` settles the debt. Confirmed destruction acknowledges every owed tag
with an empty `killed`.

### 5.5 One live database per E2B team (D4, M2)

The marker secret makes clones safe by construction where that is cheap:

- **The secret.** `devices.e2b.markerSecret` is a new kernel config field: secret, not hot,
  platform-only, 32 random bytes in base64. It lives in kernel config (file, env or Nacos),
  **never in PG**.
  - PG stores only a check value, `HMAC(markerSecret, "check")`, in a one-row platform table
    created by the §5.2 migration.
  - The E2B transport refuses every call (fail closed) when the secret is missing, or when the
    check value differs.
  - **The first write of the check value** happens only when the table is empty **and** no
    `device-e2b` route, allocation or intent exists, inside the first create's transaction. It
    is audited as `device.e2b_marker_initialized`.
  - **A missing check row** while routes or allocations exist refuses everything. It never
    re-initializes, so deleting the row cannot make the transport accept any secret.
  - **A lost secret blocks erasure too.** `absent` needs the marker listing (§5.4), so user
    data stays in E2B until the operator restores the secret. The deploy docs say to back the
    secret up with the kernel config.
- **What a clone can and cannot do.** A restored or cloned database running with a **different**
  secret computes different markers. It refuses E2B entirely, because its check value fails. Even
  if the check were reset, its markers match none of production's sandboxes, so it cannot adopt,
  match or delete them.
- **The documented constraint.** A clone that also copies the kernel config, including the
  secret, falls under the constraint "one live database per E2B team". It is stated in
  `docs/deploy/README.md`, in the restore section of `docs/deploy/upgrade.md` and in the device
  providers skill. A staging copy must get its own secret, or its own E2B team.
- **Changing the secret** detaches every E2B device of the deployment. It is documented as
  "never rotate". Its rotation is a later step, like key adoption.

## 6. Multi-replica behaviour

### 6.1 State

All state lives in PG and Redis: the ledger, intents, network ordering, versions, the check
value and stop evidence in PG, and only the existing leases in Redis. No process memory
survives a call or a host-held stream. The template memo is cut. A crash at any point leaves a
PG row that a deterministic job or a locked cron finishes.

### 6.2 Effects and jobs

| Effect | Mechanism | Id |
| --- | --- | --- |
| Lost-create reconcile | Outbox row in the intent transaction, BullMQ delayed, PG time gate | `device-create-reconcile-<allocationId>` |
| Owed stops | Existing operation revoke and stop owners, with the cloud resolver (§6.5) | Existing (`…-cutoff-<obligation>`) |
| Cloud recovery and erasure | Existing `@LockedCron device-cloud-recovery` and the `device-erasure-due-…` outbox | Existing |
| Inventory | `@LockedCron device-e2b-inventory` | — |

No lock is taken inside a transaction. External calls write their intent first.

### 6.3 Bind report as worker

`report` refreshes what the device page shows: running or paused, plus the residual note. It
runs as the worker under a short **shared** lease (one call, ≤ 10 s), so it never blocks or
waits behind work leases. The existing report store writes
`devices.report` and `devices.report_at` in a transaction that rechecks the allocation id,
sandbox id and generation while the allocation is still `bound`. A stale response leaves the
stored report unchanged. It never changes the
allocation, the network or the pin.

### 6.4 Stream-level binding (exec output)

In the first release, the only host-held envd stream is exec output, including the background
tail. Each stream is bound to the allocation id and generation, the sandbox id, the call's lease
and the in-memory token of §4.4.

- **Every frame** is delivered only after a synchronous check of that binding.
- **Every 5 s**, and on any lease loss or authority signal, a PG re-check confirms that the
  allocation is still `bound` at that generation.
- **Every 30 s**, an E2B re-inspect (`GET /sandboxes/{id}`) confirms the same token and the
  `running` state.
- **Any mismatch** closes the stream with `SandboxOperationOutcomeUnknownError` and kills the
  command through `proc.verify` and a kill by tag.

A stream never migrates to another replica.

### 6.5 Stop evidence and the production resolver

- At the authoritative stop transition, `recordStop` gets a cloud origin. It writes
  `device_provider_stop_evidence.allocation_id` with the debt and the outbox job in one
  transaction.
- `DeviceStopHost` gets the production cloud resolver. It builds the route from
  `device_cleanup_routes` and the allocation, and the credential from the pinned version,
  without the plugin. It uses the single `DeviceCleanupAllowance` instance.
- A tree stop sends only the ledger tags admitted for that tree and allocation through the
  executor. The agent version and every kill receipt must verify. A missing tag set or a
  partial receipt leaves the stop owed. Only device-wide stops and network narrowing may use
  `kill.all`.
- Until service dispatch ships, a host-service stop can settle as empty only when the ledger
  proves that the original placement on that allocation never launched a service. Without
  proof, scoped stops remain owed and retry until verified or until the exact allocation is
  confirmed destroyed.

### 6.6 Terminal recovery

Platform cleanup retains the allocation UUID and dispatch deadline so it can derive markers
and check the create fence after org erasure. A pending lookup also carries the request
digest. A running sandbox must close its network and pause without memory before removal.
A paused sandbox already counts as stopped. Recovery confirms absence with a documented
API 404 and a complete empty listing across running and paused sandboxes after the create
fence. Exhausted retries leave an expiring orphan record.

## 7. Limits

| Limit | Value | Source |
| --- | --- | --- |
| Create send budget | 60 s, abort from PG time | new `CREATE_SEND_BUDGET_MS` |
| Create fence | 120 s after the budget (assumed, measured §5.2) | new `CREATE_FENCE_MS` |
| Pending creates | 1 per device, 4 per org | new (N3) |
| Unary control-plane call | 30 s | permission model |
| Stop attempt | 10 s | `e2bCleanup` |
| Owed stop start | 5 s after the durable obligation | #2067 |
| Reconcile lookup | 100 per page, 10 pages | new |
| Inventory | every 10 min; 100 per page, 50 pages (5,000) per route; 20 deletions per org per run; 2 observations ≥ 10 min apart | new (N4, ruling b) |
| Recovery and reconcile exhaustion | ≤ 20 failures, 168 h, backoff `min(21600, 60·2^n)` s | `CloudRecovery` |
| Team running quota | vendor 429. **Assumed** (H2) to mean no effect, and treated as unknown, like any non-definite reply, until the live suite confirms it | E2B |
| Sandbox timeout | 60–86,400 s | plugin config |
| Exec capture | `timeoutMs` + margin + 30 s, 60 s – 24 h | 5.1b |
| Agent frame | 8 MiB + 64 KiB stdin frame; 64 KiB chunks; tail 64 KiB; `maxOutputBytes` | #2298, 5.1b |
| Lane | 32 ordinary, 40 narrowing | 5.1b |

## 8. Fail-closed rules

1. Without `deviceProviderFixture`, an isolated `device-e2b` registers nothing until its #2312
   marking (5.3a marks only dial-in).
2. The transport refuses before any send in each of these cases:
   - the production `CloudCredentials`, the route or the marker secret is missing, or the check
     value differs;
   - the pin is missing or does not match, or the version does not open;
   - the allocation is not `bound` (`reserved` for a create);
   - the endpoint changed;
   - the template is missing, public or not ready;
   - the agent's digest, ownership, modes or root-escalation check fails.
3. After a send that may have reached E2B, only a definite reply settles. Everything else is
   `SandboxOperationOutcomeUnknownError`, and the job owns the outcome.
4. A narrowing network change that cannot be confirmed leaves the instance unavailable, never
   wider.
5. No E2B response field selects a sandbox, a version or a route. Only the ledger and the
   recomputed markers do.
6. The key, envd tokens, command text and output never reach logs, audit, metrics, errors or
   `recordFailure`. Failures record only the stage. The guarded sender's errors never echo the
   wire. §10 proves each outlet (M10).
7. The sweep never deletes a sandbox without positive PG evidence that its allocation is dead.

## 9. Plugins side and the upgrade

- **The thin plugin (P1, published with the #2312 marking).** `device-e2b` becomes declarations, the config
  schema (`apiUrl` https only, no defaults, `template` required), report text, guide and icon.
  Its provider is `{ transport: "e2b", declarations }`.
  - Its migrations drop `instances`, `commands` and `stop_receipts`, with the
    destructive-statement exemption comment.
  - The README becomes a short "how the kernel runs E2B" page.
  - Changesets go on `@capybara-hq/plugin-device-e2b`, and in core on `@capybara-hq/kernel`,
    `@capybara-hq/capybara` and `@capybara-hq/testing` (for the fake).
- **Legacy sandboxes (D5, M12).** Sandboxes made by the in-process plugin carry
  `capybara-sandbox-name=cap-device-<id>` and no deployment marker, so the inventory never
  touches them.
  - The upgrade note in `docs/deploy/upgrade.md` tells the operator to run
    `capybara devices e2b cleanup-legacy`. The command lists the team's running and paused
    sandboxes whose name marker matches `cap-device-*` and which carry no `capybara-deployment`.
  - It prints them as a dry run, and deletes them only with `--confirm`, auditing each deletion
    (`device.cloud_legacy_deleted`).
  - The note warns that another deployment in the same team would also have `cap-device-*`
    sandboxes, so the operator checks the listing.
  - The devices read as unavailable and are recreated, as after the rename. No kernel
    compatibility machinery.

## 10. Test plan, PR split and estimate

Every step is red first. Container suites run one at a time with `CAPYBARA_TEST_WORKERS=2`.
Every new unit or container test joins its list in the same PR.

**The fake.** `startFakeE2B` (`packages/testing/src/fake-e2b.ts`) gains:

- `GET` and `PUT /sandboxes/{id}/network`;
- metadata listing with pagination;
- running and paused states, `memory: false` connects, and E2B-format versus bare 404;
- envd `process.Start` running the **real image-contract-v2 agent** from #2298 in a temp root;
- these fault switches:
  - drop the reply after commit;
  - commit a create after the fence;
  - lag listing behind a create;
  - a 409 on resume;
  - a 401 for a revoked key;
  - a second team;
  - **a second kernel on the same team**, as a database clone with and without the same marker
    secret;
  - a template in E2B's stock state (`user` with an empty password, `sudo` and `NOPASSWD`, root
    with an empty password, PAM `nullok`): `harden` locks it right after `settle`, and
    `version` passes after that;
  - a VM where any of these comes back after `harden`, or that `harden` cannot fix, refused for
    non-root exec:
    - `sudo` for the sandbox user;
    - a `NOPASSWD` rule or a sudoers include outside `/etc/sudoers.d`;
    - any account with an empty password, or a second uid 0;
    - PAM `nullok`;
    - a setuid binary outside the allowlist;
    - a group-writable or symlinked `/opt/cap`;
  - a late orphan whose pinned version was released, deleted with the head (E2).

**Canaries (M10).** A canary key and a canary envd token are asserted absent from:

- the pino log capture;
- `audit` rows;
- error messages and `recordFailure` stages;
- `operational-metrics` attributes;
- the guarded sender's error path;
- every child frame.

This runs in PRs 1, 3 and 8.

| PR | Scope | Key evidence |
| --- | --- | --- |
| 1 | Credentials: the `seq`, fingerprint, `retired_at` and insert-check migration, lazy snapshot with head-only dedupe, `CloudCredentials`, `release` checking allocations, the version list operation and the `human-only` retire with the 401 path, orphan records on abandoned recovery | A → B → A gives three rows; release keeps a pinned version and never trips an FK; the insert check refuses a missing or retired version; retire only marks a version; retire refused while anything un-retired pins the version; a 401 retire with a pending and an identified intent and a retiring and a retired allocation strands nothing without an orphan record; canaries |
| 2 | Marker secret and check value; the inventory sweep with positive-evidence deletion, caps, audit, metrics and alert | A clone with a different secret refuses and matches nothing; a clone with the same secret is reported (the documented case); unknown markers are reported only; reserved and pending allocations are never deleted; truncation metric |
| 3 | Brokered registration `{ transport: "e2b" }`, static admission naming `apiKey`, `reviewedE2bConfig` (https, no defaults), host route and profile from effective config, in-process refusal under the seam | Admission parity: the key is brokered only for this exact shape; an `http:` URL or a schema default refuses; canaries |
| 4 | Create finality: intent producer and caps, dispatch claim with PG-time abort, reconcile with claim, PG gate and the safe multi-match path, platform `abandoned_unresolved` migration | Lost reply then adopt; late commit then orphan, deleted by the sweep; two matches bind none; reconcile racing a definite reply on two replicas; early BullMQ fire under skew re-delays |
| 5 | Lifecycle and work methods through the v2 agent; network ordering host-side; template and integrity checks | Most recent rules win across two replicas; narrowing runs `kill.all` both sides; closed before pause; root-only `settle` → `harden` → `version` with the network closed on create and every resume, an unhardened or failing incarnation refused for non-root exec, a tampered agent refused; live su/sudo and envd-without-token probes; `runDeviceProviderConformance` on isolated E2B |
| 7 | Stops and erasure: cloud `recordStop`, production `DeviceStopHost` resolver, tree and host-service owners, `E2bCloudErasure` (paused as stopped), bind report | Owed kill within 5 s with the plugin uninstalled; erasure from pending, identified and bound, through to absent; revoked key → abandonment with orphan records |
| 8 | Container evidence: two replicas, a real isolated child, the full flow, revocation mid-call | `isolated-device-e2b.dual.test.ts` in the `container` project; canaries |
| 6 | **Later, before P1:** services and host-held service streams through the v2 agent | Stream closes on generation change; relay killed; viewer caps |
| P1 | plugins: thin `device-e2b`, drop the tables, README; core: upgrade note and `cleanup-legacy` command; both published with the #2312 marking | Plugins CI on the isolation harness; live suite |

**Live tests** run only with `CAPYBARA_TEST_E2B_API_KEY`, plus optionally
`CAPYBARA_TEST_E2B_TEMPLATE`, `_API_URL`, `_DOMAIN` and `_HELD_URL` / `_HELD_PORT`. These names
are added to the device providers skill. The tests cover:

- the plugin's existing live list, through the kernel transport;
- the §5.2 latency measurement;
- list consistency after create;
- `memory: false` connects;
- the template check against a real template.

Without the key they are recorded as **not run**, never as passed. Every claim that depends on
them stays labelled "assumed".

**Estimate.** The reviewer's 15–20 d already counts the moved driver, the agent, network
ordering, services, erasure, the fake and the container suite, with two review rounds on the
security-relevant PRs. Revision 2 changes that:

- **Removed:** rotation adoption (about 1.5 d) and the template build job and memo (about 1 d).
- **Moved to Docker's #2298:** the in-VM agent (about 2 d), which E2B now only reviews and
  consumes.
- **Added:** the marker secret, positive-evidence sweep and caps (about 1 d), the platform
  exhaustion state (about 0.5 d), and the canaries across outlets (about 0.5 d).
- **First release (PRs 1–5, 7, 8):** **12–15 d**.
- **PR 6** (services and streams), owed before P1 at 5.3a: **+3–4 d**.
- **P1** and the cleanup command: **+1–2 d**.

PRs 1, 2, 3, 4, 7 and 8 are security-relevant and get the coordinator's review.

**Status (2026-12-19).** PRs 1–3 merged (#2326, #2330, #2343). PR 4 delivers
create finality; its decisions taken during implementation are in the plan
`docs/superpowers/plans/2026-12-19-e2b-pr4-create-finality.md` ("As delivered").

## 11. Open points and holds

- **H1.** The E2B marking (#2312; 5.3a marks only dial-in) stays with the coordinator. This spec supplies evidence and enables
  nothing.
- **H2.** Four vendor assumptions stay **assumed** until the live suite runs:
  - the 180 s create-commit bound;
  - list consistency after create;
  - `memory: false` connects;
  - a 429 having no effect.

  The fifth, E2B not re-adding a sudo `user` after the template's build steps, was checked
  live and is **false**. It is answered by the `harden` verb (§4.3).
- **The constraint.** One live database per E2B team (§5.5). Clones with their own marker secret
  are safe by construction. Clones that also copy the config are under the constraint.
- **Later steps.** Rotation adoption, marker-secret rotation and service streams (PR 6, before
  P1).

## AGENTS.md rules touched

- **Extensions:** the revision runs isolated under its own grant with no in-process fallback.
  In-process `device-e2b` is refused by name at its #2312 marking. It is not a security boundary: forks stay
  under the full-access review. Both tiers fail closed. Org calls carry effective config: the
  host reads the platform config, and E2B has no org fields.
- **Config:** `devices.e2b.markerSecret` is a new kernel field: secret, not hot, platform-only,
  never in PG (adding-config). The plugin's `apiKey` is secret and not hot, the whole section is
  `platformOnly`, `apiUrl` is https only, and there are no defaults.
- **Plugins and the catalog:** URLs go through the guarded sender. For self-hosted E2B, the
  `e2b` private-endpoint alias must list `device-e2b`.
- **Multi-replica:** no process-memory state beyond one call or stream. The create intent is
  committed before the external call. Owed work is an outbox row in the same transaction, with
  deterministic job ids that contain no `:`. Due times are gated in PG. Periodic work uses
  `@LockedCron`. Locks are `LockService`, never inside a transaction. Every kernel read is
  org-scoped or inside `asPlatform(reason)` with the `// org-filter: deployment-wide` marker.
- **Migrations:** new SQL migrations:
  - the credential `seq`, fingerprint and `retired_at`, plus the insert-time pin check (no FK);
  - the platform-origin `abandoned_unresolved` guard (three cases);
  - the marker check-value table;
  - `device_e2b_network`, with RLS enabled and forced in the same file.

  The plugins drop of three tables carries the destructive exemption comment.
- **Sandboxes:** each device stays bound to its provider for life. Per-call `OperationRules`
  set the network. Private hosts require grants, and E2B declares none, so they are refused.
  Every outside write is reviewed. Fail closed, kill on abort.
- **Device access:** owed stops are transactional, including the cloud stop evidence.
- **Platform tool:** listing versions is an operation that returns a handoff card. Retire is a
  `human-only` exclusion.
- **Live API tests:** `CAPYBARA_TEST_E2B_*` are named in the device providers skill. A transient
  network error is rerun once.
- **Tests:** container tier for dual-replica evidence, no fixed sleeps.
- **Before 0.1.0:** no compatibility layer. The plugin's tables and in-process driver are
  removed, not bridged, and legacy sandboxes get a cleanup command, not machinery.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
