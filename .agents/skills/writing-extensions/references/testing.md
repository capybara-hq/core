# Writing extensions: Dual-replica test template

Part of [SKILL.md](../SKILL.md).

## Test template (dual-replica)

Use `createDualReplicaHarness` from `@capybara-hq/testing`: two **independent child-process** replicas, with requests strictly alternating (the 1st, 3rd, 5th… go to replica 0). Anything that puts state in process memory is bound to fail here.

```ts
import { fileURLToPath } from "node:url";
import { createDualReplicaHarness, type Harness, startTestPostgres } from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";

const PLUGIN = fileURLToPath(new URL("../src/index.ts", import.meta.url));
let pgc: Awaited<ReturnType<typeof startTestPostgres>>;
const harnesses: Harness[] = [];

beforeAll(async () => { pgc = await startTestPostgres(); });
afterEach(async () => { await Promise.all(harnesses.splice(0).map((h) => h.stop())); });
afterAll(async () => { await pgc?.stop(); });

it("alternating requests to the two replicas give a consistent result", async () => {
  const h = await createDualReplicaHarness({
    extensions: [PLUGIN],
    pgUrl: pgc.url,
    extensionConfig: { "my-plugin": { step: 2 } }, // optional: deployment-level config
  });
  harnesses.push(h);
  for (let i = 0; i < 5; i++) await h.request("/plugins/my-plugin/inc", { method: "POST" });
  const r = await h.request("/plugins/my-plugin/count");
  expect(((await r.json()) as { count: number }).count).toBe(10);
});
```

Key points: the return value of `h.request` carries `replica` (0 / 1, taken from the response header `x-capybara-replica`; the harness sets `http.replicaId` on each replica); when you `fetch` a specific replica directly by `h.replicas[i].port`, use `replicaOf(res)` to confirm where it landed (such as an SSE long connection). `h.kill(i)` sends SIGKILL to replica i to simulate a hard crash (afterwards requests sent to it through `h.request` throw), used to test "the other replica takes over". The `config` option deep-merges extra kernel config into both replicas (such as `config: { auth: { cookieSecure: false } }`, passed over IPC); each harness comes with its own Redis container, and `stop()` when done; passing `pgUrl` (an admin connection string) lets several harnesses reuse the same PG container; queue jobs run asynchronously, so when asserting, poll until the expected value arrives, do not just `sleep` a fixed time; test files go in the extension root's `test/` directory (`pnpm test` collects them). **When running a single test, run it from the repository root** with `pnpm exec vitest run <path>`, and do not use `pnpm --filter <package> exec vitest`: the root config provides the `@capybara-hq/source` condition, which dual-replica tests need to load the extension from source (`src/index.ts`) and to resolve the relative `.js` paths it imports; otherwise the child-process replicas fail to load. In a plugin repository that installs core from npm, the replicas load a TypeScript entry (the plugin's `src/index.ts`, `fakeExtensionEntry(...)`) under tsx that `@capybara-hq/testing` ships, so no `NODE_OPTIONS` loader is needed (plugin-tools README, "Testing plugins against the published kernel").

**Through a real kernel** (sign-in, orgs, agents, conversations driven by model-fake): `@capybara-hq/testing` also has `startTestKernel(testKernelConfig(urls, { extensions }), { resolveFrom })` for one in-process kernel (a `TestKernel` `{ app, http, port, close() }`: `k.http.inject` and the helpers below (a plugin test cannot import kernel classes, so `k.app.get(Class)` is for core's own tests), `port` undefined after `close()`; it takes no `overrides`, which are the kernel's own test seams), `createLocalAccount`, `login`, `joinOrg`, `createOrg` / `createAgent` / `createConversation` / `postMessage`, `eventsOf` / `waitForEvent` / `waitForTerminal` / `waitFor`, `cardRecorded`, `truncateTables`, `openSse`, `pidOwningLocalPort`, `createDb` + `kernelDb` (the kernel's tables, typed) and kernel texts to assert on (`UNKNOWN_RESULT_TEXT`, the sandbox notices, queue names). Load model-fake by package name (`"@capybara-hq/plugin-model-fake"`, a devDependency of the plugin) with `resolveFrom` set to the plugin directory; `model-fake`'s `tool:<key>:<json>` message makes the model call a tool. A plugin test imports only the SDK, `@capybara-hq/plugin-client` (and its `/testing` fake host), `@capybara-hq/testing`, model-fake and the plugin's own files (`pnpm check`, rule `plugin-test-imports`, also applied by `capybara-plugin check` in the plugins repository), so whatever a plugin's kernel-level test needs from the kernel must be exported by `@capybara-hq/testing`: removing or changing one of these helpers breaks the official plugins' tests. In core the kernel side runs on the fake extensions (`fakeExtensionEntry(name)`, `packFixture(name, outDir)` for a real tgz); the official plugins' kernel-level tests are in capybara-hq/plugins.

Shared test containers: the root vitest config's node project has a `globalSetup`
(`@capybara-hq/testing/global-setup`) that starts one PostgreSQL 17 and one Valkey per run. There
`startTestPostgres()` returns a fresh random database on the shared server (`stop()` drops it), and a
harness without `pgUrl` also uses it. Redis stays one container per caller by default, because bus
channels ignore the database number; pass `startTestRedis({ shared: true })` (a logical database of the
shared Valkey, `stop()` = `FLUSHDB`) only in files where nothing subscribes to the bus (no kernel, no
extension host loading subscribing extensions). Never query cluster-wide views (`pg_stat_activity`,
`pg_locks`) without filtering to `current_database()`. `CAPYBARA_TEST_NO_SHARED=1` restores per-file
containers for debugging. Under the globalSetup at most 4 containers start at once across the run
(`CAPYBARA_TEST_CONTAINER_STARTS` changes it; slots live in the shared Valkey): unthrottled, a full run
overloads Docker Desktop and testcontainers' fixed 30 s port-bind wait times out.
