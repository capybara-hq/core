# @capybara-hq/testing

Test helpers for [Capybara](https://github.com/capybara-hq/core) extensions and the kernel: PostgreSQL / Valkey / S3 test containers,
a dual-replica harness that runs two kernel replicas against the same database and Redis, and fake
third-party servers (model providers, MCP, OpenAPI, OAuth, Slack, Lark and others). Use it as a
devDependency in an extension's tests; it needs Docker.

```bash
npm install --save-dev @capybara-hq/testing
```

- Fake extensions, one or more per extension point (connector, object store, tools and views,
  storage use, embeds, bootstrap model provider and object store, a dependency pair, a whole IM
  platform), live in
  `fixtures/extensions/<name>` in the plugin pack layout; `packFixture(name, outDir)` packs one
  into a plugin tgz (needs the optional peer `@capybara-hq/plugin-tools` installed), `fakeExtensionEntry(name)` gives its
  `src/index.ts` for loading by path (in `createDualReplicaHarness` wherever this package is
  installed; in an in-process kernel when vitest transforms the kernel). A test that edits a fake before packing
  (bump the version, add a migration) packs a copy of `fakeExtensionDir(name)` instead, e.g. with
  the kernel tests' `packPluginDir(fakeExtensionDir("fake-tools-ui"), edit)`, which copies the
  directory to a temp dir and runs `edit` on the copy.
- Kernel-level helpers for an extension's own tests: `startTestKernel(testKernelConfig(urls, {
  extensions }))` for one in-process kernel, accounts and sign-in (`createLocalAccount`, `login`,
  `joinOrg`), orgs, agents, conversations and messages, event waits (`eventsOf`, `waitForTerminal`),
  `openSse`, `truncateTables`, `pidOwningLocalPort`, and the kernel's `createDb` / `kernelDb`. With
  these a plugin's tests import only the SDK and this package (plus model-fake, the scripted model
  provider, to drive agent runs).
- Every kernel these helpers start (`startTestKernel` with `testKernelConfig`, the dual-replica
  replicas, the isolation-load replicas) listens on loopback only (`http.host` 127.0.0.1). A test
  that reaches a kernel from elsewhere, such as a container, sets `http: { host: "0.0.0.0" }` (or
  `config: { http: { host } }` for the dual-replica harness).
- `createDualReplicaHarness` starts each replica as a plain `node` child process. When an entry of
  `extensions` is a TypeScript file (the plugin under test's `src/index.ts`, whose imports say
  `./x.js`, or `fakeExtensionEntry(name)`), the replicas run under tsx, a dependency of this
  package, resolved from it; no `NODE_OPTIONS` loader is needed. Packed plugins and package names
  load in plain Node, as in production.
- `@capybara-hq/testing/isolation` runs packed plugins on the real isolated extension tier
  (`startIsolationStack`, `startIsolatedTestKernel`, `expectIsolated`): the Engine guard from the
  release's runtime image, HAProxy and a dedicated user-namespaced Docker Engine, never fixture
  trust. Host setup and details: `isolation/README.md` in this package.
- How extension tests are written: "Test template (dual-replica)" in
  [.agents/skills/writing-extensions](https://github.com/capybara-hq/core/tree/main/.agents/skills/writing-extensions).
- The repository: [capybara-hq/core](https://github.com/capybara-hq/core).

Capybara is on 0.x: these helpers may change in breaking ways between minor versions.

## License

[Apache-2.0](https://github.com/capybara-hq/core/blob/main/LICENSE). See `NOTICE`.

## Testing channel transports

Use fixture credentials only. Never use real tokens with a channel fixture pin.
The fake server receives credentials over unencrypted loopback HTTP.

For a trusted source fixture, pass `channelFixture: { plugin, version, entry, origin }` as a
test option to `startTestKernel` or the dual-replica harness. Use the absolute entry filename
from `extensions` and the fake server's exact `http://127.0.0.1:<port>` origin without a path.
Each replica pins the loaded setup function. Deployment config alone cannot enable the pin.
Installed packages and isolated revisions cannot use this transport.

## Sensitive permissions in source fixture tests

Use only fake credentials and a disposable database. A trusted test may pass
`sourceFixtureGrant: { entry, plugin, version, expectedKeys }` to `startTestKernel` or the
dual-replica harness. Use the exact absolute filename from `extensions` and a fixed list of
reviewed sensitive permission keys. Never derive that list from the plugin under test.
Both symbol checks, the local module identity, and the entire sensitive key list must match.
The grant uses a distinct test revision and the automatic test authority. Configured archives,
bootstrap and catalog installs, and isolated revisions cannot use it. Production entry points
do not forward the test symbol.

## Model provider conformance

`describeModelProviderConformance(name, setup)` accepts an async factory for an in-process
provider or an isolated target object. In a plugin's `test/isolated/*.isolated.test.ts`,
`runModelProviderConformance(target)` registers the isolated suite using the plugin name.
Set `log: { level: "warn", write: (line) => console.warn(line) }` on a packed target to receive JSON kernel logs from both tiers. Both are silent by default.

```ts
runModelProviderConformance({
  plugin: "example",
  dir: fileURLToPath(new URL("../../", import.meta.url)),
  trustedOrigins: ["https://api.example.org"],
  config: { baseUrl: "https://api.example.org/v1", models: [{ id: "chat" }] },
  model: "chat",
  expect: { thinking: false, caching: true },
  upstream: { hosts: ["api.example.org"], routes: exampleRoutes() },
});
```

For configured endpoints, `trustedOrigins` grants each test org only the listed exact HTTPS origins
before enablement on both tiers. Omit paths, trailing slashes, credentials, queries and wildcards.

The harness packs the directory and grants only the named model fixture admission. It reads
`credentialPlacements` from the archive. Leave secret fields out of `config`. The kernel supplies
synthetic credentials at the reviewed destinations. OpenSSL creates a short-lived TLS certificate
for the fake model server. Omit `upstream` for a self-contained provider. The suite skips without
the Linux isolation profile described in [isolation/README.md](isolation/README.md).
Set `CAPYBARA_TEST_REQUIRE_ISOLATION=1` to fail instead.

For live comparisons use only a trusted plugin. The control has full process access.
`compareModelProviderTiers({ plugin, dir, config, credentialEnv, cases })` packs once and runs
the same ordered cases on both tiers. The control approves a required offline bootstrap pin
through the operator CLI with server full access. Both tiers check their running archive and
grant against the same SHA-256 and SHA-512 digests. Pass environment variable names, e.g.
`credentialEnv: { apiKey: "CAPYBARA_TEST_EXAMPLE_API_KEY" }` or
`{ apiKeys: { primary: "CAPYBARA_TEST_PRIMARY_KEY" } }` for an endpoint map.
Each case is `{ kind, request }` with the SDK request for `chat`, `embedding` or
`image_generation`. Each output row has `inProcess` and `isolated`, each containing the terminal
result with usage or `{ errorKind }`. A result containing a supplied credential is withheld
as `redacted`. No command-line key arguments are supported.

For a fake HTTPS upstream, pass `{ hosts, routes }` as the second argument and set
`credentialEnv: {}`. Both tiers use the same fake server and synthetic credentials.

## Holding a replica's KV writes

Set `kvWriteFixture` to a plugin name in `createDualReplicaHarness`. Call
`const gate = await harness.holdKvWrites(index, key)` before triggering the write.
Omit the key to hold every write by that plugin on that replica. `await gate.wait()` observes
the first matching write before Redis receives it. `await gate.release()` resumes all held
writes. Killing the replica discards them. The gate requires fixture trust and uses parent IPC.
