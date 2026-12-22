import {
  type BrokeredObjectStore,
  PRIVATE_ENDPOINT_KEY_PREFIX,
  platformOnly,
  type StorageOperation,
  secret,
} from "@capybara-hq/plugin-sdk";
import { type Agent, MockAgent } from "undici";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createExtensionNet } from "../../src/ctx/net.js";
import {
  DeploymentProfileLease,
  type ProfileStore,
} from "../../src/extensions/deployment-profile.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { invocationUsesConfig } from "../../src/extensions/isolated/child-protocol.js";
import { ChildRegistrationLedger } from "../../src/extensions/isolated/child-registration.js";
import { CleanupOwners } from "../../src/extensions/isolated/cleanup-guard.js";
import { CodecInvocation, CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import {
  storageNamingConfig,
  storageOperation,
} from "../../src/extensions/isolated/codecs/object-store.js";
import {
  dispatchStorageStep,
  StorageBinding,
  storageAdapter,
  storageDiagnostics,
  storageInvocation,
} from "../../src/extensions/isolated/object-store-broker.js";
import { ReservedMultipart } from "../../src/extensions/isolated/reserved-multipart.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { IsolatedRpcError, STREAM_FRAME_BYTES } from "../../src/extensions/isolated/rpc-frame.js";
import { STREAM_WINDOW_BYTES } from "../../src/extensions/isolated/rpc-stream.js";
import {
  reviewedStorageConfig,
  S3Transport,
  StorageClients,
} from "../../src/extensions/isolated/s3-transport.js";
import { PersonalStorageAdmission } from "../../src/extensions/isolated/storage-admission.js";
import { PART_SIZE, storageStream } from "../../src/extensions/isolated/storage-stream.js";
import {
  type GrantSurface,
  leaseStateOf,
  RevisionLeases,
} from "../../src/extensions/revocation-leases.js";
import { CleanupReservation } from "../../src/extensions/storage-cleanup-policy.js";

const scope = {
  mode: "deployment",
  role: "worker",
  invocation: "call",
  revision: "rev",
  lane: "lane",
} as const;
const config = {
  endpoint: "https://private.example",
  publicEndpoint: "https://public.example",
  region: "us-east-1",
  forcePathStyle: true,
  bucket: "test-bucket",
  accessKeyId: "ACCESS-CANARY",
  secretAccessKey: "SECRET-CANARY",
};
const fields = {
  endpoint: z.string(),
  publicEndpoint: z.string(),
  region: z.string(),
  forcePathStyle: z.boolean(),
  bucket: z.string(),
  accessKeyId: secret(z.string()),
  secretAccessKey: secret(z.string()),
};
const key = "deployment/test/a b";
const post = {
  method: "presignPut",
  key,
  options: { ttlSeconds: 90, maxSize: 42, contentType: "text/plain" },
} as const;
function fixture(
  op: StorageOperation = post,
  fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 204 })),
  io: ConstructorParameters<typeof StorageBinding>[4] = {},
  budget = new CodecSinkBudget(),
  owner?: ReturnType<StorageClients["acquire"]>,
  personal?: ConstructorParameters<typeof StorageBinding>[8],
  confirm?: () => Promise<boolean>,
) {
  let live = true;
  let current = true;
  let now = 0;
  const codec = new CodecInvocation(scope, {
    now: () => now,
    parentDeadline: 60_000,
    maxTimeoutMs: 60_000,
    maxReferences: 1,
  });
  const traces: unknown[] = [];
  const record = (message: unknown) => {
    traces.push(message);
  };
  storageDiagnostics.subscribe(record);
  const log = { warn: vi.fn() };
  const observer = { streamFrame: vi.fn(), streamOpened: vi.fn(), streamClosed: vi.fn() };
  const transient = vi.fn(),
    unavailable = vi.fn();
  const transport = owner?.transport ?? new S3Transport(config, { fetch });
  const binding = new StorageBinding(
    op,
    reviewedStorageConfig(platformOnly(z.object(fields)), owner?.config ?? config),
    transport,
    () => current && !owner?.stop.signal.aborted,
    io,
    { log, observer, transient, unavailable },
    owner?.stop.signal,
    budget,
    personal,
  );
  const request = binding.request(codec, confirm ?? (async () => live));
  const frames: unknown[] = [request];
  const step = async (action: string) => {
    const args = [request.handle, action];
    frames.push(args);
    const progress = await dispatchStorageStep(codec, scope, args, codec.signal);
    frames.push(progress);
    return progress;
  };
  const ledger = new ChildRegistrationLedger(
    undefined,
    undefined,
    async <T>(_domain: string, _method: string, args: unknown[]) =>
      (await step(String(args[1]))) as T,
  );
  const provider: BrokeredObjectStore = {
    transport: "s3",
    async execute(operation, next) {
      if (operation.method === "deletePrefix") {
        for (;;) {
          const progress = await next("listForDeletion");
          if (progress.done) return progress.instruction;
          await next("deletePage");
        }
      }
      if (operation.method === "put" && operation.size === undefined) {
        await next("beginMultipart");
        for (;;) {
          const uploaded = await next("uploadPart");
          if (uploaded.done) throw new Error("Early completion");
          if (!uploaded.count) break;
        }
        const complete = await next("completeMultipart");
        if (!complete.done) throw new Error("Incomplete");
        return complete.instruction;
      }
      const result = await next(operation.method);
      if (!result.done) throw new Error("Expected a terminal");
      return result.instruction;
    },
    async uri(full) {
      return `s3://test-bucket/${full}`;
    },
  };
  ledger.runners().provide("object-store@1", provider);
  const invoke = async () => {
    const response = await ledger.handler("object-store")([request], codec.signal, {});
    frames.push(response);
    return response;
  };
  return {
    binding,
    transient,
    unavailable,
    transport,
    observer,
    log,
    traces,
    codec,
    step,
    invoke,
    frames,
    request,
    fetch,
    ledger,
    replace: () => {
      current = false;
    },
    revoke: () => {
      live = false;
    },
    expire: () => {
      now = 60_001;
    },
    close: () => {
      storageDiagnostics.unsubscribe(record);
      void binding.close();
      transport.close();
      codec.close();
    },
  };
}

