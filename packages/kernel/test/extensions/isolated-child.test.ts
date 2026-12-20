import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kysely } from "kysely";
import { afterEach, expect, it, vi } from "vitest";
import type { ChildBrokerCall } from "../../src/extensions/isolated/child-protocol.js";
import {
  childFailureDetail,
  createChildSession,
} from "../../src/extensions/isolated/child-session.js";
import { deviceAccessInventory } from "../../src/extensions/isolated/codecs/device-access.js";
import { IsolatedLaneConfig } from "../../src/extensions/isolated/lane-config.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc.js";
import {
  childErrorDetail,
  decodeFrame,
  encodeFrame,
  frameError,
  IsolatedRpcError,
  readFrameHeader,
} from "../../src/extensions/isolated/rpc-frame.js";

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

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const signal = new AbortController().signal;
const fixtureConfigVersion = "fixture-config";
const prepareFixtureConfig = (
  handle: ReturnType<typeof createChildSession>["handle"],
  config: unknown = {},
  orgId?: string,
) => handle("config.prepare", { version: fixtureConfigVersion, config, retire: [], orgId }, signal);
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
  await prepareFixtureConfig(handle, { example: true });
  expect(
    await handle(
      "invoke",
      {
        callback: "tool:echo",
        invocation: "invocation-ticket",
        configVersion: fixtureConfigVersion,
        args: ["question", {}],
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

it("registers isolated policy hooks and refuses a database endpoint outside an org lane", async () => {
  const first = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { hooks: ["model.request"], policyHooks: ["model.request"] },
      setup(ctx) { ctx.hooks.on("model.request", () => undefined, { mode: "policy" }); }
    }
  `);
  try {
    await expect(first.handle("initialize", initialize, signal)).resolves.toMatchObject({
      callbacks: [{ kind: "hook.policy", mount: "model.request" }],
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

it("gives a failed initialize's reason as the error's detail, never in the error", async () => {
  // the lane start probe's manifest before #2245's fix: no `provides`
  const child = await fixture(
    'export default { name: "isolation-load-start-probe", version: "0.1.0", sdk: ">=0.0.0-0", setup() {} };',
  );
  const error = await child
    .handle("initialize", { entry: "index.mjs", nonce: "n", mode: "registration" }, signal)
    .catch((e: unknown) => e);
  expect(error).toMatchObject({ code: "initialization_failed" });
  expect((error as Error).message).not.toContain("provides");
  const detail = childFailureDetail(error);
  expect(detail).toContain('field "provides"');
  // the error frame carries it, and the kernel's side keeps it beside the closed error
  const bytes = encodeFrame(
    { v: 1, t: "error", id: 1, code: "initialization_failed", detail: detail as string },
    1 << 20,
    1 << 20,
  );
  const header = readFrameHeader(bytes.subarray(0, 4));
  const frame = decodeFrame(bytes.subarray(4, 4 + header.length), header.binary, 60_000);
  if (frame.t !== "error") throw new Error("not an error frame");
  const received = frameError(frame);
  expect(received.code).toBe("initialization_failed");
  expect(childErrorDetail(received)).toContain('field "provides"');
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
  await prepareFixtureConfig(handle);
  await handle(
    "invoke",
    {
      callback: "tool:schedule",
      invocation: "one",
      configVersion: fixtureConfigVersion,
      args: [null, {}],
    },
    signal,
  );
  expect(
    await handle(
      "invoke",
      {
        callback: "tool:flush",
        invocation: "two",
        configVersion: fixtureConfigVersion,
        args: [null, {}],
      },
      signal,
    ),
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
          async run({ mode, target, config, secretRef }) {
            const result = await ctx.net.fetch("https://example.test/health", { method: mode }, { secretRef });
            return { status: result.status, config, targetConfig: target.config };
          },
        });
      },
    };
  `,
    async () => ({ status: 204 }),
  );
  await handle("initialize", { ...initialize, mode: "setupCheck" }, signal);
  await prepareFixtureConfig(handle, { region: "one" });
  const invoke = (method: string, secretRef?: string) =>
    handle(
      "invoke",
      {
        callback: "setup.check:probe",
        invocation: "probe",
        configVersion: fixtureConfigVersion,
        args: [
          {
            mode: method,
            target: { kind: "extension-deployment", plugin: "test-plugin" },
            secretRef,
          },
        ],
      },
      signal,
    );
  await expect(invoke("GET")).rejects.toThrow("HEAD probes");
  await expect(invoke("HEAD", "opaque-reference")).rejects.toThrow("HEAD probes");
  expect(broker).not.toHaveBeenCalled();
  await expect(invoke("HEAD")).resolves.toEqual({
    status: 204,
    config: { region: "one" },
    targetConfig: { region: "one" },
  });
  expect(broker).toHaveBeenCalledWith(
    "broker.net.probe",
    {
      invocation: "probe",
      args: ["https://example.test/health"],
    },
    { signal: expect.any(AbortSignal) },
  );
});

it("lets a setup check ask the kernel to probe its identity policy, with no argument", async () => {
  const probe = {
    client: { status: "ok", code: "invalid_grant" },
    discovery: { status: "ok", code: "match", mismatched: [] },
  };
  const { handle, broker } = await fixture(
    `
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { setupChecks: ["client"] },
      setup(ctx) {
        ctx.setup.check("client", {
          place: "extension-deployment",
          async run() {
            const { client } = await ctx.net.probeIdentityPolicy();
            return { status: client.status };
          },
        });
      },
    };
  `,
    async () => probe,
  );
  await handle("initialize", { ...initialize, mode: "setupCheck" }, signal);
  await prepareFixtureConfig(handle, {});
  await expect(
    handle(
      "invoke",
      {
        callback: "setup.check:client",
        invocation: "probe",
        configVersion: fixtureConfigVersion,
        args: [{ target: { kind: "extension-deployment", plugin: "test-plugin" } }],
      },
      signal,
    ),
  ).resolves.toEqual({ status: "ok" });
  expect(broker).toHaveBeenCalledWith(
    "broker.net.probeIdentityPolicy",
    { invocation: "probe", args: [] },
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
  await prepareFixtureConfig(handle);
  expect(broker).not.toHaveBeenCalled();
  await expect(
    handle(
      "invoke",
      {
        callback: "tool:fetch",
        invocation: "fetch",
        configVersion: fixtureConfigVersion,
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
  await prepareFixtureConfig(handle);
  await handle(
    "invoke",
    {
      callback: "tool:upload",
      invocation: "upload-invocation",
      configVersion: fixtureConfigVersion,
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

it("lets go of the extension's ctx.signal after each callback and upload (plan 2.7a-4)", async () => {
  const { handle } = await fixture(
    `
      import { getEventListeners } from "node:events";
      export default {
        name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
        permissions: { tools: ["upload"] },
        setup(ctx) {
          ctx.tools.register({name: "upload", description: "Upload", inputSchema: {}},
            async () => {
              const before = getEventListeners(ctx.signal, "abort").length;
              for (let i = 0; i < 5; i++) {
                await ctx.storage.put("org", "key", new Uint8Array([i]), {
                  contentType: "application/octet-stream",
                  signal: ctx.signal,
                });
              }
              return { before, after: getEventListeners(ctx.signal, "abort").length };
            });
        },
      };
    `,
    async (method) => (method === "broker.storage.openPut" ? "upload-channel" : null),
  );
  await handle("initialize", initialize, signal);
  await prepareFixtureConfig(handle);
  const result = (await handle(
    "invoke",
    {
      callback: "tool:upload",
      invocation: "upload-listeners",
      configVersion: fixtureConfigVersion,
      args: [null, {}],
    },
    signal,
  )) as { before: number; after: number };
  expect(result.after).toBe(result.before);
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
  await prepareFixtureConfig(handle);
  const called = handle(
    "invoke",
    {
      callback: "tool:look-up",
      invocation: "active",
      configVersion: fixtureConfigVersion,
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
  await prepareFixtureConfig(handle, {}, "org-a");
  const result = await handle(
    "invoke",
    {
      callback: "tool:query",
      invocation: "one",
      configVersion: fixtureConfigVersion,
      args: [null, {}],
    },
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
  await prepareFixtureConfig(handle);
  expect(
    await handle(
      "invoke",
      {
        callback: "tool:query",
        invocation: "one",
        configVersion: fixtureConfigVersion,
        args: [null, {}],
      },
      signal,
    ),
  ).toMatchObject({ sql: expect.stringContaining("runs without an organization") });
});

it.each([
  ["dialIn", "setup_dial_in_unavailable"],
  ["devices", "setup_devices_unavailable"],
])(
  "names the unavailable ctx.%s group during isolated device provider setup",
  async (group, code) => {
    const { handle, broker } = await fixture(`
      export default {
        name: "test-device", version: "1.0.0", sdk: "*", provides: ["device-provider@2"],
        setup(ctx) {
          const service = ctx.${group};
          ctx.provide("device-provider@2", service);
        },
      };
    `);
    const error = await handle("initialize", { ...initialize, mode: "registration" }, signal).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code,
      message: `Isolated extension setup failed. ctx.${group} is unavailable in isolation. Do not read it during setup. Read it only when needed inside in-process provider methods.`,
    });
    expect(childFailureDetail(error)).toBeUndefined();
    expect(broker).not.toHaveBeenCalled();
  },
);

it("rejects free text on child-claimed setup group error frames", () => {
  for (const code of ["setup_dial_in_unavailable", "setup_devices_unavailable"]) {
    const body = Buffer.from(
      JSON.stringify({
        v: 1,
        t: "error",
        id: 1,
        code,
        detail: "fixture-setup-secret",
      }),
    );
    expect(() => decodeFrame(body, false, 60_000)).toThrow("Invalid isolated RPC frame");
  }
});

it("returns a fixed category when extension setup throws a secret", async () => {
  const secret = "fixture-setup-secret";
  const { handle } = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      setup() { throw new TypeError(${JSON.stringify(secret)}); }
    };
  `);
  const error = await handle("initialize", initialize, signal).catch((e: unknown) => e);
  expect(childFailureDetail(error)).toBeUndefined();
  expect(error).toMatchObject({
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
    await prepareFixtureConfig(handle);
  } finally {
    delete (globalThis as { capybaraProbe?: unknown }).capybaraProbe;
  }
  expect(seen.db).toBeInstanceOf(Kysely);
  expect(seen).toMatchObject({ hasThen: false, symbol: false, inspected: expect.any(String) });
});

it("validates each prepared config once and gives each invocation a separate deep copy", async () => {
  const { handle, close } = await fixture(`
    import { z } from ${JSON.stringify(import.meta.resolve("zod"))};
    let parses = 0;
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      config: {
        deployment: z.object({ nested: z.object({ value: z.string() }) })
          .superRefine(() => { parses++; })
      },
      permissions: { tools: ["echo"] },
      setup(ctx) {
        ctx.tools.register({name: "echo", description: "Echo", inputSchema: {}}, async (mutate, call) => {
          const snapshot = ctx.config.nested.value;
          if (mutate) call.config.nested.value = "mutated";
          return { snapshot, current: ctx.config.nested.value, parses };
        });
      }
    };
  `);
  await handle("initialize", initialize, signal);
  const prepare = (version: string, value: string, retire: string[] = []) =>
    handle("config.prepare", { version, config: { nested: { value } }, retire }, signal);
  const invoke = (version: string, mutate = false) =>
    handle(
      "invoke",
      { callback: "tool:echo", invocation: "echo", args: [mutate, {}], configVersion: version },
      signal,
    );
  try {
    await expect(prepare("first", "original")).resolves.toBeNull();
    await expect(invoke("first", true)).resolves.toEqual({
      snapshot: "original",
      current: "mutated",
      parses: 1,
    });
    await expect(invoke("first")).resolves.toEqual({
      snapshot: "original",
      current: "original",
      parses: 1,
    });
    await expect(prepare("second", "updated", ["first"])).resolves.toBeNull();
    await expect(invoke("first")).rejects.toMatchObject({ code: "refused" });
    await expect(invoke("second")).resolves.toEqual({
      snapshot: "updated",
      current: "updated",
      parses: 2,
    });
  } finally {
    await close();
  }
});

it("refuses the wrong org and oversized or invalid config without returning values or versions", async () => {
  const privateValue = "fixture-private-config-value";
  const version = "fixture-private-transport-version";
  const { handle, close, broker } = await fixture(
    `
    import { z } from ${JSON.stringify(import.meta.resolve("zod"))};
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      config: {
        deployment: z.object({ secret: z.string() }).superRefine(({ secret }) => {
          if (secret !== "accepted") throw new Error(secret);
        })
      },
      setup() {}
    };
  `,
    undefined,
    { postgresDir: "/gate" },
  );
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
  try {
    for (const [orgId, secret, code] of [
      ["org-b", "accepted", "refused"],
      ["org-a", privateValue.repeat(20_000), "invalid"],
      ["org-a", privateValue, "refused"],
    ]) {
      const result = await handle(
        "config.prepare",
        { orgId, version, config: { secret }, retire: [] },
        signal,
      ).catch((error: unknown) => error);
      expect(result).toMatchObject({ code });
      expect(String(result)).not.toContain(privateValue);
      expect(String(result)).not.toContain(version);
    }
    expect(broker).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});

it("shares preparation among concurrent calls and pins older snapshots until the calls settle", async () => {
  const prepared = deferred();
  const acknowledge = deferred();
  const peer = {
    call: vi.fn(async (_method: string, _frame: unknown) => {
      prepared.resolve();
      await acknowledge.promise;
      return null;
    }),
    close: vi.fn(),
  };
  const lane = new IsolatedLaneConfig(peer, "org-a");
  const old = { nested: { token: "fixture-old", region: "one" } };
  const oldStarted = deferred<string>();
  const finishOld = deferred();
  const first = lane.withVersion(old, signal, async (version) => {
    oldStarted.resolve(version);
    await finishOld.promise;
    return version;
  });
  await prepared.promise;
  const follower = lane.withVersion(
    { nested: { region: "one", token: "fixture-old" } },
    signal,
    async (v) => v,
  );
  expect(peer.call).toHaveBeenCalledTimes(1);
  acknowledge.resolve();
  const oldVersion = await oldStarted.promise;
  expect(await follower).toBe(oldVersion);

  const nextVersion = await lane.withVersion(
    { nested: { token: "fixture-new" } },
    signal,
    async (v) => v,
  );
  expect(nextVersion).not.toBe(oldVersion);
  expect(peer.call.mock.lastCall?.[1]).toMatchObject({ retire: [] });
  finishOld.resolve();
  await expect(first).resolves.toBe(oldVersion);

  expect(peer.call.mock.lastCall).toEqual([
    "config.retire",
    { orgId: "org-a", retire: [oldVersion] },
  ]);
  await lane.withVersion({}, signal, async (v) => v);
  expect(peer.call.mock.lastCall?.[1]).toMatchObject({ retire: [nextVersion] });
  expect(peer.call).toHaveBeenCalledTimes(4);
});

it("refuses an oversized outgoing config without sending a frame or reflecting its content", async () => {
  const peer = { call: vi.fn(), close: vi.fn() };
  const lane = new IsolatedLaneConfig(peer, "org-a");
  const invoke = vi.fn();
  const secret = "fixture-large-secret";
  const error = await lane
    .withVersion({ secret: secret.repeat(20_000) }, signal, invoke)
    .catch((error: unknown) => error);
  expect(error).toMatchObject({ code: "invalid" });
  expect(String(error)).not.toContain(secret);
  expect(invoke).not.toHaveBeenCalled();
  expect(peer.call).not.toHaveBeenCalled();
});

it("registers paging, search, and preview render and reads file bytes only through the preview pull", async () => {
  const { handle, broker } = await fixture(
    `
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*",
      provides: ["directory@1", "web-search@1", "file-preview@1"],
      setup(ctx) {
        ctx.provide("directory@1", {
          configured: async (config, present) => config.enabled && present.token,
          listMembers: async ({ cursor }) => ({ members: [], ...(cursor ? {} : { next: "next" }) }),
        });
        ctx.provide("web-search@1", {
          search: async () => { throw new Error("query canary"); },
        });
        ctx.provide("file-preview@1", {
          previewers: [{
            id: "text", title: { en: "Text", zh: "Text" },
            accepts: { extensions: ["txt"] }, maxBytes: 100,
            render: async (args) => {
              if (args.source !== "share" || "accountId" in args) throw new Error("invalid source");
              const [a, b] = await Promise.all([args.read(), args.read()]);
              if (a !== b || a[0] !== 42) throw new Error("invalid bytes");
              return { blocks: [] };
            },
          }],
        });
      },
    };
  `,
    async (_method, payload) => {
      expect(payload).toEqual({ invocation: "preview-invocation", args: ["a".repeat(32)] });
      return broker.mock.calls.length === 1
        ? new RpcByteChunk({ done: false }, Uint8Array.of(42))
        : { done: true };
    },
  );
  await expect(handle("initialize", initialize, signal)).resolves.toMatchObject({
    callbacks: [
      { kind: "directory", configured: true },
      { kind: "web-search", configured: false },
      { kind: "file-preview", previewers: [{ renderId: "file-preview.render:text" }] },
    ],
  });
  await expect(
    handle(
      "invoke",
      {
        callback: "directory.configured",
        invocation: "directory-probe",
        args: [{ config: { enabled: true }, credentialPresent: { token: true } }],
      },
      signal,
    ),
  ).resolves.toBe(true);
  await expect(
    handle(
      "invoke",
      {
        callback: "directory.listMembers",
        invocation: "directory-page",
        args: [{ orgId: "org", config: {} }],
      },
      signal,
    ),
  ).resolves.toEqual({ members: [], next: "next" });
  await expect(
    handle(
      "invoke",
      {
        callback: "web-search.search",
        invocation: "web-search",
        args: [{ query: "query canary", orgId: "org", maxResults: 1, config: {} }],
      },
      signal,
    ),
  ).resolves.toEqual({ error: "unavailable" });
  await prepareFixtureConfig(handle);
  await expect(
    handle(
      "invoke",
      {
        callback: "file-preview.render:text",
        invocation: "preview-invocation",
        configVersion: fixtureConfigVersion,
        args: [
          {
            source: "share",
            orgId: "org",
            shareId: "share",
            locale: "en",
            handle: "a".repeat(32),
            file: { id: "share", name: "note.txt", contentType: "text/plain", size: 1 },
          },
        ],
      },
      signal,
    ),
  ).resolves.toEqual({ blocks: [] });
  expect(broker.mock.calls.map(([method]) => method)).toEqual([
    "broker.preview.read",
    "broker.preview.read",
  ]);
});

it("registers a web fetch provider whose page goes through the sink before the reply (3.2e)", async () => {
  const written: Uint8Array[] = [];
  const { handle, broker } = await fixture(
    `
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: ["web-fetch@1"],
      setup(ctx) {
        ctx.provide("web-fetch@1", {
          configured: (config) => config.enabled === true,
          fetch: async ({ url, orgId, config, credentialPresent }) => ({
            finalUrl: url + "#" + orgId,
            title: config.title + (credentialPresent.apiKey ? " with a key" : ""),
            markdown: "é".repeat(70000),
          }),
        });
      },
    };
  `,
    async (method, payload) => {
      if (method !== "broker.codec.write" || !(payload instanceof RpcByteChunk))
        throw new Error(`unexpected broker call ${method}`);
      expect(payload.metadata).toEqual({ invocation: "fetch-invocation", args: [] });
      written.push(payload.bytes);
      return null;
    },
  );
  await expect(handle("initialize", initialize, signal)).resolves.toMatchObject({
    callbacks: [{ kind: "web-fetch", id: "web-fetch", configured: true }],
  });
  await expect(
    handle(
      "invoke",
      {
        callback: "web-fetch.configured",
        invocation: "fetch-probe",
        args: [{ config: { enabled: true }, credentialPresent: {} }],
      },
      signal,
    ),
  ).resolves.toBe(true);
  // the provider gets the public config and the key's presence from the request (3.3a): no
  // config version, so nothing secret could travel beside them
  await expect(
    handle(
      "invoke",
      {
        callback: "web-fetch.fetch",
        invocation: "fetch-invocation",
        args: [
          {
            url: "https://example.test/",
            orgId: "org",
            maxChars: 50_000,
            config: { title: "Configured" },
            credentialPresent: { apiKey: true },
          },
        ],
      },
      signal,
    ),
  ).resolves.toEqual({
    finalUrl: "https://example.test/#org",
    title: "Configured with a key",
    chars: 50_000,
  });
  // 50,000 two-byte characters, cut to maxChars, in chunks of at most 64 KiB
  expect(written.map((chunk) => chunk.byteLength)).toEqual([65_536, 34_464]);
  expect(Buffer.concat(written).toString("utf8")).toBe("é".repeat(50_000));
  expect(broker).toHaveBeenCalledTimes(2);
});

it("registers a counter's SDK methods and refuses a custom method with a closed code", async () => {
  const { handle } = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: ["counter@1"],
      setup(ctx) {
        ctx.provide("counter@1", {
          configured: (config, present) => config.enabled === true && present.token === true,
          readUsageCounters: async ({ orgId, tz, days, config, signal }) => [{
            day: days[0].day, metric: orgId + "-" + tz, unit: config.unit,
            count: signal.aborted ? 0 : 1, observedAt: days[0].from,
          }],
        });
      },
    };
  `);
  await expect(handle("initialize", initialize, signal)).resolves.toMatchObject({
    callbacks: [
      { kind: "counter", id: "counter", readId: "counter.readUsageCounters", configured: true },
    ],
  });
  await expect(
    handle(
      "invoke",
      {
        callback: "counter.configured",
        invocation: "counter-probe",
        args: [{ config: { enabled: true }, credentialPresent: { token: true } }],
      },
      signal,
    ),
  ).resolves.toBe(true);
  await prepareFixtureConfig(handle, { unit: "count" });
  const day = {
    day: "2026-12-10",
    from: "2026-12-10T00:00:00.000Z",
    to: "2026-12-11T00:00:00.000Z",
  };
  await expect(
    handle(
      "invoke",
      {
        callback: "counter.readUsageCounters",
        invocation: "counter-read",
        configVersion: fixtureConfigVersion,
        args: [{ orgId: "org", tz: "UTC", days: [day] }],
      },
      signal,
    ),
  ).resolves.toEqual([
    { day: day.day, metric: "org-UTC", unit: "count", count: 1, observedAt: day.from },
  ]);
});

it("refuses an isolated counter with a custom method, and one with neither method", async () => {
  const custom = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: ["counter@1"],
      setup(ctx) {
        ctx.provide("counter@1", { readUsageCounters: async () => [], secretCanaryMethod: () => 17 });
      },
    };
  `);
  await expect(custom.handle("initialize", initialize, signal)).rejects.toMatchObject({
    code: "contract_refused",
    message:
      "Isolated extension setup refused a provider method its extension point does not define",
  });
  await expect(
    custom.handle("initialize", initialize, signal).catch((error: Error) => error.message),
  ).resolves.not.toContain("secretCanaryMethod");
  const empty = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: ["counter@1"],
      setup(ctx) { ctx.provide("counter@1", { configured: () => true }); },
    };
  `);
  await expect(empty.handle("initialize", initialize, signal)).rejects.toMatchObject({
    code: "setup_failed",
  });
});

it("brokers upgrades while keeping device Engines unavailable", async () => {
  const { handle, broker } = await fixture(
    `
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["connect"] },
      setup(ctx) {
        ctx.tools.register({name: "connect", description: "Connect", inputSchema: {}},
          async () => {
            const outcomes = [];
            for (const open of [
              () => ctx.net.deviceEngine("docker").fetch("/v1.44/version"),
              () => ctx.net.deviceEngine("docker").upgrade("/v1.44/exec/test/start",{body:"{}"}),
              () => ctx.net.websocket("wss://socket.example/feed"),
              () => ctx.net.upgrade("https://engine.example/attach", { protocol: "tcp" }),
            ]) {
              try {
                await open();
                outcomes.push("opened");
              } catch (e) {
                outcomes.push({ name: e.name, code: e.code, host: e.host, message: e.message });
              }
            }
            return outcomes;
          });
      },
    };
  `,
    async () => {
      throw new Error("broker denied");
    },
  );
  await handle("initialize", initialize, signal);
  await prepareFixtureConfig(handle);
  const outcomes = await handle(
    "invoke",
    {
      callback: "tool:connect",
      invocation: "connect",
      configVersion: fixtureConfigVersion,
      args: [null, {}],
    },
    signal,
  );
  expect(outcomes).toEqual([
    expect.objectContaining({
      name: "NetDeniedError",
      code: "net.private_address",
      host: "device-engine",
    }),
    expect.objectContaining({
      name: "NetDeniedError",
      code: "egress.upgrade_isolated_unsupported",
    }),
    expect.objectContaining({ message: "broker denied" }),
    expect.objectContaining({ message: "broker denied" }),
  ]);
  expect(broker.mock.calls.map(([method]) => method)).toEqual([
    "broker.net.websocket",
    "broker.net.upgrade",
  ]);
});

it("answers a traced invocation with its pauses and an untraced one with the value (#1519)", async () => {
  const { handle, close } = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["echo"] },
      setup(ctx) {
        ctx.tools.register({name: "echo", description: "Echo", inputSchema: {}},
          async (input) => ({ input }));
      }
    };
  `);
  await handle("initialize", initialize, signal);
  await prepareFixtureConfig(handle);
  const call = (diagnostics?: true) =>
    handle(
      "invoke",
      {
        callback: "tool:echo",
        invocation: "invocation-ticket",
        configVersion: fixtureConfigVersion,
        args: ["question", {}],
        ...(diagnostics && { diagnostics }),
      },
      signal,
    );
  expect(await call()).toEqual({ input: "question" });
  expect(await call(true)).toEqual({
    value: { input: "question" },
    childPause: {
      loopMaxMs: expect.any(Number),
      gcMs: expect.any(Number),
      gcCount: expect.any(Number),
    },
  });
  // Closing the lane stops the sampling a traced invocation started.
  await close();
});

it("refuses every device access method in the child without a broker frame (5.1e)", async () => {
  const { handle, broker } = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["probe"] },
      setup(ctx) {
        // a setup that keeps the group, as Local Agents does, still starts
        const deviceAccess = ctx.deviceAccess;
        const describe = (e) => ({ name: e.name, code: e.code, message: e.message });
        let setupRefusal;
        try {
          deviceAccess.onServiceEvent("agents", () => {});
        } catch (e) {
          setupRefusal = describe(e);
        }
        ctx.tools.register({name: "probe", description: "Probe", inputSchema: {}},
          async (_input, call) => {
            const outcomes = { setupRefusal, frozen: Object.isFrozen(deviceAccess) };
            for (const method of Object.keys(deviceAccess).sort()) {
              let value;
              try {
                value = deviceAccess[method](call, {});
              } catch (e) {
                outcomes[method] = { completion: "void", ...describe(e) };
                continue;
              }
              try {
                await value;
                outcomes[method] = { completion: "served" };
              } catch (e) {
                outcomes[method] = {
                  completion: value instanceof Promise ? "promise" : "other",
                  ...describe(e),
                };
              }
            }
            return outcomes;
          });
      }
    };
  `);
  await handle("initialize", initialize, signal);
  await prepareFixtureConfig(handle);
  const outcomes = (await handle(
    "invoke",
    {
      callback: "tool:probe",
      invocation: "probe",
      configVersion: fixtureConfigVersion,
      args: [null, {}],
    },
    signal,
  )) as Record<string, unknown>;
  const refusal = {
    name: "DeviceAccessError",
    code: "capability_missing",
    message: "Device access is unavailable to isolated extensions",
  };
  // each method completes as the SDK declares it (the inventory's third column)
  expect(outcomes).toEqual({
    setupRefusal: refusal,
    frozen: true,
    ...Object.fromEntries(
      Object.entries(deviceAccessInventory).map(([method, [, , completion]]) => [
        method,
        { completion, ...refusal },
      ]),
    ),
  });
  expect(broker).not.toHaveBeenCalled();
});

