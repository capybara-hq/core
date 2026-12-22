import { expect, it, vi } from "vitest";
import { DeploymentProfileLease } from "../../src/extensions/deployment-profile.js";
import { CleanupGuard, CleanupOwners } from "../../src/extensions/isolated/cleanup-guard.js";
import { CodecInvocation, CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import {
  StorageBinding,
  storageDiagnostics,
  storageInvocation,
} from "../../src/extensions/isolated/object-store-broker.js";
import { ReservedMultipart } from "../../src/extensions/isolated/reserved-multipart.js";
import { StorageClients } from "../../src/extensions/isolated/s3-transport.js";
import { CleanupReservation } from "../../src/extensions/storage-cleanup-policy.js";
import {
  config,
  fixture,
  gate,
  host,
  id,
  key,
  result,
  valid,
} from "../helpers/multipart-loopback.js";

it.each(["invalid", "disconnect"])(
  "never claims or sends DELETE on %s during credential verification",
  async (mode) => {
    await using f = await fixture();
    const owners = new CleanupOwners(
      f.stop.signal,
      () => {},
      () => 2,
      () => ({ events: new EventTarget(), ready: Promise.resolve(), close: async () => {} }),
    );
    const verify = vi.fn(async (_claim: boolean) => {});
    const revalidate = vi.fn(async () => {});
    const reservation = new CleanupReservation(
      verify,
      async () => {},
      null,
      async () => {},
      revalidate,
    );
    const guard = new CleanupGuard(
      owners,
      reservation,
      60000,
      () => true,
      () => {},
    );
    const exchange = new ReservedMultipart(f.net, config, key, guard);
    try {
      await guard.start();
      expect(await exchange.create("text/plain")).toBe(id);
      guard.cancel();
      const before = vi.spyOn(guard, "before");
      revalidate.mockImplementationOnce(async () => {
        if (mode === "invalid") throw Error("stale");
        f.requests[0]?.socket.destroy();
        await vi.waitFor(() => expect(exchange.lost).toBe(true));
      });
      await expect(exchange.abort()).rejects.toThrow();
      await expect(before.mock.results[0]?.value).rejects.toThrow();
      expect(revalidate).toHaveBeenCalledTimes(2);
      if (mode === "disconnect") expect(exchange.lost).toBe(true);
      expect(verify).not.toHaveBeenCalledWith(true);
      expect(guard.claimed).toBe(false);
      expect(f.connections()).toBe(1);
      expect(f.requests.map((r) => r.method)).toEqual(["POST"]);
    } finally {
      exchange.close();
      guard.finish(true);
      await owners.drain(100);
    }
  },
);

it.each([null, "object-store"])(
  "pins one signed multipart pair through retirement (%s)",
  async (alias) => {
    await using f = await fixture(valid, 200, alias);
    expect(await f.exchange.create("text/plain")).toBe(id);
    f.lease.abort();
    f.ctx.abort();
    await expect(f.net.fetch(config.endpoint)).rejects.toThrow();
    expect(await f.exchange.abort()).toBe(204);
    await expect(f.exchange.abort()).rejects.toThrow();
    expect(f.connections()).toBe(1);
    expect(f.requests.map(({ method, url, signed }) => [method, url, signed])).toEqual([
      ["POST", "/test-bucket/deployment/prefix/a%20%2B%25.bin?uploads=", true],
      [
        "DELETE",
        "/test-bucket/deployment/prefix/a%20%2B%25.bin?uploadId=opaque%2B%2F%3D%25%26%3F&x-id=AbortMultipartUpload",
        true,
      ],
    ]);
    expect(f.requests[1]?.socket).toBe(f.requests[0]?.socket);
    expect(f.guard.event).toHaveBeenCalledWith("response", { http11: true, keepAliveSeconds: 75 });
  },
);
it.each(
  [
    result("<UploadId>a</UploadId><UploadId>b</UploadId>"),
    result("<UploadId/>"),
    result("<UploadId>bad&#10;value</UploadId>"),
    result(`<UploadId>${"é".repeat(513)}</UploadId>`),
    result("<Key>other</Key><UploadId>x</UploadId>"),
    result("<Bucket>other</Bucket><UploadId>x</UploadId>"),
    `<!DOCTYPE foo>${valid}`,
    valid + valid,
    valid + " ".repeat(16384),
  ].map((xml, i) => ({ xml, i })),
)("rejects unbound or ambiguous Create $i", async ({ xml }) => {
  await using f = await fixture(xml);
  await expect(f.exchange.create("text/plain")).rejects.toThrow();
  await expect(f.exchange.abort()).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
});
it.each(["dns", "policy", "claim", "connection", "deadline", "redirect", "alias"] as const)(
  "never retries after %s loss",
  async (kind) => {
    await using f = await fixture(
      valid,
      kind === "redirect" ? 307 : 200,
      kind === "alias" ? "object-store" : null,
    );
    if (kind === "redirect") await expect(f.exchange.create("text/plain")).rejects.toThrow();
    else expect(await f.exchange.create("text/plain")).toBe(id);
    if (kind === "dns") f.ports.set(`${host}:443`, { address: "127.0.0.1", port: 1 });
    if (kind === "policy") f.netConfig.noProxy.push(host);
    if (kind === "alias") f.route.methods = ["POST"];
    if (kind === "claim")
      f.guard.before = async () => {
        throw Error("withdrawn");
      };
    if (kind === "deadline") f.stop.abort();
    if (kind === "connection") {
      f.requests[0]?.socket.destroy();
      await vi.waitFor(() => expect(f.exchange.lost).toBe(true));
    }
    await expect(f.exchange.abort()).rejects.toThrow();
    expect(f.connections()).toBe(1);
    expect(f.requests).toHaveLength(1);
  },
);

// Node may retire a 1s socket immediately to account for its keep-alive buffer.
it.each([2, 75])("observes the smaller of the server timeout (%is) and 70s", async (seconds) => {
  await using f = await fixture(valid, 200, null, seconds);
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  try {
    expect(await f.exchange.create("text/plain")).toBe(id);
    vi.advanceTimersByTime(Math.min(seconds, 70) * 1000 - 1);
    expect(f.exchange.lost).toBe(false);
    vi.advanceTimersByTime(1);
    expect(f.exchange.lost).toBe(true);
    await expect(f.exchange.abort()).rejects.toThrow();
    expect(f.requests).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});
it("retains the exclusive socket through a sixty second upload", async () => {
  await using f = await fixture();
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  try {
    await f.exchange.create("text/plain");
    vi.advanceTimersByTime(60000);
    expect(await f.exchange.abort()).toBe(204);
    expect(f.connections()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});
it.each(["POST", "DELETE"] as const)(
  "refuses %s on a fence after primary confirmation",
  async (method) => {
    await using f = await fixture(valid, 200, "object-store");
    f.guard.before = async (action) => {
      if (action === method) f.route.pathPrefix = "/new/";
    };
    if (method === "POST") await expect(f.exchange.create("text/plain")).rejects.toThrow();
    else {
      await f.exchange.create("text/plain");
      await expect(f.exchange.abort()).rejects.toThrow();
    }
    expect(f.requests).toHaveLength(method === "POST" ? 0 : 1);
  },
);
it("refuses a pending Create reader after proof loss", async () => {
  await using f = await fixture();
  f.guard.read = async () => {
    throw Error("expired");
  };
  await expect(f.exchange.create("text/plain")).rejects.toThrow();
  await expect(f.exchange.abort()).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
});
it("burns a failed abort even on concurrent attempts and retains only its status", async () => {
  await using f = await fixture(valid, 200, null, 75, 503);
  await f.exchange.create("text/plain");
  const calls = await Promise.allSettled([f.exchange.abort(), f.exchange.abort()]);
  expect(calls.map((c) => c.status)).toEqual(["rejected", "rejected"]);
  expect(f.exchange.httpStatus).toBe(503);
  expect(f.requests).toHaveLength(2);
});

it("refuses copied net APIs and mismatched alias scope before any dial", async () => {
  await using f = await fixture(valid, 200, "object-store");
  for (const net of [f.net, { ...f.net }]) {
    const exchange = new ReservedMultipart(net, config, key, {
      ...f.guard,
      alias: net === f.net ? null : "object-store",
    });
    try {
      await expect(exchange.create("text/plain")).rejects.toThrow();
    } finally {
      exchange.close();
    }
  }
  expect(f.connections()).toBe(0);
});
it("honors the original alias grant until Create handoff", async () => {
  await using f = await fixture(valid, 200, "object-store");
  f.guard.before = async () => f.lease.abort();
  await expect(f.exchange.create("text/plain")).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
});
it("never selects a route from the response or the browser endpoint", async () => {
  await using f = await fixture(
    result("<Location>https://other.invalid/key</Location><UploadId>one</UploadId>"),
  );
  await f.exchange.create("text/plain");
  await f.exchange.abort();
  expect(f.requests[0]?.socket).toBe(f.requests[1]?.socket);
  expect(f.connections()).toBe(1);
});

it.each(["read", "before claim", "claim", "handoff"] as const)(
  "does not renew idle eligibility while waiting for %s",
  async (phase) => {
    await using f = await fixture(valid, 200, null, 2);
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      if (phase === "read")
        vi.mocked(f.guard.read).mockImplementationOnce(async () => {
          vi.advanceTimersByTime(2100);
        });
      expect(await f.exchange.create("text/plain")).toBe(id);
      // Simulate a suspended event loop without dispatching the pending timeout.
      let elapsed = 0;
      const clock = vi
        .spyOn(performance, "now")
        .mockImplementation(() => elapsed + 2100 * (phase === "read" ? 1 : 0));
      try {
        if (phase === "before claim") elapsed = 2001;
        vi.mocked(f.guard.before).mockImplementation(async (method) => {
          if (phase === "claim" && method === "DELETE") elapsed = 2001;
        });
        vi.mocked(f.guard.ready).mockImplementation((method) => {
          if (phase === "handoff" && method === "DELETE") elapsed = 2001;
        });
        await expect(f.exchange.abort()).rejects.toThrow();
        expect(f.exchange.lost).toBe(true);
        expect(f.guard.before).toHaveBeenCalledTimes(
          phase === "read" || phase === "before claim" ? 1 : 2,
        );
        expect(f.connections()).toBe(1);
        expect(f.requests.map((r) => r.method)).toEqual(["POST"]);
      } finally {
        clock.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  },
);
it("binds a 1024-byte ID to a virtual bucket on a nondefault TLS port", async () => {
  const full = "é".repeat(512);
  await using f = await fixture(result(`<UploadId>${full}</UploadId>`), 200, null, 75, 204, true);
  expect(await f.exchange.create("text/plain")).toBe(full);
  expect(await f.exchange.abort()).toBe(204);
  expect(f.connections()).toBe(1);
  expect(f.requests[0]?.url).toBe("/deployment/prefix/a%20%2B%25.bin?uploads=");
  expect(f.requests[1]?.url).toContain(`?uploadId=${encodeURIComponent(full)}&`);
});

it.each([
  "known",
  "pending",
  "withdrawn",
  "lost",
  "shutdown",
  "healthy",
  "completing",
  "bad-input",
] as const)("owns the %s Create through terminal settlement", async (kind) => {
  const created = gate(),
    deliver = gate(),
    deleted = gate(),
    ack = gate(),
    part = gate(),
    released = gate();
  const alias = "object-store";
  await using f = await fixture(valid, 200, alias, 75, 204, false, async (method) => {
    if (method === "POST") {
      created.open();
      await deliver.promise;
    }
    if (method === "DELETE") {
      deleted.open();
      await ack.promise;
    }
  });
  const notices = new EventTarget();
  let validProof = true;
  const verify = vi.fn(async () => {
    if (!validProof) throw Error("withdrawn");
  });
  const finish = vi.fn(async () => {
    released.open();
  });
  const profile = new DeploymentProfileLease({
    acquire: async () => "1",
    release: async () => {},
    renew: async () => {},
    reserve: async () => new CleanupReservation(verify, finish, alias, async () => {}),
    cleanupCapacity: () => 2,
    watchCleanup: () => ({ events: notices, ready: Promise.resolve(), close: async () => {} }),
  } as never);
  const pin = {
    npm: "store",
    version: "1",
    integrity: "sri",
    entry: "index.js",
    sha256: "a",
    treeDigest: "b",
  };
  await profile.start("personal_storage:store:1:sri");
  const admission = profile.bindStorage(pin, 1, "api", {
    serving: () => !f.ctx.signal.aborted,
    checkGrant: async () => true,
  });
  const clients = new StorageClients(f.net, f.ctx.signal);
  const owner = clients.acquire(config, config);
  const scope = {
    mode: "deployment",
    role: "api",
    invocation: "call",
    revision: "rev",
    lane: "lane",
  } as const;
  const codec = new CodecInvocation<unknown, unknown>(scope, {
    now: () => performance.now(),
    parentDeadline: performance.now() + 60000,
    maxTimeoutMs: 60000,
    maxReferences: 1,
  });
  const cancel = vi.fn(() => performance.now());
  const log = { warn: vi.fn() };
  let input!: ReadableStreamDefaultController<Uint8Array>;
  const completing = gate(),
    complete = gate();
  const upload = vi.spyOn(owner.transport, "upload").mockResolvedValue("part-tag");
  const commit = vi.spyOn(owner.transport, "complete").mockImplementation(async () => {
    completing.open();
    await complete.promise;
    return "committed";
  });
  const binding = new StorageBinding(
    { method: "put", key, contentType: "text/plain" },
    config,
    owner.transport,
    () => !owner.stop.signal.aborted,
    {
      body: new ReadableStream({
        start(c) {
          input = c;
        },
        cancel() {
          cancel();
        },
      }),
    },
    { log },
    owner.stop.signal,
    new CodecSinkBudget(),
    admission,
  );
  const req = binding.request(codec, async () => true);
  const step = (action: "beginMultipart" | "uploadPart" | "completeMultipart") =>
    binding.step(codec, scope, req.handle, action, codec.signal);
  const events: Record<string, unknown>[] = [];
  const observe = (event: unknown) => events.push(event as Record<string, unknown>);
  storageDiagnostics.subscribe(observe);
  const sending = vi.spyOn(ReservedMultipart.prototype, "create");
  const rejected = vi.fn(() => performance.now());
  try {
    const result = storageInvocation(binding, undefined, owner.stop.signal, async () => {
      await step("beginMultipart");
      part.open();
      await step("uploadPart");
      if (kind === "healthy" || kind === "completing") await step("completeMultipart");
    }).catch(() => rejected());
    await Promise.race([created.promise, result]);
    expect(f.requests).toHaveLength(1);
    if (kind === "known" || kind === "lost" || kind === "healthy" || kind === "completing") {
      deliver.open();
      await Promise.race([part.promise, result]);
      if (kind === "lost" || kind === "healthy") {
        const peer = f.requests[0]?.socket;
        await new Promise<void>((resolve) => {
          peer?.once("close", resolve);
          peer?.destroy();
        });
        await vi.waitFor(() =>
          expect((sending.mock.contexts[0] as ReservedMultipart)?.lost).toBe(true),
        );
      }
    }
    if (kind === "healthy" || kind === "completing") {
      input.enqueue(new Uint8Array([1]));
      input.close();
      await Promise.race([completing.promise, result]);
      expect(upload).toHaveBeenCalledOnce();
      expect(commit).toHaveBeenCalledOnce();
      if (kind === "healthy") {
        complete.open();
        await result;
        expect(rejected).not.toHaveBeenCalled();
        expect(await profile.drainStorage(1000)).toBe(true);
        expect(finish).toHaveBeenCalledOnce();
        expect(events.filter((e) => e.phase === "cancel" || e.phase === "terminal")).toEqual([]);
        expect(log.warn).not.toHaveBeenCalled();
        expect(f.requests).toHaveLength(1);
        return;
      }
    }
    const stopping = kind === "shutdown" ? profile.drainStorage(5000) : undefined;
    if (kind === "bad-input") {
      input.enqueue("bad" as never);
      await vi.waitFor(() => expect(rejected).toHaveBeenCalledOnce());
    } else if (!stopping) {
      f.lease.abort();
      f.ctx.abort();
    }
    await result;
    expect(rejected).toHaveBeenCalledOnce();
    if (kind !== "completing") expect(cancel).toHaveBeenCalledOnce();
    await expect(step("uploadPart")).rejects.toThrow();
    await binding.close();
    await binding.close();
    expect(events.find((e) => e.phase === "cancel")?.atMs).toBeLessThanOrEqual(
      rejected.mock.results[0]?.value,
    );
    if (kind !== "completing")
      expect(events.find((e) => e.phase === "cancel")?.atMs).toBeLessThanOrEqual(
        cancel.mock.results[0]?.value,
      );
    if (kind === "withdrawn") {
      validProof = false;
      notices.dispatchEvent(new Event("change"));
    }
    deliver.open();
    const success = kind !== "withdrawn" && kind !== "lost";
    if (success) {
      await Promise.race([deleted.promise, released.promise]);
      expect(f.requests.map((r) => r.method)).toEqual(["POST", "DELETE"]);
      expect(f.requests[0]?.socket).toBe(f.requests[1]?.socket);
      expect(finish).not.toHaveBeenCalled();
      ack.open();
    }
    await released.promise;
    if (stopping) expect(await stopping).toBe(true);
    complete.open();
    await vi.waitFor(() => expect(admission.owners?.size).toBe(0));
    expect(finish).toHaveBeenCalledOnce();
    expect(f.connections()).toBe(1);
    expect(f.requests).toHaveLength(success ? 2 : 1);
    const reserved = events.find((e) => e.phase === "reserved");
    expect(events.filter((e) => e.phase === "terminal")).toEqual([
      expect.objectContaining({
        action: "multipartCleanup",
        uploadSeq: reserved?.uploadSeq,
        createDispatched: true,
        httpStatus: success ? 204 : 0,
        claimed: success,
        handedOff: success,
        acknowledged: success,
        ...(kind === "lost" && { reason: "connection_lost" }),
      }),
    ]);
    expect(events.find((e) => e.action === "beginMultipart")?.uploadSeq).toBe(reserved?.uploadSeq);
    expect(
      log.warn.mock.calls.filter(([msg]) => msg === "Object storage multipart cleanup failed"),
    ).toHaveLength(success ? 0 : 1);
    expect(JSON.stringify(events)).not.toMatch(/opaque|deployment|test-secret|storage.example/);
  } finally {
    complete.open();
    ack.open();
    deliver.open();
    f.ctx.abort();
    codec.close();
    sending.mockRestore();
    storageDiagnostics.unsubscribe(observe);
    await profile.stop(false);
  }
});
