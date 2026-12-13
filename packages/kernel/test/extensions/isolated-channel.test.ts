import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Channel,
  type ChannelSendFileArgs,
  configJsonSchema,
  type ExtensionManifest,
  secret,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { bindChannelConfig, brokeredChannel } from "../../src/channels/broker.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { ChannelExchange, channelBody } from "../../src/extensions/isolated/codecs/channel.js";
import { CodecInvocation } from "../../src/extensions/isolated/codecs/index.js";
import { IsolatedExtensionQuota } from "../../src/extensions/isolated/lanes.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";

vi.mock("pg", async (importOriginal) => {
  const real = (await importOriginal<typeof import("pg")>()).default;
  // the revision's database verification connects nowhere; the child only parses its endpoint
  class Client extends real.Client {}
  Object.assign(Client.prototype, {
    connect: async () => {},
    query: async () => ({ rows: [] }),
    end: async () => {},
  });
  return { default: { ...real, Client } };
});
vi.mock(import("../../src/db/extension-db.js"), async (original) => ({
  ...(await original()),
  assertExtensionSchemaOwner: async () => {},
  assertExtensionSession: async () => {},
}));
vi.mock(import("../../src/db/migrator.js"), async (original) => ({
  ...(await original()),
  assertSameMigrationDatabase: async () => {},
}));
// The child here opens no database connection: a multiplexer that only hands out lane sockets.
vi.mock("../../src/extensions/isolated/pg-multiplexer.js", () => ({
  PgLeaseLimitError: class extends Error {},
  startPgMultiplexer: async () => ({
    openLane: async () => ({
      socket: "/gate/.s.PGSQL.5432",
      lease: () => "lease-token",
      close: async () => {},
    }),
    stats: () => ({}),
    close: async () => {},
  }),
}));
vi.mock("../../src/extensions/isolated/sandbox.js", { spy: true });
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const scope = {
  invocation: "one",
  lane: "lane",
  mode: "org",
  role: "gateway",
  orgId: "org",
  revision: "rev",
} as const;
function gateway(persist: (tenant: string) => Promise<void>) {
  const controller = new AbortController();
  const signal = controller.signal;
  const codec = new CodecInvocation<unknown, unknown>(scope, {
    parentDeadline: performance.now() + 60000,
    maxTimeoutMs: 60000,
    maxReferences: 1,
    signal,
  });
  const exchange = new ChannelExchange(
    "connect",
    {
      connectionId: "id",
      config: {},
      signal,
      onEvent: async (event) => {
        if (event.type !== "directory_changed") throw new Error("unexpected event");
        await persist(event.tenantId);
      },
    },
    () => controller.abort(),
  );
  const request = exchange.request(codec);
  return { controller, codec, exchange, request, signal };
}
it("consumes each callback once and ends the term on durable failure", async () => {
  const entered = deferred(),
    release = deferred();
  let writes = 0;
  const { codec, exchange, request, signal } = gateway(async () => {
    if (++writes > 1) throw new Error("queue failed");
    entered.resolve();
    await release.promise;
  });
  const submit = (key: unknown, source: Parameters<typeof exchange.accept>[1] = scope) =>
    exchange.accept(
      codec,
      source,
      key,
      { type: "directory_changed", tenantId: "tenant" },
      signal,
      async () => true,
    );
  try {
    for (const override of [
      { role: "api" as const },
      { orgId: "other" },
      { lane: "other" },
      { revision: "other" },
      { invocation: "other" },
    ]) {
      await expect(submit(request.callback, { ...scope, ...override })).rejects.toThrow();
    }
    const pending = submit(request.callback);
    await entered.promise;
    await expect(submit(request.callback)).rejects.toThrow();
    release.resolve();
    const next = await pending;
    expect(next).not.toBe(request.callback);
    await expect(submit(request.callback)).rejects.toThrow();
    await expect(submit(next)).rejects.toThrow("queue failed");
    await expect(submit(next)).rejects.toThrow();
    expect(writes).toBe(2);
    expect(signal.aborted).toBe(true);
  } finally {
    release.resolve();
    codec.close();
  }
});
it("withholds acknowledgement when the gateway loses its lease during persistence", async () => {
  const { codec, exchange, request, signal, controller } = gateway(async () => controller.abort());
  try {
    await expect(
      exchange.accept(
        codec,
        scope,
        request.callback,
        { type: "directory_changed", tenantId: "tenant" },
        signal,
        async () => true,
      ),
    ).rejects.toThrow();
  } finally {
    codec.close();
  }
});

