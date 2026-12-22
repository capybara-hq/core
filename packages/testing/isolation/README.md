# @capybara-hq/testing/isolation

Run a plugin on the **real isolated extension tier** in its tests, from published packages only
(no core checkout): the kernel's sandbox supervisor, the Engine guard and its HAProxy policy, a
dedicated user-namespaced Docker Engine and the per-lane PostgreSQL gate, as production runs them.
`startTestKernel` runs everything in the kernel process (fixture trust); this subpath never does.

```ts
import {
  expectIsolated,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "@capybara-hq/testing/isolation";

const stack = await startIsolationStack({
  engineSocket: process.env.ISOLATION_ENGINE_SOCKET!, // the dedicated Engine
  stateDir: process.env.ISOLATION_STATE_DIRECTORY!, // the guard state directory
});
const { file } = await packPluginArchive("plugins/my-plugin", outDir);
// throws unless every archive runs isolated (the server always runs isolated)
const kernel = await startIsolatedTestKernel({ stack, extensions: [file] });
await expectIsolated(kernel, "my-plugin"); // also callable mid-test
// ... drive the kernel over kernel.http as with startTestKernel ...
await kernel.close();
await stack.stop();
```

## What it starts

- `startIsolationStack({ engineSocket, stateDir, image?, postgres?, signal? })`
  - checks the state directory (`stateDirectoryProblem`): canonical, `stage` and `binds` inside,
    all owned by the user running the tests, no group or other write, one filesystem;
  - resolves the runtime image on the dedicated Engine, pulling it there through its socket when
    missing. The default is `ISOLATION_RUNTIME_IMAGE`, the
    `ghcr.io/capybara-hq/capybara-extension-runtime` image of the same core release as this
    package, pinned by its version tag (synced at release, it cannot drift). It carries no digest:
    the release's images are built only after the Version Packages PR that writes the tag has
    merged, so the digest does not exist yet when the constant is written. To pin a digest, pass
    `image: "ghcr.io/capybara-hq/capybara-extension-runtime:<version>@sha256:<digest>"`. An image
    ID of an image loaded there works too when the default daemon holds its tag (a runtime built
    from a core checkout);
  - runs the Engine guard from that image on the default Docker daemon, as compose's
    `extension-engine-guard` does: entry point `/app/dist/extensions/isolated/engine-proxy-main.js`,
    the tests' user with the Engine socket's group, read-only root, no capabilities, no new
    privileges, 1 GiB and 32 processes, the Engine socket and the state directory bound in. It joins
    one network, created `internal` (no route off the host), and nothing else: checked after the
    start, so it cannot reach the internet, the host's other networks or the LAN;
  - runs HAProxy with the Engine API policy (`isolation/extension-engine-proxy.haproxy.cfg`, a
    byte-identical copy of core's `docker/extension-engine-proxy/haproxy.cfg`, mounted read-only)
    with compose's hardening (user 99, read-only root, no capabilities, no new privileges, 128 MiB,
    32 processes). It joins the internal network to reach the guard and publishes its port on
    `127.0.0.1` only (checked after the start); `engineUrl` is always `http://127.0.0.1:<port>`.
    Publishing a port needs an ordinary (front) network, so HAProxy itself can reach out through
    it; the guard is never on that network and cannot use HAProxy to reach out (HAProxy forwards
    only its Engine API policy to the guard, and nothing from the guard outward).
    It waits until the Engine answers through both;
  - unless `postgres: false`, starts a PostgreSQL whose Unix socket the isolated lanes reach.
