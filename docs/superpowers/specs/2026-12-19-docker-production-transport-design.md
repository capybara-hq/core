# Docker production transport for an isolated device-docker

For [#1519](https://github.com/capybara-hq/core/issues/1519), 2026-12-19. Draft for coordinator
review. Nothing here is implemented until the coordinator approves it and the sign-off items in
§3 are settled. Written against core `main` at `af9b5bc76` and plugins `main` at `fc18dc52`.

Related specs: the [Engine pairing design](2026-12-12-device-engine-pairing-design.md) and
[protocol](2026-12-12-device-engine-pairing-protocol.md); the
[isolated device gateway](2026-12-15-isolated-device-gateway-design.md); the
[device-access wiring](2026-12-19-isolated-device-access-wiring-design.md); the
[brokered egress note](../plans/2026-12-11-brokered-egress-upgrades.md) §2.6 and §6; the
[in-place network update](2026-11-23-docker-in-place-network-update-design.md).

## 1. What is true today

These facts were verified in the code before the design was written.

- **The plugin runs in process.** device-docker rc.42 declares `permissions.fullAccess.rawEgress`
  and dials the Engine itself through `node:http` (`src/docker-api.ts`), to the deployment config
  `endpoint` (`tcp://sandbox-proxy:2375` in Compose). Admission refuses raw egress outside the
  server full-access realm (`isolated/admission.ts:532`).
- **`device-provider@2` is not isolatable.** It is absent from `ISOLATED_SINCE`
  (`plugin-sdk/src/permission-catalog.ts:653-682`). Only the test seam's
  `deviceProviderFixture` admits it (`isolation-test-seam.ts:110`), and the seam is hard-wired
  to device-local (`dial-in/relay.ts:737-747`). No seam names device-docker.
- **The isolated model is already chosen: the host builds every Engine request.** In the 5.1b
  broker the child relays a prepared step, so it gets the method name and never the bytes
  (`isolated/revision.ts:1891-1896`). The child never gets an Engine client
  (`device-provider-broker.ts`, `prepare`). For `device-docker` the broker calls the kernel's
  `dockerTransport` (`sandbox/provider-transports/docker.ts`). That transport validates the org
  scope against the bound device, builds the requests, and calls `route.attest()` before and
  after every send. The production `effective` resolver returns `device-local` only
  (`revision.ts:1901-1913`). **No production `DockerRoute` exists.** Only unit tests supply one.
- **The earlier finding holds.** `DockerRoute.attest` must prove all of these:
  - `engineId` and `deploymentId`;
  - private pid, uts and cgroup namespaces, and user namespace remapping;
  - the pinned image;
  - `proxyRestricted`, `supervisor` and `quota`.

  Nothing in production can supply that proof. The pairing design is what would supply it.
  Every checkbox of its [plan](../plans/2026-12-12-device-engine-pairing.md) is open. The
  protocol says "Neither existing Compose installation path can enable this protocol today".
  No pairing code, flag or supervisor exists in `packages/kernel/src` or `docker/`.
- **The plugin-facing Engine client is closed everywhere.** In the child, `deviceEngine()` throws
  (`child-streams.ts:167-180`). The host denies isolated callers (`ctx/net.ts:1797-1805`).
  In-process use needs a test-only `FakeEngineBinding` (`net/device-engine.ts:214`).
- **The kernel transport's profile is fixture-grade.** It runs `/opt/cap/init` and
  `/opt/cap/supervisor` as user `1000:1000` with `Runtime: "runc"`. Its only network is
  `Internal: true`, with no egress proxy. It speaks `/v1.45`. The published sandbox image has
  none of these:
  - it runs `sleep infinity`;
  - the in-container operation agent is sent inline from `runtime-source.ts`;
  - services run as `capybara-svc` (uid 1100);
  - the plugin and the ACL use `v1.44`;
  - the plugin defaults to `runsc`.

  The transport also covers only `createFileSystem`, `create`, `resume`, `suspend`, `exec`,
  `readFile`, `stat`, `serviceStatus` and a deny-all `syncServiceNetwork`, plus the stop and
  retire transports. A usable device needs `destroy*`, `writeFile`, `list`, `scan`, the
  background methods, `kill`, the services and `openStream`.
- **The engines are already separate.** Compose mounts the host socket only into
  `sandbox-proxy` (HAProxy, `sandbox` internal network, no published port). The isolation
  overlay runs a second rootful daemon with `userns-remap` at
  `/run/capybara-isolation-engine/engine.sock`. Only `extension-engine-guard` reaches that daemon,
  behind its own ACL. The separation rests on Compose wiring and is measured nowhere.

## 2. Decisions

### 2.1 The kernel builds the requests, and the child never reaches the Engine

An isolated device-docker revision keeps `declarations`, `report` and `lowerCeiling` in the child.
The host serves every work method through `dockerTransport`, over a production `DockerRoute`. The
child has no network (`NetworkMode: "none"`), no socket and no Engine client. It cannot name a
resource the bound device does not own, because the host derives every name, label and body from
the device's PG row under the caller's org scope (`validate`, `labels`, `container`).

The alternative was the 3.1c named broker, `ctx.net.deviceEngine` with `ENGINE_OPERATIONS`. It is
rejected for the isolated tier. Its policy confines a request to `cap-` names only, so a hostile
revision could exec into another org's `cap-device-*` container. Org confinement needs
kernel-built requests. **The unused plugin-facing broker is removed** (§7, C6): it was never
reachable outside tests, and keeping it would leave two Engine paths to review.

### 2.2 The route: guard behind the existing ACL, measured socket, live peer comparison

```
kernel role (api / worker / gateway)
  │  HTTP/1.1, internal `sandbox` network, no published port
  ▼
sandbox-proxy (HAProxy, existing ACL, http-reuse never, no retries or redispatch)
  │  private Unix socket on a guard-only volume
  ▼
device-engine-guard (new; sole holder of /var/run/docker.sock)
  │  one fresh Engine connection per kernel connection, measured before use
  ▼
device Engine D                     isolation guard ◄── private guard-to-guard Unix socket
                                         │
                                         ▼
                                    isolation Engine I
```

1. **The socket moves.** `/var/run/docker.sock` moves from `sandbox-proxy` to a new
   `device-engine-guard`. That guard is a small Node service built from the same package as
   `engine-proxy-main.ts`, non-root, in the socket's group, on no network at all. HAProxy's backend
   becomes the guard's Unix socket on a volume that only these two services mount. HAProxy can
   then reach no Engine. The ACL, its body filters and the cross-repo byte-for-byte copy
   (`bootstrap-haproxy`) stay. One exact new path is allowed: `GET /_capybara/attest`. The ACL
   gains `http-reuse never` and `retries 0`, so one backend connection serves exactly one kernel
   connection. Nothing is published on a host address.
2. **One kernel connection carries one dispatch.** The production `DockerRoute` is created per
   `dockerTransport` call. It opens one keep-alive connection to `sandbox-proxy`, and all
   `attest` and `send` calls of that dispatch use it. A dropped connection ends the dispatch and
   is never redialled, because the dispatch's outcome is then unknown (§4).
3. **Measurement happens on the business socket.** For each accepted connection the guard opens
   one Unix connection to D and keeps it for that connection's life. It reads `GET /info` on that
   same Engine connection and parses the response strictly:
   - bounded size, a 200 status and unambiguous framing;
   - exactly one canonical `ID`;
   - no duplicate or case-conflicting keys.

   A Unix socket connection terminates at the daemon that accepted it, so this binds the
   measurement to the bytes that follow. The guard never forwards `/info`. It never reconnects
   between measurement and operation.
4. **Each attest compares with the peer live.** `GET /_capybara/attest` is answered by the guard
   and is never forwarded. Each answer does all of the following:
   - It re-reads `/info` on the held D connection.
   - It asks the isolation guard over the private guard-to-guard socket for a fresh measurement
     of I, with a nonce. The isolation guard opens its own connection, reads its Engine's `ID`
     and answers `HMAC(K, "engine-id" ‖ ID)` with the nonce.
   - It compares that with `HMAC(K, "engine-id" ‖ ID_D)`.

   K is a 256-bit comparison key. It is generated once, on a volume mounted only by the two
   guards. An equal tag, a missing peer, a timeout or any parse doubt answers `refused`. No result
   is cached. The kernel receives the D tag as `engineId`, never a raw ID.
5. **Attestation facts.** The attest answer carries what `DockerRoute.attest` checks today. The
   guard measures every fact from D's `/info` on the held connection:
   - `userns: "remapped"`: `SecurityOptions` names `userns`;
   - private pid, uts and cgroup namespaces: Engine defaults `CgroupnsMode=private` plus the
     container profile;
   - `quota`: the local volume driver supports `size`;
   - `supervisor`: the pinned image exists with the supervisor entrypoint, checked by image
     inspect on the same connection;
   - `proxyRestricted`: a constant of the guard build, true because the guard only listens
     behind the ACL;
   - `deploymentId`: from the guard's environment, compared with the pairing record (§2.3).
6. **Isolation and device on one daemon.** If both guards are pointed at one daemon, the tags are
   equal and every attest refuses. Zero business requests are forwarded.

### 2.3 Pairing record and enrollment, in the smallest form that fails closed

The full pairing protocol needs two things that do not exist:
- an independent provisioning authority, with an anti-rollback register outside the
  application's backup domain;
- a host supervisor outside Compose.

This design does **not** build them (sign-off S1). It keeps the protocol's runtime invariant,
D ∩ I = ∅ measured online on the business socket, and drops its rollback and restore guarantees.
The [permission plan](../plans/2026-12-04-extension-permission-model.md) rules out drain,
rollback, mixed-version handling and historical recovery before 0.1.0. That ruling removes the
protocol's Draining state, its rollout barriers and its lost-anchor recovery. The ruling does not
remove the anti-rollback anchor. Dropping the anchor is sign-off S1 itself.

- **Record.** A platform table `device_engine_pairings` holds one row. It is platform-only and has
  no `org_id`, so no RLS applies, and extension logins get no grant. Its columns are
  `deployment_id` (uuid), `engine_tag` (the D tag), `generation` (bigint), `enrolled_by` and
  `enrolled_at`. A missing row means closed.
- **Enrollment** is an explicit super admin action. The operator runs
  `capybara device-engine enroll`. The CLI asks the guard for a fresh attest and shows the role,
  the measured facts and the impact. It never shows a tag or an ID. Confirmation writes the row,
  with an audit event `device_engine.enrolled`, in one `@Transactional()` write under a
  `LockService` deployment lock. The lock is taken outside the transaction.
- **The web.** The admin web shows the state read-only. Enrollment is a platform tool exclusion:
  it is security consent made by a human.
- **A changed tag refuses.** A new daemon or a wiped data root changes the D tag, and every attest
  then mismatches the row. The use fails `device.unavailable`, and files and instance stay as the
  provider-per-device rule requires. Re-enrollment raises `generation`. Devices whose stored
  identity names the old `engineId` stay unavailable until they are reset or deleted. That loses
  data, and it is acceptable before 0.1.0.
- **The guard's deployment id.** The init service writes `deploymentId` into the guard's env file
  once, from the row's `deployment_id`. A guard whose id differs from the record refuses.

### 2.4 The production profile follows the image, not the fixture

The kernel profile is rebuilt to one **image contract v2**, published by the plugins repository
and pinned by digest. The kernel never ships plugin code: the in-container agent moves from inline
source into the image.

- `/opt/cap/init` is PID 1 and holds the container alive.
- `/opt/cap/supervisor <verb> …` is the operation agent. Its verbs are `exec`, `readFile`,
  `writeFile`, `stat`, `list`, `scan`, `background.*`, `kill`, `service.*` and `service.network`.
  It does the following:
  - keeps tags, tombstones and the watermark on the device's own volume;
  - enforces each command's time budget inside the container;
  - kills the whole process tree on abort or timeout.
- Services run as `capybara-svc` (uid 1100) and agent commands as the sandbox user, as in rc.42.
- `/workspace`, `/skills` (read-only) and `/var/lib/capybara/svc` are the mounts, as rc.42 uses.

The kernel profile takes these fields from the effective device-docker deployment config, read on
the host only. The child never sees them.
- `runtime` (`runsc` by default, `runc` opt-out);
- `network`, `deniedCidrs`, `refuseOpenNetwork`, `volumeDriver` and `egressProxyImage` (digest
  pinned).

`endpoint` leaves the plugin config. The kernel reads the route URL from a new platform-only,
non-hot field, `sandbox.dockerEngine.url` (Compose default `http://sandbox-proxy:2375`). The
plugin's in-process path keeps its own `endpoint` (§2.6). The API version is settled at `v1.44`
for both the transport and the ACL.

**Network.** The profile adds the egress proxy as rc.42 does. Each instance gets an internal
network and an egress proxy container from the pinned egress image. The proxy is attached to the
shared `cap…` network, and its allowlist and denied ranges come from the call's `OperationRules`.
Without this, the isolated provider would have no public network, and its declarations
`privateHosts` and `egressAllowlist` would be false. In-place network updates follow the 11-23
spec.

### 2.5 Methods

The kernel transport gains the missing work methods. Each one is a closed request template with
validated responses, the same pattern as the existing methods:
- `destroy`, `destroyByName`, `destroyFileSystem`, `destroyFileSystemByName`;
- `writeFile`, using stdin bytes over the hijacked exec with the existing `secureInput` path;
- `list`, `scan`, `startBackground`, `backgroundStatus`, `backgroundTail`, `kill`;
- `ensureService`, `stopService`, `serviceRequest` and `openStream`, with the stream through the
  existing `DeviceStreamHold`.

`stopHostService` stays refused, because device-docker declares `hostServices: false`. The
supervisor receives only fixed argv built by the kernel. The command text is one argv element and
is never parsed by a shell outside the sandbox user.

### 2.6 Placement on hosts without isolation

A host without the supervisor cannot run an isolated revision, and it has no I to compare with.
There the revision is placed in process under its reviewed full access (`host.no-isolation`,
`rawEgress`), and the plugin's own Engine client keeps serving it through `sandbox-proxy`, exactly
as today. That makes two implementations of one image contract. Both run
`runDeviceProviderConformance` in the plugins CI, and the capture fixtures pin their request bytes.
The alternative is to require isolation for Docker devices. That would remove Docker devices from
every macOS and Docker Desktop development setup, so it is rejected (decision H2 in §8).

## 3. Security sign-off items for the maintainer

The pairing production binding switches on only when each of these is signed off.

| # | Item | What this design proposes | What the pairing protocol required |
| --- | --- | --- | --- |
| S1 | **Trust anchor** | Single-host Compose. The installer, host OS and operator are trusted. The pairing record lives in platform PG, and K lives on a guard-only volume. Restoring a host or PG snapshot, a cloned daemon identity, or root on the host is **outside the guarantee**. | An independent provisioning authority with an anti-rollback register, plus a host supervisor outside Compose. The protocol calls both "irreducible". |
| S2 | **Measurement granularity** | Measure D on the held business connection once per kernel connection, and again on every attest. Measure I live on every attest. No cache. One kernel connection per dispatch. | A new direct socket and a fresh measurement for every child operation, with signed role endorsements. |
| S3 | **Kernel-to-guard authentication** | Network position only: the internal `sandbox` network, which only api, worker, gateway and the proxy join. Same as today's sandbox-proxy. mTLS is a follow-up if S3 is refused, estimated at +2 days. | Deployment-issued mutual TLS per role, with keys outside the kernel. |
| S4 | **Enrollment** | An explicit super admin CLI confirmation of a freshly measured attest. First enrollment is not proven fresh. | A one-use creation capability from the independent authority. No human enrollment on the fresh path. |
| S5 | **Peer probe surface** | The isolation guard gains one private probe handler. It answers only `HMAC(K, ID)` with a nonce, on a Unix socket mounted only by the two guards. It has no network listener and no kernel or plugin caller. | The same shape, with an authenticated, role-bound CBOR exchange. |
| S6 | **Residual race** | A daemon swapped behind a held Unix connection is outside the model: that needs root on the host, which S1 already accepts. | The host supervisor fences listeners continuously. |

If S1 is refused, the binding stays closed until the authority and the supervisor exist. That is
a separate, multi-week design, and nothing below ships.

## 4. Fail-closed behaviour

| Condition | Result |
| --- | --- |
| No pairing row, a tag mismatch, a deployment id mismatch, a peer that is missing, slow or equal, or an attest that cannot be parsed | `attest` refuses. `dockerTransport` throws before its first send. The tool sees `device.unavailable`. Zero business bytes reach D (§6, T3). |
| Guard or proxy unreachable before the first send | `DeviceRequestNotSentError`. The kernel records nothing as sent. |
| Connection lost after a send | The outcome is unknown and never replayed. Tags stay owed, and the stop transport settles them. |
| Revision grant revoked, epoch past 5 s, or caller aborts | `call.check()` fails inside `guard()`. The connection closes. Owed kills follow through the outbox. |
| ACL denies a request | 403 from HAProxy. The transport treats any non-validated response as a refusal. |
| A rule the provider cannot enforce, such as `refuseOpenNetwork` with open rules | Refused before dispatch with the error naming the setting, as rc.42 does. |
| Isolation supervisor down on a replica | `isolation_unavailable`. There is no in-process fallback for an isolated revision. |
| Request to `/info`, an unknown path, another API version or a raw socket | Denied by the ACL, and the guard cannot reach them either. |

Errors and logs never contain the raw Engine ID, K, a tag, a registry credential or another org's
identifiers. They carry fixed reason codes only.

## 5. Leases, stops, kill on abort, multi-replica

- **Leases** are unchanged. `SandboxService`'s Redis shared and exclusive leases and the
  generation fence apply. The transport's `bind` commits `allocationId → resourceId` in PG under
  the lease generation, so a stale holder gets `StaleFenceError` and cannot tear down a
  replacement. Provider calls stay outside transactions.
- **Kill on abort.** An abort closes the dispatch connection, and the guard then closes its D
  connection. Docker does not stop an exec when its client goes away. The in-container supervisor
  enforces the command's own timeout and kills its tree whether or not any replica lives. The
  kernel's cancellation owner sends `kill({ tags })` through `dockerStopTransport` as an outbox
  row in the cancelling transaction. The supervisor persists tombstones for unseen tags. Stops
  stay owed until `verifyStop` proves them.
- **Suspend and destroy** are exclusive-lease lifecycle steps (`pause`, `unpause`, container and
  volume removal). The idle and inactive sweeps run per loaded provider, as today.
- **Multi-replica.**
  - Every kernel role replica builds its own route per dispatch and holds no process state beyond
    that dispatch.
  - The pairing row is read from PG on each attest. The guard holds only the comparison key and
    per-connection state.
  - Every replica connects to one guard. A guard restart drops in-flight dispatches as unknown,
    and new dispatches measure afresh.
  - Streams (`openStream`) stay on the gateway replica that holds them, as the existing stream
    holds require.
  - Scaling the guard is refused. Exactly one copy runs per host, set by `scale: 1`, and
    `capybara doctor isolation` checks it.

## 6. Limits

| Limit | Value | Source |
| --- | --- | --- |
| Identity measurement plus peer probe per attest | 10 s total, shared with the dispatch's deadline | 3.1c §6.2 |
| Ordinary Engine operation | 60 s; validated body read 60 s | 3.1c §6.2 |
| Image pull | 15 min | 3.1c §6.2 |
| Request body | ≤ 32 KiB, JSON, Content-Length (ACL) | haproxy.cfg |
| JSON response | ≤ 4 MiB | plugin parity |
| `writeFile` and stdin bytes | `DEVICE_SERVICE_MAX_MESSAGE` (8 MiB) per call, in 64 KiB chunks | wiring spec |
| Guard connections | 256 in total, 64 per kernel replica incarnation; past the limit the connection is refused, never queued | new |
| Concurrent commands per device | `sandbox.maxConcurrentCommands` (6) | existing |
| Exec output | `maxOutputBytes`, UTF-8 boundary truncation inside the supervisor | contract |

The 256 and 64 values are first guesses. They are checked by the T7 load run (§7), not fitted to
any one host.

## 7. Test plan

Tests are written red first. Unit and integration tests need no Docker. The container tests join
`packages/kernel/test/container-tests.json`, run one file at a time locally with
`CAPYBARA_TEST_WORKERS=2`, and are gated by CI on Linux.

- **Unit (kernel).**
  - The guard parses `/info` strictly: duplicate keys, case conflicts, trailing bytes, truncated
    bodies and a missing ID each refuse.
  - Tags are compared under the HMAC.
  - Each attest fact is derived as specified.
  - A transport template exists for each new method. Its capture fixture fails on any byte
    change, and a hostile step, name or response mutant is refused.
- **Integration (kernel).**
  - The route over fake Engines from `packages/testing` engine-pairing fakes covers:
    - zero dials on policy refusal;
    - zero business bytes on a missing, equal or changed tag;
    - no redial after loss;
    - revocation mid-dispatch.
  - Enrollment covers: the CLI confirmation, the audit row, the lock outside the transaction, and
    re-enrollment raising `generation`.
- **Container tier (kernel, real daemons).** D is a `docker:dind` container with
  `userns-remap`. I is the CI isolation Engine. The tier uses the real HAProxy, the real guard and
  two kernel replicas.
  - T1: an isolated device-docker revision under a seam flag for device-docker creates a device.
    It then runs exec, `writeFile`, `readFile`, background start, tail and status, suspend,
    resume and destroy, with the work split across both replicas.
  - T2: abort mid-exec. The supervisor kills the tree, the owed kill settles, and the device
    accepts new work.
  - T3: D and I on one daemon. Every attest refuses, and the guard's forward counter stays at
    zero.
  - T4: restart dind with a new data root, which gives a new ID. The device fails
    `device.unavailable`, and nothing is recreated.
  - T5: the guard is down. The call fails with `DeviceRequestNotSentError`, and nothing is
    recorded as sent.
  - T6: revoke the grant mid-exec. The connection closes within 5 s, and the kill is owed.
  - T7: the replica holding a background command dies. The command runs to its own timeout, and
    the other replica settles it.
  - T8: `/info`, an unknown version and a raw path through the ACL are each denied.
- **Plugins.** Image contract v2 tests run the supervisor verbs under the real image. The
  conformance suite runs against both placements. An isolated job proves that the revision has no
  full-access grant.

**PR split.** Each security-relevant PR gets the coordinator's review.

| PR | Repo | Content | Security |
| --- | --- | --- | --- |
| C1 | core | This spec | — |
| P1 | plugins | Image contract v2: `/opt/cap/init`, `/opt/cap/supervisor`, the verbs moved from `runtime-source.ts` into the image | yes |
| C2 | core | `device-engine-guard`, the isolation guard's peer probe, the HAProxy backend move (ACL change lands in plugins first, then the `marketplace.commit` bump), compose wiring | yes |
| C3 | core | `device_engine_pairings` migration, enrollment CLI and audit, production `DockerRoute`, `sandbox.dockerEngine.url` | yes |
| C4 | core | Profile v2 and the missing methods, egress proxy in the profile (two or three PRs by method family) | yes |
| C5 | core | Production `effective` resolver for device-docker, a seam flag naming device-docker, container tier T1–T8 | yes |
| C6 | core | Remove `ctx.net.deviceEngine`, `permissions.net.deviceengine`, `net.deviceEngines` (SDK changeset) | low |
| P2 | plugins | Isolated device-docker revision: drop `rawEgress` from the isolated build, isolated CI job | yes |

Marking `device-provider@2` isolatable stays with 5.3a.

**Estimate.** About 8 to 11 working days. The brief estimated 2 to 3 days of implementation, but
that did not include these gaps:
- the image contract (P1);
- the missing transport methods and the egress proxy (C4);
- the guard (C2).

The E2B peer shares the `effective` resolver in `revision.ts` and `resolveCloudCredentials`.
Changes to their shape go through the coordinator.

## 8. The three hardest decisions

- **H1, the trust anchor (S1).** The design keeps the measured invariant D ∩ I = ∅ and drops the
  independent anti-rollback authority and the host supervisor. Without that drop there is no
  production binding this quarter. With it, the system makes no claim against restored snapshots
  or host root.
- **H2, two implementations.** The isolated placement uses the kernel's request builder. The
  in-process placement on hosts without isolation keeps the plugin's own client. One image
  contract and one conformance suite bind them. The alternative was to require isolation for
  Docker devices.
- **H3, measurement granularity (S2 and S3).** The design measures per held connection and
  compares with the peer live on every attest, behind network-position authentication. The
  pairing protocol instead required a fresh socket per operation, signed endorsements and mTLS.

## AGENTS.md rules touched

- **Sandboxes.** Each device stays bound to its provider for life. `OperationRules` are enforced
  per call, including write roots and network access through the egress proxy. Every command is
  reviewed and the review fails closed. A process tree is killed on abort. The socket proxy and
  the new guard are never published on a host address, and no sandbox joins their networks.
- **Extensions.** Each revision runs under its own grant. The isolated revision holds no full
  access, and the in-process placement keeps its reviewed `rawEgress`. A failed isolation refuses
  activation, with no in-process fallback. Org calls carry the effective config, read on the host.
- **Multi-replica discipline.** No process state outlives a dispatch. The pairing row lives in PG.
  Enrollment is `@Transactional()`, with its lock outside the transaction. Owed kills are outbox
  rows. Leases and fences are unchanged.
- **Migrations.** One new platform table, with no `org_id` and no extension login grant. It is
  plain SQL with `IF NOT EXISTS`.
- **Config.** `sandbox.dockerEngine.url` is platform-only and non-hot. The `endpoint` field leaves
  the isolated build's config.
- **Platform tool.** Enrollment is a human security-consent exclusion.
- **Public API reports.** C6 changes the SDK: `pnpm gen:sdk-api` plus a plugin-sdk changeset.
- **Tests.** New unit and container tests join their lists. There are no fixed sleeps.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