it("registers a conversation target provider's onServiceEvent during setup only (5.1e PR 4e)", async () => {
  const { handle, broker } = await fixture(`
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: ["conversation-target@1"],
      permissions: { tools: ["late"] },
      setup(ctx) {
        ctx.deviceAccess.onServiceEvent("agents", async () => {});
        ctx.tools.register({name: "late", description: "Late", inputSchema: {}}, async () => {
          try {
            ctx.deviceAccess.onServiceEvent("later", async () => {});
            return "registered";
          } catch (e) {
            return e.message;
          }
        });
      }
    };
  `);
  expect(await handle("initialize", initialize, signal)).toMatchObject({
    callbacks: [
      { kind: "service.event", id: "service.event:agents", service: "agents" },
      { kind: "tool", id: "tool:late" },
    ],
  });
  await prepareFixtureConfig(handle);
  // after setup the ledger is sealed: no further service event registers, and nothing is sent
  expect(
    await handle(
      "invoke",
      {
        callback: "tool:late",
        invocation: "late",
        configVersion: fixtureConfigVersion,
        args: [null, {}],
      },
      signal,
    ),
  ).toBe("Isolated callbacks must be registered during setup");
  expect(broker).not.toHaveBeenCalled();
});

it("brokers the tool-scoped device access methods and settles reports before the result (5.1e PR 2)", async () => {
  const report = deferred<unknown>();
  const { handle, broker } = await fixture(
    `
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["probe"] },
      setup(ctx) {
        ctx.tools.register({name: "probe", description: "Probe", inputSchema: {}},
          async (_input, call) => {
            const scope = { orgId: "org-a", accountId: "owner", conversationId: call.conversationId };
            const reported = ctx.deviceAccess.reportBlockedHosts(
              call, [{ host: "intranet.example", layer: "org" }], { url: "https://a.test/" });
            const grants = await ctx.deviceAccess.siteGrants({ ...scope, service: "browser" });
            const ports = await ctx.deviceAccess.loopbackPorts({ ...scope, service: "browser" });
            let refusal;
            try {
              await ctx.deviceAccess.requestSiteAccess(call,
                { service: "browser", action: "evaluate", origin: "https://a.test", detail: "1" });
            } catch (e) {
              refusal = { name: e.name, code: e.code, message: e.message };
            }
            return { reported: reported === undefined, grants, ports, refusal };
          });
      }
    };
  `,
    async (method) => {
      if (method === "broker.deviceAccess.reportBlockedHosts") return report.promise;
      if (method === "broker.deviceAccess.siteGrants")
        return { ok: true, value: [{ origin: "https://a.test", action: "evaluate" }] };
      if (method === "broker.deviceAccess.loopbackPorts")
        return { ok: true, value: [{ port: 3000, source: "human" }] };
      return {
        ok: false,
        error: { kind: "access", code: "not_owner", message: "Device access was refused" },
      };
    },
  );
  await handle("initialize", initialize, signal);
  await prepareFixtureConfig(handle);
  let settled = false;
  const result = handle(
    "invoke",
    {
      callback: "tool:probe",
      invocation: "probe",
      configVersion: fixtureConfigVersion,
      args: [null, { callId: "call-1", conversationId: "conv-1", orgId: "org-a" }],
    },
    signal,
  ).then((value) => {
    settled = true;
    return value;
  });
  await vi.waitFor(() =>
    expect(broker.mock.calls.map(([method]) => method)).toEqual([
      "broker.deviceAccess.reportBlockedHosts",
      "broker.deviceAccess.siteGrants",
      "broker.deviceAccess.loopbackPorts",
      "broker.deviceAccess.requestSiteAccess",
    ]),
  );
  await new Promise((resolve) => setImmediate(resolve));
  // the handler returned, but its report frame has not been answered yet
  expect(settled).toBe(false);
  report.resolve({ ok: true });
  expect(await result).toEqual({
    reported: true,
    grants: [{ origin: "https://a.test", action: "evaluate" }],
    ports: [{ port: 3000, source: "human" }],
    refusal: { name: "DeviceAccessError", code: "not_owner", message: "Device access was refused" },
  });
  const identity = { callId: "call-1", conversationId: "conv-1" };
  // only data and the call identity cross: never the child's call object or its scope fields
  expect(broker.mock.calls.map(([, payload]) => (payload as { args: unknown[] }).args)).toEqual([
    [
      {
        call: identity,
        hosts: [{ host: "intranet.example", layer: "org" }],
        opts: { url: "https://a.test/" },
      },
    ],
    [{ call: identity, service: "browser" }],
    [{ call: identity, service: "browser" }],
    [
      {
        call: identity,
        ask: { service: "browser", action: "evaluate", origin: "https://a.test", detail: "1" },
      },
    ],
  ]);
});

