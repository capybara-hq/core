import { chai, expect, it, vi } from "vitest";
import { DeploymentProfileLease } from "../../src/extensions/deployment-profile.js";
import { CleanupGuard, CleanupOwners } from "../../src/extensions/isolated/cleanup-guard.js";
import { CodecInvocation, CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { MultipartOwner } from "../../src/extensions/isolated/multipart-owner.js";
import {
  StorageBinding,
  storageDiagnostics,
  storageInvocation,
} from "../../src/extensions/isolated/object-store-broker.js";
import { ReservedMultipart } from "../../src/extensions/isolated/reserved-multipart.js";
import { StorageClients } from "../../src/extensions/isolated/s3-transport.js";
import { PersonalStorageAdmission } from "../../src/extensions/isolated/storage-admission.js";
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
import { rethrowWriterFailure } from "../helpers/multipart-writer-failure.js";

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
  "late-failure",
  "both",
  "release-timeout",
  "bad-input",
] as const)("owns the %s Create through terminal settlement", async (kind) => {
  // Exercise settlement order while the claim evidence is fresh. The loopback socket
  // stays real, but host scheduling must not consume the 100 ms evidence window.
  // Advance both clocks on observable events so cancellation ordering remains testable.
  const wall = Date.now();
  const start = performance.now();
  let elapsed = 0;
  using _wall = vi.spyOn(Date, "now").mockImplementation(() => wall + elapsed);
  using _monotonic = vi.spyOn(performance, "now").mockImplementation(() => start + elapsed);
  const mark = () => {
    const at = performance.now();
    elapsed++;
    return at;
  };
  const pendingComplete = kind === "completing" || kind === "late-failure" || kind === "both";
  const releaseFails = kind === "release-timeout" || kind === "both";
  const releaseGate = gate(),
    terminal = gate();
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
    if (kind === "known" || kind === "release-timeout") await releaseGate.promise;
    if (kind === "both") throw Error("PG-CANARY");
  });
  const releaseLease = vi.fn(async () => {});
  const profile = new DeploymentProfileLease({
    acquire: async () => "1",
    release: releaseLease,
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
  const cancel = vi.fn(mark);
  const log = { warn: vi.fn() };
  let input!: ReadableStreamDefaultController<Uint8Array>;
  const completing = gate(),
    complete = gate();
  const upload = vi.spyOn(owner.transport, "upload").mockResolvedValue("part-tag");
  const commit = vi.spyOn(owner.transport, "complete").mockImplementation(async () => {
    completing.open();
    await complete.promise;
    if (kind === "late-failure") throw Error("Complete-CANARY");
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
  const ownerCounts: number[] = [];
  const observe = (event: unknown) => {
    elapsed++;
    const record = event as Record<string, unknown>;
    events.push(record);
    if (record.phase === "terminal") {
      ownerCounts.push(admission.owners?.size ?? -1);
      terminal.open();
    }
  };
  storageDiagnostics.subscribe(observe);
  const sending = vi.spyOn(ReservedMultipart.prototype, "create");
  const rejected = vi.fn(mark);
  try {
    const result = storageInvocation(binding, undefined, owner.stop.signal, async () => {
      await step("beginMultipart");
      part.open();
      await step("uploadPart");
      if (kind === "healthy" || pendingComplete) await step("completeMultipart");
    }).catch(() => rejected());
    await Promise.race([created.promise, result]);
    expect(f.requests).toHaveLength(1);
    if (kind === "known" || kind === "lost" || kind === "healthy" || pendingComplete) {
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
    if (kind === "healthy" || pendingComplete) {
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
    if (!pendingComplete) expect(cancel).toHaveBeenCalledOnce();
    await expect(step("uploadPart")).rejects.toThrow();
    await binding.close();
    await binding.close();
    expect(events.find((e) => e.phase === "cancel")?.atMs).toBeLessThanOrEqual(
      rejected.mock.results[0]?.value,
    );
    if (!pendingComplete)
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
      if (kind === "release-timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      ack.open();
    }
    await released.promise;
    if (kind === "known" || kind === "release-timeout") {
      expect(events.some((e) => e.phase === "terminal")).toBe(false);
      expect(admission.owners?.size).toBe(1);
      if (kind === "known") releaseGate.open();
      else {
        await vi.advanceTimersByTimeAsync(1001);
        vi.useRealTimers();
      }
    }
    if (stopping) expect(await stopping).toBe(true);
    await terminal.promise;
    const beforeLate = events.filter((e) => e.phase === "terminal");
    releaseGate.open();
    complete.open();
    if (pendingComplete) {
      const completion = commit.mock.results[0]?.value;
      if (kind === "late-failure") await expect(completion).rejects.toThrow("Complete-CANARY");
      else await expect(completion).resolves.toBe("committed");
    }
    if (kind === "release-timeout") await finish.mock.results[0]?.value;
    if (pendingComplete)
      await vi.waitFor(() =>
        expect(events.some((e) => e.action === "completeMultipart")).toBe(true),
      );
    await profile.stop(true);
    expect(releaseLease).toHaveBeenCalledTimes(releaseFails ? 0 : 1);
    expect(ownerCounts).toEqual([0]);
    expect(events.filter((e) => e.phase === "terminal")).toEqual(beforeLate);
    expect(admission.owners?.size).toBe(0);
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
        releaseConfirmed: !releaseFails,
        ...(pendingComplete
          ? { reason: "completion_unconfirmed" }
          : releaseFails
            ? { reason: "release_unconfirmed" }
            : success
              ? { reason: "abort_acknowledged" }
              : {}),
        ...(kind === "lost" && { reason: "connection_lost" }),
      }),
    ]);
    expect(events.find((e) => e.action === "beginMultipart")?.uploadSeq).toBe(reserved?.uploadSeq);
    expect(
      log.warn.mock.calls.filter(([msg]) => msg === "Object storage multipart cleanup failed"),
    ).toHaveLength(success && !pendingComplete && !releaseFails ? 0 : 1);
    if (pendingComplete || releaseFails) expect(log.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(
      /CANARY|opaque|test-secret|storage.example/,
    );
    expect(JSON.stringify(events)).not.toMatch(/opaque|deployment|test-secret|storage.example/);
  } finally {
    vi.useRealTimers();
    releaseGate.open();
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

it.each([
  [403, "AccessDenied", false],
  [404, "NoSuchBucket", false],
  [503, "SlowDown", true],
  [503, "AccessDenied", true],
] as const)(
  "classifies Create HTTP %i %s without binding a reflected upload ID",
  async (status, code, transient) => {
    await using f = await fixture(
      `<Error><Code>${code}</Code><Message>ERROR-CANARY</Message><UploadId>opaque</UploadId></Error>`,
      status,
    );
    const owners = new CleanupOwners(
      f.stop.signal,
      () => {},
      () => 1,
      () => ({ events: new EventTarget(), ready: Promise.resolve(), close: async () => {} }),
    );
    const admission = new PersonalStorageAdmission(
      async () =>
        new CleanupReservation(
          async () => {},
          async () => {},
          null,
          async () => {},
        ),
      () => true,
      owners,
    );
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
    const client = new StorageClients(f.net, f.ctx.signal).acquire(config, config);
    const telemetry = { log: { warn: vi.fn() }, transient: vi.fn(), unavailable: vi.fn() };
    const binding = new StorageBinding(
      { method: "put", key, contentType: "text/plain" },
      config,
      client.transport,
      () => true,
      { body: new Uint8Array([1]) },
      telemetry,
      client.stop.signal,
      new CodecSinkBudget(),
      admission,
    );
    const req = binding.request(codec, async () => true);
    const events: Record<string, unknown>[] = [];
    const observe = (e: unknown) => events.push(e as Record<string, unknown>);
    storageDiagnostics.subscribe(observe);
    try {
      await expect(
        binding.step(codec, scope, req.handle, "beginMultipart", codec.signal),
      ).rejects.toMatchObject({ code: "failed" });
      await binding.close();
      expect(await owners.drain(1000)).toBe(true);
      expect(telemetry.log.warn).toHaveBeenCalledWith("Object storage request failed", {
        httpStatus: status,
        s3Code: code,
      });
      expect(binding.retryable).toBe(transient);
      expect(telemetry.transient).toHaveBeenCalledTimes(transient ? 1 : 0);
      expect(telemetry.unavailable).toHaveBeenCalledTimes(transient ? 0 : 1);
      expect(events.filter((e) => e.phase === "terminal")).toEqual([
        expect.objectContaining({
          idBound: false,
          claimed: false,
          handedOff: false,
          httpStatus: 0,
        }),
      ]);
      expect(JSON.stringify([events, telemetry.log.warn.mock.calls])).not.toMatch(
        /CANARY|opaque|test-secret/,
      );
      expect(f.requests.map((r) => r.method)).toEqual(["POST"]);
      expect(f.connections()).toBe(1);
    } finally {
      storageDiagnostics.unsubscribe(observe);
      codec.close();
      await binding.close();
    }
  },
);

it.each(["connect", "recheck", "register", "expired", "changed", "registered"] as const)(
  "records %s as the last step of a Create before its dispatch",
  async (step) => {
    await using f = await fixture();
    const events = new EventTarget();
    const owners = new CleanupOwners(
      f.stop.signal,
      () => {},
      () => 1,
      () => ({ events, ready: Promise.resolve(), close: async () => {} }),
    );
    if (step === "connect") f.ports.clear();
    const wall = Date.now.bind(Date);
    using clock = vi.spyOn(Date, "now");
    let skew = 0;
    const reservation = new CleanupReservation(
      async () => {},
      async () => {},
      null,
      async () => {
        if (step === "register") throw Error("refused");
        // The evidence follows the later of two clocks, so each registration takes 150 ms.
        if (step === "expired") {
          skew += 150;
          clock.mockImplementation(() => wall() + skew);
        }
        if (step === "changed") events.dispatchEvent(new Event("change"));
      },
      async () => {
        if (step === "recheck") throw Error("refused");
      },
    );
    const live = () => true;
    const binding = { live, stop: () => {} };
    const owner = new MultipartOwner(
      owners,
      reservation,
      60000,
      f.net,
      config,
      key,
      binding,
      undefined,
    );
    const seen: Record<string, unknown>[] = [];
    const observe = (e: unknown) => seen.push(e as Record<string, unknown>);
    storageDiagnostics.subscribe(observe);
    try {
      const creation = owner.create("text/plain");
      if (step === "registered") await creation;
      else await expect(creation).rejects.toThrow();
      owner.cancel();
      expect(await owners.drain(1000)).toBe(true);
      const sent = step === "registered";
      const completed = ["expired", "changed", "registered"].includes(step);
      await vi.waitFor(() =>
        expect(seen.filter((e) => e.phase === "terminal")).toEqual([
          expect.objectContaining({
            createStep: step,
            createDispatched: sent,
            reason: sent ? "abort_acknowledged" : "not_sent",
            releaseConfirmed: true,
            ...(completed && { registerMs: expect.any(Number) }),
          }),
        ]),
      );
      expect(f.requests.map((r) => r.method)).toEqual(sent ? ["POST", "DELETE"] : []);
    } finally {
      storageDiagnostics.unsubscribe(observe);
      owner.cancel();
    }
  },
);

function caughtWriterError(...args: Parameters<typeof rethrowWriterFailure>) {
  try {
    rethrowWriterFailure(...args);
  } catch (error) {
    return error;
  }
  throw Error("Writer failure was swallowed");
}

it("reports only writer spy phases and preserves the assertion object", () => {
  using output = vi.spyOn(console, "error").mockImplementation(() => {});
  const error = new chai.AssertionError("synthetic assertion");
  const record = (type: string) => ({
    type,
    get value(): never {
      throw Error("Unexpected value access");
    },
  });
  const methods = {
    mock: {
      calls: [["POST"], ["DELETE"], ["DELETE"]],
      invocationCallOrder: [1, 3, 5],
      results: Array.from({ length: 3 }, () => record("return")),
      settledResults: Array.from({ length: 3 }, () => record("fulfilled")),
    },
  };
  const terminal = [{ claimed: false }];
  const mock = {
    calls: [[]],
    invocationCallOrder: [7],
    results: [record("return")],
    settledResults: [record("incomplete")],
  };
  const check = (expected: string) => {
    output.mockClear();
    expect(caughtWriterError(error, { mock }, methods, terminal)).toBe(error);
    expect(output.mock.calls).toEqual([[`writer assertion: ${expected}`]]);
  };
  for (const phase of ["incomplete", "rejected", "fulfilled"]) {
    mock.settledResults = [record(phase)];
    check(`revalidate=fulfilled claim=${phase} claimed=false`);
  }
  mock.results = [record("throw")];
  mock.settledResults = [record("rejected")];
  check("revalidate=fulfilled claim=throw claimed=false");
  mock.results = [record("return")];
  mock.settledResults = [record("unexpected")];
  check("revalidate=fulfilled claim=unknown claimed=false");
  mock.settledResults = [record("fulfilled")];
  check("revalidate=fulfilled claim=fulfilled claimed=false");
  mock.invocationCallOrder = [4];
  check("unknown");
  mock.invocationCallOrder = [7];
  methods.mock.calls[1] = ["POST"];
  check("unknown");
  methods.mock.calls[1] = ["DELETE"];
  mock.calls.push([]);
  check("unknown");
  mock.calls.pop();
  terminal.push({ claimed: true });
  check("unknown");
  terminal.pop();
  mock.results = [];
  check("unknown");
});

it("does not mask writer failures when the diagnostic or its sink fails", () => {
  using output = vi.spyOn(console, "error").mockImplementation(() => {
    throw Error("Synthetic sink failure");
  });
  const spy = vi.fn();
  const other = Error("Synthetic non-assertion");
  expect(caughtWriterError(other, spy, spy, [])).toBe(other);
  expect(output).not.toHaveBeenCalled();
  const assertion = new chai.AssertionError("synthetic assertion");
  const broken = {
    get mock(): never {
      throw Error("Synthetic spy failure");
    },
  };
  expect(caughtWriterError(assertion, broken, spy, [])).toBe(assertion);
  expect(output).not.toHaveBeenCalled();
  expect(caughtWriterError(assertion, spy, spy, [])).toBe(assertion);
  expect(output).toHaveBeenCalledExactlyOnceWith("writer assertion: unknown");
});

it("projects a failed terminal match before both writer spies are restored", async () => {
  using output = vi.spyOn(console, "error").mockImplementation(() => {});
  const stub = {
    async revalidate(_method: string) {},
    async claim() {},
  };
  using methods = vi.spyOn(stub, "revalidate");
  using claim = vi.spyOn(stub, "claim");
  await stub.revalidate("POST");
  await stub.revalidate("DELETE");
  await stub.revalidate("DELETE");
  await stub.claim();
  const terminal = { claimed: false };
  try {
    expect(terminal).toMatchObject({ claimed: true });
  } catch (error) {
    expect(caughtWriterError(error, claim, methods, [terminal])).toBe(error);
    expect(output).toHaveBeenCalledExactlyOnceWith(
      "writer assertion: revalidate=fulfilled claim=fulfilled claimed=false",
    );
    return;
  }
  throw Error("Expected a terminal mismatch");
});
