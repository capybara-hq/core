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
const kernel = await startIsolatedTestKernel({ stack, extensions: [file] });
await expectIsolated(kernel, "my-plugin");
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
    package (synced at release, it cannot drift). An image ID of an image loaded there works too
    when the default daemon holds its tag (a runtime built from a core checkout);
  - runs the Engine guard from that image on the default Docker daemon, as compose's
    `extension-engine-guard` does: entry point `/app/dist/extensions/isolated/engine-proxy-main.js`,
    the tests' user with the Engine socket's group, read-only root, no capabilities, the Engine socket
    and the state directory bound in;
  - runs HAProxy with the Engine API policy (`isolation/extension-engine-proxy.haproxy.cfg`, a
    byte-identical copy of core's `docker/extension-engine-proxy/haproxy.cfg`) in front of the guard
    on a private network, and waits until the Engine answers through both;
  - unless `postgres: false`, starts a PostgreSQL whose Unix socket the isolated lanes reach.
- `startIsolatedTestKernel({ stack, extensions, admission?, net?, config?, redisUrl?, postgres?, log? })`
  starts an in-process kernel with `extensionHost.isolation` from the stack and the archives as
  config-declared extensions, **without** `KERNEL_FIXTURE_TRUST`, on a fresh database prepared for
  split roles with row-level security enforced and each plugin's own login. A plugin the kernel
  would not isolate fails the start, as in production.
  - `admission`: per plugin, `pushProviderFixture` / `identitySourceFixture` admit
    `push-provider@1` / `identity-source@1` isolated before the catalog marks them isolatable;
    `browserFullAccess` lets a client entry run in the page beside an isolated server. Nothing widens
    the server realm.
  - `net`: `{ hosts: { "api.vendor.example": ["127.0.0.1"] }, ca }` maps reviewed hostnames to
    local fakes (and their TLS CA) for `ctx.net`, the identity broker and push egress; every other
    destination follows the ordinary checks.
- `expectIsolated(kernel, plugin)` fails unless the kernel's supervisor probe passed (the checks
  behind `GET /api/v1/admin/extension-isolation`) and the instance serving `plugin` runs in isolated
  lanes; `executionTierOf(kernel, plugin)` returns `isolated`, `in_process` (full access) or
  `not_loaded`. Both read the serving instance, the runtime fact for config archives and installs
  alike.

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

- One in-process kernel per call; dual replicas and fence or revocation hooks are not here yet.
- The runtime image is the core release's (the `apps/capybara` version at this package's release):
  the guard and the sandbox entry come from it, the kernel from the installed `@capybara-hq/kernel`.