- `startIsolatedTestKernel({ stack, extensions, admission?, deviceHostServices?, net?, config?, redisUrl?, postgres?, log? })`
  starts an in-process kernel with `extensionHost.isolation` from the stack and the archives as
  config-declared extensions, **without** `KERNEL_FIXTURE_TRUST`, on a fresh database prepared for
  split roles with row-level security enforced and each plugin's own login.
  - **Nothing is auto-approved** (`extensionPermissions.autoApprove` is off and cannot be turned
    on). Before the start the harness records an operator grant (as `capybara bootstrap approve`
    would) for each archive whose review, on this isolation host and with the admission's fixture
    points, needs only explicitly acknowledged browser or device access. An archive that needs
    more gets no grant: the kernel refuses to start it and the call throws, naming the realms.
  - After the start it asserts `expectIsolated` for every archive; if one does not run isolated it
    closes the kernel and throws. A returned kernel runs every archive isolated.
  - `net.allowInsecureLoopback` is off (and cannot be turned on): the isolated lanes' `ctx.net` gets
    no plain-http loopback exemption. Reach a fake through `net` below (https with the test CA).
  - Other admission flags include `identitySourceFixture`, `pushProviderFixture` and
    `objectStoreFixture`, still accepted and changing nothing: the catalog marks
    `identity-source@1` (catalog 11), `push-provider@1` (catalog 10) and `object-store@1`
    (catalog 15) isolatable. Catalog 18 admits `model-provider@2` without a flag.
    Catalog 20 marks `channel@1` isolatable.
    `browserFullAccess` lets a client entry run in the page beside an isolated server. Nothing widens
    the server realm.
  - `deviceHostServices: { "local-agents": ["agents"] }` acknowledges device full access for
    the named host services in that test archive. Each list must match all reviewed device keys
    exactly. Omission refuses device access. Unknown plugins, duplicates and mismatches fail the
    test setup. Both harnesses still require device owner consent to run a host service.
  - `net`: `{ hosts: { "api.vendor.example": ["127.0.0.1"] }, ca }` maps reviewed hostnames to
    local fakes (and their TLS CA) for `ctx.net`, the identity broker and push egress; every other
    destination follows the ordinary checks.
  - `storage`: a real object store for the kernel (file library, attachments, `ctx.storage`).
    Object storage runs only isolated, so only `{ isolated: true, s3, publicEndpoint? }` is
    accepted: the S3 `endpoint` is https and reached through `net` (with its CA), and
    `publicEndpoint` is where presigned browser requests go. The harness installs the brokered
    `isolation-object-store` fixture (`ISOLATION_STORAGE_PLUGIN`; packing needs the optional peer
    `@capybara-hq/plugin-tools`) the way production installs its object store: a required
    bootstrap pin installed by the kernel's bootstrap step from an offline directory, approved
    before the start as `capybara bootstrap approve` does, with that S3 as its deployment config.
    It runs isolated, joins `kernel.plugins` and is asserted isolated like them.
    `uploadLibraryFile(req, orgId, { name, contentType, bytes })` then uploads a file to the
    signed-in user's library through the kernel's upload routes (create, the presigned form,
    finalize) and returns its `fileId`:

    ```ts
    const kernel = await startIsolatedTestKernel({
      stack,
      extensions: [file],
      net, // maps the store's https endpoint to a TLS front of the S3 container
      storage: { isolated: true, s3: { ...s3, endpoint: "https://storage.test" }, publicEndpoint: s3.endpoint },
    });
    const req = await login(kernel, "owner"); // after createLocalAccount
    const orgId = await createOrg(req);
    await enableOrgExtension(req, orgId, "my-plugin");
    const fileId = await uploadLibraryFile(req, orgId, {
      name: "notes.txt",
      contentType: "text/plain",
      bytes: new TextEncoder().encode("hello"),
    });
    ```
- `expectIsolated(kernel, plugin)` fails unless the kernel's supervisor probe passed (the checks
  behind `GET /api/v1/admin/extension-isolation`) and the instance serving `plugin` runs in isolated
  lanes; `executionTierOf(kernel, plugin)` returns `isolated`, `in_process` (full access) or
  `not_loaded`. Both read the serving instance, the runtime fact for config archives and installs
  alike.

## Two replicas

```ts
import { expectStopsServing, startIsolatedDualReplica } from "@capybara-hq/testing/isolation";

const harness = await startIsolatedDualReplica({ stack, extensions: [file] });
const [a, b] = harness.replicas;
await b.dropHints(); // only the grant epoch can reach replica b now
await a.revokeGrant("my-plugin"); // the admin route, as the harness's super admin
await expectStopsServing(b, "my-plugin", { withinMs: 15_000 });
await harness.stop();
```

- `startIsolatedDualReplica({ ...startIsolatedTestKernel's options, roles? })` starts two kernel
  replicas, each in its own child process, on one database, Redis and isolation stack, with the
  same guarantees as `startIsolatedTestKernel`: no fixture trust, no auto-approval (the isolated
  grants are recorded once, before the start), no insecure loopback, and `expectIsolated` for every
  archive, asserted inside each child before it reports ready. A start that fails on either
  replica stops both and throws.
- **How the seams reach a child.** `KERNEL_ISOLATION_TEST_SEAMS` is a symbol-keyed option of
  `startKernelApp`: it cannot cross a process boundary as an object. The harness sends the
  `admission` / `net` input as JSON inside the replica runner's `start` IPC message (the same
  channel that already carries the config and its secrets), and the runner, a module of this
  package, rebuilds the option with `isolationTestSeams` (validated against the archives' plugin
  names) and passes it to `startKernelApp`. The kernel reads no config field, environment variable
  or argv for it: a production kernel cannot be given the seams, only code that creates a kernel in
  process can.
