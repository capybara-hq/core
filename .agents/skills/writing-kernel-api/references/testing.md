# writing-kernel-api: Testing Kernel Code and APIs

Part of [SKILL.md](../SKILL.md).

## Tests

Kernel tests start the real application with the helpers in `packages/kernel/test/helpers/runs.ts`: `startKernel(config, opts)` returns a `TestKernel` `{ app, http, port, close() }` (`port` is undefined after `close()`), `buildKernel` one that is built but not started (`start()` runs the production start). Reach a service with `k.app.get(Class)` (tokens: `k.app.get(REDIS)`; the logger is `k.app.get<KernelLogger>(KERNEL_ROOT_LOGGER)`, since the transient `KERNEL_LOGGER` cannot be resolved with `get`); `k.http.inject()` is Fastify light-my-request (no port), with the cookie jar from `packages/kernel/test/helpers/http.ts`:

```ts
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
    }),
  );
}, 120_000);
afterAll(async () => {
  await k?.close();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

it("is rejected when not logged in and allowed after login", async () => {
  expect((await k.http.inject({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(401);
  await k.app.get(AccountsService).createLocal({ login: "u", displayName: "U", password: "pw-long-enough" });
  const req = asUser(k.http, cookieJar()); // sends the cookie and X-Capybara-Csrf: 1, collects set-cookie
  const login = await req({ method: "POST", url: "/api/v1/auth/login", payload: { login: "u", password: "pw-long-enough" } });
  expect(login.statusCode).toBe(200);
  expect((await req({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(200);
});
```

Key points:

- **Test seams (decision R22)**: `KernelAppOptions.overrides` is for the kernel's own tests only. It takes values for the named seam tokens of `KernelOverride` (`src/overrides.ts`: `AGENT_LOOP_FACTORY`, `RUN_HOOKS`, `EVAL_REPLAY_HOOKS`, `TOOL_PIPELINE_HOOKS`, shorter timings such as `BOOTSTRAP_LOCK_TTL`, `EMBED_TOKEN_CLOCK`, `APP_INTERCEPTOR`) and refuses any other token when the application is built, so no domain class can be replaced. A new seam is an optional provider (`@Optional() @Inject(TOKEN)`, production default when absent) added to `KernelSeams` and its token tuple (a compile-time check ties the two); never a mutable public field. The tokens are not exported from the package, and `@capybara-hq/testing`'s `startTestKernel` takes no overrides: extension and plugin tests drive a real kernel through `startTestKernel` / `createDualReplicaHarness`.
- Unit tests that need a few providers without an application build them by hand through the test helpers (`test/helpers/database.ts` `databaseHandles(pool, log)`, `accountsFor`, …); tests are outside the `kc-wiring` scan, production code is not.
- When asserting errors, assert both the status code and `error.code`.
- Every new endpoint covers at least: not logged in, insufficient role / non-member (404), service token (if it has `@OrgAction`), validation failure, success path.
- For concurrency and cross-replica behavior (races, immediate invalidation on another replica after logout and so on) use `createDualReplicaHarness` from `@capybara-hq/testing` (the `config` option deep-merges kernel config, e.g. `{ auth: { cookieSecure: false } }`); see `packages/testing/test/m1-acceptance.test.ts`.
- A cron or processor test asserts on the worker role's application (`roles: ["worker"]`); `test/lifecycle/roles.test.ts` pins which providers each role builds.