function fileArgs(config: unknown): ChannelSendFileArgs {
  return {
    config,
    signal: new AbortController().signal,
    target: { chatId: "chat", chatType: "dm" },
    locale: "en",
    file: {
      name: "fixture.txt",
      contentType: "text/plain",
      kind: "file",
      data: Buffer.alloc(300001, 7),
    },
  };
}
it("requires a complete ordered file pull before a single multipart attachment", () => {
  const { codec } = gateway(async () => {});
  try {
    const file = new ChannelExchange("sendFile", fileArgs({}));
    file.request(codec);
    const size = 300001;
    expect(() => file.pull(1)).toThrow();
    expect(() => file.pull(size + 1)).toThrow();
    expect(() => file.file(size)).toThrow();
    let offset = 0;
    while (offset < size) {
      const chunk = file.pull(offset);
      expect(() => file.pull(offset)).toThrow();
      offset += chunk.bytes.length;
    }
    expect(() => file.pull(size)).toThrow();
    expect(() => file.file(size - 1)).toThrow();
    expect(file.file(size)).toHaveLength(size);
    expect(() =>
      channelBody(file, {
        fields: [
          ["a", { size }],
          ["b", { size }],
        ],
      }),
    ).toThrow();
    const verify = new ChannelExchange("verify", {
      config: {},
      signal: new AbortController().signal,
    });
    expect(() => verify.file(0)).toThrow();
  } finally {
    codec.close();
  }
});

