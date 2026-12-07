import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kysely } from "kysely";
import { afterEach, expect, it, vi } from "vitest";
import type { ChildBrokerCall } from "../../src/extensions/isolated/child-protocol.js";
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc.js";

let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function fixture(
  code: string,
  reply: ChildBrokerCall = async () => "result",
  options: Parameters<typeof createChildSession>[2] = {},
) {
  root = await mkdtemp(join(tmpdir(), "cap-isolated-child-test-"));
  await writeFile(join(root, "index.mjs"), code);
  const broker = vi.fn(reply);
  const session = createChildSession(root, broker, options);
  return { ...session, broker };
}

const signal = new AbortController().signal;
const initialize = {
  entry: "index.mjs",
  nonce: "bootstrap-ticket",
  mode: "deployment",
};

it("registers callback descriptors and scopes broker calls to one invocation", async () => {
  const { handle, broker } = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["echo"] },
      setup(ctx) {
        const configAtSetup = ctx.config;
        ctx.tools.register({name: "echo", description: "Echo", inputSchema: {}},
          async (input, call) => {
            const value = await ctx.kv.get("current");
            return {
              value, configAtSetup, config: ctx.config, callConfig: call.config,
              signalAborted: call.signal.aborted, input
            };
          });
      }
    };
  `);
  expect(await handle("initialize", initialize, signal)).toMatchObject({
    nonce: "bootstrap-ticket",
    manifest: { name: "test-plugin" },
    callbacks: [{ kind: "tool", id: "tool:echo", spec: { name: "echo" } }],
  });
  expect(
    await handle(
      "invoke",
      {
        callback: "tool:echo",
        invocation: "invocation-ticket",
        args: ["question", {}],
        config: { example: true },
      },
      signal,
    ),
  ).toEqual({
    configAtSetup: {},
    config: { example: true },
    callConfig: { example: true },
    signalAborted: false,
    input: "question",
    value: "result",
  });
  expect(broker).toHaveBeenCalledWith(
    "broker.kv.get",
    {
      invocation: "invocation-ticket",
      args: ["current"],
    },
    { signal: expect.any(AbortSignal) },
  );
});

it("runs a counter provider in the org child with the invocation's effective config", async () => {
  const { handle } = await fixture(
    `
    export default {
      name: "test-counter", version: "1.0.0", sdk: "*", provides: ["counter@1"],
      setup(ctx) {
        ctx.provide("counter@1", {
          readUsageCounters({orgId, days, config, signal}) {
            signal.throwIfAborted();
            return [{ day: days[0].day, metric: "messages", unit: "count",
              count: orgId === "org-a" ? config.count : 0, observedAt: days[0].from }];
          }
        });
      }
    };
  `,
    undefined,
    { postgresDir: "/gate" },
  );
  expect(
    await handle(
      "initialize",
      {
        ...initialize,
        mode: "org",
        orgId: "org-a",
        db: { login: "counter", url: "postgresql://counter@localhost/db?host=%2Fgate" },
      },
      signal,
    ),
  ).toMatchObject({ callbacks: [{ kind: "usage-counter", id: "usage-counter.read" }] });
  const first = {
    day: "2026-12-08",
    from: "2026-12-08T00:00:00.000Z",
    to: "2026-12-09T00:00:00.000Z",
  };
  expect(
    await handle(
      "invoke",
      {
        callback: "usage-counter.read",
        invocation: "counter-ticket",
        args: [{ orgId: "org-a", tz: "UTC", days: [first] }],
        config: { count: 12 },
      },
      signal,
    ),
  ).toEqual([
    {
      day: first.day,
      metric: "messages",
      unit: "count",
      count: 12,
      observedAt: first.from,
    },
  ]);
  await expect(
    handle(
      "invoke",
      {
        callback: "usage-counter.read",
        invocation: "different-org-ticket",
        args: [{ orgId: "org-b", tz: "UTC", days: [first] }],
        config: { count: 20 },
      },
      signal,
    ),
  ).rejects.toThrow("does not match the organization lane");
});

it("keeps bootstrap separate from invocation and rejects writable setup capabilities", async () => {
  const { handle, broker } = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      async setup(ctx) {
        await ctx.kv.set("bad", "value", { ttlSeconds: 60 });
      }
    }
  `);
  await expect(
    handle("initialize", { ...initialize, mode: "registration" }, signal),
  ).rejects.toMatchObject({ code: "setup_failed" });
  expect(broker).not.toHaveBeenCalled();
  await expect(handle("initialize", initialize, signal)).rejects.toThrow("already");
});