function assertControlOnly(f: ReturnType<typeof fixture>) {
  const captured = [
    f.frames,
    f.traces,
    f.log.warn.mock.calls,
    ...Object.values(f.observer).map((spy) => spy.mock.calls),
  ];
  const inspect = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
      throw new Error("Unexpected binary payload in control or telemetry");
    for (const field of Object.values(value)) inspect(field);
  };
  inspect(captured);
  const encoded = JSON.stringify(captured);
  expect(encoded).not.toMatch(/CANARY|Signature|Policy|X-Amz-Credential|https:/i);
  expect(encoded).not.toContain(Buffer.from("FILE-CANARY").toString("base64"));
  expect(encoded).not.toContain(JSON.stringify([...Buffer.from("FILE-CANARY")]));
}

// Use the production network policy, client pool, S3 serializer and response parser.
// Only DNS and the final HTTP dispatcher are in memory. No socket can be opened.
function heldMultipart(privateStore = false) {
  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const plugin = "object-store-s3";
  const alias = "object-store";
  const key = PRIVATE_ENDPOINT_KEY_PREFIX + alias;
  const endpoint = privateStore ? "http://seaweedfs-s3:8333" : config.endpoint;
  const source = { ...config, endpoint };
  const route = { origin: endpoint, plugins: [plugin], pathPrefix: "/", allowLoopback: false };
  let routed = privateStore;
  let grant: GrantSurface = {
    generation: 1,
    state: "approved",
    keys: [key, "provides:object-store@1"],
    disabledKeys: [],
    retiredKeys: [],
    realms: {},
    retiredForcing: {},
  };
  const leases = new RevisionLeases({
    epochs: { start() {}, fresh: () => "1", ensureFresh: async () => "1" },
    read: async (shas) => new Map(shas.map((sha) => [sha, leaseStateOf(grant)])),
    onUnload() {},
    onRestored() {},
  });
  const lease = leases.open({ plugin, sha256: "a".repeat(64), inProcess: false });
  if (!lease) throw new Error("Missing test lease");
  const ctx = new AbortController();
  const deleting = gate();
  const acknowledge = gate();
  const created = gate();
  const deliver = gate();
  const part = gate();
  const secondPull = gate();
  const blocked = gate();
  const cancel = vi.fn(() => blocked.resolve());
  const sent: string[] = [];
  const agents: Array<() => Promise<void>> = [];
  const net = createExtensionNet({
    config: {
      get: () =>
        ({
          net: {
            allowInsecureLoopback: false,
            noProxy: [],
            privateEndpoints: routed ? { [alias]: route } : {},
          },
        }) as never,
    },
    allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
    plugin,
    isolated: true,
    reuseConnections: true,
    signal: ctx.signal,
    privateEndpointDeclared: (name) => privateStore && name === alias,
    privateEndpointGranted: async (name) => {
      const permission = PRIVATE_ENDPOINT_KEY_PREFIX + name;
      if (await lease.check(permission)) return { allowed: true, signal: lease.signal(permission) };
      const reason = lease.refusalOf(permission);
      return { allowed: false, reason: reason === "undeclared" ? "ungranted" : reason };
    },
    log: { warn: vi.fn() },
    seams: {
      lookup: async () => [{ address: privateStore ? "10.20.30.40" : "93.184.216.34", family: 4 }],
      dispatcherFor: () => {
        const agent = new MockAgent();
        // The production pool reads per-origin stats and calls destroy. MockAgent only provides close.
        let closing: Promise<void> | undefined;
        const destroy = () => {
          closing ??= agent.close();
          return closing;
        };
        Object.assign(agent, { destroy, stats: {} });
        agents.push(destroy);
        agent.disableNetConnect();
        const store = agent.get(endpoint);
        store
          .intercept({ path: /.*/, method: /.*/ })
          .reply(async ({ method, path }) => {
            const target = new URL(path, endpoint);
            if (target.pathname === "/test-bucket/deployment/held.bin") {
              if (method === "POST" && target.searchParams.has("uploads")) {
                sent.push("create");
                created.resolve();
                await deliver.promise;
                return {
                  statusCode: 200,
                  data: "<InitiateMultipartUploadResult><UploadId>held+id</UploadId></InitiateMultipartUploadResult>",
                };
              }
              if (method === "DELETE" && target.searchParams.get("uploadId") === "held+id") {
                sent.push("abort");
                deleting.resolve();
                await acknowledge.promise;
                return { statusCode: 204 };
              }
            }
            sent.push("unexpected");
            return { statusCode: 403 };
          })
          .persist();
        return agent as unknown as Agent;
      },
    },
  });
  const clients = new StorageClients(net, ctx.signal);
  const owner = clients.acquire(source, source);
  const budget = new CodecSinkBudget();
  const reserve = budget.reserve.bind(budget);
  vi.spyOn(budget, "reserve").mockImplementation((bytes) => {
    const ok = reserve(bytes);
    if (ok && bytes === PART_SIZE) part.resolve();
    return ok;
  });
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        if (++pulls === 1) {
          c.enqueue(new Uint8Array(16 * 1024));
          return;
        }
        secondPull.resolve();
        return blocked.promise;
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  const f = fixture(
    { method: "put", key: "deployment/held.bin", contentType: "text/plain" },
    undefined,
    { body },
    budget,
    owner,
  );
  return {
    f,
    body,
    generation: owner.stop.signal,
    ctx,
    net,
    created,
    deliver,
    part,
    secondPull,
    cancel,
    sent,
    deleting,
    acknowledge,
    endpoint,
    aliasSignal: () => lease.signal(key),
    newWork: () => clients.acquire(source, source),
    async withdraw(reason: "revision" | "alias" | "policy") {
      if (reason === "policy") {
        routed = false;
        return;
      }
      grant = {
        ...grant,
        state: reason === "revision" ? "revoked" : "partially_revoked",
        disabledKeys: reason === "revision" ? grant.keys : [key],
      };
      await leases.fence(plugin);
    },
    async dispose() {
      acknowledge.resolve();
      lease.close();
      deliver.resolve();
      ctx.abort();
      f.close();
      await Promise.all(agents.map((close) => close()));
    },
  };
}

function testOwners() {
  return new CleanupOwners(
    new AbortController().signal,
    () => {},
    () => 2,
    () => ({ events: new EventTarget(), ready: Promise.resolve(), close: async () => {} }),
  );
}