it("reopens a failed gateway term and streams a bound multipart file over real child lanes", async () => {
  const root = await mkdtemp(join(tmpdir(), "cap-channel-"));
  const zod = fileURLToPath(new URL("../../node_modules/zod/index.js", import.meta.url));
  const manifest = {
    name: "test-channel",
    version: "1.0.0",
    sdk: "*",
    provides: ["channel@1"],
    permissions: {
      network: ["api.telegram.org"],
      channelCredentials: [
        {
          scheme: "telegram-secret-header",
          operation: "channel.webhook",
          purpose: { en: "Authenticate", zh: "验证" },
        },
        {
          scheme: "telegram-bot",
          operation: "channel.sendFile",
          purpose: { en: "File", zh: "文件" },
        },
      ],
    },
    channelConnectionSchema: z.object({
      botToken: secret(z.string()),
      webhookSecret: secret(z.string()),
    }),
    setup() {},
  } satisfies ExtensionManifest;
  await writeFile(
    join(root, "index.mjs"),
    `
 import {z} from "${zod}";
 import {secret} from "${new URL("../../../plugin-sdk/src/index.ts", import.meta.url).href}";
 const connectionSchema=z.object({botToken:secret(z.string()),webhookSecret:secret(z.string())});
 export default {name:"test-channel",version:"1.0.0",sdk:"*",provides:["channel@1"],permissions:${JSON.stringify(manifest.permissions)},channelConnectionSchema:connectionSchema,
 setup(ctx){ctx.provide("channel@1",{connectionSchema,features:{cards:false,edit:false,threads:false,files:{maxBytes:500000}},
 async verify(){},async send(){},async update(){},
 webhook:{async handle({request,config,broker}){
 if(config.webhookSecret||request.headers["x-telegram-bot-api-secret-token"])throw new Error("Unexpected webhook secret");
 return {kind:"respond",response:{status:200,body:broker.configVersion}};
 }},
 async sendFile({file,broker,config}){
 if(config.botToken) throw new Error("Unexpected credential");
 const form=new FormData();
 form.append("document",new Blob([file.data]),file.name);
 const reply=await broker.request({platform:"telegram",method:"sendDocument"},form);
 if(!(await reply.json()).ok)throw new Error("Unexpected response");
 return {messageId:broker.configVersion};
 },
 async connect({signal,onEvent}){
 try{await Promise.all(["first","second"].map(tenantId=>onEvent({type:"directory_changed",tenantId})));}catch{}
 if(!signal.aborted) await new Promise(resolve=>signal.addEventListener("abort",resolve,{once:true}));
 }
 });}};
 `,
  );
  vi.mocked(startExtensionSandbox).mockImplementation(async () => {
    const child = spawn(
      process.execPath,
      [
        "--conditions=@capybara-hq/source",
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../helpers/policy-child.ts", import.meta.url)),
      ],
      {
        cwd: root,
        env: {
          TSX_TSCONFIG_PATH: fileURLToPath(
            new URL("../../../../tsconfig.base.json", import.meta.url),
          ),
        },
      },
    );
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    return {
      input: child.stdin,
      output: child.stdout,
      stderr: child.stderr,
      exited,
      close: async () => {
        child.kill();
        await exited;
      },
    };
  });

  const lifetime = new AbortController();
  const quota = new IsolatedExtensionQuota();
  const authority = new AbortController();
  const versions: string[] = [];
  let provider!: Channel;
  const uploaded: File[] = [];
  const ctx = {
    signal: lifetime.signal,
    draining: lifetime.signal,
    ledger: { add() {} },
    log: createLogger("error"),
    net: { fetch: vi.fn() },
    provide(_point: string, impl: Channel) {
      provider = brokeredChannel(impl, {
        declarations: manifest.permissions.channelCredentials,
        network: ["api.telegram.org"],
        deployment: () => ({ apiUrl: "https://api.telegram.org" }),
        org: () => "org",
        grant: async () => authority.signal,
        version: (value) => {
          const id = (value as string[])[1];
          if (!id) throw new Error("Missing connection");
          versions.push(id);
          return id;
        },
        net: {
          fetch: async (_url, options) => {
            if (!(options?.body instanceof FormData)) throw new Error("Missing multipart body");
            uploaded.push(options.body.get("document") as File);
            return Response.json({ ok: true });
          },
        },
      });
    },
  } as unknown as KernelExtensionContext;
  const adapter = await isolatedRevision({
    manifest,
    revision: "channel-test",
    section: {
      entry: "./index.mjs",
      manifest: staticManifestOf(manifest),
      configSchemas: { channel: configJsonSchema(manifest.channelConnectionSchema) },
    },
    grant: { channelFixture: true },
    identity: {
      login: "ext_test_channel",
      url: "postgresql://ext_test_channel:dedicated-password@localhost/db",
      separate: true,
      dedicated: true,
    },
    sandbox: {
      postgresSocket: "/tmp/.s.PGSQL.5432",
      engineUrl: "http://engine-proxy",
      image: "sandbox",
      packageRoot: "/package",
    },
    runtimeUrl: "postgresql://runtime:runtime-password@localhost/db",
    socketDir: "/socket",
    signal: lifetime.signal,
    quota,
    cleanupFault() {},
    rls: "enforce",
    databaseTimeouts: { statementMs: 60000, idleInTransactionMs: 30000 },

    roles: ["gateway", "worker"],
    effective: async () => ({ ok: true, config: {} }),
    authorize: async () => ({ signal: authority.signal, confirm: async () => true, release() {} }),
    broker: {
      plugin: manifest.name,
      current: () => true,
      network: async () => false,
      effects: () => {
        throw new Error("No effects");
      },
      keys: () => {
        throw new Error("No keys");
      },
    },
  });

  const holder = new AbortController();
  const config = { botToken: "123:hidden", webhookSecret: "test-header" };
  bindChannelConfig(config, "connection");
  const events: string[] = [];
  const accepted = deferred(),
    pending = deferred(),
    release = deferred();
  try {
    await adapter.setup(ctx);
    await withOrgScope("org", async () => {
      const connection = provider.connect({
        connectionId: "connection",
        config,
        signal: holder.signal,
        onEvent: async (event) => {
          if (event.type !== "directory_changed") throw new Error("wrong event");
          events.push(event.tenantId);
          if (events.length === 1) throw new Error("queue unavailable");
          if (events.length === 2) {
            pending.resolve();
            await release.promise;
          }
          if (events.length === 3) accepted.resolve();
        },
      });
      try {
        await Promise.race([pending.promise, connection]);
        expect(events).toEqual(["first", "first"]);
        release.resolve();
        await Promise.race([accepted.promise, connection]);
        expect(events).toEqual(["first", "first", "second"]);
      } finally {
        release.resolve();
        holder.abort();
        await connection;
      }
      if (!provider.sendFile || !provider.webhook) throw new Error("Missing channel methods");
      await expect(provider.sendFile(fileArgs(structuredClone(config)))).rejects.toThrow();
      const hook = {
        connectionId: "connection",
        config,
        signal: new AbortController().signal,
        request: {
          method: "POST" as const,
          headers: { "x-telegram-bot-api-secret-token": "test-header" },
          receivedAt: Date.now(),
          body: Buffer.from('{"update_id":1}'),
        },
      };
      await expect(provider.webhook.handle({ ...hook, connectionId: "foreign" })).rejects.toThrow();
      expect(await provider.webhook.handle(hook)).toMatchObject({
        kind: "respond",
        response: { body: "connection" },
      });
      expect(await provider.sendFile(fileArgs(config))).toEqual({ messageId: "connection" });
      expect(versions).toEqual(["connection", "connection", "connection"]);
      expect(uploaded).toHaveLength(1);
      expect(uploaded[0]?.name).toBe("fixture.txt");
      if (!uploaded[0]) throw new Error("Missing file");
      expect(Buffer.from(await uploaded[0].arrayBuffer()).equals(Buffer.alloc(300001, 7))).toBe(
        true,
      );
    });
  } finally {
    holder.abort();
    lifetime.abort();
    await adapter.dispose?.(ctx);
    await rm(root, { force: true, recursive: true });
  }
});

