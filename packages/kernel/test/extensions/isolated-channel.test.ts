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
import { startIsolationStack } from "../../../testing/src/isolation/stack.js";
import { probeIsolationProfile } from "../../../testing/src/isolation-load/environment.js";
import { bindChannelConfig, brokeredChannel } from "../../src/channels/broker.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { runChannel } from "../../src/extensions/isolated/child-channel.js";
import { ChannelExchange, channelBody } from "../../src/extensions/isolated/codecs/channel.js";
import {
  CODEC_SINK_MAX_BYTES,
  CodecInvocation,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import { IsolatedLaneConfig } from "../../src/extensions/isolated/lane-config.js";
import { IsolatedExtensionQuota, IsolatedLanes } from "../../src/extensions/isolated/lanes.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { receiveMultipart } from "../channels/multipart-receiver.js";
import { recordChannelMeasurement } from "../helpers/channel-measurement.js";
import { testEngineBackend } from "../helpers/engine-backend.js";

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
      socketPath: "/gate/.s.PGSQL.5432",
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

// Manual Linux evidence uses the same invocation and assertions as the fast child test.
// Keep the database stub (the fixture never queries it) and replace only the launch transport.
async function linuxChannelStack() {
  const probe = await probeIsolationProfile();
  if (!probe.ok) throw new Error(probe.reason);
  const { engineSocket, image, stateDirectory } = probe.profile;
  return startIsolationStack({ engineSocket, image, stateDir: stateDirectory, postgres: false });
}

it("reopens a failed gateway term and streams a bound multipart file over real child lanes", () =>
  realChannel(false));
it("keeps the real child, concurrent calls and crash budget intact after oversized uploads", () =>
  realChannel(true));

async function realChannel(uploadProbe: boolean) {
  const root = await mkdtemp(join(tmpdir(), "cap-channel-"));
  const evidence = process.env.CAPYBARA_TEST_CHANNEL_EVIDENCE;
  const linux = evidence === "sandbox";
  const zod = linux
    ? "zod"
    : fileURLToPath(new URL("../../node_modules/zod/index.js", import.meta.url));
  const manifest = {
    name: "telegram",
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
 import {secret} from "${linux ? "@capybara-hq/plugin-sdk" : new URL("../../../plugin-sdk/src/index.ts", import.meta.url).href}";
 const connectionSchema=z.object({botToken:secret(z.string()),webhookSecret:secret(z.string())});
 export default {name:"telegram",version:"1.0.0",sdk:"*",provides:["channel@1"],permissions:${JSON.stringify(manifest.permissions)},channelConnectionSchema:connectionSchema,
 setup(ctx){
 if ("apiUrl" in ctx.config) throw new Error("Private endpoint during registration");
 const lane=crypto.randomUUID();
 const entered=Promise.withResolvers(), resume=Promise.withResolvers();
 ctx.provide("channel@1",{connectionSchema,features:{cards:false,edit:false,threads:false,files:{maxBytes:500000}},
 async verify(){},async send(){},async update(){},
 webhook:{async handle({request,config,broker}){
 if(config.webhookSecret||request.headers["x-telegram-bot-api-secret-token"])throw new Error("Unexpected webhook secret");
 const {size,probe}=JSON.parse(Buffer.from(request.body).toString());
 if(probe){
   const reply=body=>({kind:"respond",response:{status:200,body}});
   if(probe==="hold"){entered.resolve(); await resume.promise; return reply(lane);}
   if(probe==="resume"){resume.resolve();return reply(lane);}
   if(probe==="identity")return reply(lane);
   if(probe==="rss")return reply(String(process.memoryUsage.rss()));
   await entered.promise;
   const blob=new Blob([new Uint8Array(size)]);
   const form=new FormData();
   form.append("document",blob,"file");
   if(size>65536) form.append("caption","tail");
   try {await ctx.net.fetch("https://api.telegram.org/test",{method:"POST",body:probe==="blob"?blob:form});}
   catch(error){return reply(error.message);}
   throw new Error("Unexpected upload");
 }
 if(size){
   const events=Array.from({length:8},(_,i)=>({type:"message",messageId:String(i),
     target:{chatId:"chat",chatType:"dm"},sender:{externalId:"one",tenantId:"tenant"},
     text:"",mentionsBot:false}));
   const result={kind:"events",events,ack:{status:200}};
   let remaining=size-Buffer.byteLength(JSON.stringify(result));
   for(const event of events){
     event.text="x".repeat(Math.min(1048576,remaining));
     remaining-=event.text.length;
   }
   return result;
 }
 return {kind:"respond",response:{status:200,body:broker.configVersion}};
 }},
 async sendFile({file,broker,config}){
 if ("apiUrl" in ctx.config) throw new Error("Incorrect config.prepare projection");
 if(config.botToken) throw new Error("Unexpected credential");
 if(broker.identity?.botId!=="123" || JSON.stringify([broker,config]).includes("hidden")) throw new Error("Incorrect public bot identity");
 if(file.data.length!==300001||file.data.some((v,i)=>v!==i%251))throw new Error("Child file mismatch");
 const form=new FormData();
 form.append("caption","first");
 form.append("caption","second");
 form.append("document",new Blob([file.data]),file.name);
 const reply=await broker.request({platform:"telegram",method:"sendDocument"},form);
 if(!(await reply.json()).ok)throw new Error("Unexpected response");
 return {messageId:broker.configVersion};
 },
 async connect({signal,onEvent}){
 try{await Promise.all(["first","second"].map(tenantId=>onEvent({type:"directory_changed",tenantId})));}catch{}
 if(${!!evidence} && !signal.aborted){
   const timer=setInterval(()=>onEvent({type:"directory_changed",tenantId:"heartbeat"}).catch(()=>{}),1000);
   signal.addEventListener("abort",()=>clearInterval(timer),{once:true});
 }
 if(!signal.aborted) await new Promise(resolve=>signal.addEventListener("abort",resolve,{once:true}));
 }
 });}};
 `,
  );
  const stack = linux ? await linuxChannelStack() : undefined;
  const classes = new Set<string>();
  const live = new Set<Awaited<ReturnType<typeof startExtensionSandbox>>>();
  function track(sandbox: Awaited<ReturnType<typeof startExtensionSandbox>>) {
    live.add(sandbox);
    void sandbox.exited.then(() => live.delete(sandbox));
    return sandbox;
  }
  vi.mocked(startExtensionSandbox).mockImplementation(async (options) => {
    if (stack) {
      const actual = await vi.importActual<
        typeof import("../../src/extensions/isolated/sandbox.js")
      >("../../src/extensions/isolated/sandbox.js");
      const { postgresSocket: _gate, ...launch } = options;
      classes.add(launch.laneClass);
      recordChannelMeasurement("channel lane start", {
        laneClass: launch.laneClass,
        priority: launch.priority,
      });
      return track(
        await actual.startExtensionSandbox({
          ...launch,
          packageRoot: root,
          stagingDir: stack.isolation.socketDir,
          image: stack.isolation.image,
          engineUrl: stack.isolation.engineUrl,
        }),
      );
    }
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
    return track({
      input: child.stdin,
      output: child.stdout,
      stderr: child.stderr,
      exited,
      close: async () => {
        child.kill();
        await exited;
      },
    });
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
            const received = await receiveMultipart(options);
            expect(received.getAll("caption")).toEqual(["first", "second"]);
            uploaded.push(received.get("document") as File);
            return Response.json({ ok: true });
          },
        },
      });
    },
  } as unknown as KernelExtensionContext;
  const budget = new CodecSinkBudget();
  let interrupt: (() => void) | undefined;
  let peak = 0;
  const rss = process.memoryUsage().rss;
  let peakRss = rss;
  const reserve = budget.reserve.bind(budget);
  budget.reserve = (n) => {
    const ok = reserve(n);
    peak = Math.max(peak, budget.usedBytes);
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    if (interrupt) {
      queueMicrotask(interrupt);
      interrupt = undefined;
    }
    return ok;
  };
  const adapter = await isolatedRevision({
    onStartFailure: ({ mode, failure, category, isolationCheck }) =>
      recordChannelMeasurement("channel lane startup failure", {
        mode,
        failure,
        category,
        isolationCheck,
      }),
    codecSinkBudget: budget,
    manifest,
    revision: "channel-test",
    section: {
      entry: "./index.mjs",
      manifest: staticManifestOf(manifest),
      configSchemas: { channel: configJsonSchema(manifest.channelConnectionSchema) },
    },
    grant: {},
    identity: {
      login: "ext_test_channel",
      url: "postgresql://ext_test_channel:dedicated-password@localhost/db",
    },
    backend: testEngineBackend({ image: "sandbox", socketDir: "/socket" }),
    postgresSocket: "/tmp/.s.PGSQL.5432",
    // a mocked sandbox stages nothing
    package: { root: "/package", files: new Map() },
    runtimeUrl: "postgresql://runtime:runtime-password@localhost/db",
    session: "test-host",
    socketDir: "/socket",
    signal: lifetime.signal,
    quota,
    cleanupFault() {},
    rls: "enforce",
    databaseTimeouts: { statementMs: 60000, idleInTransactionMs: 30000 },

    roles: ["gateway", "worker"],
    effective: async () => ({
      ok: true,
      config: { apiUrl: "http://gw.internal", region: "public" },
    }),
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
  const renewed = deferred();
  let started = 0;
  let beats = 0;
  let releasedAt = 0;
  let lastBeat = 0;
  let maxBeatGapMs = 0;
  const accepted = deferred(),
    pending = deferred(),
    release = deferred();
  try {
    await adapter.setup(ctx);
    recordChannelMeasurement("channel registration", { ready: true });
    await withOrgScope("org", async () => {
      if (uploadProbe) {
        const webhook = provider.webhook;
        if (!webhook) throw new Error("Missing webhook");
        const crashed = vi.spyOn(quota, "crashed");
        const invoke = async (probe: string, size = 0) => {
          const result = await webhook.handle({
            connectionId: "connection",
            config,
            signal: lifetime.signal,
            request: {
              method: "POST",
              headers: { "x-telegram-bot-api-secret-token": "test-header" },
              receivedAt: Date.now(),
              body: Buffer.from(JSON.stringify({ probe, size })),
            },
          });
          if (result.kind !== "respond") throw new Error("Unexpected webhook result");
          return result.response.body;
        };
        const lane = await invoke("identity");
        expect(lane).toEqual(expect.any(String));
        const pending = invoke("hold");
        // Observe the concurrent result immediately, including on a child crash.
        const settled = Promise.allSettled([pending]);
        try {
          for (const [kind, size] of [
            ["blob", 65537],
            ["multipart", 65537],
            // The payload fits exactly. Only the native multipart framing crosses the limit.
            ["multipart", 65536],
          ] as const) {
            expect(await invoke(kind, size)).toBe("The HTTP request body exceeds 64 KiB");
            expect(await invoke("identity")).toBe(lane);
          }
          // Observe the child after warm-up and again after normal RPC work.
          // RSS includes allocator retention. Do not force GC or gate on a threshold.
          const attempts = 32;
          const baselineBytes = Number(await invoke("rss"));
          for (let i = 0; i < attempts; i++) {
            expect(await invoke("multipart", 65536)).toBe("The HTTP request body exceeds 64 KiB");
          }
          const afterBurstBytes = Number(await invoke("rss"));
          expect(await invoke("resume")).toBe(lane);
          expect(await settled).toEqual([{ status: "fulfilled", value: lane }]);
          const followups = 8;
          for (let i = 0; i < followups; i++) expect(await invoke("identity")).toBe(lane);
          const afterFollowupsBytes = Number(await invoke("rss"));
          const rss = {
            attempts,
            followups,
            baselineBytes,
            afterBurstBytes,
            afterFollowupsBytes,
            deltaBytes: afterFollowupsBytes - baselineBytes,
          };
          recordChannelMeasurement("oversized multipart child RSS", rss);
          console.info("Oversized multipart child RSS", rss);
          expect(crashed).not.toHaveBeenCalled();
          expect(quota.inBackoff("channel-test")).toBe(false);
        } finally {
          crashed.mockRestore();
        }
        return;
      }
      const connection = provider.connect({
        connectionId: "connection",
        config,
        signal: holder.signal,
        onEvent: async (event) => {
          if (event.type !== "directory_changed") throw new Error("wrong event");
          if (event.tenantId === "heartbeat") {
            beats++;
            const now = performance.now();
            if (lastBeat) maxBeatGapMs = Math.max(maxBeatGapMs, now - lastBeat);
            lastBeat = now;
            if (performance.now() - started > 60000) renewed.resolve();
            return;
          }
          events.push(event.tenantId);
          if (events.length === 1) throw new Error("queue unavailable");
          if (events.length === 2) {
            pending.resolve();
            await release.promise;
          }
          if (events.length === 3) {
            started = performance.now();
            accepted.resolve();
          }
        },
      });
      try {
        await Promise.race([pending.promise, connection]);
        expect(events).toEqual(["first", "first"]);
        releasedAt = performance.now();
        release.resolve();
        await Promise.race([accepted.promise, connection]);
        expect(events).toEqual(["first", "first", "second"]);
        if (evidence) {
          await Promise.race([renewed.promise, connection]);
          expect(performance.now() - started).toBeGreaterThan(60000);
          expect(events).toEqual(["first", "first", "second"]);
          if (stack) {
            const { readNodeBudget } = await vi.importActual<
              typeof import("../../src/extensions/isolated/sandbox.js")
            >("../../src/extensions/isolated/sandbox.js");
            recordChannelMeasurement(
              "sandbox resources",
              (await readNodeBudget(stack.isolation.engineUrl)).classes,
            );
          }
        }
      } finally {
        release.resolve();
        const abortAt = performance.now();
        holder.abort();
        await connection;
        if (evidence)
          recordChannelMeasurement("channel lease", {
            classes: [...classes],
            elapsedMs: abortAt - started,
            beats,
            maxBeatGapMs,
            releaseToNextEventMs: started - releasedAt,
            abortToSettledMs: performance.now() - abortAt,
            deliveryOrder: events,
          });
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
      const transfer = fileArgs(config);
      const expected = Buffer.alloc(300001);
      for (let at = 0; at < expected.length; at++) expected[at] = at % 251;
      transfer.file.data = expected;
      const invokes = vi.spyOn(IsolatedLanes.prototype, "invoke");
      const pulls = vi.spyOn(ChannelExchange.prototype, "pull");
      try {
        await expect(provider.sendFile(transfer)).resolves.toEqual({ messageId: "connection" });
        // Channel callbacks skip config versions. Exercise the actual prepare encoder
        // with the projected lane input as well, so a versioned callback stays safe.
        const scope = invokes.mock.calls.find(([name]) => name === "channel.sendFile")?.[2];
        expect(scope?.config).toEqual({ region: "public" });
        const frames: unknown[] = [];
        const lane = new IsolatedLaneConfig(
          {
            async call(method, frame) {
              if (method === "config.prepare") frames.push(frame);
              return null;
            },
            close() {},
          },
          "org",
        );
        await lane.withVersion(scope?.config, lifetime.signal, async () => {});
        expect(frames).toEqual([expect.objectContaining({ config: { region: "public" } })]);
        expect(JSON.stringify(frames)).not.toContain("gw.internal");
        const offsets = pulls.mock.calls.map(([at]) => at);
        expect(offsets).toEqual([0, 65536, 131072, 196608, 262144]);
        if (evidence) recordChannelMeasurement("channel file", { offsets, bytes: expected.length });
      } finally {
        invokes.mockRestore();
        pulls.mockRestore();
      }
      expect(versions).toEqual(["connection", "connection", "connection"]);
      expect(uploaded).toHaveLength(1);
      expect(uploaded[0]?.name).toBe("fixture.txt");
      expect(uploaded[0]?.type).toBe("text/plain");
      if (!uploaded[0]) throw new Error("Missing file");
      expect(Buffer.from(await uploaded[0].arrayBuffer()).equals(expected)).toBe(true);
      if (evidence) {
        const webhook = provider.webhook;
        const deliver = (size: number, signal = hook.signal) =>
          webhook.handle({
            ...hook,
            signal,
            request: { ...hook.request, body: Buffer.from(JSON.stringify({ size })) },
          });
        const replies = await Promise.all([
          deliver(CODEC_SINK_MAX_BYTES),
          deliver(CODEC_SINK_MAX_BYTES),
        ]);
        expect(replies.map((reply) => reply.kind)).toEqual(["events", "events"]);
        expect(peak).toBeGreaterThanOrEqual(CODEC_SINK_MAX_BYTES);
        expect(budget.usedBytes).toBe(0);
        await expect(deliver(CODEC_SINK_MAX_BYTES + 1)).rejects.toThrow();
        expect(budget.usedBytes).toBe(0);
        const cancel = new AbortController();
        interrupt = () => cancel.abort();
        await expect(deliver(CODEC_SINK_MAX_BYTES, cancel.signal)).rejects.toThrow();
        expect(cancel.signal.aborted).toBe(true);
        expect(budget.usedBytes).toBe(0);
        let exited: Promise<void> | undefined;
        interrupt = () => {
          exited = Promise.all([...live].map((lane) => lane.close())).then(() => {});
        };
        await expect(deliver(CODEC_SINK_MAX_BYTES)).rejects.toThrow();
        expect(exited).toBeDefined();
        await exited;
        expect(budget.usedBytes).toBe(0);
        recordChannelMeasurement("channel webhook", {
          abortAndExitReclaimed: true,
          concurrent: 2,
          bytes: CODEC_SINK_MAX_BYTES,
          peakReserved: peak,
          remaining: budget.usedBytes,
          rssBefore: rss,
          peakRss,
          rssAfter: process.memoryUsage().rss,
        });
      }
    });
  } finally {
    holder.abort();
    lifetime.abort();
    await adapter.dispose?.(ctx);
    await stack?.stop();
    await rm(root, { force: true, recursive: true });
  }
}

it.each(["lost", "replaced"])(
  "fences an in-flight enqueue and further events when the supervisor holder is %s",
  async (reason) => {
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