- Each replica handle: `request(path, init)` (HTTP to it), `executionTier(plugin)`,
  `expectIsolated(plugin)`, `fenceGrant(orgId)` (refresh its isolated grant state for an org now,
  what a revocation hint triggers), `dropHints()` (drop its revocation hints and periodic
  revalidation so only the grant epoch acts, as isolation-load's revocation check does),
  `revokeGrant(plugin, { keys?, reason? })` (`POST /api/v1/admin/extension-permissions/:name/revoke`
  on that replica as the harness's super admin, `admin.login`) and `kill()`. The tier and fence
  operations run in the child over its IPC channel.
- With `storage: { isolated: true, s3 }` and the generated store, `objects(command)` runs one call
  on the replica's kernel `StorageService` (the kernel adds the prefix of a `kernel`, `plugin` or
  `deployment` scope): `put`, `get`, `head`, `delete`, `list`, `presignGet`, `presignPut`, and
  `holdPut` / `holdGet`, which return once a write or download is in flight and leave it there;
  `{ op: "hold" }` reports whether it is still pending, completed or failed. The required store
  on two replicas, revoked mid-operation, is `isolation-storage-replicas.container.test.ts`.
- `createOrg(owner, plugins)` signs in on that replica as `owner` (a local account with the test
  password the test created), creates an org through the kernel's route and switches `plugins` on
  in it; it resolves with the org id. `callTool({ plugin, tool, input, orgId, accountId,
  conversationId })` calls a tool of an isolated plugin on that replica as the runtime would
  (under the org's scope, through the plugin's isolated lane) and rejects unless the plugin runs
  isolated there.
- `expectStopsServing(replica, plugin, { withinMs })` polls the replica until it serves no instance
  of `plugin` and resolves with the time it took, or rejects naming the tier it still has.

### Supplying a required store archive

With `storage: { isolated: true, s3 }`, the dual harness accepts an optional
`requiredStoreArchive: { file, name, packageName, version, integrity }`. Use an absolute
tgz path, the extension name, the npm package name, the exact version and a canonical
SHA-512 SRI computed over the original bytes. A supplied archive replaces the generated
brokered fixture. Declare only consumers in `extensions`. Leave admission and deployment
config for the supplied name to the harness. The harness owns the database and Redis
configuration and rejects `config.db` and `config.redis` in this mode.

The harness stages private snapshots, reviews one required workspace pin offline and
records its isolated operator grant. Each child checks the manifest and binding before
kernel startup, then checks the elected install and SHA-256 before IPC readiness. The
only supplied storage actions are `installed`, `write` and `read`. A change of owner
during a read prevents the result from being returned. A rejected write may already
have reached the store.

The `supplied required store` group in `isolation-storage.container.test.ts` uses a renamed
synthetic archive and two loopback TLS listeners with independent certificates. It checks
the approved generation and PG bytes, both local owners and the first range read on B after
A writes. Controls require an observed failed range GET on B, a missing workspace package
after approval, and a failed readiness listing on B. The harness calls the host adapter
directly. The checks establish no consumer tool call, official package provenance, CLI
availability, startup callback order or surviving-peer service.

Use the dedicated Linux profile below. In core, set `CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1`
and run the testing-container project with the filter
`supplied required store|the isolation profile is required`, then run the entire file and
the isolation workflow. Count all four named cases separately in each run. A skipped
case supplies no evidence. Only the other storage cases use SeaweedFS.

## Push and the net seam

`net.hosts` takes two kinds of entries: `hostname -> [ips]` (every port of that hostname) and
`hostname:port -> { address, port }` (that origin only), so a reviewed origin on 443 can reach a fake
on a random port; the URL, the Host header and TLS SNI keep the reviewed hostname, and another port
of the same hostname is not redirected.

`isolation-push` (in `fixtures/extensions`) is a brokered push provider with one reviewed bearer
endpoint, `https://push.isolation.test` on port 443. Admitted isolated by the catalog, with
`net: { hosts: { "push.isolation.test:443": { address: "127.0.0.1", port } }, ca }`, its deliveries
reach an HTTPS fake on that random port, with the device token and the bearer credential placed by
the kernel's push broker. For a message whose title or body contains `undeclared`, its template
names `https://undeclared.isolation.test`, which no endpoint declares: the broker refuses that
delivery even when the seam maps the origin to the fake (an attempt that fails as a thrown provider
error, never reaching the fake).

`revokeGrant` of `startIsolatedDualReplica` signs in as a super admin the harness creates on its
first call, with a random password the harness never returns, exports or logs (the replicas bind
127.0.0.1 unless a config widens `http.host`).

`isolation-trigger-source`'s UI action (`POST /api/v1/orgs/:orgId/ui/actions/isolation-trigger-source/notify`,
`{ actionId: "ping", payload: { nonce, title } }`) posts an inbox item to the caller, a real event
that pushes. Core's `isolation-replicas.container.test.ts` drives the whole path through the public
API: sign-in, an org, the device registration, the UI action, then the kernel's own fanout and
delivery jobs.