it("maps an org UI action's person to its invocation, never a handle kept from another (5.1e PR 4p)", async () => {
  const { handle, broker } = await fixture(
    `
    let kept;
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: {},
      setup(ctx) {
        const describe = (e) => ({ name: e.name, code: e.code, message: e.message });
        ctx.ui.action("probe", async (a) => {
          const fresh = a.person !== kept && Object.isFrozen(a.person);
          const devices = await ctx.deviceAccess.personalDevices({
            orgId: a.orgId, accountId: a.accountId });
          let stale;
          if (kept) {
            try {
              await ctx.deviceAccess.hostRequest({ person: kept, deviceId: "dev-1" },
                { service: "agents", body: new Uint8Array(0), timeoutMs: 1000 });
            } catch (e) {
              stale = describe(e);
            }
          }
          await ctx.deviceAccess.hostRequest({ person: a.person, deviceId: "dev-1" },
            { service: "agents", body: new Uint8Array([1]), timeoutMs: 1000 });
          kept = a.person;
          return { fresh, devices: devices.length, stale };
        });
      }
    };
  `,
    async (method) =>
      method === "broker.deviceAccess.personalDevices" ? { ok: true, value: [] } : { ok: true },
  );
  await handle("initialize", initialize, signal);
  await prepareFixtureConfig(handle);
  const run = (invocation: string) =>
    handle(
      "invoke",
      {
        callback: "ui.action:probe",
        invocation,
        configVersion: fixtureConfigVersion,
        args: [
          {
            scope: "org",
            orgId: "org-a",
            accountId: "owner",
            action: "go",
            person: { kind: "device-person" },
          },
        ],
      },
      signal,
    );
  expect(await run("first")).toEqual({ fresh: true, devices: 0 });
  expect(await run("second")).toEqual({
    fresh: true,
    devices: 0,
    // the first invocation's handle maps to nothing in the second: no frame is sent for it
    stale: {
      name: "DeviceAccessError",
      code: "invalid_request",
      message: expect.stringContaining("A host service call takes"),
    },
  });
  // only the invocation's fixed reference and data cross, never the child's handle
  expect(
    broker.mock.calls.map(([method, payload]) => [
      method,
      (payload as { args?: unknown[]; metadata?: { args: unknown[] } }).args ??
        (payload as { metadata: { args: unknown[] } }).metadata.args,
    ]),
  ).toEqual([
    ["broker.deviceAccess.personalDevices", [{ orgId: "org-a", accountId: "owner" }]],
    [
      "broker.deviceAccess.hostRequest",
      [{ at: { person: "invocation", deviceId: "dev-1" }, service: "agents", timeoutMs: 1000 }],
    ],
    ["broker.deviceAccess.personalDevices", [{ orgId: "org-a", accountId: "owner" }]],
    [
      "broker.deviceAccess.hostRequest",
      [{ at: { person: "invocation", deviceId: "dev-1" }, service: "agents", timeoutMs: 1000 }],
    ],
  ]);
});