it("refuses policy hook registration and a database endpoint outside an org lane", async () => {
  const first = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { hooks: ["model.request"], policyHooks: ["model.request"] },
      setup(ctx) { ctx.hooks.on("model.request", () => undefined, { mode: "policy" }); }
    }
  `);
  try {
    await expect(first.handle("initialize", initialize, signal)).rejects.toMatchObject({
      code: "initialization_failed",
    });
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
  }
  const second = await fixture("export default {}");
  await expect(
    second.handle(
      "initialize",
      {
        ...initialize,
        db: { login: "test_plugin", url: "postgres://test_plugin" },
      },
      signal,
    ),
  ).rejects.toMatchObject({ code: "initialization_failed" });
  if (root) await rm(root, { recursive: true, force: true });
  // the gate authenticates upstream: an endpoint carrying a password is refused outright
  const third = await fixture("export default {}");
  await expect(
    third.handle(
      "initialize",
      {
        ...initialize,
        mode: "org",
        orgId: "org-a",
        db: { login: "test_plugin", url: "postgres://test_plugin:password@localhost/db" },
      },
      signal,
    ),
  ).rejects.toMatchObject({ code: "initialization_failed" });
});

it("expires broker authority when the callback returns", async () => {
  const { handle, broker } = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["schedule", "flush"] },
      setup(ctx) {
        let release;
        const wait = new Promise(resolve => { release = resolve; });
        let late;
        ctx.tools.register({name: "schedule", description: "Schedule", inputSchema: {}},
          async () => { late = wait.then(() => ctx.kv.get("late")).catch(error => error.message); });
        ctx.tools.register({name: "flush", description: "Flush", inputSchema: {}},
          async () => { release(); return late; });
      }
    };
  `);
  await handle("initialize", initialize, signal);
  await handle(
    "invoke",
    { callback: "tool:schedule", invocation: "one", args: [null, {}] },
    signal,
  );
  expect(
    await handle("invoke", { callback: "tool:flush", invocation: "two", args: [null, {}] }, signal),
  ).toContain("outside an invocation");
  expect(broker).not.toHaveBeenCalled();
});

it("limits setup checks to header-free typed HEAD probes", async () => {
  const { handle, broker } = await fixture(
    `
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { setupChecks: ["probe"] },
      setup(ctx) {
        ctx.setup.check("probe", {
          place: "extension-deployment",
          async run({ mode }) {
            const result = await ctx.net.fetch("https://example.test/health", { method: mode });
            return { status: result.status };
          },
        });
      },
    };
  `,
    async () => ({ status: 204 }),
  );
  await handle("initialize", { ...initialize, mode: "setupCheck" }, signal);
  const invoke = (method: string) =>
    handle(
      "invoke",
      {
        callback: "setup.check:probe",
        invocation: "probe",
        args: [{ mode: method }],
      },
      signal,
    );
  await expect(invoke("GET")).rejects.toThrow("HEAD probes");
  expect(broker).not.toHaveBeenCalled();
  await expect(invoke("HEAD")).resolves.toEqual({ status: 204 });
  expect(broker).toHaveBeenCalledWith(
    "broker.net.probe",
    {
      invocation: "probe",
      args: ["https://example.test/health"],
    },
    { signal: expect.any(AbortSignal) },
  );
});

it("pulls binary network chunks only as the callback consumes them", async () => {
  let reads = 0;
  const { handle, broker } = await fixture(
    `
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["fetch"] },
      setup(ctx) {
        ctx.tools.register({name: "fetch", description: "Fetch", inputSchema: {}},
          async () => {
            const response = await ctx.net.fetch("https://example.test");
            return { data: await response.text() };
          });
      },
    };
  `,
    async (method) => {
      if (method === "broker.net.fetch")
        return { status: 200, statusText: "OK", headers: [], stream: "reader" };
      if (method === "broker.net.read")
        return reads++ === 0
          ? new RpcByteChunk({ done: false }, new TextEncoder().encode("chunk"))
          : { done: true };
      throw new Error("Unexpected method");
    },
  );
  await handle("initialize", initialize, signal);
  expect(broker).not.toHaveBeenCalled();
  await expect(
    handle(
      "invoke",
      {
        callback: "tool:fetch",
        invocation: "fetch",
        args: [null, {}],
      },
      signal,
    ),
  ).resolves.toEqual({ data: "chunk" });
  expect(broker.mock.calls.map(([method]) => method)).toEqual([
    "broker.net.fetch",
    "broker.net.read",
    "broker.net.read",
  ]);
});

