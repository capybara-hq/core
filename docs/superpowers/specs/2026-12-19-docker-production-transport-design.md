# Docker production transport for device-docker

For [#1519](https://github.com/capybara-hq/core/issues/1519), 2026-12-19. Revision 3 for coordinator
review. It folds in:
- the security design review of #2298 (Must fix 1–9 and the notes) and its delta review (N1–N3
  and the should-fix items);
- the coordinator's rulings (H2, the cuts, S1 and S6);
- the agent contract agreed with the E2B transport owner (#2299 §4).

Nothing is implemented until the maintainer signs off S1, S3 and S7 (§3). Written against core
`main` at `4dc31588e` and plugins `main` at `fc18dc52`.

Related: the [Engine pairing design](2026-12-12-device-engine-pairing-design.md) and
[protocol](2026-12-12-device-engine-pairing-protocol.md); the
[isolated device gateway](2026-12-15-isolated-device-gateway-design.md); the
[device-access wiring](2026-12-19-isolated-device-access-wiring-design.md); the
[brokered egress note](../plans/2026-12-11-brokered-egress-upgrades.md) §2.6 and §6; the
[in-place network update](2026-11-23-docker-in-place-network-update-design.md).

## 1. What is true today

Each point below was checked in the code. The review confirmed each one.

- **device-docker runs in process.** rc.42 declares `permissions.fullAccess.rawEgress` and dials
  the Engine itself through `node:http` (`src/docker-api.ts`), at the config `endpoint`
  (`tcp://sandbox-proxy:2375` in Compose). Isolated admission refuses raw egress
  (`isolated/admission.ts:532`).
- **`device-provider@2` is not isolatable.**
  - It is not in `ISOLATED_SINCE` (`plugin-sdk/src/permission-catalog.ts:653-682`).
  - Only the test seam's `deviceProviderFixture` admits it (`isolation-test-seam.ts:110`), and that
    seam is hard-wired to device-local (`dial-in/relay.ts:737-747`).
- **The host already builds every isolated Engine request.**
  - In the 5.1b broker the child relays a prepared step: it gets the method name and never the
    bytes (`isolated/revision.ts:1891-1896`).
  - For `device-docker` the broker calls the kernel's `dockerTransport`
    (`sandbox/provider-transports/docker.ts`). That transport derives every name, label and body
    from the bound device under the org scope, and calls `route.attest()` before and after every
    send.
  - The production `effective` resolver returns `device-local` only (`revision.ts:1898-1913`), and
    no production `DockerRoute` exists.
- **Production has no route that can attest.** `attest` must prove the Engine and deployment
  identity and a set of daemon and profile facts. Only the pairing design could supply them, and
  every item in its [plan](../plans/2026-12-12-device-engine-pairing.md) is still open.
- **The plugin-facing Engine client is closed everywhere.**
  - In the child, `deviceEngine()` throws (`child-streams.ts:167-180`).
  - The host denies isolated callers (`ctx/net.ts:1797-1805`).
  - In process it needs a test-only `FakeEngineBinding` (`net/device-engine.ts:214`).
- **The transport's profile is fixture-grade.**
  - It runs `/opt/cap/init` and `/opt/cap/supervisor` with `runc` as `1000:1000`, at API `/v1.45`.
  - Its only network is internal, created without rc.42's hardening (no `inhibit_ipv4`), and it
    has no egress proxy.
  - It addresses containers and networks by Docker ID and sends
    `seccomp=builtin, apparmor=docker-default`.
  - Its stop transport lists `GET /containers/json?filters=…`.
  - It always sends `DriverOpts.size`.
  - It covers only `createFileSystem`, `create`, `resume`, `suspend`, `exec`, `readFile`, `stat`,
    `serviceStatus` and a deny-all `syncServiceNetwork`, plus stop and retire.
- **The ACL rejects most of that fixture traffic** (`docker/sandbox-proxy/haproxy.cfg`):
  - only `cap-` container and volume names and `cap…` network names are accepted;
  - `NetworkMode` must be `none` or `cap…`;
  - `SecurityOpt` may only be `no-new-privileges`;
  - there is no `pause`;
  - there is no container listing.

  It also admits any `/v1.NN` prefix and unversioned paths. Its `cap…` network rule admits
  Compose's own `capybara_sandbox` and `capybara_default` (Postgres), since the project is named
  `capybara`. The plugin's `network` config regex `^cap…` admits them too.
- **The in-container agent is plugin code embedded as strings.** About 1,300 lines of Python and
  shell sit in device-docker's `provider.ts`, `services.ts` and `listing.ts`, plus
  `BACKGROUND_SCRIPT` in `operations.ts`. They run through `docker exec python3 -I -c` /
  `sh -c`. (The `runtime-source.ts` that revision 1 cited belongs to capybara-device,
  `packages/device/src/exec`.)
- **The engines are separate by Compose wiring only.**
  - Compose mounts the host socket only into `sandbox-proxy`, on the internal `sandbox` network.
  - The isolation overlay adds a second rootful daemon with `userns-remap`
    (`/run/capybara-isolation-engine/engine.sock`), reachable only through `extension-engine-guard`.
  - Nothing measures the separation. The host daemon D also runs the Compose stack itself and has
    no `userns-remap`.

## 2. Decisions

### 2.1 One revision, served by the kernel in both placements (H2 ruling)

device-docker ships one revision **with no `rawEgress`**. Its manifest keeps:
- `declarations`;
- `report`;
- `lowerCeiling`;
- the deployment config schema;
- the image pin (§2.6).

The plugin's `docker-api.ts` client and its in-process provider bodies are deleted, and the
plugin's work methods are stubs that refuse. In both placements the host serves every work method
through `dockerTransport`:

- **Isolated** (a host with the supervisor). The child has `NetworkMode: "none"`, no socket and no
  Engine client. The 5.1b broker dispatches each step to `dockerTransport`. The route runs the
  **paired** attest (§2.3).
- **In process** (a host configured without isolation). The revision is placed under its reviewed
  `host.no-isolation` grant. `SandboxService` sends its work calls to the same `dockerTransport`
  through a new in-process dispatch. A work call never reaches the plugin object. The route runs the
  **device-only** attest: D's facts plus the pairing row, with no peer. That mode is admitted only
  while the revision's live grant carries `host.no-isolation`. A host configured for isolation whose
  supervisor fails is `isolation_unavailable` and never device-only.
- **Moving to isolation.** When the supervisor becomes ready, the existing retirement of
  `host.no-isolation` drains the in-process generation and starts the isolated one. The revision is
  the same, so nothing is reinstalled.

The kernel serves an engine kind only for the provider name it is keyed by (`device-docker`), as
the 5.1b broker does. The 3.1c plugin-facing broker (`ctx.net.deviceEngine`,
`permissions.net.deviceengine`, `net.deviceEngines`) has no caller and is removed in its own PR,
off the critical path (C6).

**Declarations are the transport's, not the child's** (Must fix 8). The host replaces the child's
`declarations` with the capability set that `dockerTransport` enforces. A revision that claims
more is refused at admission, because a revision cannot misstate enforcement in reviews or to the
model. The first ship declares:

| `owner` | `outsideSandbox` | `privateHosts` | `egressAllowlist` | `hostServices` | services |
| --- | --- | --- | --- | --- | --- |
| false | false | false | true | false | none (`capability_missing`) |

Services, `openStream`, `privateHosts` and the in-place network update follow as their own step,
F1 (§7). Each one raises the transport's capability set in the PR that enforces it.

### 2.2 The route: ACL, then a guard that is the only path to the socket

```
kernel role (api / worker / gateway)
  │  HTTP/1.1 on the internal `sandbox` network (members: api, worker, gateway, sandbox-proxy)
  ▼
sandbox-proxy (HAProxy, the ACL of §2.5, http-reuse never, retries 0, no published port)
  │  Unix socket on a volume mounted only by sandbox-proxy and the guard
  ▼
device-engine-guard (new; sole holder of /var/run/docker.sock; on no network)
  │  per guard connection: one Unix connection to D, measured and gated (below)
  ▼
device Engine D           isolation guard ◄── probe socket (§2.3), paired mode only
                               ▼
                          isolation Engine I
```

- **Process.** The guard is a small Node service in the kernel package, next to
  `engine-proxy-main.ts`. It runs non-root, in the socket's group, with exactly one replica
  (`scale: 1`). HAProxy reaches no Engine.
- **The socket (S6).** On every open of the Engine socket the guard checks with `lstat` that the
  path is a socket (`S_ISSOCK`), owned by root and the configured docker gid, and not writable by
  others. Otherwise it refuses.
- **Gating (Must fix 2).** Each guard connection has its own state, and safety never depends on
  HAProxy pairing frontend and backend connections:
  - `new` → `attested` after a successful `GET /_capybara/attest` on this connection. In paired
    mode that includes the peer comparison.
  - A business request is forwarded only in `attested`, and only while the last attest is at most
    30 s old when the request starts. Otherwise the guard answers 403 and forwards nothing.
  - A failed attest moves the connection to `refused`: every later request gets 403, and the guard
    closes it.
  - A 101 upgrade moves it to `tunnel`, which is terminal: the connection closes with the tunnel.
  - HAProxy may open a new backend connection after a close. That connection starts in `new`.
- **Measurement on the business socket.** For a new guard connection the guard opens one Unix
  connection to D and keeps it for the connection's life. Every attest re-reads `GET /info` on that
  same Engine connection. The response must pass a strict parse:
  - bounded size, status 200 and unambiguous framing;
  - exactly one canonical `ID`;
  - no duplicate or case-conflicting keys.

  The guard never forwards `/info`. It never reconnects between measurement and operation. A Unix
  connection terminates at the daemon that accepted it, so the measurement binds the bytes that
  follow.
- **Compose networks (S3).** Before it forwards a container create, the guard parses the JSON body
  with the same strict rules as `/info`: duplicate or case-conflicting keys are refused, so HAProxy,
  the guard and dockerd cannot read one body differently. Exec bodies name no networks. For each
  network the create body names (`NetworkMode`, `EndpointsConfig`), the guard inspects the network
  on the same Engine connection. It refuses unless the network carries the kernel profile label
  `dev.capybara.owner=kernel`, has no `com.docker.compose.project` label, **and** has the §2.6
  properties: `Internal: true`, or it is the one configured egress network with ICC off and no
  gateway. A label can be forged by anyone who creates a `cap-` network, so the properties are what
  count. The guard checks `POST networks/create` bodies the same way and refuses a create that
  lacks them.
- **Path allowlist in the guard.** The guard mirrors the §2.5 allowlist itself, so it does not rely
  on HAProxy alone:
  - `containers/*/attach` and `attach/ws` are refused;
  - `exec/*/start` is forwarded as a plain request only with `Detach: true` in a strict-JSON body,
    and the only admitted upgrade is `POST /v1.44/exec/<id>/start` with `Upgrade: tcp`;
  - query keys match `[A-Za-z0-9_]+`, with no `%`, no `;` and no duplicate key;
  - the upgrade path has a body-read deadline, and a tunnel lives at most 120 s.
- **Create body rules in the guard (core#2312).** The guard is the authority for the container
  create body; HAProxy's body regexes deny only on a match and fail open when PCRE hits its match
  or JIT limit, so they stay a second layer. The guard admits only the profile's top-level and
  `HostConfig` keys, each with the values the profile allows (case-insensitively, as dockerd reads
  them); any other key refuses, even when empty. `SecurityOpt` is exactly `no-new-privileges`
  until C4 adds the seccomp profile. `Runtime` is `runsc` in paired mode and `runc` or `runsc` in
  device-only mode. In both modes the create's `Image` and an `images/create` `fromImage` must be
  exactly one of the pinned references. `CapDrop` (`["ALL"]`), `ReadonlyRootfs: true` and
  `Init: true` are required. A container named `cap-device-<deviceId>-g<generation>` mounts only
  volumes named `cap-device-<deviceId>-…`; a create under any other name (the egress proxy's name
  is C4's) mounts nothing. tmpfs options are only `noexec`, `nosuid`, `nodev`, `size=N[kmg]` and
  an octal `mode=NNNN`. A volume create uses the local driver with no options, or exactly the
  configured `volumeDriver` (`DEVICE_ENGINE_VOLUME_DRIVER`) with only `size`. An exec create sends
  only `Cmd`, `User`, `WorkingDir`, `Env`, the attach flags, `Tty` and `Privileged: false`.
- **Source and floods.** HAProxy deletes any client copy of `x-capybara-src` and sets its own (C2b).
  The guard requires the header, rate-limits attests per source, and bounds concurrent probes to
  the probe cap.
- **One guard is a single point of failure.** That is acceptable for single-host Compose. A guard
  restart turns the dispatches in flight into unknown outcomes (§4).

### 2.3 Attest, the peer comparison and the pairing record

**What the attest answers.** The guard answers `GET /_capybara/attest` itself and never forwards it
(Must fix 4).

**Who may attest (S3).**
- A secret, non-hot, platform-only kernel config field holds a per-deployment caller secret. Only
  the kernel replicas and the guard have it; extension lanes and sandboxes never do.
- On a new connection the guard first issues a 32-byte nonce, single-use, bound to that connection
  and valid for 10 s. The challenge reveals nothing else.
- The attest carries `HMAC-SHA256(secret, "cap engine caller v1" ‖ nonce ‖ request line)`. The guard
  checks it with `timingSafeEqual` before it does anything else.
- On failure the guard answers nothing (no `engineTag`, no `deploymentId`) and closes the
  connection.
- A missing measured fact (image, `runsc`, seccomp) is a refusal in C3, never an "ok".
- **The S3 residual.** A process that can impersonate `sandbox-proxy` could relay a guard
  challenge to a kernel replica and use the replica's proof on its own connection. The secret
  never leaves the replicas, but a relayed proof is usable. That case is covered by network
  position: only the kernel replicas and the guard sit on the networks where `sandbox-proxy` is
  reachable, and `check:compose-sandbox` (C2b) proves that extension lanes and sandbox containers
  cannot reach it. HAProxy deletes any client copy of `x-capybara-src`, sets it from the client
  address, and never reuses a backend connection across clients; the guard requires the header
  by default (C2b, #2304).
- **Fail closed on the guard side as well (#2304 review).**
  - The challenge is `GET /_capybara/challenge` and returns only the nonce. Unauthenticated
    connections have a per-source cap and a short idle timeout before attest, so challenges cannot
    fill the connection cap.
  - In paired mode the guard refuses a container create unless `HostConfig.Runtime` is `runsc` and
    `Image` is exactly one of the pinned digest references. It allows the egress network only for
    the pinned egress image.
  - Image presence is reported so the first pull can run. The [#2456 amendment](2026-12-21-device-engine-gvisor-design.md)
    requires a valid runsc registration at paired attest.
- **C3 acceptance criteria (coordinator).**
  - The attest answer is parsed strictly, and a missing or non-boolean fact counts as false.
  - `deploymentId` equals `deployment.id` and the row; `engineTag` equals the row's tag; the mode
    matches the placement.
  - Isolated placement requires `runsc`. Device-only requires `runsc` unless the config explicitly
    opts into `runc`.
  - While an image is false, only `images/create?fromImage=<exact pinned digest>` is allowed on
    that connection, followed by a re-attest. No create, start or exec runs until both images are
    present.
  - Every create uses a digest reference and the forced runtime, and the container is inspected
    before start.
- **The caller secret.** The installer generates `sandbox.engineGuard.callerSecret` as 32 random
  bytes in base64 and prefers the `_FILE` form, because an env value is visible in
  `docker inspect`.
- **SELinux hosts (#2456 amendment).** Engine I still refuses enforcing SELinux. Paired D
  requires Docker labeling off even on permissive hosts. Device-only still requires AppArmor.

| Fact | How | Kind |
| --- | --- | --- |
| `engineTag` | `HMAC(K_cmp, "engine-id" ‖ ID_D)` from the held connection's `/info` | measured |
| `deploymentId` | the guard's env, from install config | configured |
| seccomp | builtin profile in `/info` security options | measured |
| AppArmor (#2456) | `name=apparmor` required only for device-only | measured |
| `selinuxLabelingOff` (#2456) | paired requires a valid security option list without `name=selinux` | measured |
| cgroup v2 | `/info` `CgroupVersion` = `2` | measured |
| Engine ≥ 26.0.0 | `/info` `ServerVersion`, parsed strictly; a missing, malformed or lower version refuses with `engine_too_old`. Older Engines forward DNS from internal networks to the host's resolvers (moby/moby#47589, CVE-2024-29018), a path out of the sandbox past the egress proxy. The fix was backported to 25.0.5, but 26.0.0 is the one floor (C4b) | measured |
| runtime | paired requires path-registered runsc with exactly `["--oci-seccomp"]` and a supervisor check per sandbox incarnation (#2456) | measured |
| user namespace remapping | `/info` `SecurityOptions` lists `name=userns` (needed only under S7 (a)) | measured |
| pinned sandbox and egress images present | `GET /images/<digest>/json` for both pinned digests on the held connection, with the expected `RepoDigests` | measured |
| peer distinct | the probe below (paired mode only) | measured |

**What the profile enforces.** These are container profile constants, not measurements. The
transport's inspect checks them on the created container before `start`:
- private pid, ipc, uts and cgroup namespaces;
- a read-only root, `CapDrop: ["ALL"]` and `no-new-privileges`;
- no `Binds` and no ports.

AppArmor stays on the daemon's default, measured above. seccomp is measured on the daemon as
well, and C4 adds one per-container profile on top: the default minus the ptrace family (§2.6).
That is the only `SecurityOpt` value the ACL gains besides `no-new-privileges`.

**Disk quota.** There is no `quota` fact, because `/info` cannot show whether the local driver
supports `size`. As in rc.42, `DriverOpts.size` is sent only when a `volumeDriver` is configured.
Without one, the device's disk limit is not enforced, and the device page says so.

**The peer probe (Must fix 1, S5).** In paired mode every attest compares D with I.

- **The key.** K is 256 bits. Its only creator is the device guard, which creates it once with
  `O_EXCL` on its own volume and never regenerates it while it exists. The isolation guard mounts
  that volume read-only and only reads K. Either guard refuses every probe while K is missing or
  unreadable. Subkeys are derived by HKDF-SHA-256 with domain separation: `K_cmp` ("cap engine
  compare v1") and `K_kc` ("cap engine key-confirm v1").
- **The exchange.** It runs on a Unix socket mounted only by the two guards.
  - The device guard sends a fixed 32-byte nonce.
  - The isolation guard opens a fresh connection to I and reads `ID_I` with the same strict parse.
    It answers a fixed 64 bytes: `tagI = HMAC(K_cmp, "engine-id" ‖ ID_I)` and
    `kc = HMAC(K_kc, nonce ‖ tagI)`.
  - The device guard verifies `kc`. That proves the same K and binds the nonce and the tag. It
    then refuses when `tagI == tagD`.
  - A missing peer, a timeout, a bad `kc` or a wrong size refuses.
- **What makes it fail closed.** Two guards holding different keys fail at `kc`. A replay fails at
  the nonce. If D and I are one daemon, the tags are equal.
- **Limits.** The probe has one verb, at most 32 concurrent probes and a 2 s deadline inside the
  attest's 10 s. It is code separate from the isolation guard's forwarding router and has no path
  into it.

**The pairing record (Must fix 7, the S4 cut).**

- **The deployment id.** The installer generates `CAPYBARA_DEPLOYMENT_ID` (a UUID) into `.env`.
  The kernel reads it as `deployment.id` (platform-only, non-hot, added in C3), and the guard reads
  it as env. `deployment.id` is **the one deployment identity for every transport**: the E2B routes'
  `deployment_id` (#2299) read the same setting, so the two specs mint no second identity. No
  init step writes into a guard volume. The guard compares nothing with PG.
- **The table.** `device_engine_pairings` is a platform table with a single-row constraint (a
  `singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton)` column). Its other columns are:
  `deployment_id`, `engine_id` (uuid), `engine_tag`, `mode` (`paired` or `device-only`),
  `generation`, `enrolled_by` and `enrolled_at`. It has no `org_id`, so no RLS applies, and
  extension logins get no grant.
- **The stable `engine_id` (N1).** At first enrollment the row mints `engine_id` as a random UUID.
  It never changes afterwards. The route's `engineId`, and so every allocation, stop evidence and
  0282 cleanup row, carries that UUID, which fits the 0282 `uuid` columns and the 0279 immutability
  triggers unchanged. The measured HMAC tag never leaves the guard-to-kernel attest and the row's
  `engine_tag`.
- **The kernel's check.** On every attest the kernel route compares:
  - the answer's `deploymentId` with `deployment.id` and with the row;
  - its `engineTag` with the row's `engine_tag`;
  - its mode with the mode the placement requires (below).

  It then hands `dockerTransport` the row's `engine_id`. The row is read from PG on each attest,
  with no cache.
- **Mode (N2).** The **placement decides the required mode**: isolated requires `paired`, and in
  process under `host.no-isolation` requires `device-only`. The guard's own mode comes from its
  configuration (a probe socket configured or not), never from whether a peer answered. A
  configured probe socket with no answer refuses.
  - **device-only → paired** is automatic and audited (`device_engine.mode_raised`). On the first
    paired attest whose tag equals the row's tag, the kernel raises the row to `paired` under the
    deployment lock, with the same `engine_id` and `generation`. The check becomes stricter and the
    Engine is the same one. This is the T1b path once the supervisor becomes ready.
  - **paired → device-only** is never automatic. A device-only attest against a `paired` row is
    refused unless the revision's live grant carries `host.no-isolation`. Even then it needs the
    human re-enrollment below, which writes `device-only`.
- **First enrollment is automatic.** When no row exists and no `device-docker` device exists in
  any org, the first fully successful attest writes the row. It writes under a `LockService`
  deployment lock, taken outside the transaction, in one `@Transactional()` with the platform audit
  event `device_engine.enrolled` (actor `system`). Inside the transaction, under the lock, it checks
  "no row and no device" again (the device count runs `asPlatform` with its
  `// org-filter: deployment-wide …` marker). The single-row constraint makes a second concurrent
  insert fail, so two replicas can never enroll twice.
- **Re-enrollment is human.** `capybara device-engine enroll` is a CLI run inside a kernel
  container, because it must reach `sandbox-proxy`. It shows the measured facts and the impact,
  never a tag or an ID, and asks for confirmation. It then updates only the row's `engine_tag`,
  `mode` and `generation` (raised), and audits the change. It writes nothing else: no allocation,
  stop row or device row changes.
  - If the daemon is really the same one, which happens after K is lost, every container is
    reachable again under the unchanged `engine_id`, and owed stops deliver.
  - If the daemon really changed, the next inspect by name answers 404, and the existing
    `SandboxGoneError` and `FileSystemGoneError` paths apply. Owed stops settle only on that
    positive 404 inspect on the enrolled Engine, never from silence.
- **No HTTP route.** No HTTP route enrolls, so `check:platform-ops` has nothing to exclude.
  `capybara doctor isolation` prints the state.
- **Backups (S1 mitigation).** The guard's K volume is excluded from backups. A host or PG restore
  then brings back an old row with a new K. Every tag changes, so every Docker device fails closed
  as `device.unavailable` until the super admin re-enrolls. The restore runbook and a `doctor`
  check say so. Losing K has the same effect, and it is intended.

### 2.4 The agent contract under `/opt/cap` (image contract v2, shared with E2B)

The plugins repository owns, builds and publishes the image, pinned by digest. The kernel never
ships agent code: the embedded scripts move from `provider.ts`, `services.ts`, `listing.ts` and
`operations.ts` into the image, behind one dispatcher. The same contract serves Docker exec and
E2B's envd `process.Start`. The E2B owner agreed the rows below, and they bind both transports.

- **Entry.** The only entry point is `/opt/cap/supervisor <subcommand> [opaque ids…]`, and argv
  carries only those. Command text, environment, secrets, paths and file bytes travel on **stdin
  as one request frame**: a 4-byte big-endian length, then canonical JSON with `v`. The frame is
  capped at 8 MiB + 64 KiB and refused past that.
- **No Docker-only facts.** The contract never depends on PID 1, labels, `/.dockerenv` or a proxy
  socket. Network arguments are optional, and E2B never passes them.
- **Output.** stdout is a stream of length-prefixed frames typed `out`, `err` or `result`, with
  exactly one `result`, and it comes last. stderr is diagnostics only and is never parsed.
- **Users.** Every dispatcher entry starts as **root**, and every `docker exec` runs as `User: "0"`.
  In §2.4, the `capybara-svc` hardening, process sweep and privilege rules cover both
  the base account and every service slot account. The base account runs no service.
  Each subcommand names the user its work runs as: `sandbox`, `capybara-svc` or `root`, never a
  numeric uid. For a `sandbox` verb, the root dispatcher forks a child that drops to that user and
  relays its reply (see "ptrace by construction" below). The dispatcher refuses when it does not
  start as root.
- **Durable state** lives on disk under `/var/lib/capybara`. Every piece of state that decides a
  stop, a kill, a sweep or an eviction is root-owned and written only by root through `O_NOFOLLOW`
  directory descriptors (`unlinkat` included):
  - per-tag identity, start markers and exit records in `/var/lib/capybara/cmd` (root 0755, files
    root 0644);
  - spools in `/var/lib/capybara/cmd/spool` (root:sandbox 0750, files root:sandbox 0640), so
    `capybara-svc` cannot read the agent's command output;
  - tombstones and the watermark in `/var/lib/capybara/stops` (root 0755);
  - staging and the hardened-state record in `/var/lib/capybara/root` (root 0700).

  No decision reads sandbox-writable data. P2 removes the legacy `/var/lib/capybara/bg` directory.
- **The watermark (M2)** advances only from the kernel's `settle` frame `now`, over the root-owned
  index of root-written records. A tag time later than `now` is ignored, and no tombstone is ever
  deleted because of sandbox-controlled contents.
  - `settle` sweeps tombstones at or below the watermark unless the tag still has a record, so
    tombstones of tags that never ran do not pile up. `kill` writes no tombstone for an unrecorded
    tag at or below the watermark and answers `stopped`. `status` then says `too_old`, and `exec`
    refuses with `too_old`.
  - `exec` and `background.start` re-check the watermark after writing the tag's `.rec`, and refuse
    with `too_old` if a `settle` raised it in between.
- **ptrace by construction (coordinator ruling, from live E2B evidence).** E2B's kernel 6.1 has no
  Yama, and no seccomp profile can be set there, so the window before `PR_SET_DUMPABLE` takes
  effect is closed by construction, the same way on Docker and E2B:
  - every dispatcher starts as root and calls `prctl(PR_SET_DUMPABLE, 0)` first. It then runs the
    digest precheck before reading stdin;
  - sandbox-verb work (`status`, `tail`, `file.*`, `list`, `scan`) runs in a forked child that drops
    (`setgroups([])`, `setresgid`, `setresuid`, verified, and a `setresuid(0)` that must fail). A
    credential change leaves the process non-dumpable, so no sandbox process can attach to it at
    any point;
  - the child calls `PR_SET_DUMPABLE 0` again right after the drop, because a credential change
    resets the flag to `fs.suid_dumpable`, which is 1 on some hosts. The output opener and the
    command child do the same; for the command child that covers the window up to `execve`;
  - root reads the child's single result frame under a deadline: the verb's own timeout plus a
    margin, or a fixed bound. On expiry it sends SIGKILL, reaps, and refuses with
    `relay_timeout`. The relayed frame is capped at twice the frame limit and parsed with the
    duplicate-key and canonical checks;
  - agent commands stay dumpable after `execve`: they are the same uid and the same trust as today.

  The replies of sandbox verbs are still **untrusted data**. The kernel uses them for the model and
  the device page only, and takes stop, kill and liveness evidence only from root verbs.
- **Process identity** is `{bootId, incarnation, pid, startTime}`. Only the root `settle` creates
  `/run/cap/incarnation` (a root-owned file at 0644, in a root-owned directory at 0755). A non-root
  subcommand that finds it missing refuses and never creates it. On E2B `/run` is lost on every
  resume, so a resume gives a new incarnation. On Docker, `unpause` keeps it, and a recreated
  container gets a new one. Docker containers share the host's boot id, which is why the
  incarnation is needed. The kernel profile mounts `/run/cap` as a root-owned tmpfs at 0755.
- **Supervisor (H1).**
  - `exec` and `background.start` are root verbs. The per-tag supervisor runs as **root** with
    `PR_SET_CHILD_SUBREAPER`, and drops only the command to the run-as user (`setgroups([])`,
    `setresgid`, `setresuid`, all verified).
  - The command therefore cannot signal or stop its supervisor, and every `setsid` and double fork
    reparents to it, so its descendants are complete.
  - A cgroup v2 per tag with `cgroup.kill` is an optional extra layer, used where
    `/sys/fs/cgroup` is writable.
  - The in-VM timeout stays as the backstop.
  - A `/opt/cap/supervisor` the sandbox user starts fails every root verb's user check and never
    gains a subreaper role.
  - The output file is opened by a child dropped to the run-as user, and its descriptor is passed
    back to root. The handoff has a 5 s deadline. On expiry the opener is killed, the call refuses
    with `open_timeout`, and the tag stays unknown.
- **Command environment.** A command never inherits the dispatcher's environment (envd or root
  variables). Its environment is a fixed base plus the frame's `env`:
  - `PATH` is a constant in the hashed `/opt/cap` tree. It lists the system directories and the
    image's documented tool directories, the npm-global bin included, so agent tools work without
    the kernel knowing the image layout. A frame `PATH` is prepended to it, never a replacement;
  - `HOME` comes from the run-as account's passwd entry, which is authoritative (`/workspace` in
    this image);
  - `LANG=C.UTF-8`.
- **Integrity.** Python always runs with `-I`. The dispatcher sets the fixed `PATH` above, and the
  system `PATH` is used only for helpers.
  - `/opt/cap` is root-owned, 0755 for directories and 0644 or 0755 for files, with no group or
    other write. It holds **no symlink at all**.
  - `version` walks the whole tree and checks those modes, and that `/var/lib/capybara/root` is
    root and 0700. It also proves that `sandbox` and `capybara-svc` cannot become root:
    - no sudoers rule grants them anything. Sudoers is read with every `@include` resolved
      relative to the including file, and an include that cannot be resolved refuses;
    - they have no supplementary groups at all (`disk`, `shadow`, `docker`, gid 0 and the sudo
      groups included);
    - every uid-0 account is locked;
    - the `auth` stacks of `su` and `su-l`, or of `other` when either is missing, are, after
      includes are expanded in stack order, **exactly the stock Debian shape** with only
      allowlisted modules. A substack refuses. No `sufficient`, `done` or `ok` control is allowed
      except the stock `[success=1 default=ignore] pam_unix.so` entry, which must be followed by
      `requisite pam_deny.so` and then `required pam_permit.so`. So `pam_rootok`,
      `auth sufficient pam_succeed_if.so uid >= 0` and `[success=done …]` on any module all
      refuse. No PAM file has `nullok`;
    - no file capability exists, and no setuid or setgid file outside a pinned allowlist that ships
      with the contract. Files owned by `sandbox` or `capybara-svc` get **no exemption**: a setuid
      `capybara-svc` file would let `sandbox` become `capybara-svc` and break their separation
      (plugins#210). The walk covers every mount except `proc`, `sys`, `dev` and mounts
      marked `nosuid` in `/proc/self/mountinfo`. (Requiring `nosuid` everywhere is impossible:
      Docker named volumes such as `/workspace` cannot be mounted `nosuid`.) `/workspace` is walked
      only by `harden` and by `settle`, once per incarnation, not by every `version`: the check
      exists to catch image and template escalation paths, and a root-owned setid file placed
      there at runtime would already need root (coordinator ruling);
    - Yama: where it exists and is writable, `harden` raises `ptrace_scope` to at least 1; where it
      exists, is unwritable and is 0, `version` refuses; where it is absent (E2B's kernel 6.1),
      `version` reports `ptraceScope: "absent"` and does not refuse for that alone;
    - **the ptrace self-probe** (in `version` and `harden`): the root dispatcher drops a
      non-dumpable `sandbox` target, and a separately dropped `sandbox` prober tries
      `PTRACE_ATTACH`, `process_vm_readv`, and reads of `/proc/<pid>/mem` and
      `/proc/<pid>/environ` against it. Any success refuses with `ptrace_possible`. The red case
      runs against a dumpable target from a helper that exists only in a test image layer, outside
      the hashed tree; the production image has no such helper, flag or hook, and a test asserts
      that.

    Only when all of that passes does it return the contract version and the sha256 of the tree.
    On Docker, `no-new-privileges` already makes the escalation part redundant, but the check runs
    anyway because the contract is shared. E2B's stock `user` has passwordless sudo, which is
    tolerated only because no call runs as `user` (#2299 §4.3).
  - The kernel compares both with the revision's pin before the first work on each incarnation. A
    refusal counts as a mismatch, and no work runs.
  - **Every root invocation checks again (N3a).** Every root frame carries `agentDigest`, which is
    the kernel's pin, never a value read back from PG. The root dispatcher re-hashes the tree and
    checks its ownership chain and modes **before it reads stdin**. It then reads the frame and
    refuses unless the frame's digest equals that hash (E2B's `ROOT_AGENT_PRECHECK`). The root
    frames are `version`, `harden`, `settle`, `exec`, `background.start`, `kill`, `kill.all`,
    `proc.verify` and `file.commit`.
- **Runtime hardening (`harden`, coordinator ruling).** E2B's final template stage re-adds an
  account `user` after our build steps: uid 1001, in `sudo`, with an empty password and
  `NOPASSWD ALL`. With `pam_unix nullok`, any unprivileged account then reaches root through
  `su user` and `sudo`. As root, `harden` closes that chain:
  - it locks every account whose password is empty or `NP`, and every uid-0 account;
  - it removes every supplementary group from `sandbox` and `capybara-svc`;
  - it empties the `sudo`, `wheel` and `admin` groups: no account stays a member, `sandbox` and
    `capybara-svc` included;
  - it gives a nologin shell to every human-style account (uid ≥ 1000) other than `sandbox` and
    `capybara-svc`; root (already locked, and E2B's envd may use its shell) and system accounts
    keep theirs;
  - it strips every `NOPASSWD` rule from `/etc/sudoers` and `/etc/sudoers.d`;
  - it drops `nullok` from every `/etc/pam.d` file;
  - it sets `kernel.yama.ptrace_scope` to at least 1 where Yama exists and is writable;
  - it walks `/workspace` for setid files and file capabilities, once per incarnation (as `settle`
    does), and records a pass in `/run/cap/workspace-walked` (root 0644);
  - it runs the ptrace self-probe;
  - only when every `version` check and the escalation checks then pass, it writes a
    hardened-state record under `/var/lib/capybara/root`, bound to `agentDigest` and the
    incarnation. Otherwise it refuses with `escalation_possible` and writes nothing. Every
    subcommand starts as root, so every check reads that root-only record; no readable copy
    exists.

  On E2B the lockdown survives pause and resume, and the record is renewed with each incarnation.
  `version` verifies all of it on every incarnation, alongside the no-escalation and setuid checks.
  It refuses if any account is a member of `sudo`, `wheel` or `admin`, `sandbox` and
  `capybara-svc` included.
  Every subcommand other than `version`, `harden` and `settle` refuses with `not_hardened` when the
  current incarnation and digest have no valid record. On Docker's own image, `harden` changes
  nothing and still runs every check.
- **Finding processes (N3b).** No environment value ever selects or exempts a process: a sandbox
  command can drop `CAPYBARA_EXEC` for its children (`env -i`, or a double fork with a clean
  environment). The agent finds processes by:
  - **uid:** every process whose real or effective uid is `sandbox` or `capybara-svc`, apart from
    the dispatcher's own process;
  - **subreaper descendants:** every descendant of a root supervisor, whose identity comes from
    root-owned state only. Each supervisor is a `PR_SET_CHILD_SUBREAPER` the command cannot
    signal, so `setsid` and double forks still reparent to it.

  How each subcommand uses those rules:
  - `kill <tag>` kills the subreaper subtree of that tag's root supervisor, then the supervisor.
    The frame's `tags` must equal the argv tags.
  - `proc.verify` answers `gone` only when that subtree is empty and the supervisor has exited.
  - `kill.all` kills every process of the two uids, then rescans by uid. It answers
    `remaining: 0` only when that rescan finds none.
  - `settle` keeps only the root supervisors whose tags appear in the frame's `live` list, which
    the kernel supplies, and their subtrees. It finds supervisors in the process table too, so a
    dispatcher still launching (with no record yet) is killed. It kills every other supervisor and
    every process of the two uids outside those subtrees. On Docker after `unpause` that keeps the
    kernel's live work alive. On E2B after a resume everything is already gone.
  - **`settle` fails closed.** After the kills it waits for its victims and rescans. If any unkept
    supervisor or orphan remains, or a new one appeared, it refuses with `processes_remain`.
    `kill.all` uses the same process-table scan.
  - `CAPYBARA_EXEC` remains only as a label in diagnostics.
- **`init`** refuses to run as either sandbox user, since `kill.all` would otherwise end the
  container.

| Subcommand | User | Frame fields | `result` |
| --- | --- | --- | --- |
| `version` | root | `{agentDigest}` | `{contract, treeSha256, ptraceScope, workspaceChecked}` after the mode, no-escalation and ptrace checks, or refusal |
| `harden` | root | `{agentDigest}` | `{hardened}`; idempotent, run with `settle` on the first root call of an incarnation, before any non-root exec and before the network opens (see below) |
| `settle` | root | `{agentDigest, now, live}` | `{incarnation, swept}`; creates the incarnation, syncs barriers, advances the watermark from `now`, keeps only the `live` tags' supervisors; run on every resume before any work or stream |
| `exec <tag>` | root (runs the command as `sandbox`) | `{agentDigest, runAs, command, cwd, env, timeoutMs, maxOutputBytes, network?, stdin?}` | `{accepted, pid, startTime, startedAt, bootId, incarnation}`; a repeated tag answers `accepted: false` with the first identity; the command runs detached under a root supervisor, with output and exit in root-owned state |
| `background.start <tag>` | root (runs the command as `sandbox`) | as `exec`, including optional `stdin`, plus retention | as `exec` |
| `status <tag>` | root, work dropped to sandbox (untrusted) | `{}` | `{state, exitCode?, startedAt, finishedAt?}`, or `too_old` / `unknown` by the watermark rules |
| `tail <tag>` | root, work dropped to sandbox (untrusted) | `{offset, maxBytes}` | `{chunks: [{stream, text}], next, done, truncated}`; UTF-8-boundary truncation, chunks in arrival order |
| `kill <tag…>` | root | `{agentDigest, tags}` (≤ 1000, equal to argv) | `{killed, stopped}`; kills each root supervisor's subtree; tombstones unseen tags |
| `kill.all` | root | `{agentDigest}` | `{matched, remaining: 0}` only after a rescan by uid finds no `sandbox` or `capybara-svc` process; idempotent |
| `proc.verify <tag>` | root | `{agentDigest, pid, startTime, bootId, incarnation}` | `{alive}` or `{gone, proof: {reason}}` |
| `file.read` | root, work dropped to sandbox (untrusted) | `{path, maxBytes}` | `{bytes, truncated}` |
| `file.write` | root, work dropped to sandbox | `{path, bytes}` | `{written}` (Docker); the target is walked without following any link |
| `skills.sync` | root after hardening | `{agentDigest, path, bytes}` (canonical padded standard base64 for `bytes`) | `{written}` for one file below `/skills/` only, through the same volume mounted privately at `/opt/capybara/skills`, no links |
| `file.commit <staging-id>` | root | `{agentDigest, target}` | `{written}` (E2B) |
| `file.stat`, `list`, `scan` | root, work dropped to sandbox (untrusted) | `{path, …}` | as the SDK shapes |
| `service.ensure <tag>` | root → service slot | `{spec, filesDigest}` | running `DeviceServiceStatus` including the matching digest |
| `service.status` | root | `{name}` | `DeviceServiceStatus`, including directories even when stopped |
| `service.stop` | root | `{name}` | `{name, stopped: true}` after verified exit, also if absent |
| `service.open <id>` | root → service slot | `{name, generation, kind, lifetimeMs, maxBytes}` | `{id, generation, ready: true}` after the socket handshake |
| `service.send <id>` | root → service slot | `{generation, seq, bytes, end}` | `{id, generation, seq}` after accepting the chunk |
| `service.poll <id>` | root → service slot | `{generation, seq, waitMs}` | `{id, generation, seq, chunk}`, `chunk` is `{bytes, end}`, `null` (idle) or `{closed: true}` |
| `service.close <id>` | root | `{generation}` | `{id, generation, closed: true}` after reaping, also if absent |

**Sandbox services and relays (shared by Docker and E2B, #2312).** Every service frame also
requires `v: 2`, `agentDigest` and `incarnation` from the verified `settle` result. The agent
compares it with the current root-owned incarnation before every service operation, including
an idempotent close. A mismatch refuses without touching a relay. The kernel pins the opening
incarnation for the entire relay, including terminal cleanup. Every relay receipt echoes that
incarnation alongside the relay id and allocation generation.
The rows specify the image contract. Each transport stays
gated until its image supports them. No `hostServices`, host placement, `service.network`,
new network destination or listener is authorized here.

- Root owns identity, deadlines and kill evidence. Apply the same digest, non-dumpable,
  verified drop and subreaper rules as `exec` to service and relay work, dropping to
  the assigned service account. The kernel admits the launch tag before dispatch. Serialize by SDK service
  id. Validate the reviewed Node `DeviceServiceSpec` without `host`, decode file values as
  canonical padded standard base64, verify `deviceServiceFilesDigest` and refuse oversized
  frames before launch. Use separate read-only code and writable state directories, walked
  without links. Run exactly the reviewed entry, args and environment with the SDK socket
  and state variables. A matching running launch is idempotent. Reap a replaced launch and
  its relays first. `ifRunning` uses only `service.status` and never starts work.
- **Service isolation.** The shared image provisions 16 separate accounts and primary
  groups, `capybara-svc-0` through `capybara-svc-15` (uids and gids 1110–1125). Under
  the lifecycle lock, root permanently binds one slot per SDK service name on this
  filesystem. Record the slot with the launch. Preserve the binding through stops,
  replacements and reboot because state survives. With no slot free, refuse with
  `service_slots_full` and direct the operator to another device.
  Each service has its own root-owned 0710 parent with the slot's group. Root-owned
  read-only code sits beside state and socket directories owned by the slot (0700).
  At harden, check primary gids and all `/etc/group` entries, including duplicate gids.
  Refuse shared identities or membership granting access to another slot or to `sandbox`.
  Keep the verified drop and dumpability rules. Set HOME to an empty root-owned
  directory and disable Node global search paths. Forbid HOME, NODE_PATH,
  OPENSSL_MODULES, GCONV_PATH and LOCPATH overrides.
  The dropped connector opens the socket path with `O_PATH | O_NOFOLLOW` and checks
  socket type, slot uid and mode 0600 with `fstat` before connecting. Root verifies
  `SO_PEERCRED` for the same uid and a pid inside this launch before sending any bytes.
- **Image conformance on both transports.** Require permission denial when a `sandbox`
  command tries to traverse a service parent, connect to, read or replace its socket,
  or write code or state. As the service user, try to rename, replace or write its
  code directory or parent. Verify no file appeared, no connection reached the service
  and a kernel request still succeeds. Service A cannot traverse B's directories,
  unlink or rebind B's socket, or read B's process environment.
- The kernel mints a fresh lowercase UUIDv4 relay id and binds it to the allocation generation
  (opaque string), service, incarnation and exact running launch. Root verifies the binding on
  every step. Connect only to that launch's Unix socket. Use the SDK
  service message codec. For `kind: "request"`, write the request envelope, one assembled body
  and read one answer within the caller's deadline. For `kind: "stream"`, write the stream
  envelope. The kernel supplies the first viewer context before any panel bytes. Neither
  body can select a target, admission, route or control operation.
- One outstanding send and one outstanding poll per relay. Each direction numbers chunks
  from zero, advancing by one on data only. Poll waits 0–1000 ms. Each `bytes` is canonical
  padded standard base64 of at most 64 KiB. Boolean `end` completes one SDK message (≤ 8 MiB).
  Bound buffering to one message per direction and backpressure the socket. Refuse malformed,
  out-of-order or oversized data. Match every receipt exactly. On truncation, ambiguity or
  failure close the relay and discard partial messages. Never replay a send.
- The host holds the stream only after the exact open receipt. The child sees no relay id,
  tickets or payload. Keep the existing lane and org quotas, one open per viewer ticket,
  at most 15 minutes and 4 GiB combined, or the binding's smaller remaining limits.
  Pass remaining time and bytes at open and enforce both ends. Check authority and generation
  before and after I/O and at least every 2.5 s while idle. A generation change, lost hold,
  revocation, cap, EOF or abort ends delivery immediately and triggers bounded close against
  the original binding only. A stale close must never touch a successor.
- Root enforces a 10 s monotonic lease from open, renewed by successful poll or send only,
  never past the absolute lifetime. The host polls while idle. A zero-wait poll checks the
  lease without consuming data and returns null unless closed. On expiry, stop, replacement,
  `settle` or `kill.all`, close
  the socket, kill and reap the relay even if the host disappeared. Never resume a relay.
- Cap concurrent relays at 16 per VM. Recycle the used-id shards at settle after retiring
  the old relays. Hosts always mint fresh ids. Pump both socket directions nonblocking
  with bounded buffering. Root validates exact connector reply keys and canonical chunk
  bounds and supplies the receipt identity and sequence itself.
- Freeze and kill the selected processes before best-effort relay cleanup. A busy or
  stale socket cannot veto a stop. Verify the recorded worker identity before signalling
  it directly. Never retain lifecycle locks or RPC pipes in waiters. Bound socket waits,
  end them on dispatcher death and fence failed detached starts before releasing the lock.


For `exec` and `background.start`, absent `stdin` gives the command `/dev/null`. A present
string, including the empty string, must be canonical padded standard base64 within the frame
limit or the frame is refused. After the verified drop the supervisor pumps the decoded bytes
into a pipe alongside stdout and stderr, wipes its buffer and closes the pipe for EOF. Broken
pipes and early exit are silent. The supervisor never copies input to argv, environment,
process metadata, files, logs, replies, status or tail. The command controls its own output.

For `file.commit`, the staging id is a lowercase UUIDv4 that the kernel mints, matched against an
exact pattern before the path `/var/lib/capybara/root/staging/<id>` is built. The command:
1. opens the staging file with `O_NOFOLLOW`;
2. deletes the staging file while still root, right after opening it, because the dropped process
   cannot remove it. It is deleted in every case;
3. drops to the sandbox user (`setgroups([])`, `setresgid`, then `setresuid`, then verified);
4. opens the target by a descriptor-relative walk that follows no link, and writes from the open
   staging descriptor.

`file.write` and `file.commit` share the code that writes and replies.

capybara-device's docker mode also consumes this image (`Entrypoint: null`, Dockerfile lines
24–31). v2 keeps that, and the device pin moves with `gen:device-image-pin` in the same release.

### 2.5 The ACL the transport actually needs (Must fix 3, S3)

The transport addresses everything **by its deterministic `cap-` name**. After every create it
verifies the returned Docker ID by inspecting by name, and it compares that ID with the bound
identity. It never sends an ID in `NetworkMode`, and only one path carries an ID: the egress
proxy's delete by Id (C4b, §2.6). That is `DELETE /v1.44/containers/<64-hex>`, a full ID and never
a prefix:
- The guard's `egress-remove` row admits it only after inspecting that exact ID and finding the
  name `/cap-device-<uuid>-egress` on the pinned egress image.
- HAProxy admits it through `p_container_id`.
- The kernel route sends only an ID that the same call's own inspect or create returned for its
  own device's proxy. An ID from an earlier call, or from another device's create, is refused.

- Container names are `cap-device-<deviceId>-g<generation>`.
- Network names are `cap-device-<deviceId>-net` (per instance) and `cap-sandbox` (shared egress,
  renamed from `capybara-sandbox`).
- The stop transport's label listing is replaced by an inspect of the deterministic name, where a
  404 means absent on the enrolled Engine.

The ACL changes are:

| Rule | Today | After |
| --- | --- | --- |
| API version | any `/v1.NN` or none | exactly `/v1.44/` on every path; anything else is 403. The transport moves from `/v1.45` to `/v1.44`. |
| `/_ping`, `/version` | allowed | `/v1.44/version` only (the guard does its own probing) |
| `/_capybara/challenge`, `/_capybara/attest` | — | `GET`, exact paths, no query; the guard mirrors the whole allowlist itself |
| network names (`p_network`, `b_netname_cap`, `b_netmode_ok`, `b_endpoints_ok`) | `cap[a-z0-9_.-]*` | `cap-[a-z0-9_.-]+` |
| container ops | start, stop, kill, restart, unpause | adds `pause` |
| container delete by ID | — | `DELETE /v1.44/containers/<64-hex>`, for the egress proxy only (`p_container_id`, the guard's `egress-remove` row; C4b) |
| listing | — | none needed |
| methods | GET, HEAD, POST, DELETE | GET, POST, DELETE (HEAD dropped) |
| `SecurityOpt` | `no-new-privileges` only | unchanged in C2; C4 adds exactly the kernel's seccomp profile (§2.6) |

The plugin's `network` config regex narrows to `^cap-`, and the default becomes `cap-sandbox`.
Pre-0.1.0, the name is renamed directly.

The change is cross-repo. It lands in plugins first, with a violating case per row tested against
the real HAProxy. Then core takes `docker/sandbox-proxy/haproxy.cfg` and the `marketplace.commit`
bump (`bootstrap-haproxy`, `bootstrap-compose-ref`). Every template's capture fixture is replayed
through the real HAProxy in the container tier (T8).

### 2.6 The production profile

- **Image.** The image is the digest-pinned v2 contract image. Its digest ships in the plugin
  archive (`images.json`), so the reviewed revision grant covers it. An offline deployment may set
  the platform-only `sandboxImage` config field, in digest form only. The kernel's `sandbox.image`
  and any device-pinned image are refused for this provider with an actionable error. The attest
  checks exactly that digest.
- **Runtime.** It follows S7 (§3). The recommendation:
  - isolated placement forces `runsc`, and the attest requires it registered;
  - device-only placement keeps the `runtime` config, with `runsc` by default and `runc` as the
    explicit opt-out, as rc.42 has it.
- **Sandbox agent capabilities.** Drop `ALL`, then add exactly `CHOWN`, `KILL`, `SETGID` and
  `SETUID` for the root agent. Create and inspect require all four once each. The egress
  proxy still drops all capabilities and receives no additions. Keep the read-only root,
  inline seccomp profile and `no-new-privileges`.
  - The [maintainer ruling and runc evidence](https://github.com/capybara-hq/core/issues/2312#issuecomment-7882582036)
    record independent omissions. Without either ID capability the hardening probe cannot
    start. Without `KILL` hardening fails with EPERM. Without `CHOWN` the first exec fails
    because the agent cannot change the spool group.
  - A sandbox command runs as 1000:1000 without supplementary groups. Its effective,
    permitted, inheritable and ambient sets are empty. The bounding mask stays `0xe1`.
    Clearing it would require `SETPCAP`, which is excluded. With `NoNewPrivs=1` the runc
    setuid probe kept all IDs at 1000 and all four sets empty. T13 still needs runsc.
- **Networks (Must fix 5).**
  - The per-instance network is created with rc.42's `internalNetworkCreateBody`: `Internal: true`,
    `EnableIPv6: false` and `com.docker.network.bridge.inhibit_ipv4: "true"`. The sandbox therefore
    has no host-side gateway.
  - The shared egress network `cap-sandbox` is a bridge with `enable_icc=false`.
  - Both carry `dev.capybara.owner=kernel`. The guard refuses any other network (§2.2).
- **Egress proxy.** Each instance runs an egress proxy container from the digest-pinned egress
  image. It sits on the instance network and `cap-sandbox`, with the allowlist and denied ranges
  taken from the call's `OperationRules` and the config (`deniedCidrs`, `refuseOpenNetwork`). It
  checks every resolved address, as rc.42 does.
  - **Proxy by IP on every runtime.** The sandbox has no name resolution. The proxy resolves
    destination names and checks the resulting addresses. For each command the kernel reads
    the proxy's IPv4 address on the device's internal network from the same inspect that
    checks the fence label. It sets both `HTTP_PROXY` and `HTTPS_PROXY` to
    `http://<ipv4>:<port>`. A missing proxy or missing IPv4 address refuses the launch before
    sending the command. There is no hostname fallback.
  - After a republish, the next command gets the freshly inspected address. A running
    background command keeps its original environment and fails closed when that address
    disappears. The runsc arguments remain exactly `--oci-seccomp` and attest is unchanged.
    C4b tests check both proxy variables before and after a change of address and verify
    refusal when either the proxy or its internal IPv4 address is missing.

    The [load1 DNS ruling](https://github.com/capybara-hq/core/issues/2312#issuecomment-7870732893)
    records these results on an internal bridge with Docker 29.1.3 and runsc
    `release-20251215.0`. A named HTTP peer stood in for the egress proxy. Docker's embedded
    resolver on the container's loopback was unreachable from gVisor's separate network stack.

    | Runtime | Peer lookup | Fetch by name | External lookup | Fetch by IPv4 |
    | --- | --- | --- | --- | --- |
    | runc | Resolves | Succeeds | Refused | Succeeds |
    | runsc `--oci-seccomp` | Fails | Fails | Refused | Succeeds |
    | runsc `--oci-seccomp --reproduce-nat` | Fails | Fails | Refused | Succeeds |
    | Same runsc flags with iptables-legacy | Fails | Fails | Refused | Succeeds |

  - **Publication per call (C4b ruling).** The egress container `cap-device-<id>-egress` is
    mount-free and carries the call's network fence as a label. Before every rules-bearing call
    the transport inspects that label and throws `StaleFenceError` if the label's token is higher
    than the call's.
  - When the rules differ or the call's token is higher, the transport republishes: delete,
    create and start the egress container with the new policy and fence. It runs `call.check()`
    first, and it does this **only under the device's exclusive lease**. Calls with unchanged rules
    stay on the shared lease. Network changes are rare, so serialising them costs little.
  - **A stale holder never overwrites a newer one (C4b review).**
    - The delete names the inspected proxy by its ID, never by name.
    - If that ID is already gone, or a proxy is back under the name after the delete, the
      republish stops with `StaleFenceError` and creates nothing.
    - It checks the lease before the delete, before the create, after the create and after the
      health wait. These checks repeat the per-request lease check that runs before and after every
      Engine request; that per-request check is what makes them safe, and it must stay.
    - On any later failure the call deletes the proxy it created, by ID. That cleanup needs an
      attested Engine but not the lease, so a call that lost its lease can still take back its own
      proxy. It moves toward no egress, and a full ID from the call's own create cannot name a newer
      holder's container.
  - **The route's names are bound to the device.** A container create must be named
    `cap-device-<deviceId>-g…` on the sandbox image, or `cap-device-<deviceId>-egress` on the
    egress image. A network create must be `cap-device-<deviceId>-net` or the profile's egress
    network (`DockerRouteOptions.egressNetwork`: a `cap-` name, never `cap-device-`).
  - **The bridge options are allowlisted.** A create carries only the profile's one driver option.
    An inspect also accepts the Engine's own `enable_ipv4=true` and `enable_ipv6=false`. Every other
    option is refused, for example `gateway_mode_ipv4`, `enable_ip_masquerade` or a host binding.
    A create sends no IPAM. An inspect accepts only the default IPAM driver with no options, and
    pools of only `Subnet` and `Gateway`.
  - **Retire** deletes the egress proxy before it settles, and a 404 counts as done.
  - During the gap the sandbox has no egress path at all: it sits only on its internal device
    network, so it fails closed by construction. A narrowing cuts every connection.
  - The per-device high-water mark lives in that label and dies with the instance. Across instance
    replacement, the kernel's PG generation is the fence.
  - **When a shared call finds a diverged proxy** (missing, crashed, half-replaced or a stale
    fence), the transport refuses with a typed error after inspects only, so nothing was sent.
    Ordinary rule changes never reach this: `applyLimits` republishes first, under the exclusive
    lease. The kernel then takes exactly one exclusive upgrade and republishes, **before** it
    returns:
    - reads (`stat`, `readFile`, `list`, `scan`) retry in place once, and a second refusal
      surfaces as an actionable error;
    - `exec`, `startBackground` and `writeFile` already hold an operation-ledger row, so they
      settle `not_sent` with one neutral English text (`NETWORK_CONSUMED_TEXT`: nothing ran, run
      the call again, and if it fails the same way the device has no network for now). The text is
      recorded before the republish and returned exactly as recorded, whether the republish
      succeeds or fails, so the live result and its replay are the same bytes. It goes through the
      normal tool-result path, is logged, replays as recorded, and needs no `DriftReason`. The
      model's next call is the retry, and it runs on its first try. This keeps the ledger's
      identity and replay invariants (the #643 gone-before-sent precedent);
    - if the republish itself fails, the outcome goes only to a log warning and the metric
      `capybara.device.network_republishes{outcome}`. There is no egress meanwhile and no further
      attempt. Only a refused read names the failure ("could not be restored"), because a read has
      no ledger row.
  - F1 replaces the republish with the in-place list swap (spec 2026-11-23).
- **Disk.** `DriverOpts.size` only with a configured `volumeDriver` (§2.3).
- **Skills volume.** The profile mounts the device's skills volume twice. Commands read it at
  `/skills` (read-only). The hardened root verb `skills.sync` writes through
  `/opt/capybara/skills` (read-write) under `/opt/capybara` (root, 0700). Both mount roots
  are root-owned, 0755. The guard checks the source, targets and access modes on create,
  and the transport checks them on inspect. The agent verifies both paths name the same
  directory and refuses links throughout the walk. The kernel never issues arbitrary root
  writes for skills.
- **Agent placement (accepted for C4 from P1a).**
  - The container runs `Cmd: ["/opt/cap/init"]` as root with `Init: true`.
  - Every `docker exec` of the agent runs as `User: "0"` (§2.4, ptrace by construction).
  - `/run/cap` is a root-owned tmpfs at 0755. It holds the incarnation and the per-incarnation
    `workspace-walked` record.
  - `/var/lib/capybara` lives on the device's own volume, because the root file system is read-only
    and the tombstones, the watermark, the root state and the command records must survive instance
    recreation. Docker copies the image's per-directory ownership onto an empty volume at its first
    mount, so the mixed owners survive: `cmd` belongs to root at 0755, `cmd/spool` to root:sandbox
    at 0750, `stops` to root at 0755, `root` to root at 0700 and `svc` to `capybara-svc`.
- **seccomp layer (defence in depth).** The sandbox container's seccomp profile is the Docker
  default minus `ptrace`, `process_vm_readv` and `process_vm_writev`. Its limit: a profile without
  `ptrace` still leaves same-uid `/proc/<pid>/mem` reads open against a **dumpable** process, as P1a
  measured. So seccomp alone does not protect a dumpable target. What protects the dispatchers is
  that they are never dumpable (§2.4), and the self-probe proves it on every incarnation. The
  layer is a C4 item. The kernel sends the profile in `SecurityOpt`, so in C4 the ACL's
  `SecurityOpt` row and the guard's create check widen to exactly that profile, and nothing else.
  The daemon's measured seccomp fact (§2.3) is unchanged.
  - **Under `runsc`, seccomp is defence in depth.** The [#2456 amendment](2026-12-21-device-engine-gvisor-design.md)
    requires exactly `["--oci-seccomp"]` for paired D. Device-only retains its last-flag check.
- **Limits (C4a ruling).** The guard refuses a sandbox create whose memory or CPU exceed
  `DEVICE_ENGINE_MAX_MEMORY_MB` or `DEVICE_ENGINE_MAX_CPUS`. The kernel's platform-only
  `sandbox.limits.maxMemoryMb` and `maxCpu` carry the same values, from one `.env` pair. The kernel
  refuses defaults above them at load, and org overrides above them at save.
- **Images missing (C4a ruling).** While a pinned image is missing, only pulls and inspect,
  unpause, stop, kill and delete of the bound `cap-device-<uuid>-g<gen>` names pass. An owed kill
  therefore never waits on a registry.
- **Interrupted creates (C4a ruling).** A create that fails after the container exists leaves a
  `creating` row with no handle, so no work reaches that container. The every-minute sweep
  destroys any such row older than twice the create deadline, by name and by database time, so an
  orphan lives minutes at most.
- **secureInput.** The kernel maps `secureInput` to `stdin` (§2.4) on `exec` and
  `startBackground`. It checks the entire encoded frame against the 8 MiB + 64 KiB limit
  before sending. On overflow it asks the caller to reduce the input without logging or
  echoing its contents. The transport and P2 land together.
- **Config.** The host reads the plugin's deployment config fields `runtime`, `network`,
  `deniedCidrs`, `refuseOpenNetwork`, `volumeDriver` and `sandboxImage`. The child never sees
  them.
  - `endpoint` is removed.
  - The route URL is the kernel's platform-only, non-hot `sandbox.dockerEngine.url` (Compose
    default `http://sandbox-proxy:2375`).
  - `adding-config` applies, and `docs/config.md` is regenerated.

### 2.7 Methods and the output path (Must fix 6)

Every Docker call is a **short attached exec**:
1. create the exec;
2. inspect it;
3. `start` with a 101 upgrade;
4. write one stdin frame;
5. read the framed stdout to its `result`;
6. close.

Each call takes at most the 60 s operation deadline. A command never holds a connection:
- `exec` and `background.start` launch the command detached under the supervisor, which writes
  output and exit to the device volume;
- foreground results and background tails come from short `status` and `tail` dispatches;
- `writeFile` carries its bytes in the frame.

A hijacked connection is terminal in the guard (§2.2). The transport's post-send attest therefore
runs on a fresh connection, which starts in `new` and attests before anything else. The 8 h
HAProxy tunnel timeout drops to 120 s.

The first ship's methods:
- `createFileSystem`, `destroyFileSystem`, `destroyFileSystemByName`;
- `create`, `resume`, `suspend`, `destroy`, `destroyByName`;
- `exec`, `startBackground`, `backgroundStatus`, `backgroundTail`, `kill`;
- `readFile`, `writeFile`, `stat`, `list`, `scan`;
- `report` and `lowerCeiling` (child);
- the stop and retire transports.

`ensureService`, `stopService`, `serviceRequest` and `openStream` answer `capability_missing` until
F1, and `syncServiceNetwork` keeps its deny-all snapshot. `stopHostService` stays refused. Each
method is a closed request template with validated responses and a capture fixture.

## 3. Sign-off items for the maintainer

The pairing production binding switches on only when each item below is signed off. S1, S3 and S7
go to the maintainer. The coordinator has accepted S2, S4, S5 and S6 with the mitigations shown.

| # | Item | This design | Mitigation |
| --- | --- | --- | --- |
| **S1** | **Trust anchor** | The pairing row lives in PG and K on a guard-only volume, on single-host Compose. The installer, host OS and operator are trusted. **No claim is made against a restored host or PG snapshot, a cloned daemon identity or root on the host.** The pairing protocol's independent authority and host supervisor are dropped. | The K volume is excluded from backups, so a restore changes every tag and every device fails closed until re-enrollment. A runbook line and a `doctor` check cover it. |
| S2 | Measurement granularity | D is measured on the held business connection at every attest, and I live at every attest, with no cache. The guard forwards only on a connection whose own last attest succeeded. | The attest cost (two `/info` calls plus the probe) is measured and budgeted in T9. |
| **S3** | **Kernel-to-guard authentication** | A per-deployment caller secret, with no mTLS (coordinator ruling after the #2304 review). Network position is a second layer, not the basis. A hostile isolated revision has no network and no secret. | Every attest carries an HMAC over a single-use guard nonce and the request line (§2.3). `cap-` names only. The guard refuses Compose-labelled and unlabelled networks and networks without the §2.6 properties. `doctor` and `check:compose-sandbox` assert the `sandbox` network's members, that `internal: true` holds, and that extension lanes and sandbox containers cannot reach sandbox-proxy. |
| S4 | Enrollment | Automatic and audited when no row and no Docker device exist. Re-enrollment needs a human CLI confirmation. | D ≠ I is still checked live on every attest. |
| S5 | Peer probe | Nonce-bound key confirmation, a single creator of K, refusal when K is missing, a fixed size and a concurrency bound. | Tested with two keys and D = I (T3b). |
| S6 | Swapped daemon | Root on the host is outside the model. | `S_ISSOCK` and owner checks on each open. |
| **S7** | **D's containment** | [#2456 amendment](2026-12-21-device-engine-gvisor-design.md) keeps (b) and requires gVisor in paired mode without relying on AppArmor. Original options follow.  (a) a dedicated device daemon with `userns-remap`, prepared by a `--role device` variant of `docker/isolation-host/setup.sh`: +2 to 3 days, and a third daemon on the host. **(b, recommended)** D stays the host daemon, isolated placement forces `runsc` and the attest requires it, and `runc` is allowed only in device-only placement. No days added. | (b): T1 runs on `runsc`. (a): T1 runs on dind with `userns-remap`, together with `runsc`. That combination is not yet proven. |

If S1 is refused, the binding stays closed until the authority and supervisor exist, which is a
separate multi-week design.

## 4. Fail-closed behaviour

| Condition | Result |
| --- | --- |
| No row, or a tag, deployment id or mode mismatch; peer missing, slow or equal; bad `kc`; K missing; parse doubt | `attest` refuses. The transport throws before its first send. The tool sees `device.unavailable`, and zero business bytes reach D (T3). |
| Business request on a guard connection that has not attested, or whose attest is stale or refused | 403, nothing forwarded (T3c) |
| Guard or proxy unreachable before the first send | `DeviceRequestNotSentError`, nothing recorded as sent (T5) |
| Connection lost after a send | The outcome is unknown and never replayed. Tags stay owed, and the stop transport settles them. |
| Grant revoked, epoch past 5 s, or caller aborts | `call.check()` fails in `guard()`, and the connection closes. Owed kills follow through the outbox (T6). |
| ACL or guard refuses a request | 403. The transport treats any response it cannot validate as a refusal. |
| `version` refuses or mismatches the pin | No work on that incarnation, `device.unavailable` |
| A network not labelled by the kernel, or a Compose network | Refused by the guard (T11) |
| The provider cannot enforce a rule (`refuseOpenNetwork` with open rules) | Refused before dispatch, naming the setting |
| Supervisor configured but down | `isolation_unavailable`, never device-only |

**Residual.** While the attest refuses, owed kills cannot be delivered. Commands then run to their
own in-sandbox timeout (at most `maxCommandSeconds`) on an Engine that is no longer verified. The
bound comes from the supervisor, and the design accepts it. Errors and logs never contain a raw
Engine ID, K, a tag, a registry credential or another org's identifiers.

## 5. Leases, stops, kill on abort, multi-replica

- **Leases.** These are unchanged:
  - `SandboxService`'s Redis shared and exclusive leases and the generation fence;
  - `bind` committing `allocationId → resourceId` in PG under the lease generation, with
    `StaleFenceError` for a stale holder;
  - provider calls outside transactions.
- **Kill on abort.** Commands run detached under the in-container supervisor, so an abort never
  depends on a connection. The supervisor enforces each command's own timeout and kills its whole
  tree under its subreaper, whether or not any replica lives. The cancellation owner owes
  `kill({ tags })` as an outbox row in the cancelling transaction. The supervisor tombstones tags
  it has not seen. Stops stay owed until `proc.verify` or the stop transport's `verifyStop` proves
  them. Suspend and destroy are exclusive-lease steps (`pause`, `unpause`, removal).
- **Resume.** `harden` and `settle` run on every resume before any work.
- **Multi-replica.**
  - Every kernel replica builds its route per dispatch and keeps no process state beyond that
    dispatch.
  - The pairing row is read from PG at each attest, and the guard holds only K and per-connection
    state.
  - Every replica uses the one guard. No connection outlives a 60 s call, so connection counts
    track live calls, not live commands.

## 6. Limits

| Limit | Value | Source |
| --- | --- | --- |
| Attest (D re-read, image check, probe) | 10 s, with the probe at 2 s; shared with the call deadline | 3.1c §6.2 |
| Ordinary Engine call, including a short attached exec | 60 s; validated body read 60 s | 3.1c §6.2 |
| Image pull | 15 min | 3.1c §6.2 |
| Request body | ≤ 32 KiB JSON with Content-Length (ACL); stdin frame ≤ 8 MiB + 64 KiB | haproxy.cfg, §2.4 |
| JSON response | ≤ 4 MiB | parity |
| HAProxy tunnel timeout | 120 s (from 8 h) | §2.7 |
| Guard connections | 256 in total, 64 per kernel replica incarnation; over the cap a connection is refused, never queued | new, checked by T9 |
| Concurrent peer probes | 32 | new |
| Concurrent commands per device | `sandbox.maxConcurrentCommands` (6) | existing |

The guard connection values are starting points. The load run T9 checks them, and they are not
tuned to any one host.

## 7. Tests, PR split, estimate

Tests are written red first. Unit and integration tests need no Docker. Container tests join
`packages/kernel/test/container-tests.json`. Locally they run one file at a time with
`CAPYBARA_TEST_WORKERS=2`, and CI on Linux gates them.

**Unit tests (kernel).**
- The guard's strict `/info` parse: duplicate keys, case conflicts, trailing bytes, truncation and
  a missing ID.
- The guard's state machine: `new`, `attested`, stale, `refused`, `tunnel`.
- Probe framing and `kc`.
- Each attest fact.
- Per method: the template and capture fixture, with hostile steps, names and responses refused.
- The declarations replacement, including a child that claims more.
- `version` mode checks: group write, a symlink, a wrong owner.

**Integration tests (kernel).**
- The route over the `packages/testing` engine-pairing fakes:
  - zero dials on a policy refusal;
  - zero business bytes on a missing, equal or changed tag;
  - no redial;
  - revocation mid-call;
  - a device-only attest refused unless the grant carries `host.no-isolation`.
- Enrollment:
  - automatic first enrollment with its audit;
  - refused automatic enrollment while a device exists;
  - the CLI re-enrollment changing only `engine_tag`, `mode` and `generation`: no allocation or
    stop row is touched, so the 0279 triggers never fire;
  - the automatic `device-only` → `paired` raise and both refused directions (N2);
  - the lock outside the transaction.

**Container tier.** Real HAProxy, the real guard, two kernel replicas, D in a dind container
(S7(a): with `userns-remap` and `runsc`) and I as the CI isolation Engine.

| # | Case |
| --- | --- |
| T1 | An isolated device-docker revision, under a seam flag naming device-docker, runs: create, exec, `writeFile`, `readFile`, background start, tail and status, list, scan, suspend, resume (with `settle`) and destroy. The work is split across the replicas. |
| T1b | The same revision in process under `host.no-isolation`, with the device-only attest, and then retired to isolation with no reinstall. The row is raised automatically from `device-only` to `paired`, with the same `engine_id` and an audit event, and isolated work proceeds. Negative cases: a paired placement against a `device-only` row whose tag differs is refused; a device-only attest against a `paired` row is refused without `host.no-isolation`; with the grant it is still refused until a human re-enrolls. |
| T1c | Two replicas race the first enrollment: exactly one row and one audit event. |
| T2 | Abort mid-exec: the supervisor kills the tree, the owed kill settles, and new work is admitted. |
| T3 | D and I on one daemon: every attest refuses, and the guard forwards zero requests. |
| T3b | Two different keys with D = I: refused at `kc`. |
| T3c | Business bytes before any attest on a connection: 403, zero forwarded. |
| T4 | A new D (new data root): `device.unavailable`, nothing recreated. Then re-enrollment, after which the gone paths apply. |
| T5 | The guard is down: `DeviceRequestNotSentError`. |
| T6 | Grant revoked mid-call: the connection closes within 5 s, and the kill is owed. |
| T7 | The replica holding a background command dies: the command runs to its own timeout, and the other replica settles it. |
| T8 | Every capture fixture replayed through the real HAProxy. `/info`, another version, unversioned paths and HEAD are each denied. |
| T9 | **Load run** with the isolation-load tool: attest latency p50 and p95 (two `/info` calls plus the probe), guard connection counts and the refusal at the cap. |
| T10 | A real isolated child cannot reach `sandbox-proxy` (a negative network probe from inside the child). |
| T11 | A create naming `capybara_default`, `capybara_sandbox` or any network without the kernel label is refused by both the ACL and the guard. |
| T12 | Long output across many `tail` dispatches, with no held connection. |
| T13 | On a Linux host with runsc, a sandbox fetch through the proxy by inspected IPv4 succeeds. Lookups of the proxy name and an external name both fail. |

**Plugins.** The image contract v2 tests run every subcommand under the real image as its named
user. They include:
- the `version` mode and no-escalation checks, with violating images: a group-writable file, a
  symlink, a sudoers rule, a setuid binary, an unlocked root;
- every root subcommand refusing a wrong `agentDigest` before it parses anything;
- `file.commit` and `skills.sync` link refusal, a symlink at a textual write root and mismatched skills mounts;
- absent, empty, binary and malformed stdin on both launch verbs, output backpressure,
  early exit, buffer wiping and no input echoed in status or tail;
- `kill.all` and `kill` killing an `env -i` grandchild and a double-forked, `setsid` process, with
  `remaining: 0` only after they are gone;
- `harden` on an E2B-style fixture (uid 1001 `user` in `sudo` with an empty password and `NOPASSWD`, `nullok`): `version` fails before and passes after, `su` then `sudo` cannot reach uid 0, a second run is the same, a non-root exec before it is refused, and on the plain image it is a no-op;
- `settle` keeping a live supervisor's tree and killing an orphan of the sandbox uid. An isolated CI job
proves the revision has no full-access grant.

**New check.** `check:compose-sandbox` asserts on the rendered Compose model:
- neither `sandbox-proxy` nor the guard has `ports:`;
- `sandbox` keeps `internal: true` with exactly the expected members;
- only the guard mounts the Docker socket.

It is proven red with violating fixtures, listed in `tools/checks/README.md`, and runs in full on
PRs because it is cheap and reads only `docker/`.

**PR split.** Each PR marked "yes" gets the coordinator's review.

| PR | Repo | Content | Security | Days |
| --- | --- | --- | --- | --- |
| C1 | core | This spec | — | — |
| P1 | plugins | Image contract v2: dispatcher, subcommands and frames moved from the embedded scripts; `images.json`; `cap-sandbox`; ACL rows with violating cases | yes | 2 |
| C2 | core | `device-engine-guard` (state machine, socket checks, network label checks), the isolation guard's probe, the HAProxy backend move plus the ACL copy and `marketplace.commit` bump, `check:compose-sandbox` | yes | 2 |
| C3 | core | `device_engine_pairings` migration, automatic and CLI enrollment, the production `DockerRoute` (paired and device-only), `deployment.id`, `sandbox.dockerEngine.url` | yes | 1.5 |
| C4 | core | Profile v2 (names, hardening, egress proxy, image pin, runtime), the methods of §2.7 with their fixtures, the declarations replacement; two PRs (lifecycle and files, then commands and egress) | yes | 3 |
| C5 | core | In-process dispatch into `dockerTransport` under `host.no-isolation`; the production `effective` resolver; the device-docker seam flag | yes | 1 |
| C7 | core | Container tier T1–T13 | — | 2 |
| P2 | plugins | The revision: drop `rawEgress`, `docker-api.ts` and the provider bodies, narrow the config, add isolated CI and extend contract v2 with `stdin` and `skills.sync` | yes | 0.5 |
| C6 | core | Remove `ctx.net.deviceEngine`, `permissions.net.deviceengine` and `net.deviceEngines` (`gen:sdk-api`, plugin-sdk changeset), off the critical path | low | 0.5 |
| F1 | both | Services, `openStream`, `privateHosts`, in-place network update | yes | 2–3, next step |

**Estimate.** The critical path, P1 through P2, takes **about 12 days with S7 (b)** and **14 to 15
days with S7 (a)**. C6 adds half a day off the path, and F1 follows as its own step. The review
estimated 9 to 12 days with the cuts. My figure is at the top of that range because C7 now carries
T1b, T9 and T10–T13. 5.3a, marking `device-provider@2` isolatable, stays held. E2B shares the
`effective` resolver, `resolveCloudCredentials` and the §2.4 contract, so any change to their shape
goes through the coordinator.

## AGENTS.md rules touched

- **Sandboxes.**
  - A device stays bound to its provider for life.
  - `OperationRules` are enforced per call: write roots, and network through the egress proxy.
  - Command review fails closed, and a process tree is killed on abort by the in-sandbox
    supervisor.
  - Neither the socket proxy nor the guard is published on a host address.
  - **No sandbox joins a Compose network.** The guard enforces this, and `check:compose-sandbox`
    is a new check, proven red.
  - The Security section of `writing-device-providers` changes: the socket moves to the guard, and
    the measured attest, the `cap-` names and the backup exclusion are added.
- **Extensions.**
  - One revision without `rawEgress` runs under its own grant: isolated, or in process only while
    `host.no-isolation` is granted.
  - A failed isolation refuses activation, with no in-process fallback.
  - Declarations come from the enforcing transport.
  - Org calls carry the effective config, read on the host.
- **Plugins and the catalog.**
  - The image contract is pinned by digest inside the reviewed archive.
  - The ACL is a cross-repo copy, with the `marketplace.commit` bump (`bootstrap-haproxy`,
    `bootstrap-compose-ref`).
  - capybara-device's image pin moves with `gen:device-image-pin`.
- **Multi-replica discipline.**
  - No process state outlives a call, and the pairing row lives in PG.
  - Enrollment is `@Transactional()`, with its lock outside the transaction.
  - Owed kills are outbox rows. Leases and fences are unchanged.
- **Migrations.** One platform table, with no `org_id` and no extension login grant, in plain SQL
  with `IF NOT EXISTS`.
- **Config.**
  - `deployment.id` and `sandbox.dockerEngine.url` are platform-only and non-hot (`adding-config`,
    with `docs/config.md` regenerated).
  - The plugin's `network` regex narrows to `^cap-`, and `endpoint` is removed.
- **Kernel.** The new CLI command `capybara device-engine enroll` and the route are Nest providers
  with explicit `@Inject`.
- **Deploy docs.** `docs/deploy` covers the S7 choice for D, the backup exclusion of the K volume,
  the restore runbook and `CAPYBARA_DEPLOYMENT_ID`.
- **Public API reports.** C6 changes the SDK: `pnpm gen:sdk-api` plus a plugin-sdk changeset.
  P2 changes the plugin's config.
- **Tests.** New unit and container tests join their lists, and none uses a fixed sleep.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