it("uploads large device access bodies and files and reads a large answer back (5.1e PR 2b)", async () => {
  const CHUNK = 64 * 1024;
  const answer = Uint8Array.from({ length: 2 * CHUNK + 7 }, (_, i) => i % 253);
  const received: { method: string; args: unknown[]; bytes?: number }[] = [];
  const { handle } = await fixture(
    `
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["probe"] },
      setup(ctx) {
        ctx.tools.register({name: "probe", description: "Probe", inputSchema: {}},
          async (_input, call) => {
            const big = new Uint8Array(${CHUNK} + 10).fill(1);
            const small = await ctx.deviceAccess.request(call,
              { service: "browser", body: new Uint8Array([1, 2]), timeoutMs: 1000 });
            const large = await ctx.deviceAccess.request(call,
              { service: "browser", body: big, timeoutMs: 1000 });
            const status = await ctx.deviceAccess.ensureService(call, {
              name: "browser", runtime: "node", entry: "main.js", args: [],
              files: { "main.js": new Uint8Array([9]), "lib/a.js": new Uint8Array([7, 7]) },
            });
            let oversize;
            try {
              await ctx.deviceAccess.request(call,
                { service: "browser", body: new Uint8Array(8 * 1024 * 1024 + 1), timeoutMs: 1000 });
            } catch (e) {
              oversize = e.code;
            }
            return { small: [...small], large: large.length, sum: large.reduce((a, b) => a + b, 0),
              status, oversize };
          });
      }
    };
  `,
    async (method, payload) => {
      const binary = payload instanceof RpcByteChunk ? payload : undefined;
      const { args } = (binary?.metadata ?? payload) as { args: unknown[] };
      received.push({
        method,
        args,
        ...(binary && { bytes: binary.bytes.byteLength }),
      });
      if (method === "broker.deviceAccess.openUpload")
        return "00000000-0000-4000-8000-000000000001";
      if (method === "broker.deviceAccess.write") return null;
      if (method === "broker.deviceAccess.ensureService")
        return { ok: true, value: { name: "browser", state: "running" } };
      if (method === "broker.deviceAccess.read") {
        const offset = args[1] as number;
        const end = Math.min(answer.length, offset + CHUNK);
        return new RpcByteChunk({ done: end === answer.length }, answer.slice(offset, end));
      }
      const frame = args[0] as { upload?: string };
      if (frame.upload === undefined) return new RpcByteChunk({ ok: true }, new Uint8Array([5]));
      return {
        ok: true,
        value: { response: "00000000-0000-4000-8000-000000000002", size: answer.length },
      };
    },
  );
  await handle("initialize", initialize, signal);
  await prepareFixtureConfig(handle);
  const result = await handle(
    "invoke",
    {
      callback: "tool:probe",
      invocation: "probe",
      configVersion: fixtureConfigVersion,
      args: [null, { callId: "call-1", conversationId: "conv-1" }],
    },
    signal,
  );
  expect(result).toEqual({
    small: [5],
    large: answer.length,
    sum: answer.reduce((a, b) => a + b, 0),
    status: { name: "browser", state: "running" },
    oversize: "invalid_request",
  });
  const call = { callId: "call-1", conversationId: "conv-1" };
  const upload = "00000000-0000-4000-8000-000000000001";
  const response = "00000000-0000-4000-8000-000000000002";
  expect(received).toEqual([
    // one chunk travels beside the frame
    {
      method: "broker.deviceAccess.request",
      args: [{ call, service: "browser", timeoutMs: 1000 }],
      bytes: 2,
    },
    // more goes through an upload in full chunks, then the answer is read back in order
    { method: "broker.deviceAccess.openUpload", args: [{ call, size: CHUNK + 10 }] },
    { method: "broker.deviceAccess.write", args: [upload, 0], bytes: CHUNK },
    { method: "broker.deviceAccess.write", args: [upload, CHUNK], bytes: 10 },
    {
      method: "broker.deviceAccess.request",
      args: [{ call, service: "browser", timeoutMs: 1000, upload }],
    },
    { method: "broker.deviceAccess.read", args: [response, 0] },
    { method: "broker.deviceAccess.read", args: [response, CHUNK] },
    { method: "broker.deviceAccess.read", args: [response, 2 * CHUNK] },
    // service files: an ordered manifest, the bytes concatenated in that order
    { method: "broker.deviceAccess.openUpload", args: [{ call, size: 3 }] },
    { method: "broker.deviceAccess.write", args: [upload, 0], bytes: 3 },
    {
      method: "broker.deviceAccess.ensureService",
      args: [
        {
          call,
          spec: {
            name: "browser",
            runtime: "node",
            entry: "main.js",
            args: [],
            files: [
              ["lib/a.js", 2],
              ["main.js", 1],
            ],
          },
          upload,
        },
      ],
    },
  ]);
});

