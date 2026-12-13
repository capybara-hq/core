import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import {
  ISOLATED_STREAM_CHUNK as chunk,
  ISOLATED_MODEL_UPLOAD_BYTES,
} from "../../src/extensions/isolated/child-protocol.js";
import { childNet, type InvokeBroker } from "../../src/extensions/isolated/child-streams.js";
import {
  CodecInvocation,
  type CodecScope,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { IsolatedRpcPeer, RpcByteChunk } from "../../src/extensions/isolated/rpc.js";

const url = "https://model.example/chat";
const size = 5 * chunk + 7;
function setup(budget = new CodecSinkBudget(size), limit = size) {
  const lane: CodecScope = {
    revision: "rev",
    lane: "lane",
    mode: "org",
    orgId: "one",
    role: "worker",
    invocation: "call",
  };
  const parent = new AbortController();
  const codec = new CodecInvocation(lane, {
    maxTimeoutMs: 60_000,
    parentDeadline: performance.now() + 60_000,
    signal: parent.signal,
    maxReferences: 4,
    netFetchLimit: 2,
  });
  const config = {
    scope: "org",
    operation: "model-provider.stream",
    orgId: "one",
    config: {},
    model: "m",
    source: "copy",
    uploadBytes: limit,
  } as const;
  const scope: Invocation = {
    mode: "org",
    orgId: "one",
    codec,
    signal: codec.signal,
    credentialConfig: config,
  };
  const sent = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
  const network = vi.fn(async () => true);
  const broker = createIsolatedBroker({
    ctx: { net: { fetch: sent }, log: { warn: vi.fn() } } as unknown as KernelExtensionContext,
    revision: "rev",
    modelUploadBudget: budget,
    plugin: "test",
    current: () => true,
    network,
    effects: vi.fn(),
    keys: vi.fn(),
  });
  const call = (name: string, args: unknown[], requester = lane) =>
    broker(`broker.net.${name}`, args, scope, codec.signal, requester);
  const send: InvokeBroker = async <T>(
    domain: string,
    method: string,
    args: unknown[],
    _signal?: AbortSignal | null,
    bytes?: Uint8Array,
  ) => {
    expect(domain).toBe("net");
    return (await call(method, bytes ? [...args, bytes] : args)) as T;
  };
  const net = childNet(
    send,
    () => codec.signal,
    () => false,
    () => true,
  );
  return { lane, codec, parent, scope, sent, network, budget, call, net, send };
}
describe("model vendor uploads", () => {
  it("sends exact binary bytes above Control size through the normal network checks", async () => {
    const { codec, call, sent, budget, network } = setup();
    const one = new PassThrough();
    const two = new PassThrough();
    const caller = new IsolatedRpcPeer(one, two);
    const receiver = new IsolatedRpcPeer(two, one, {
      handle: async (method, payload) => {
        const binary = payload instanceof RpcByteChunk ? payload : undefined;
        const args = (binary?.metadata ?? payload) as unknown[];
        return call(method.slice("broker.net.".length), binary ? [...args, binary.bytes] : args);
      },
    });
    const wire: InvokeBroker = async <T>(
      domain: string,
      method: string,
      args: unknown[],
      signal?: AbortSignal | null,
      bytes?: Uint8Array,
    ) => {
      while (args.length && args.at(-1) === undefined) args.pop();
      return (await caller.call(
        `broker.${domain}.${method}`,
        bytes ? new RpcByteChunk(args, bytes) : args,
        { signal: signal ?? codec.signal },
      )) as T;
    };
    const net = childNet(
      wire,
      () => codec.signal,
      () => false,
      () => true,
    );
    try {
      const data = Uint8Array.from({ length: size }, (_, i) => i % 253);
      const res = await net.fetch(url, {
        method: "POST",
        body: data,
        headers: { "content-type": "application/octet-stream" },
      });
      expect(res.status).toBe(200);
      expect(network).toHaveBeenCalledOnce();
      expect(sent).toHaveBeenCalledOnce();
      const body = sent.mock.calls[0]?.[1].body;
      expect(body instanceof Uint8Array && Buffer.from(body).equals(data)).toBe(true);
      expect(codec.referenceCount).toBe(0);
      expect(budget.usedBytes).toBe(0);
    } finally {
      caller.close();
      receiver.close();
      codec.close();
    }
  });
  it("waits for each credit and preserves multipart image bytes and boundary", async () => {
    const { codec, send, sent, budget } = setup();
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let chunks = 0;
    const slow: InvokeBroker = async <T>(...args: Parameters<InvokeBroker>) => {
      if (args[1] === "chunk" && ++chunks === 1) await gate;
      return send<T>(...args);
    };
    const net = childNet(
      slow,
      () => codec.signal,
      () => false,
      () => true,
    );
    try {
      const form = new FormData();
      const data = new Uint8Array(4 * chunk).fill(251);
      form.append("image", new Blob([data], { type: "image/png" }), "input.png");
      const request = net.fetch(url, { method: "POST", body: form });
      await vi.waitFor(() => expect(chunks).toBe(1));
      expect(sent).not.toHaveBeenCalled();
      resume();
      await request;
      expect(chunks).toBe(5);
      const init = sent.mock.calls[0]?.[1];
      const parsed = await new Response(init?.body, { headers: init?.headers ?? {} }).formData();
      const file = parsed.get("image");
      expect(file instanceof Blob && Buffer.from(await file.arrayBuffer()).equals(data)).toBe(true);
      expect(budget.usedBytes).toBe(0);
    } finally {
      resume();
      codec.close();
    }
  });
  it("keeps inline bodies available and the ordinary 64 KiB ceiling unchanged", async () => {
    const { send, call, scope, codec, sent } = setup();
    try {
      const ordinary = childNet(
        send,
        () => codec.signal,
        () => false,
      );
      await ordinary.fetch(url, { method: "POST", body: new Uint8Array(chunk) });
      await expect(
        ordinary.fetch(url, { method: "POST", body: new Uint8Array(chunk + 1) }),
      ).rejects.toThrow("64 KiB");
      delete scope.credentialConfig;
      await expect(call("upload", [size])).rejects.toThrow();
      expect(sent).toHaveBeenCalledOnce();
    } finally {
      codec.close();
    }
  });
  it("reserves before allocation and releases on cancellation, including abandoned chunks", async () => {
    const a = setup();
    const b = setup(a.budget);
    try {
      await expect(a.call("upload", [size + 1])).rejects.toThrow();
      const handle = await a.call("upload", [size]);
      await a.call("chunk", [handle, 0, new Uint8Array(chunk)]);
      expect(a.budget.usedBytes).toBe(size);
      await expect(b.call("upload", [size])).rejects.toMatchObject({ code: "overloaded" });
      a.parent.abort();
      expect(a.budget.usedBytes).toBe(0);
      await expect(a.call("chunk", [handle, chunk, new Uint8Array(chunk)])).rejects.toThrow();
      await b.call("upload", [size]);
    } finally {
      a.codec.close();
      b.codec.close();
    }
    expect(a.budget.usedBytes).toBe(0);
  });
  it("holds the replica reservation until a cancelled vendor fetch settles", async () => {
    const { codec, net, sent, budget, parent } = setup();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    try {
      sent.mockImplementationOnce(async () => {
        parent.abort();
        await gate;
        throw new Error("aborted");
      });
      const request = net.fetch(url, { method: "POST", body: new Uint8Array(size) });
      await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
      expect(budget.usedBytes).toBe(size);
      finish();
      await expect(request).rejects.toThrow();
      expect(budget.usedBytes).toBe(0);
    } finally {
      finish();
      codec.close();
    }
  });
  it("rejects excess transport size and denied network access before dispatch", async () => {
    const limit = ISOLATED_MODEL_UPLOAD_BYTES + 1;
    const { codec, call, net, sent, network, budget } = setup(new CodecSinkBudget(limit), limit);
    try {
      await expect(call("upload", [limit])).rejects.toMatchObject({ code: "refused" });
      network.mockResolvedValue(false);
      await expect(
        net.fetch(url, { method: "POST", body: new Uint8Array(size) }),
      ).rejects.toThrow();
      expect(sent).not.toHaveBeenCalled();
      expect(budget.usedBytes).toBe(0);
    } finally {
      codec.close();
    }
  });
  it.each(["offset", "oversize", "short", "truncated", "mixed"])(
    "discards an invalid %s upload",
    async (fault) => {
      const { codec, call, sent, budget } = setup();
      try {
        const id = await call("upload", [size]);
        const result =
          fault === "truncated" || fault === "mixed"
            ? call("fetch", [
                url,
                {
                  method: "POST",
                  headers: [],
                  upload: id,
                  ...(fault === "mixed" && { body: "AA==" }),
                },
              ])
            : call("chunk", [
                id,
                fault === "offset" ? 1 : 0,
                new Uint8Array(fault === "oversize" ? chunk + 1 : fault === "short" ? 1 : chunk),
              ]);
        await expect(result).rejects.toThrow();
        expect(sent).not.toHaveBeenCalled();
        expect(budget.usedBytes).toBe(0);
      } finally {
        codec.close();
      }
    },
  );
  it("rejects another lane and consumes the completed handle once", async () => {
    const { lane, codec, call, sent, budget } = setup();
    try {
      const id = await call("upload", [chunk + 1]);
      await expect(
        call("chunk", [id, 0, new Uint8Array(chunk)], { ...lane, lane: "other" }),
      ).rejects.toThrow();
      await call("chunk", [id, 0, new Uint8Array(chunk)]);
      await call("chunk", [id, chunk, new Uint8Array(1)]);
      const args = [url, { method: "POST", headers: [], upload: id }];
      await call("fetch", args);
      await expect(call("fetch", args)).rejects.toThrow();
      expect(sent).toHaveBeenCalledOnce();
      expect(budget.usedBytes).toBe(0);
    } finally {
      codec.close();
    }
  });
});