function expectUnconfirmedCleanup(f: ReturnType<typeof fixture>) {
  // Match the entire record so an upload ID, key or vendor error cannot slip through.
  const message = "Object storage multipart cleanup failed";
  const records = f.log.warn.mock.calls.filter(([msg]) => msg === message);
  expect(records).toStrictEqual([[message, { httpStatus: 0, s3Code: "Unknown" }]]);
}

describe("revoked multipart cleanup", () => {
  it.each([true, false])(
    "refuses inconsistent deployment-only admission (%s) before binding",
    async (deploymentOnly) => {
      await expect(
        isolatedRevision({
          deploymentOnly,
          storageAdmission: deploymentOnly ? undefined : {},
        } as never),
      ).rejects.toMatchObject({ code: "refused" });
    },
  );

  it.each([true, false])(
    "holds Create until reservation commits and releases on close (retired %s)",
    async (retired) => {
      let enter!: () => void, release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const committed = new Promise<void>((resolve) => {
        release = resolve;
      });
      const finish = vi.fn(async () => {});
      const issue = vi.fn(async () => {
        enter();
        await committed;
        return new CleanupReservation(async () => {}, finish);
      });
      const owners = testOwners();
      const begin = vi.spyOn(ReservedMultipart.prototype, "create").mockResolvedValue("CANARY");
      const abort = vi.spyOn(ReservedMultipart.prototype, "abort").mockResolvedValue(204);
      const fetch = vi.fn(async () => {
        throw Error("Ordinary network used");
      });
      const f = fixture(
        { method: "put", key, contentType: "text/plain" },
        fetch,
        { body: new Uint8Array([1]) },
        undefined,
        undefined,
        new PersonalStorageAdmission(issue, () => true, owners),
      );
      try {
        const step = f.step("beginMultipart");
        await Promise.race([entered, step]);
        expect(begin).not.toHaveBeenCalled();
        if (retired) await f.binding.close();
        release();
        if (retired) await expect(step).rejects.toThrow();
        else await step;
        expect(issue).toHaveBeenCalledOnce();
        expect(begin).toHaveBeenCalledTimes(retired ? 0 : 1);
        await f.binding.close();
        await owners.drain(100);
        expect(fetch).not.toHaveBeenCalled();
        expect(finish).toHaveBeenCalledOnce();
        assertControlOnly(f);
      } finally {
        release();
        begin.mockRestore();
        abort.mockRestore();
        f.close();
      }
    },
  );
  it.each(["same archive replacement", "lost readiness", "expired profile", "cancelled"] as const)(
    "refuses %s during the final asynchronous codec confirmation",
    async (mode) => {
      const pin = {
        npm: "@capybara-hq/plugin-object-store-s3",
        version: "1.0.0",
        integrity: "sha512-test",
        entry: "./index.js",
        sha256: "a".repeat(64),
        treeDigest: "b".repeat(64),
      };
      const original = { pin, ready: true };
      let current = original;
      let enter!: () => void, release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const finish = vi.fn(async () => {});
      const lease = new DeploymentProfileLease({
        acquire: async () => "1",
        release: async () => {},
        reserve: async () => new CleanupReservation(async () => {}, finish),
      } as unknown as ProfileStore);
      await lease.start(["personal_storage", pin.npm, pin.version, pin.integrity].join(":"));
      const personal = lease.bindStorage(pin, 1, "api", {
        serving: () => current === original && original.ready,
        checkGrant: async () => true,
      });
      let calls = 0;
      const f = fixture(
        { method: "put", key, contentType: "text/plain" },
        undefined,
        { body: new Uint8Array([1]) },
        undefined,
        undefined,
        personal,
        async () => {
          if (++calls === 2) {
            enter();
            await blocked;
          }
          return true;
        },
      );
      const begin = vi.spyOn(f.transport, "begin").mockResolvedValue("CANARY");
      try {
        const step = f.step("beginMultipart");
        await Promise.race([entered, step]);
        if (mode === "same archive replacement") current = { ...original };
        if (mode === "lost readiness") original.ready = false;
        if (mode === "expired profile") await lease.stop(false);
        if (mode === "cancelled") await f.binding.close();
        release();
        await expect(step).rejects.toMatchObject({ code: "refused" });
        expect(begin).not.toHaveBeenCalled();
        await f.binding.close();
        expect(finish).toHaveBeenCalledOnce();
      } finally {
        release();
        f.close();
        await lease.stop(true);
      }
    },
  );
  it.each([true, false])(
    "preserves the upload outcome on uncertain reservation release (committed %s)",
    async (committed) => {
      const finish = vi.fn(async () => {
        throw new Error("PG-CANARY");
      });
      const owners = testOwners();
      const personal = new PersonalStorageAdmission(
        async () => new CleanupReservation(async () => {}, finish),
        () => true,
        owners,
      );
      const f = fixture(
        { method: "put", key, contentType: "text/plain" },
        undefined,
        { body: new Uint8Array([1]) },
        undefined,
        undefined,
        personal,
      );
      const original = new Error("original failure");
      const begin = vi.spyOn(ReservedMultipart.prototype, "create").mockResolvedValue("CANARY");
      vi.spyOn(f.transport, "upload").mockResolvedValue("tag");
      const abort = vi.spyOn(ReservedMultipart.prototype, "abort").mockResolvedValue(204);
      const complete = vi.spyOn(f.transport, "complete").mockResolvedValue("final");
      try {
        const result = storageInvocation(
          f.binding,
          undefined,
          new AbortController().signal,
          async () => {
            if (!committed) {
              await f.step("beginMultipart");
              throw original;
            }
            return f.binding.redeem(f.codec, await f.invoke());
          },
        );
        if (committed) await expect(result).resolves.toMatchObject({ key, etag: "final", size: 1 });
        else await expect(result).rejects.toBe(original);
        await f.binding.close();
        expect(await owners.drain(100)).toBe(false);
        expect(complete).toHaveBeenCalledTimes(committed ? 1 : 0);
        expect(f.binding.retryable).toBe(false);
        expect(finish).toHaveBeenCalledOnce();
        expect(f.log.warn.mock.calls).toEqual([
          committed
            ? ["Object storage multipart reservation release unconfirmed"]
            : [
                "Object storage multipart cleanup failed",
                { reason: "release_unconfirmed", releaseConfirmed: false, httpStatus: 0 },
              ],
        ]);
        assertControlOnly(f);
      } finally {
        begin.mockRestore();
        abort.mockRestore();
        f.close();
      }
    },
  );
  it("rejects forged personal admission before Create and never calls its methods", async () => {
    const reserve = vi.fn();
    const f = fixture(
      { method: "put", key, contentType: "text/plain" },
      undefined,
      { body: new Uint8Array([1]) },
      undefined,
      undefined,
      { reserve } as never,
    );
    try {
      await expect(f.step("beginMultipart")).rejects.toThrow();
      expect(f.fetch).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
  // The generic constructor has no trusted personal admission proof. Never
  // authorize a post-revocation DELETE in these fixtures to satisfy cleanup.
  it.each(["codec", "grant", "generation", "caller"] as const)(
    "separates %s cancellation from public put teardown",
    async (cause) => {
      const t = heldMultipart(true);
      const closing = vi.spyOn(t.f.binding, "close");
      const caller = new AbortController();
      const grant = new AbortController();
      const detach = t.f.binding.watchCancellation(grant.signal);
      const reason = new Error("caller cancellation");
      const store = storageAdapter(false, <T>(_op: StorageOperation, signal?: AbortSignal) =>
        storageInvocation(t.f.binding, signal, t.generation, () => t.f.invoke() as Promise<T>),
      );
      try {
        t.deliver.resolve();
        const call = store.put("deployment/held.bin", t.body, {
          contentType: "text/plain",
          signal: caller.signal,
        });
        const rejected = vi.fn();
        const observed = call.then(() => {
          throw new Error("Unexpected success");
        }, rejected);
        await Promise.race([t.part.promise, observed]);
        if (cause === "codec") t.f.codec.close();
        else if (cause === "grant") grant.abort();
        else if (cause === "generation") t.ctx.abort();
        else caller.abort(reason);
        if (cause !== "generation") await t.deleting.promise;
        await new Promise<void>((done) => setImmediate(done));
        expect(rejected).toHaveBeenCalledOnce();
        const error = rejected.mock.calls[0]?.[0];
        if (cause === "caller") expect(error).toBe(reason);
        else {
          expect(error).toBeInstanceOf(IsolatedRpcError);
          expect(error).toMatchObject({ code: "refused", message: "Isolated RPC call refused" });
        }
        expect(t.cancel).toHaveBeenCalledOnce();
        expect(caller.signal.aborted).toBe(cause === "caller");
        expect(t.generation.aborted).toBe(cause === "generation");
        t.acknowledge.resolve();
        await observed;
        expect(closing).toHaveBeenCalledOnce();
        await closing.mock.results[0]?.value;
        if (cause === "generation") expectUnconfirmedCleanup(t.f);
        else
          expect(
            t.f.log.warn.mock.calls.some(
              ([msg]) => msg === "Object storage multipart cleanup failed",
            ),
          ).toBe(false);
        expect(t.sent).toEqual(cause === "generation" ? ["create"] : ["create", "abort"]);
      } finally {
        detach();
        await t.dispose();
      }
    },
  );
  it("preserves a successful invocation when the codec completes normally", async () => {
    const f = fixture();
    try {
      await expect(
        storageInvocation(f.binding, undefined, new AbortController().signal, async () => {
          f.codec.complete();
          return "ok";
        }),
      ).resolves.toBe("ok");
    } finally {
      f.close();
    }
  });
  it.each(["create", "delete"] as const)(
    "rejects the public put while the %s response is held",
    async (phase) => {
      const t = heldMultipart(true);
      const stop = new AbortController();
      const store = storageAdapter(
        false,
        <T>(op: StorageOperation, signal?: AbortSignal, io?: { body?: unknown }) => {
          expect(op).toEqual(t.f.binding.operation);
          expect(io?.body).toBe(t.body);
          signal?.addEventListener("abort", () => t.f.codec.close(), { once: true });
          return storageInvocation(
            t.f.binding,
            signal,
            t.generation,
            () => t.f.invoke() as Promise<T>,
          );
        },
      );
      try {
        if (phase === "delete") t.deliver.resolve();
        const call = store.put("deployment/held.bin", t.body, {
          contentType: "text/plain",
          signal: stop.signal,
        });
        const rejected = vi.fn();
        const observed = call.then(() => {
          throw new Error("Unexpected success");
        }, rejected);
        await Promise.race([
          Promise.all([
            t.secondPull.promise,
            phase === "create" ? t.created.promise : t.part.promise,
          ]),
          observed,
        ]);
        const fetch = vi.spyOn(t.net, "fetch");
        stop.abort();
        if (phase === "create") {
          t.ctx.abort();
          await t.withdraw("revision");
        } else await t.deleting.promise;
        // Drain the current turn without allowing either network gate to settle.
        await new Promise<void>((done) => setImmediate(done));
        expect(rejected).toHaveBeenCalledOnce();
        expect(t.cancel).toHaveBeenCalledOnce();
        await expect(t.f.step("uploadPart")).rejects.toThrow();
        expect(fetch.mock.calls.length).toBe(phase === "create" ? 0 : 1);
        fetch.mockClear();
        t.ctx.abort();
        expect(t.newWork).toThrow();
        t.deliver.resolve();
        t.acknowledge.resolve();
        await observed;
        await t.f.binding.close();
        expect(fetch).not.toHaveBeenCalled();
        expect(t.sent).toEqual(phase === "create" ? ["create"] : ["create", "abort"]);
      } finally {
        await t.dispose();
      }
    },
  );
  it.each(["call", "call and context"])(
    "reports a lost create response when cancelling the %s",
    async (mode) => {
      const t = heldMultipart(true);
      try {
        const call = t.f.invoke();
        await Promise.race([Promise.all([t.secondPull.promise, t.created.promise]), call]);
        expect(t.sent).toEqual(["create"]);
        const failed = expect(call).rejects.toThrow();
        t.f.revoke();
        t.f.codec.close();
        if (mode === "call and context") {
          const signal = t.aliasSignal();
          t.ctx.abort();
          await t.withdraw("revision");
          expect(signal.aborted).toBe(true);
        }
        const closed = t.f.binding.close();
        await failed;
        expect(t.cancel).toHaveBeenCalledOnce();
        await expect(t.f.step("beginMultipart")).rejects.toThrow();
        if (mode === "call and context") {
          expect(t.newWork).toThrow();
          await expect(t.net.fetch(t.endpoint)).rejects.toThrow(/closed|revoked/);
        }
        expect(t.sent).toEqual(["create"]);
        t.deliver.resolve();
        await closed;
        await t.f.binding.close();
        expect(t.sent).toEqual(["create"]);
        expect(
          t.f.log.warn.mock.calls.filter(
            ([msg]) => msg === "Object storage multipart cleanup failed",
          ),
        ).toHaveLength(1);
      } finally {
        await t.dispose();
      }
    },
  );
  it("does not try to reuse a retired generic network client for a known upload", async () => {
    const t = heldMultipart();
    try {
      t.deliver.resolve();
      await t.f.step("beginMultipart");
      expect(t.f.traces).toContainEqual({ action: "beginMultipart", ok: true });
      const upload = t.f.step("uploadPart");
      await Promise.race([t.part.promise, upload]);
      const failed = expect(upload).rejects.toThrow();
      const retired = vi.spyOn(t.net, "fetch");
      t.f.revoke();
      t.ctx.abort();
      t.acknowledge.resolve();
      await t.f.binding.close();
      await failed;
      await t.f.binding.close();
      expect(t.cancel).toHaveBeenCalledOnce();
      expect(t.sent).toEqual(["create"]);
      expectUnconfirmedCleanup(t.f);
      expect(retired.mock.calls.length).toBe(0);
    } finally {
      await t.dispose();
    }
  });
  it.each(["revision", "alias", "policy"] as const)(
    "blocks a generic private abort after %s withdrawal",
    async (reason) => {
      const t = heldMultipart(true);
      try {
        t.deliver.resolve();
        await t.f.step("beginMultipart");
        const signal = t.aliasSignal();
        expect(signal.aborted).toBe(false);
        await t.withdraw(reason);
        expect(signal.aborted).toBe(reason !== "policy");
        expect(t.ctx.signal.aborted).toBe(false);
        t.acknowledge.resolve();
        await t.f.binding.close();
        await t.f.binding.close();
        expectUnconfirmedCleanup(t.f);
        await expect(t.net.fetch(t.endpoint)).rejects.toThrow();
        expect(t.sent).toEqual(["create"]);
      } finally {
        await t.dispose();
      }
    },
  );
  it.each(["live", "retired"] as const)(
    "fails the invocation before DELETE acknowledgement with a %s context",
    async (context) => {
      const t = heldMultipart(true);
      try {
        t.deliver.resolve();
        const call = t.f.invoke();
        await Promise.race([t.part.promise, call]);
        const failed = expect(call).rejects.toThrow();
        t.f.codec.close();
        const closed = t.f.binding.close();
        await Promise.race([t.deleting.promise, closed]);
        await failed;
        expect(t.cancel).toHaveBeenCalledOnce();
        await expect(t.f.step("uploadPart")).rejects.toThrow();
        expect(t.sent).toEqual(["create", "abort"]);
        if (context === "retired") {
          t.ctx.abort();
          expect(t.newWork).toThrow();
          await expect(t.net.fetch(t.endpoint)).rejects.toThrow(/closed/);
        }
        t.acknowledge.resolve();
        await closed;
        await t.f.binding.close();
        expect(t.sent).toEqual(["create", "abort"]);
        if (context === "live") expect(t.f.log.warn).not.toHaveBeenCalled();
        else
          expect(t.f.log.warn).toHaveBeenCalledExactlyOnceWith(
            "Object storage multipart cleanup failed",
            expect.objectContaining({ httpStatus: 0 }),
          );
      } finally {
        await t.dispose();
      }
    },
  );
});

describe("isolated object-store control", () => {
  it("requires a platform-only destination and both secret markers", () => {
    expect(() => reviewedStorageConfig(z.object(fields), config)).toThrow();
    expect(() =>
      reviewedStorageConfig(platformOnly(z.object({ ...fields, accessKeyId: z.string() })), config),
    ).toThrow();
    expect(() =>
      reviewedStorageConfig(platformOnly(z.object(fields)), {
        ...config,
        endpoint: "https://user@other.test",
      }),
    ).toThrow();
  });
  it("rejects invalid control data before dispatch", () => {
    for (const bad of [
      { ...post, key: "deployment/a${" },
      { ...post, key: "/a" },
      { ...post, key: "kernel/not-an-org/k" },
      { ...post, key: "deployment/../x" },
      { ...post, key: `deployment/${"界".repeat(340)}` },
      { ...post, endpoint: "https://other.example" },
      { ...post, options: { ...post.options, ttlSeconds: 604801 } },
      { method: "get", key, range: { start: 2, end: 1 } },
      { method: "put", key, body: "no", contentType: "text/plain" },
      { method: "list", prefix: "", limit: 1 },
      { method: "list", prefix: "deployment/", limit: 1001 },
    ])
      expect(() => storageOperation(bad)).toThrow();
  });
  it("admits only a live host probe through the broker before registry publication", async () => {
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"),
    );
    const f = fixture({ method: "list", prefix: "deployment/.readiness/", limit: 1 }, fetch);
    const refuse = (): never => {
      throw new Error("Unexpected capability");
    };
    const broker = createIsolatedBroker({
      ctx: {} as KernelExtensionContext,
      plugin: "store",
      current: () => false,
      network: refuse,
      effects: refuse,
      keys: refuse,
    });
    const call = (action: string, probe?: () => boolean, method = "broker.objectStore.step") =>
      broker(
        method,
        [f.request.handle, action],
        { mode: "deployment", codec: f.codec, ...(probe && { storageProbe: probe }) },
        f.codec.signal,
        scope,
      );
    try {
      await expect(call("list")).rejects.toMatchObject({ code: "refused" });
      await expect(call("list", () => false)).rejects.toMatchObject({ code: "refused" });
      await expect(call("delete", () => true)).rejects.toMatchObject({ code: "refused" });
      await expect(call("list", () => true, "broker.log.info")).rejects.toMatchObject({
        code: "refused",
      });
      expect(fetch).not.toHaveBeenCalled();
      const result = (await call("list", () => true)) as { instruction: string };
      await expect(f.binding.redeem(f.codec, result.instruction)).resolves.toEqual({ items: [] });
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      f.close();
    }
  });
  it("signs only after single-use redemption without sending either credential or form into the child", async () => {
    const f = fixture();
    try {
      expect(invocationUsesConfig("object-store")).toBe(false);
      expect(storageNamingConfig(f.request)).toEqual({});
      expect(() => storageNamingConfig({ ...f.request, bucket: "test-bucket" })).toThrow();
      expect(f.ledger.declarations).toEqual([
        { kind: "object-store", id: "object-store", transport: "s3", uri: true },
      ]);
      await expect(f.binding.redeem(f.codec, f.request.handle)).rejects.toThrow();
      const instruction = await f.invoke();
      expect(f.frames).toContainEqual([f.request.handle, "presignPut"]);
      expect(f.frames).toContainEqual({ done: true, instruction });
      expect(f.traces).toContainEqual({ action: "presignPut", ok: true });
      expect(JSON.stringify([f.frames, f.traces, f.log.warn.mock.calls])).not.toMatch(
        /CANARY|Policy|Signature|https:/,
      );
      const signed = (await f.binding.redeem(f.codec, instruction)) as {
        url: string;
        method: string;
        fields: Record<string, string>;
      };
      expect(signed.method).toBe("POST");
      expect(new URL(signed.url).origin).toBe(config.publicEndpoint);
      const policy = JSON.parse(Buffer.from(signed.fields.Policy ?? "", "base64").toString());
      expect(policy.conditions).toEqual(
        expect.arrayContaining([
          { key },
          { bucket: config.bucket },
          ["content-length-range", 0, 42],
          ["eq", "$Content-Type", "text/plain"],
        ]),
      );
      expect(JSON.stringify(signed)).not.toContain(config.secretAccessKey);
      expect(JSON.stringify(signed)).toContain(config.accessKeyId);
      assertControlOnly(f);
      await expect(f.binding.redeem(f.codec, instruction)).rejects.toThrow();
      expect(f.fetch).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
  it("signs the exact GET, response type, disposition and TTL for the browser only", async () => {
    const f = fixture({
      method: "presignGet",
      key,
      options: { ttlSeconds: 30, downloadName: "你好", responseContentType: "image/png" },
    });
    try {
      const url = new URL((await f.binding.redeem(f.codec, await f.invoke())) as string);
      expect(url.origin).toBe(config.publicEndpoint);
      expect(decodeURIComponent(url.pathname)).toBe(`/test-bucket/${key}`);
      expect(url.searchParams.get("response-content-disposition")).toContain(
        "attachment; filename=",
      );
      expect(url.searchParams.get("response-content-type")).toBe("image/png");
      expect(url.searchParams.get("X-Amz-Expires")).toBe("30");
      expect(url.searchParams.get("X-Amz-Credential")).toContain(config.accessKeyId);
      assertControlOnly(f);
      expect(JSON.stringify(f.frames)).not.toMatch(/CANARY|Signature|https:/);
    } finally {
      f.close();
    }
  });
  it.each(["revoke", "replace", "expire"] as const)("fences an instruction on %s", async (stop) => {
    const f = fixture();
    try {
      const instruction = await f.invoke();
      f[stop]();
      await expect(f.binding.redeem(f.codec, instruction)).rejects.toThrow();
    } finally {
      f.close();
    }
  });
  it("rejects mismatched scopes, operations, forged results and raw signing requests", async () => {
    const f = fixture();
    try {
      for (const mismatch of [
        { role: "api" as const },
        { lane: "other" },
        { revision: "other" },
        { invocation: "other" },
      ])
        await expect(
          dispatchStorageStep(
            f.codec,
            { ...scope, ...mismatch },
            [f.request.handle, "presignPut"],
            f.codec.signal,
          ),
        ).rejects.toThrow();
      await expect(f.step("sign")).rejects.toThrow();
      await expect(f.binding.redeem(f.codec, "https://other.example")).rejects.toThrow();
      await expect(f.step("delete")).rejects.toThrow();
      expect(f.fetch).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
  it("requires the exact unsigned URI", async () => {
    const f = fixture({ method: "uri", key });
    try {
      expect(storageNamingConfig(f.request)).toEqual({ bucket: "test-bucket" });
      expect(JSON.stringify(f.request)).not.toMatch(/CANARY|https:/);
      await expect(
        f.binding.redeem(f.codec, "https://example.test/?signature=x"),
      ).rejects.toThrow();
      await expect(f.binding.redeem(f.codec, await f.invoke())).resolves.toBe(
        `s3://test-bucket/${key}`,
      );
    } finally {
      f.close();
    }
  });
  it("routes only the bound delete through guarded fetch and never returns the signed request", async () => {
    const f = fixture({ method: "delete", key });
    try {
      await expect(f.binding.redeem(f.codec, await f.invoke())).resolves.toBeUndefined();
      const [url, init] = f.fetch.mock.calls[0] ?? [];
      expect(new URL(String(url)).origin).toBe(config.endpoint);
      expect(init?.method).toBe("DELETE");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toContain("AWS4-HMAC-SHA256");
      expect(JSON.stringify(f.frames)).not.toMatch(/CANARY|Signature|https:/);
    } finally {
      f.close();
    }
  });

  it("re-lists after each batch and accounts only for confirmed deletes", async () => {
    let page = 0;
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return new Response("<DeleteResult/>");
      const items =
        page < 2 ? `<Contents><Key>deployment/test/${page}</Key><Size>7</Size></Contents>` : "";
      page++;
      return new Response(
        `<ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`,
      );
    });
    const f = fixture({ method: "deletePrefix", prefix: "deployment/test/" }, fetch);
    try {
      await expect(f.binding.redeem(f.codec, await f.invoke())).resolves.toBe(2);
      expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual([
        "GET",
        "POST",
        "GET",
        "POST",
        "GET",
      ]);
    } finally {
      f.close();
    }
  });
  it("never lets the child nominate a deletion page or delete an out-of-scope item", async () => {
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(
          "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>deployment/sibling</Key><Size>1</Size></Contents></ListBucketResult>",
        ),
    );
    const f = fixture({ method: "deletePrefix", prefix: "deployment/test/" }, fetch);
    try {
      await expect(f.invoke()).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
      await expect(f.step("deletePage")).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      f.close();
    }
  });
  it("rejects redirects without exposing vendor errors", async () => {
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(config.secretAccessKey, {
          status: 307,
          headers: { location: "https://other.example" },
        }),
    );
    const f = fixture({ method: "head", key }, fetch);
    try {
      await expect(f.invoke()).rejects.toThrow("Isolated RPC handler failed");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(f.frames)).not.toContain("CANARY");
    } finally {
      f.close();
    }
  });
});

describe("host storage streams", () => {
  const marker = "FILE-CANARY";
  function body(text: string) {
    return new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Buffer.from(text));
        c.close();
      },
    });
  }
  it("returns a verified range before EOF and keeps bytes out of control and telemetry", async () => {
    let finish!: () => void;
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(
          new ReadableStream({
            start(c) {
              finish = () => {
                c.enqueue(Buffer.from(marker));
                c.close();
              };
            },
          }),
          { status: 206, headers: { "content-range": "bytes 3-13/30", "content-length": "11" } },
        ),
    );
    let bridge!: ReturnType<typeof fixture>;
    const store = storageAdapter(
      false,
      async <T>(
        op: StorageOperation,
        _signal?: AbortSignal,
        io?: ConstructorParameters<typeof StorageBinding>[4],
      ) => {
        bridge = fixture(op, fetch, io);
        return (await bridge.binding.redeem(bridge.codec, await bridge.invoke())) as T;
      },
    );
    const result = await store.get(key, { range: { start: 3, end: 13 } });
    try {
      expect(result?.head.size).toBe(30);
      expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("range")).toBe("bytes=3-13");
      finish();
      expect(await new Response(result?.body).text()).toBe(marker);
      expect(bridge.frames).toContainEqual([bridge.request.handle, "get"]);
      expect(bridge.frames).toContainEqual({
        done: true,
        instruction: expect.stringMatching(/^[a-f0-9]{32}$/),
      });
      expect(bridge.traces).toContainEqual({ action: "get", ok: true });
      expect(bridge.observer.streamFrame).toHaveBeenCalled();
      assertControlOnly(bridge);
      expect(
        JSON.stringify([
          bridge.frames,
          bridge.traces,
          bridge.observer.streamFrame.mock.calls,
          bridge.log.warn.mock.calls,
        ]),
      ).not.toMatch(/CANARY|Policy|Signature|https:/);
    } finally {
      bridge.close();
    }
  });
  it.each([403, 416, 500])(
    "never reports HTTP %i as missing or logs a reflected body",
    async (status) => {
      const f = fixture(
        { method: "get", key },
        vi.fn(
          async (_url: string, _init?: RequestInit) =>
            new Response(
              "<Error><Code>AccessDenied</Code><Message>SECRET-CANARY ACCESS-CANARY X-Amz-Signature Policy</Message></Error>",
              { status },
            ),
        ),
        { open: vi.fn() },
      );
      try {
        await expect(f.invoke()).rejects.toThrow();
        expect(f.log.warn).toHaveBeenCalledWith("Object storage request failed", {
          httpStatus: status,
          s3Code: "AccessDenied",
        });
        expect(f.traces).toContainEqual({ action: "get", ok: false });
        expect(JSON.stringify([f.log.warn.mock.calls, f.frames, f.traces])).not.toMatch(
          /CANARY|Signature|Policy/,
        );
      } finally {
        f.close();
      }
    },
  );
  it.each([
    [503, "SlowDown", true, false],
    [500, "AccessDenied", true, false],
    [403, "RequestTimeTooSkewed", false, true],
    [403, "AccessDenied", false, true],
    [403, "InvalidAccessKeyId", false, true],
    [403, "SignatureDoesNotMatch", false, true],
    [404, "NoSuchBucket", false, true],
    [416, "InvalidRange", false, false],
    [403, "Unknown", false, false],
    [0, "Unknown", true, false],
  ] as const)(
    "classifies %i %s using only host observations",
    async (status, code, retryable, hard) => {
      const f = fixture(
        { method: "get", key },
        vi.fn(async (_url: string, _init?: RequestInit) => {
          if (!status) throw new Error("network unavailable");
          return new Response(`<Error><Code>${code}</Code></Error>`, { status });
        }),
        { open: vi.fn() },
      );
      try {
        await expect(f.invoke()).rejects.toThrow();
        expect(f.binding.retryable).toBe(retryable);
        expect(f.transient).toHaveBeenCalledTimes(Number(retryable));
        expect(f.unavailable).toHaveBeenCalledTimes(Number(hard));
        if (code === "RequestTimeTooSkewed")
          expect(JSON.stringify(f.log.warn.mock.calls)).toContain("NTP");
      } finally {
        f.close();
      }
    },
  );
  it("reserves one full multipart buffer across bindings until the transport settles", async () => {
    const budget = new CodecSinkBudget(PART_SIZE);
    const make = () => {
      const f = fixture(
        { method: "put", key, contentType: "text/plain" },
        undefined,
        { body: body(marker) },
        budget,
      );
      vi.spyOn(f.transport, "begin").mockResolvedValue("upload");
      vi.spyOn(f.transport, "abort").mockResolvedValue();
      return f;
    };
    const first = make(),
      second = make();
    let release!: () => void, started!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(first.transport, "upload").mockImplementation(async () => {
      started();
      await held;
      return "tag";
    });
    const denied = vi.spyOn(second.transport, "upload").mockResolvedValue("unused");
    try {
      await first.step("beginMultipart");
      await second.step("beginMultipart");
      const uploading = first.step("uploadPart");
      await entered;
      expect(budget.usedBytes).toBe(PART_SIZE);
      await expect(second.step("uploadPart")).rejects.toMatchObject({ code: "overloaded" });
      expect(denied).not.toHaveBeenCalled();
      expect(budget.usedBytes).toBe(PART_SIZE);
      release();
      await uploading;
      expect(budget.usedBytes).toBe(0);
    } finally {
      release();
      first.close();
      second.close();
    }
  });
  it("releases the multipart reservation after transport failure", async () => {
    const budget = new CodecSinkBudget(PART_SIZE);
    const f = fixture(
      { method: "put", key, contentType: "text/plain" },
      undefined,
      { body: body(marker) },
      budget,
    );
    vi.spyOn(f.transport, "begin").mockResolvedValue("upload");
    vi.spyOn(f.transport, "upload").mockRejectedValue(new Error("network"));
    vi.spyOn(f.transport, "abort").mockResolvedValue();
    try {
      await f.step("beginMultipart");
      await expect(f.step("uploadPart")).rejects.toThrow();
      expect(budget.usedBytes).toBe(0);
    } finally {
      f.close();
    }
  });
  it("streams a known-length source exactly once and fails closed on both length mismatches", async () => {
    for (const size of [marker.length, marker.length + 1, marker.length - 1]) {
      let read = "";
      const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
        read = await new Response(init?.body).text();
        return new Response(null, { status: 200 });
      });
      const f = fixture({ method: "put", key, size, contentType: "text/plain" }, fetch, {
        body: body(marker),
      });
      try {
        if (size !== marker.length) {
          await expect(f.invoke()).rejects.toThrow();
          continue;
        }
        await expect(f.binding.redeem(f.codec, await f.invoke())).resolves.toMatchObject({
          key,
          size,
        });
        expect(read).toBe(marker);
        assertControlOnly(f);
        expect(f.frames).toContainEqual([f.request.handle, "put"]);
        expect(f.observer.streamFrame).toHaveBeenCalled();
        expect(JSON.stringify([f.frames, f.traces, f.observer.streamFrame.mock.calls])).not.toMatch(
          /CANARY|Signature|Policy/,
        );
      } finally {
        f.close();
      }
    }
  });
  it("keeps the upload id and sequential part numbers in the host", async () => {
    const data = Buffer.alloc(5 * 1024 * 1024 + 7, 42);
    const f = fixture({ method: "put", key, contentType: "text/plain" }, undefined, { body: data });
    vi.spyOn(f.transport, "begin").mockResolvedValue("PRIVATE-ID");
    const parts = vi.spyOn(f.transport, "upload").mockResolvedValue("tag");
    const complete = vi.spyOn(f.transport, "complete").mockResolvedValue("final");
    try {
      await expect(f.binding.redeem(f.codec, await f.invoke())).resolves.toMatchObject({
        key,
        size: data.length,
        etag: "final",
      });
      expect(parts.mock.calls.map(([, id, n, b]) => [id, n, b.length])).toEqual([
        ["PRIVATE-ID", 1, 5 * 1024 * 1024],
        ["PRIVATE-ID", 2, 7],
      ]);
      expect(complete.mock.calls[0]?.[2]).toEqual([
        { PartNumber: 1, ETag: "tag" },
        { PartNumber: 2, ETag: "tag" },
      ]);
      expect(f.frames).toContainEqual({ done: false, count: 1 });
      assertControlOnly(f);
      expect(JSON.stringify(f.frames)).not.toMatch(/PRIVATE-ID|CANARY|tag/);
    } finally {
      f.close();
    }
  });
  it("refuses premature completion and aborts only the bound upload", async () => {
    const f = fixture({ method: "put", key, contentType: "text/plain" }, undefined, {
      body: body(marker),
    });
    vi.spyOn(f.transport, "begin").mockResolvedValue("PRIVATE-ID");
    const abort = vi.spyOn(f.transport, "abort").mockResolvedValue();
    try {
      await f.step("beginMultipart");
      await expect(f.step("completeMultipart")).rejects.toThrow();
      await f.binding.close();
      expect(abort).toHaveBeenCalledWith(key, "PRIVATE-ID");
    } finally {
      f.close();
    }
  });
  it("reuses clients only within the same generation and secret identity", () => {
    const stop = new AbortController();
    const clients = new StorageClients({ fetch: vi.fn() }, stop.signal);
    const generation = {};
    const first = clients.acquire(config, generation);
    expect(clients.acquire({ ...config }, generation)).toBe(first);
    const second = clients.acquire({ ...config, secretAccessKey: "NEW-CANARY" }, generation);
    expect(first.stop.signal.aborted).toBe(true);
    clients.acquire(second.config, {});
    expect(second.stop.signal.aborted).toBe(true);
    stop.abort();
    expect(() => clients.acquire(config, generation)).toThrow();
  });
});