it("lets only ifRunning requests cross in a watcher run and drops its reports (5.1e PR 2b)", async () => {
  const { handle, broker } = await fixture(
    `
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["probe"] },
      setup(ctx) {
        ctx.tools.register({name: "probe", description: "Probe", inputSchema: {}},
          async () => ({}),
          { watch: async (call) => {
            ctx.deviceAccess.reportBlockedHosts(call, [{ host: "a.test", layer: "org" }]);
            const code = async (run) => { try { await run(); return "served"; } catch (e) { return e.code; } };
            return {
              grants: await code(() => ctx.deviceAccess.siteGrants(
                { orgId: "org-a", accountId: "owner", conversationId: call.conversationId, service: "browser" })),
              ports: await code(() => ctx.deviceAccess.loopbackPorts(
                { orgId: "org-a", accountId: "owner", conversationId: call.conversationId, service: "browser" })),
              ensure: await code(() => ctx.deviceAccess.ensureService(call,
                { name: "browser", runtime: "node", entry: "a.js", args: [], files: { "a.js": new Uint8Array([1]) } })),
              site: await code(() => ctx.deviceAccess.requestSiteAccess(call,
                { service: "browser", action: "evaluate", origin: "https://a.test", detail: "" })),
              request: await code(() => ctx.deviceAccess.request(call,
                { service: "browser", body: new Uint8Array(0), timeoutMs: 10, ifRunning: true })),
            };
          } });
      }
    };
  `,
    async () => ({ ok: true }),
  );
  await handle("initialize", initialize, signal);
  await prepareFixtureConfig(handle);
  const result = await handle(
    "invoke",
    {
      callback: "watch:probe",
      invocation: "watch",
      configVersion: fixtureConfigVersion,
      args: [{ callId: "call-1", conversationId: "conv-1" }],
    },
    signal,
  );
  expect(result).toEqual({
    grants: "capability_missing",
    ports: "capability_missing",
    ensure: "capability_missing",
    site: "capability_missing",
    request: "served",
  });
  expect(broker.mock.calls.map(([method]) => method)).toEqual(["broker.deviceAccess.request"]);
});