it.each(["lost", "replaced"])(
  "fences an in-flight enqueue and further events when the supervisor holder is %s",
  async (reason) => {
    const { ChannelSupervisor } = await import("../../src/channels/supervisor.js");
    const lost = new AbortController();
    const started = deferred(),
      release = deferred(),
      finish = deferred();
    let receive!: import("@capybara-hq/plugin-sdk").ChannelConnectArgs["onEvent"];
    const inbound = vi.fn(async () => {
      started.resolve();
      await release.promise;
    });
    const supervisor = new ChannelSupervisor(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        runtime: async () =>
          ({
            row: { orgId: "org", plugin: "fixture" },
            config: {},
            channel: {
              connectionSchema: z.object({}),
              connect: async (args: import("@capybara-hq/plugin-sdk").ChannelConnectArgs) => {
                receive = args.onEvent;
                await finish.promise;
              },
            },
          }) as never,
        assertProviderAvailable: async () => {},
      },
      { list: () => [] },
      { onEvent: inbound },
      {} as never,
      createLogger("error"),
      { replicaId: "test" },
    );
    const lease = { lost: lost.signal, abandon: vi.fn(), release: vi.fn() };
    await supervisor["connect"]("one", lease as never);
    const held = supervisor["held"];
    const first = held.get("one");
    if (!first) throw new Error("Missing holder");
    const event = { type: "directory_changed", tenantId: "tenant" } as const;
    try {
      const write = receive(event);
      await started.promise;
      if (reason === "lost") lost.abort();
      else held.set("one", { ...first });
      release.resolve();
      await expect(write).rejects.toThrow();
      await expect(receive(event)).rejects.toThrow();
      expect(inbound).toHaveBeenCalledTimes(1);
    } finally {
      first.abort.abort();
      release.resolve();
      finish.resolve();
      await first.done;
      held.clear();
    }
  },
);

it("bounds queued events by count and UTF-8 bytes while keeping one reverse call in flight", async () => {
  const { runChannel } = await import("../../src/extensions/isolated/child-channel.js");
  const release = deferred();
  let sent = 0;
  const provider: Channel = {
    connectionSchema: z.object({}),
    features: { edit: false, cards: false, threads: false },
    verify: vi.fn(),
    send: vi.fn(),
    update: vi.fn(),
    async connect({ onEvent }) {
      const event = (tenantId: string) => onEvent({ type: "directory_changed", tenantId });
      await expect(event("字".repeat(700000))).rejects.toThrow("queue full");
      const batch = Array.from({ length: 32 }, (_, index) => event(String(index)));
      await expect(event("overflow")).rejects.toThrow("queue full");
      expect(sent).toBe(1);
      release.resolve();
      await Promise.all(batch);
      await event("32");
    },
  };
  await runChannel(
    provider,
    "connect",
    { callback: "0", config: {}, connectionId: "id" },
    new AbortController().signal,
    async <T>(_domain: string, _method: string, args: unknown[]) => {
      expect(args).toEqual([String(sent), { type: "directory_changed", tenantId: String(sent) }]);
      sent++;
      await release.promise;
      return String(sent) as T;
    },
  );
  expect(sent).toBe(33);
});