## Host setup (a CI job)

Linux with cgroup v2 (GitHub's `ubuntu-24.04`), Docker for the test containers, and a second,
dedicated dockerd with user namespace remapping. Core's `.github/workflows/isolation-load.yml` is
the reference; the essential steps:

```yaml
env:
  ENGINE_SOCKET: /run/cil-docker/docker.sock
  STATE_DIRECTORY: /srv/cil-state
steps:
  # A second dockerd next to the runner's: its own socket (group docker, which the runner user is
  # in), data root, exec root, containerd namespaces and bridge, userns-remap, systemd cgroups.
  - name: Start the dedicated user-namespaced Engine
    shell: bash
    run: |
      sudo mkdir -p /etc/cil-docker /var/lib/cil-docker /run/cil-docker
      sudo chmod 755 /run/cil-docker
      sudo ip link add cil0 type bridge
      sudo ip addr add 10.213.0.1/24 dev cil0
      sudo ip link set cil0 up
      sudo tee /etc/cil-docker/daemon.json >/dev/null <<'JSON'
      {
        "userns-remap": "default",
        "hosts": ["unix:///run/cil-docker/docker.sock"],
        "group": "docker",
        "data-root": "/var/lib/cil-docker",
        "exec-root": "/run/cil-docker/exec",
        "pidfile": "/run/cil-docker/docker.pid",
        "containerd-namespace": "cil",
        "containerd-plugins-namespace": "cil-plugins",
        "exec-opts": ["native.cgroupdriver=systemd"],
        "bridge": "cil0",
        "iptables": false,
        "ip6tables": false,
        "ip-masq": false,
        "features": { "containerd-snapshotter": false }
      }
      JSON
      sudo sh -c 'dockerd --config-file /etc/cil-docker/daemon.json >"$1" 2>&1 &' sh /tmp/cil-dockerd.log
      for _ in $(seq 1 60); do
        docker -H "unix://$ENGINE_SOCKET" info >/dev/null 2>&1 && break
        sleep 1
      done
  # Owned by the user running the tests (the guard runs as that user), no group or other write.
  - name: Prepare the guard state directory
    shell: bash
    run: |
      sudo mkdir -p "$STATE_DIRECTORY/stage" "$STATE_DIRECTORY/binds"
      sudo chown -R "$(id -u):$(id -g)" "$STATE_DIRECTORY"
      chmod 755 "$STATE_DIRECTORY" "$STATE_DIRECTORY/stage" "$STATE_DIRECTORY/binds"
  - run: pnpm exec vitest run test/isolated
    env:
      ISOLATION_ENGINE_SOCKET: ${{ env.ENGINE_SOCKET }}
      ISOLATION_STATE_DIRECTORY: ${{ env.STATE_DIRECTORY }}
```

The stack pulls the runtime image on both daemons itself (the dedicated Engine through its socket,
the default daemon through testcontainers); a job may pre-pull `ISOLATION_RUNTIME_IMAGE` to cache
it. Do not reuse the dedicated Engine for anything else: the guard is the only client that launches
on it. Tests in one process may share a stack (each kernel gets its own database); stacks never
share a state directory.

## Limits

- Creating a container on more than one network at once (HAProxy's internal and front networks)
  needs Docker Engine 25 or later on the default daemon; an older Engine refuses it and the stack
  fails to start (fail closed), never falling back to a wider network.

- `startIsolatedTestKernel` runs one kernel in process; `startIsolatedDualReplica` runs two in
  child processes, whose kernels a test reaches only over HTTP and the handle's operations.
- The runtime image is the core release's (the `apps/capybara` version at this package's release):
  the guard and the sandbox entry come from it, the kernel from `@capybara-hq/kernel`, which this
  package depends on at the exact version of its release.
