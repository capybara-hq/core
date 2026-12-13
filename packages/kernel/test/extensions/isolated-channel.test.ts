import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ChannelExchange } from "../../src/extensions/isolated/codecs/channel.js";
import { CodecInvocation } from "../../src/extensions/isolated/codecs/index.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc.js";

const initialize = { entry: "index.mjs", nonce: "bootstrap-ticket", mode: "deployment" };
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
  const exchange = new ChannelExchange("connect", {
    connectionId: "id",
    config: {},
    signal,
    onEvent: async (event) => {
      if (event.type !== "directory_changed") throw new Error("unexpected event");
      await persist(event.tenantId);
    },
  });
  const request = exchange.request(codec);
  return { controller, codec, exchange, request, signal };
}
it("consumes a callback once and withholds the replacement on durable failure", async () => {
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

it("registers a channel in a real child and waits for durable acceptance before the next event", async () => {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { IsolatedRpcPeer } = await import("../../src/extensions/isolated/rpc.js");
  const root = await mkdtemp(join(tmpdir(), "cap-channel-"));
  const zod = fileURLToPath(new URL("../../node_modules/zod/index.js", import.meta.url));
  await writeFile(
    join(root, "index.mjs"),
    `
 import {z} from "${zod}";
 const connectionSchema=z.object({});
 export default {name:"test-channel",version:"1.0.0",sdk:"*",provides:["channel@1"],channelConnectionSchema:connectionSchema,
 setup(ctx){ctx.provide("channel@1",{connectionSchema,features:{cards:false,edit:false,threads:false,files:{maxBytes:500000}},
 async verify(){},async send(){},async update(){},
 async sendFile({file}){return {messageId:String(file.data.length)+"-"+file.data.at(-1)};},
 async connect({onEvent}){await onEvent({type:"directory_changed",tenantId:"first"});await onEvent({type:"directory_changed",tenantId:"second"});}
 });}};
 `,
  );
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
  child.stderr.pipe(process.stderr);
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const entered = deferred(),
    persist = deferred();
  const seen: string[] = [];
  const { codec, exchange, request, signal } = gateway(async (tenant) => {
    seen.push(tenant);
    entered.resolve();
    await persist.promise;
  });
  const bytes = Buffer.alloc(300001, 7);
  const peer = new IsolatedRpcPeer(child.stdout, child.stdin, {
    handle: async (method, payload) => {
      const { args } = payload as { args: unknown[] };
      if (method === "broker.channel.pull") {
        const at = Number(args[0]);
        return new RpcByteChunk({ offset: at }, bytes.subarray(at, at + 65536));
      }
      if (method !== "broker.channel.event") throw new Error("Unexpected method");
      return exchange.accept(codec, scope, args[0], args[1], signal, async () => true);
    },
  });
  try {
    const registered = await peer.call("initialize", initialize);
    expect(registered).toMatchObject({ callbacks: [{ kind: "channel", id: "channel" }] });
    const result = peer.call("invoke", {
      callback: "channel.connect",
      invocation: "one",
      args: [request],
    });
    await Promise.race([entered.promise, result]);
    expect(seen).toEqual(["first"]);
    persist.resolve();
    await result;
    expect(seen).toEqual(["first", "second"]);
    expect(
      await peer.call("invoke", {
        callback: "channel.sendFile",
        invocation: "two",
        args: [{ config: {}, file: {}, size: bytes.length }],
      }),
    ).toEqual({ messageId: "300001-7" });
  } finally {
    persist.resolve();
    codec.close();
    peer.close();
    child.kill();
    await exited;
    await rm(root, { force: true, recursive: true });
  }
});