it("ties a storage upload chunk to its invocation and upload handle", async () => {
  const { handle, broker } = await fixture(
    `
      export default {
        name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
        permissions: { tools: ["upload"] },
        setup(ctx) {
          ctx.tools.register({name: "upload", description: "Upload", inputSchema: {}},
            async () => ctx.storage.put("org", "key", new Uint8Array([1, 2, 3]), { contentType: "application/octet-stream" }));
        },
      };
    `,
    async (method) => (method === "broker.storage.openPut" ? "upload-channel" : null),
  );
  await handle("initialize", initialize, signal);
  await handle(
    "invoke",
    {
      callback: "tool:upload",
      invocation: "upload-invocation",
      args: [null, {}],
    },
    signal,
  );
  const writes = broker.mock.calls.filter(([method]) => method === "broker.storage.write");
  expect(writes).toHaveLength(1);
  expect(writes[0]?.[1]).toEqual(
    new RpcByteChunk(
      {
        invocation: "upload-invocation",
        args: ["upload-channel"],
      },
      new Uint8Array([1, 2, 3]),
    ),
  );
  expect(broker.mock.calls.map(([method]) => method)).toEqual([
    "broker.storage.openPut",
    "broker.storage.write",
    "broker.storage.finishPut",
  ]);
});

it("propagates caller cancellation into an active broker operation", async () => {
  const caller = new AbortController();
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { handle } = await fixture(
    `
      export default {
        name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
        permissions: { tools: ["look-up"] },
        setup(ctx) {
          ctx.tools.register({name: "look-up", description: "Look up", inputSchema: {}},
            () => ctx.kv.get("active"));
        },
      };
    `,
    async (_method, _payload, { signal: brokerSignal }) =>
      new Promise((_, reject) => {
        brokerSignal.addEventListener("abort", () => reject(brokerSignal.reason), { once: true });
        entered();
      }),
  );
  await handle("initialize", initialize, signal);
  const called = handle(
    "invoke",
    {
      callback: "tool:look-up",
      invocation: "active",
      args: [null, {}],
    },
    caller.signal,
  );
  await ready;
  const refusal = expect(called).rejects.toThrow("Caller cancelled");
  caller.abort(new Error("Caller cancelled"));
  await refusal;
});

// collab and todo keep ctx.db (and kv) from setup, as they do in process (prod rc.181 incident)
const keepsHandles = `
  export default {
    name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
    permissions: { tools: ["query"] },
    setup(ctx) {
      const db = ctx.db;
      const kv = ctx.kv;
      let early;
      try { db.selectFrom("items"); } catch (error) { early = error.message; }
      ctx.tools.register({name: "query", description: "Query", inputSchema: {}}, async () => {
        let sql;
        try { sql = db.selectFrom("items").selectAll().compile().sql; } catch (error) { sql = error.message; }
        return { early, sql, value: await kv.get("key") };
      });
    }
  };
`;

it("lets setup keep ctx.db and broker capabilities and resolves them inside a call", async () => {
  const { handle } = await fixture(keepsHandles, async () => "kept", { postgresDir: "/gate" });
  await handle(
    "initialize",
    {
      ...initialize,
      mode: "org",
      orgId: "org-a",
      db: { login: "test_plugin", url: "postgresql://test_plugin@localhost/db?host=%2Fgate" },
    },
    signal,
  );
  const result = await handle(
    "invoke",
    { callback: "tool:query", invocation: "one", args: [null, {}] },
    signal,
  );
  expect(result).toEqual({
    early: expect.stringContaining("only while the extension handles a call"),
    sql: 'select * from "plugin_test_plugin"."items"',
    value: "kept",
  });
});

it("refuses ctx.db in a call that runs without an organization", async () => {
  const { handle } = await fixture(keepsHandles);
  await handle("initialize", initialize, signal);
  expect(
    await handle("invoke", { callback: "tool:query", invocation: "one", args: [null, {}] }, signal),
  ).toMatchObject({ sql: expect.stringContaining("runs without an organization") });
});

it("returns a fixed category when extension setup throws a secret", async () => {
  const secret = "fixture-setup-secret";
  const { handle } = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      setup() { throw new TypeError(${JSON.stringify(secret)}); }
    };
  `);
  await expect(handle("initialize", initialize, signal)).rejects.toMatchObject({
    code: "setup_failed",
    message: "Isolated extension setup failed",
  });
});

it("keeps the setup handle inspectable and a Kysely instance outside a call", async () => {
  const seen: Record<string, unknown> = {};
  (globalThis as { capybaraProbe?: Record<string, unknown> }).capybaraProbe = seen;
  const { handle } = await fixture(`
    import { inspect } from "node:util";
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      setup(ctx) {
        const db = ctx.db;
        Object.assign(globalThis.capybaraProbe, {
          db,
          hasThen: "then" in db,
          symbol: Symbol.iterator in db,
          inspected: inspect(db),
          logged: String(Object.prototype.toString.call(db)),
        });
      }
    };
  `);
  try {
    await handle("initialize", initialize, signal);
  } finally {
    delete (globalThis as { capybaraProbe?: unknown }).capybaraProbe;
  }
  expect(seen.db).toBeInstanceOf(Kysely);
  expect(seen).toMatchObject({ hasThen: false, symbol: false, inspected: expect.any(String) });
});