describe("storage transfer fences", () => {
  it("stalls at one window and propagates cancellation to a blocked source", async () => {
    const cancel = vi.fn();
    let sent = 0;
    let reached!: () => void;
    const full = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const source = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(STREAM_FRAME_BYTES));
      },
      cancel,
    });
    const stop = new AbortController();
    const transfer = storageStream(
      source,
      stop.signal,
      undefined,
      STREAM_WINDOW_BYTES * 4,
      () => {
        sent += STREAM_FRAME_BYTES;
        if (sent === STREAM_WINDOW_BYTES) reached();
      },
      () => stop.abort(),
    );
    await full;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent).toBe(STREAM_WINDOW_BYTES);
    stop.abort();
    await expect(transfer.done).rejects.toThrow();
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("rejects an unknown-length source over budget", async () => {
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(4));
        c.close();
      },
    });
    const transfer = storageStream(
      source,
      new AbortController().signal,
      undefined,
      3,
      vi.fn(),
      vi.fn(),
    );
    await expect(transfer.done).rejects.toThrow();
  });
  it("cancels an incomplete multipart read and cleans up once", async () => {
    const cancel = vi.fn();
    const f = fixture({ method: "put", key, contentType: "text/plain" }, undefined, {
      body: new ReadableStream({ cancel }),
    });
    vi.spyOn(f.transport, "begin").mockResolvedValue("PRIVATE-ID");
    const abort = vi.spyOn(f.transport, "abort").mockResolvedValue();
    try {
      await f.step("beginMultipart");
      const pending = expect(f.step("uploadPart")).rejects.toThrow();
      f.codec.close();
      await f.binding.close();
      await pending;
      expect(cancel).toHaveBeenCalledOnce();
      expect(abort).toHaveBeenCalledOnce();
    } finally {
      f.close();
    }
  });
  it.each([200, 206])("rejects an unverified range on status %i before opening", async (status) => {
    const open = vi.fn();
    const f = fixture(
      { method: "get", key, range: { start: 3, end: 4 } },
      vi.fn(
        async (_url: string, _init?: RequestInit) =>
          new Response("aa", {
            status,
            headers: { "content-range": "bytes 0-1/5", "content-length": "2" },
          }),
      ),
      { open },
    );
    try {
      await expect(f.invoke()).rejects.toThrow();
      expect(open).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
  it("reports a confirmed NoSuchKey as missing", async () => {
    const f = fixture(
      { method: "get", key },
      vi.fn(
        async (_url: string, _init?: RequestInit) =>
          new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 }),
      ),
      { open: vi.fn() },
    );
    try {
      expect(await f.binding.redeem(f.codec, await f.invoke())).toBeNull();
    } finally {
      f.close();
    }
  });
});