const modelModule = (name: string, provides: string, body: string, permissions = "{}") => `
  export default {
    name: "${name}", version: "1.0.0", sdk: "*", provides: [${provides}], permissions: ${permissions},
    setup(ctx) { ${body} }
  };
`;
const model = `{ listModels: async () => [], async *stream() {} }`;
const modelPoint = `{ value: "model-provider@2", purpose: { en: "Models", zh: "模型" } }`;

it("binds the model registration of any plugin the kernel started as a model provider", async () => {
  const { handle } = await fixture(
    modelModule("any-model-plugin", modelPoint, `ctx.provide("model-provider@2", ${model});`),
  );
  expect(
    await handle(
      "initialize",
      { ...initialize, mode: "registration", modelProvider: true },
      signal,
    ),
  ).toMatchObject({
    manifest: { name: "any-model-plugin" },
    callbacks: [
      {
        point: "model-provider@2",
        listModels: true,
        stream: true,
        embed: false,
        generateImage: false,
      },
    ],
  });
});

// An Ark-shaped check: a typed HEAD probe of the management API, mapped to a result code.
const managementCheck = `ctx.setup.check("management", {
  place: "extension-deployment",
  async run({ mode }) {
    const result = await ctx.net.fetch("https://ark.example/api/v3/endpoints", { method: mode });
    return result.status === 403
      ? { ok: false, code: "management_access_denied", message: "No management access" }
      : { ok: true, status: result.status };
  },
});`;

it("runs a model provider's setup check in its setup-check lane, through the kernel's probe only", async () => {
  const module = modelModule(
    "any-model-plugin",
    modelPoint,
    `ctx.provide("model-provider@2", ${model}); ${managementCheck}`,
  );
  const registration = await fixture(module);
  expect(
    await registration.handle(
      "initialize",
      { ...initialize, mode: "registration", modelProvider: true },
      signal,
    ),
  ).toMatchObject({
    callbacks: [
      { point: "model-provider@2", listModels: true, stream: true },
      {
        kind: "setup.check",
        id: "setup.check:management",
        target: "management",
        place: "extension-deployment",
      },
    ],
  });
  for (const [status, expected] of [
    [204, { ok: true, status: 204 }],
    [403, { ok: false, code: "management_access_denied", message: "No management access" }],
  ] as const) {
    const { handle, broker } = await fixture(module, async () => ({ status }));
    await handle("initialize", { ...initialize, mode: "setupCheck", modelProvider: true }, signal);
    await prepareFixtureConfig(handle, {});
    const run = (callback: string) =>
      handle(
        "invoke",
        {
          callback,
          invocation: "check",
          configVersion: fixtureConfigVersion,
          args: [
            { mode: "HEAD", target: { kind: "extension-deployment", plugin: "any-model-plugin" } },
          ],
        },
        signal,
      );
    await expect(run("setup.check:management")).resolves.toEqual(expected);
    expect(broker.mock.calls.map(([method, payload]) => [method, payload])).toEqual([
      ["broker.net.probe", { invocation: "check", args: ["https://ark.example/api/v3/endpoints"] }],
    ]);
  }
});

it("fails a model provider's setup check whose probe the kernel refuses (a host outside the grant)", async () => {
  const { handle } = await fixture(
    modelModule(
      "any-model-plugin",
      modelPoint,
      `ctx.provide("model-provider@2", ${model}); ${managementCheck}`,
    ),
    async () => {
      throw new IsolatedRpcError("refused");
    },
  );
  await handle("initialize", { ...initialize, mode: "setupCheck", modelProvider: true }, signal);
  await prepareFixtureConfig(handle, {});
  await expect(
    handle(
      "invoke",
      {
        callback: "setup.check:management",
        invocation: "check",
        configVersion: fixtureConfigVersion,
        args: [
          { mode: "HEAD", target: { kind: "extension-deployment", plugin: "any-model-plugin" } },
        ],
      },
      signal,
    ),
  ).rejects.toMatchObject({ code: "refused" });
});

const otherPoint = `{ value: "context@1", purpose: { en: "C", zh: "C" } }`;
const provideModel = `ctx.provide("model-provider@2", ${model});`;
// the kernel's refusal before setup (initialization_failed with the closed `refused` cause), or
// the registration's refusal inside setup (setup_failed)
it.each([
  ["another point beside the model point", `${modelPoint}, ${otherPoint}`, provideModel, "refused"],
  ["no model point", "", provideModel, "refused"],
  ["no registration", modelPoint, "", "refused"],
  [
    "a tool beside the model",
    modelPoint,
    `${provideModel} ctx.tools.register({ name: "t", description: "T", inputSchema: {} }, async () => 1);`,
    "refused",
  ],
  [
    "a hook beside the model",
    modelPoint,
    `${provideModel} ctx.hooks.on("model.request", () => undefined, { mode: "policy" });`,
    "refused",
    `{ hooks: ["model.request"], policyHooks: ["model.request"] }`,
  ],
  [
    "a tool beside the model and its setup check",
    modelPoint,
    `${provideModel} ctx.setup.check("management", { place: "extension-deployment", async run() { return { ok: true }; } }); ctx.tools.register({ name: "t", description: "T", inputSchema: {} }, async () => 1);`,
    "refused",
  ],
  ["a second provide", modelPoint, `${provideModel} ${provideModel}`, "setup_failed"],
  [
    "an extra method",
    modelPoint,
    `ctx.provide("model-provider@2", { ...${model}, other() {} });`,
    "setup_failed",
  ],
  [
    "a missing method",
    modelPoint,
    `ctx.provide("model-provider@2", { listModels: async () => [] });`,
    "setup_failed",
  ],
  [
    "a non-plain object",
    modelPoint,
    `ctx.provide("model-provider@2", Object.create(${model}));`,
    "setup_failed",
  ],
])(
  "refuses a model provider lane with %s",
  async (_case: string, provides: string, body: string, expected: string, permissions?: string) => {
    const { handle } = await fixture(modelModule("any-model-plugin", provides, body, permissions));
    const error = await handle(
      "initialize",
      { ...initialize, mode: "registration", modelProvider: true },
      signal,
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    if (expected === "setup_failed") expect(error).toMatchObject({ code: "setup_failed" });
    else {
      expect(error).toMatchObject({ code: "initialization_failed" });
      expect(childFailureDetail(error)).toMatch(/refused/i);
    }
  },
);
