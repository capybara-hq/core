import {
  DeviceAccessError,
  type DevicePersonHandle,
  type DeviceServiceSpec,
  ExtensionPermissionError,
} from "@capybara-hq/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import type { ExtensionEffects } from "../../src/ctx/durable-effects.service.js";
import { issuePersonHandle, revokePersonHandle } from "../../src/device-access/person-handles.js";
import {
  assertIsolatedBootSection,
  assertIsolatedSection,
} from "../../src/extensions/isolated/admission.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import {
  childDeviceAccess,
  type DeviceAccessInvocation,
} from "../../src/extensions/isolated/child-device-access.js";
import type { TargetDispatch } from "../../src/extensions/isolated/codecs/conversation-target.js";
import {
  DEVICE_TRANSFER_CHUNK,
  HOST_SCOPE_TEXT,
  INVOCATION_PERSON,
} from "../../src/extensions/isolated/codecs/device-access.js";
import {
  CodecInvocation,
  type CodecScope,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import { ChildTarget } from "../../src/extensions/isolated/codecs/target-wire.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { IsolationObserver } from "../../src/extensions/isolated/metrics.js";
import { IsolatedRpcError, RpcByteChunk } from "../../src/extensions/isolated/rpc.js";
import { TargetExchange } from "../../src/extensions/isolated/target-exchange.js";
import { createLogger } from "../../src/log.js";

// The host service methods of an isolated child's person invocations (5.1e PR 4p): a conversation
// target call or an org UI action or query. The child names the person by a reference; the host
// runs the revision's own ctx.deviceAccess with its own original handle, and refuses anything else.

const personalDevices = vi.fn(async (..._args: unknown[]): Promise<unknown> => [device]);
const ensureHostService = vi.fn(async (..._args: unknown[]): Promise<unknown> => status);
const hostRequest = vi.fn(async (..._args: unknown[]): Promise<unknown> => new Uint8Array(0));
const ctx = {
  log: createLogger("info", { write: () => {} }),
  deviceAccess: { personalDevices, ensureHostService, hostRequest },
} as unknown as KernelExtensionContext;
const device = {
  deviceId: "dev-1",
  name: "Laptop",
  online: true,
  lastSeenAt: "2026-12-19T00:00:00.000Z",
  hostServices: true,
  restartingHostServices: [],
  hostServiceStarts: [
    { service: "agents", state: "denied", version: null, at: "2026-12-19T00:00:00.000Z" },
  ],
};
const status = {
  name: "agents",
  state: "running",
  startedAt: "2026-12-19T00:00:00.000Z",
  stateDir: "/state/agents",
};
const spec = {
  name: "agents",
  runtime: "node",
  entry: "main.js",
  args: [],
  host: true,
  files: [["main.js", 0]],
};
const signal = new AbortController().signal;
let broker: ReturnType<typeof createIsolatedBroker>;
/** Whether the revision's grant is current (the broker's per-frame epoch gate). */
let live = true;

function brokerFor(context: KernelExtensionContext) {
  return createIsolatedBroker({
    ctx: context,
    modelUploadBudget: new CodecSinkBudget(16 * 1024 * 1024),
    observer: new IsolationObserver("isolated-fixture", "test", () => "other"),
    plugin: "isolated-fixture",
    current: () => live,
    network: async () => false,
    effects: () => ({}) as unknown as ExtensionEffects,
    keys: () => {
      throw new Error("No keyring in this fixture");
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  live = true;
  broker = brokerFor(ctx);
});

/** An org UI action's or query's invocation, holding the kernel's handle. */
function uiInvocation(handle: DevicePersonHandle, extra: Partial<Invocation> = {}): Invocation {
  return {
    mode: "org",
    orgId: "org-a",
    person: { handle, deadline: performance.now() + 5_000 },
    signal: new AbortController().signal,
    cleanup: new Set(),
    ...extra,
  } as Invocation;
}

const at = (person = INVOCATION_PERSON, deviceId = "dev-1") => ({ person, deviceId });

describe("an org UI action's or query's host service calls (5.1e PR 4p)", () => {
  it("runs ensureHostService with the host's own handle, never one the child sent", async () => {
    const handle = issuePersonHandle("org-a", "owner");
    await expect(
      broker(
        "broker.deviceAccess.ensureHostService",
        [{ at: at(), spec }],
        uiInvocation(handle),
        signal,
      ),
    ).resolves.toEqual({ ok: true, value: status });
    const [passed, sentSpec] = ensureHostService.mock.calls[0] ?? [];
    expect((passed as { person: unknown }).person).toBe(handle);
    expect((passed as { deviceId: unknown }).deviceId).toBe("dev-1");
    expect(sentSpec).toMatchObject({ name: "agents", host: true, entry: "main.js" });
    expect((sentSpec as { files: Record<string, Uint8Array> }).files["main.js"]).toHaveLength(0);
  });

  it("refuses any other reference, invocation kind, org, a revoked handle or a spent deadline", async () => {
    const handle = issuePersonHandle("org-a", "owner");
    const other = issuePersonHandle("org-b", "owner");
    const revoked = issuePersonHandle("org-a", "owner");
    revokePersonHandle(revoked);
    const refusals: [unknown, Invocation][] = [
      // a reference the host never issued for this invocation
      [at("someone"), uiInvocation(handle)],
      // no person held: a job, a setup callback, a platform UI call
      [at(), { mode: "org", orgId: "org-a" } as Invocation],
      // a tool, watcher or route invocation never runs a person scope
      [at(), uiInvocation(handle, { toolCall: {} })],
      [at(), uiInvocation(handle, { watchCall: {} })],
      [at(), uiInvocation(handle, { route: { caller: {}, viewer: null, deadline: Infinity } })],
      // another org's handle, a revoked one, a deployment invocation
      [at(), uiInvocation(other)],
      [at(), uiInvocation(revoked)],
      [at(), uiInvocation(handle, { mode: "deployment", orgId: undefined })],
      // past the UI call's limit
      [at(), { ...uiInvocation(handle), person: { handle, deadline: performance.now() - 1 } }],
    ];
    for (const [sent, scope] of refusals) {
      await expect(
        broker("broker.deviceAccess.ensureHostService", [{ at: sent, spec }], scope, signal),
      ).rejects.toMatchObject({ code: "refused" });
      await expect(
        broker(
          "broker.deviceAccess.hostRequest",
          [{ at: sent, service: "agents", timeoutMs: 1_000 }],
          scope,
          signal,
        ),
      ).rejects.toMatchObject({ code: "refused" });
    }
    expect(ensureHostService).not.toHaveBeenCalled();
    expect(hostRequest).not.toHaveBeenCalled();
  });

  it("lists only the invocation's own person's devices, in the known fields", async () => {
    const handle = issuePersonHandle("org-a", "owner");
    await expect(
      broker(
        "broker.deviceAccess.personalDevices",
        [{ orgId: "org-a", accountId: "owner" }],
        uiInvocation(handle),
        signal,
      ),
    ).resolves.toEqual({ ok: true, value: [device] });
    expect(personalDevices).toHaveBeenCalledWith({ orgId: "org-a", accountId: "owner" });
    for (const sent of [
      { orgId: "org-a", accountId: "someone" },
      { orgId: "org-b", accountId: "owner" },
    ]) {
      await expect(
        broker("broker.deviceAccess.personalDevices", [sent], uiInvocation(handle), signal),
      ).rejects.toMatchObject({ code: "refused" });
    }
    // an answer with a field the SDK does not declare does not cross
    personalDevices.mockResolvedValueOnce([{ ...device, path: "/Users/owner" }]);
    await expect(
      broker(
        "broker.deviceAccess.personalDevices",
        [{ orgId: "org-a", accountId: "owner" }],
        uiInvocation(handle),
        signal,
      ),
    ).rejects.toThrow();
    // nor a start outcome the SDK does not declare
    personalDevices.mockResolvedValueOnce([
      { ...device, hostServiceStarts: [{ service: "agents", state: "stopped", at: "x" }] },
    ]);
    await expect(
      broker(
        "broker.deviceAccess.personalDevices",
        [{ orgId: "org-a", accountId: "owner" }],
        uiInvocation(handle),
        signal,
      ),
    ).rejects.toThrow();
    expect(personalDevices).toHaveBeenCalledTimes(3);
  });

  it("carries a backend refusal's code with the fixed message", async () => {
    const handle = issuePersonHandle("org-a", "owner");
    ensureHostService.mockRejectedValueOnce(
      new DeviceAccessError("not_personal_device", "dev-1 (Laptop) is not yours"),
    );
    const reply = (await broker(
      "broker.deviceAccess.ensureHostService",
      [{ at: at(), spec }],
      uiInvocation(handle),
      signal,
    )) as { ok: false; error: { code: string; message: string } };
    expect(reply.ok).toBe(false);
    expect(reply.error.code).toBe("not_personal_device");
    expect(JSON.stringify(reply)).not.toContain("Laptop");
  });

  it("moves a large body and files through an upload of the person invocation", async () => {
    const handle = issuePersonHandle("org-a", "owner");
    const scope = uiInvocation(handle);
    const size = DEVICE_TRANSFER_CHUNK + 10;
    const id = (await broker(
      "broker.deviceAccess.openUpload",
      [{ at: at(), size }],
      scope,
      signal,
    )) as string;
    await broker(
      "broker.deviceAccess.write",
      [id, 0, new Uint8Array(DEVICE_TRANSFER_CHUNK).fill(1)],
      scope,
      signal,
    );
    await broker(
      "broker.deviceAccess.write",
      [id, DEVICE_TRANSFER_CHUNK, new Uint8Array(10)],
      scope,
      signal,
    );
    await expect(
      broker(
        "broker.deviceAccess.hostRequest",
        [{ at: at(), service: "agents", timeoutMs: 600_001 }],
        scope,
        signal,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "invalid_request",
        message: "Set the device service request timeout to an integer from 1 through 600000 ms.",
      },
    });
    expect(hostRequest).not.toHaveBeenCalled();
    hostRequest.mockResolvedValueOnce(new Uint8Array([7, 8]));
    const reply = await broker(
      "broker.deviceAccess.hostRequest",
      [{ at: at(), service: "agents", timeoutMs: 600_000, upload: id }],
      scope,
      signal,
    );
    expect(reply).toBeInstanceOf(RpcByteChunk);
    const [passed, req] = hostRequest.mock.calls[0] ?? [];
    expect((passed as { person: unknown }).person).toBe(handle);
    const sent = req as { body: Uint8Array; timeoutMs: number };
    expect(sent.body).toHaveLength(size);
    // never past the UI call's own limit
    expect(sent.timeoutMs).toBeLessThanOrEqual(5_000);
    // an upload is opened only for the invocation's own person
    await expect(
      broker("broker.deviceAccess.openUpload", [{ at: at("x"), size }], scope, signal),
    ).rejects.toMatchObject({ code: "refused" });
  });
});

describe("the person frames after the revision's grant is revoked (5.1e PR 4p, wiring design L3)", () => {
  const size = DEVICE_TRANSFER_CHUNK + 10;
  /** Each of the four person frames, run under `scope` through `call`. */
  const frames = (scope: Invocation, upload?: string) => ({
    personalDevices: [{ orgId: "org-a", accountId: "owner" }],
    ensureHostService: [{ at: at(), spec }],
    hostRequest: [{ at: at(), service: "agents", timeoutMs: 1_000, ...(upload && { upload }) }],
    openUpload: [{ at: at(), size }],
    scope,
  });
  /** An upload opened and filled while the grant was current, for hostRequest to take. */
  async function filledUpload(call: typeof broker, scope: Invocation) {
    const id = (await call(
      "broker.deviceAccess.openUpload",
      [{ at: at(), size }],
      scope,
      signal,
    )) as string;
    await call(
      "broker.deviceAccess.write",
      [id, 0, new Uint8Array(DEVICE_TRANSFER_CHUNK)],
      scope,
      signal,
    );
    await call(
      "broker.deviceAccess.write",
      [id, DEVICE_TRANSFER_CHUNK, new Uint8Array(10)],
      scope,
      signal,
    );
    return id;
  }
  const methods = ["personalDevices", "ensureHostService", "hostRequest", "openUpload"] as const;

  it("refuses every person frame once the grant is no longer current, with no backend call", async () => {
    const scope = uiInvocation(issuePersonHandle("org-a", "owner"));
    const upload = await filledUpload(broker, scope);
    live = false;
    const sent = frames(scope, upload);
    for (const method of methods)
      await expect(
        broker(`broker.deviceAccess.${method}`, sent[method], scope, signal),
      ).rejects.toMatchObject({ code: "refused" });
    expect(personalDevices).not.toHaveBeenCalled();
    expect(ensureHostService).not.toHaveBeenCalled();
    expect(hostRequest).not.toHaveBeenCalled();
  });

  it("refuses every person frame once the invocation's authority signal aborted", async () => {
    const authority = new AbortController();
    const scope = uiInvocation(issuePersonHandle("org-a", "owner"), {
      authoritySignal: authority.signal,
    });
    const upload = await filledUpload(broker, scope);
    authority.abort();
    const sent = frames(scope, upload);
    for (const method of methods)
      await expect(
        broker(`broker.deviceAccess.${method}`, sent[method], scope, signal),
      ).rejects.toMatchObject({ code: "refused" });
    expect(personalDevices).not.toHaveBeenCalled();
    expect(ensureHostService).not.toHaveBeenCalled();
    expect(hostRequest).not.toHaveBeenCalled();
  });

  it("refuses the host calls when the revision's own ctx.deviceAccess withdrew them", async () => {
    // The revision's lease-backed ctx.deviceAccess refuses a revoked host key before any backend
    // work; the broker must run exactly that ctx and pass on no more than a refusal.
    const withdrawn = async (..._args: unknown[]): Promise<never> => {
      throw new ExtensionPermissionError(
        "isolated-fixture",
        "device.host:agents",
        "extension isolated-fixture: the platform revoked device.host:agents for this revision",
      );
    };
    const revokedCtx = {
      ...ctx,
      deviceAccess: {
        personalDevices: withdrawn,
        ensureHostService: withdrawn,
        hostRequest: withdrawn,
      },
    } as unknown as KernelExtensionContext;
    const revokedBroker = brokerFor(revokedCtx);
    const scope = uiInvocation(issuePersonHandle("org-a", "owner"));
    const upload = await filledUpload(revokedBroker, scope);
    const sent = frames(scope, upload);
    for (const method of ["personalDevices", "ensureHostService", "hostRequest"] as const) {
      const outcome = await revokedBroker(
        `broker.deviceAccess.${method}`,
        sent[method],
        scope,
        signal,
      ).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      expect(outcome).toMatchObject({ error: { code: "refused" } });
      expect(JSON.stringify(outcome)).not.toContain("revoked");
    }
    // a revision whose ctx carries no deviceAccess at all reaches nothing either
    const bare = brokerFor({
      ...ctx,
      deviceAccess: undefined,
    } as unknown as KernelExtensionContext);
    for (const method of ["personalDevices", "ensureHostService", "hostRequest"] as const)
      await expect(
        bare(`broker.deviceAccess.${method}`, frames(scope)[method], scope, signal),
      ).rejects.toMatchObject({ code: "refused" });
    expect(personalDevices).not.toHaveBeenCalled();
    expect(ensureHostService).not.toHaveBeenCalled();
    expect(hostRequest).not.toHaveBeenCalled();
  });
});

describe("a conversation target call's host service calls (5.1e PR 4p)", () => {
  function target(deviceId: string | null = "dev-1") {
    const lane: CodecScope = {
      role: "worker",
      invocation: "inv",
      lane: "lane",
      orgId: "org-a",
      mode: "org",
      revision: "rev",
    };
    const codec = new CodecInvocation<unknown, unknown>(lane, {
      parentDeadline: performance.now() + 60_000,
      maxTimeoutMs: 60_000,
      maxReferences: 3,
    });
    const person = issuePersonHandle("org-a", "owner", deviceId);
    const dispatch = {
      method: "start",
      args: {
        orgId: "org-a",
        accountId: "owner",
        conversationId: "conv-1",
        deviceId,
        targetKey: "t",
        project: null,
        text: "hi",
        messageId: "m",
        config: {},
        signal: codec.signal,
        person,
      },
    } as unknown as TargetDispatch;
    const exchange = new TargetExchange(
      codec,
      dispatch,
      "isolated-fixture",
      codec.signal,
      undefined,
    );
    const request = exchange.request();
    const ref = "person" in request ? request.person : "";
    const scope = {
      mode: "org",
      orgId: "org-a",
      codec,
      target: exchange,
      deadline: performance.now() + 60_000,
      signal: codec.signal,
      cleanup: new Set(),
    } as unknown as Invocation;
    return { lane, codec, person, ref, scope };
  }

  it("round trips a committed review only on the target's host ensure", async () => {
    const { lane, ref, scope, codec, person } = target();
    const review = new DeviceAccessError("host_consent_missing", "private details", {
      startReviewRequested: true,
    });
    const access = childDeviceAccess(
      async (domain, method, args) => {
        const reply = await broker(`broker.${domain}.${method}`, args, scope, signal, lane);
        return JSON.parse(JSON.stringify(reply));
      },
      () => ({ reports: [], person: () => ref }),
    );
    const destination = { person, deviceId: "dev-1" };
    const ensure = () =>
      access.ensureHostService(destination, {
        ...spec,
        runtime: "node",
        host: true,
        files: { "main.js": new Uint8Array() },
      });
    try {
      ensureHostService.mockRejectedValueOnce(review);
      const error = await ensure().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DeviceAccessError);
      expect(error).toMatchObject({
        code: "host_consent_missing",
        message: "Device access was refused",
        startReviewRequested: true,
      });
      expect((error as DeviceAccessError).details).toBeUndefined();
      ensureHostService.mockRejectedValueOnce(
        new DeviceAccessError("host_service_stop_unconfirmed", "private details"),
      );
      await expect(ensure()).rejects.toMatchObject({
        code: "host_service_stop_unconfirmed",
        message: expect.stringMatching(/cannot confirm|no confirmed stop/i),
      });
      // A target reading only the original code still handles the refusal.
      ensureHostService.mockRejectedValueOnce(review);
      const legacyTarget = () =>
        ensure().catch((e: unknown) => {
          if (e instanceof DeviceAccessError && e.code === "host_consent_missing") return "setup";
          throw e;
        });
      await expect(legacyTarget()).resolves.toBe("setup");
      ensureHostService.mockRejectedValueOnce(
        new DeviceAccessError("host_consent_missing", "setup"),
      );
      await expect(ensure()).rejects.not.toHaveProperty("startReviewRequested");
      hostRequest.mockRejectedValueOnce(review);
      await expect(
        access.hostRequest(destination, {
          service: "agents",
          body: new Uint8Array(),
          timeoutMs: 1000,
        }),
      ).rejects.toBeInstanceOf(DeviceAccessError);
      ensureHostService.mockRejectedValueOnce(review);
      const ui = await broker(
        "broker.deviceAccess.ensureHostService",
        [{ at: at(), spec }],
        uiInvocation(person),
        signal,
      );
      expect(ui).toStrictEqual({
        ok: false,
        error: {
          kind: "access",
          code: "host_consent_missing",
          message: "Device access was refused",
        },
      });
    } finally {
      codec.close();
    }
  });

  it("resolves the call's own reference to the kernel's handle on the call's device", async () => {
    const { lane, person, ref, scope, codec } = target();
    await broker(
      "broker.deviceAccess.ensureHostService",
      [{ at: at(ref), spec }],
      scope,
      signal,
      lane,
    );
    const [passed] = ensureHostService.mock.calls[0] ?? [];
    expect((passed as { person: unknown }).person).toBe(person);
    await expect(
      broker(
        "broker.deviceAccess.personalDevices",
        [{ orgId: "org-a", accountId: "owner" }],
        scope,
        signal,
        lane,
      ),
    ).resolves.toMatchObject({ ok: true });
    codec.close();
  });

  it("refuses another device, another lane scope, the UI placeholder and an ended call", async () => {
    const { lane, ref, scope, codec } = target();
    const refusals: [unknown, CodecScope | undefined][] = [
      [at(ref, "dev-2"), lane],
      [at(ref), { ...lane, invocation: "other" }],
      [at(ref), { ...lane, orgId: "org-b" }],
      [at(ref), undefined],
      [at(INVOCATION_PERSON), lane],
    ];
    for (const [sent, requester] of refusals) {
      await expect(
        broker(
          "broker.deviceAccess.ensureHostService",
          [{ at: sent, spec }],
          scope,
          signal,
          requester,
        ),
      ).rejects.toThrow();
    }
    await expect(
      broker(
        "broker.deviceAccess.personalDevices",
        [{ orgId: "org-a", accountId: "someone" }],
        scope,
        signal,
        lane,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    codec.close();
    await expect(
      broker("broker.deviceAccess.ensureHostService", [{ at: at(ref), spec }], scope, signal, lane),
    ).rejects.toThrow();
    expect(ensureHostService).not.toHaveBeenCalled();
  });

  it("maps only the facade the child handed this call, and nothing once it ended", async () => {
    const child = new ChildTarget((async () => null) as never);
    const controller = new AbortController();
    const id = "a".repeat(32);
    let seen: unknown;
    let mapped: string | undefined;
    const provider = {
      targets: async ({ person }: { person: unknown }) => {
        seen = person;
        mapped = child.personReference(controller.signal, person);
        expect(child.personReference(controller.signal, { ...(person as object) })).toBeUndefined();
        expect(child.personReference(new AbortController().signal, person)).toBeUndefined();
        return [];
      },
    };
    await child.invoke(
      provider as never,
      "targets",
      { person: id, input: { fields: { orgId: "org-a", accountId: "owner" } } },
      controller.signal,
      {},
    );
    expect(mapped).toBe(id);
    expect(child.personReference(controller.signal, seen)).toBeUndefined();
  });
});

describe("the child's host service methods (5.1e PR 4p)", () => {
  const sent: { method: string; args: unknown[]; bytes?: Uint8Array }[] = [];
  let answerOf: (method: string) => unknown = () => ({ ok: true });
  const fake = (async (
    _domain: string,
    method: string,
    args: unknown[],
    _signal?: AbortSignal | null,
    bytes?: Uint8Array,
  ) => {
    sent.push({ method, args, ...(bytes && { bytes }) });
    return answerOf(method);
  }) as never;
  const facade = Object.freeze({ kind: "device-person" as const });
  let state: DeviceAccessInvocation | undefined;
  const access = childDeviceAccess(fake, () => state);
  beforeEach(() => {
    sent.length = 0;
    answerOf = (method) =>
      method === "openUpload"
        ? "0f0e0d0c-0b0a-4908-8706-050403020100"
        : { ok: true, value: status };
    state = {
      reports: [],
      person: (candidate) => (candidate === facade ? INVOCATION_PERSON : undefined),
    };
  });
  const failure = async (run: () => Promise<unknown>) => {
    try {
      await run();
      return "served";
    } catch (e) {
      const error = e as { code?: string; message: string };
      return { code: error.code, message: error.message };
    }
  };
  const fileSpec = (files: Record<string, Uint8Array>): DeviceServiceSpec => ({
    name: "agents",
    runtime: "node",
    entry: "main.js",
    args: [],
    host: true,
    files,
  });

  it("rejects malformed review evidence and review replies outside target ensure", async () => {
    const review = {
      kind: "access",
      code: "host_consent_missing",
      message: "Device access was refused",
      startReviewRequested: true,
    };
    const destination = { person: facade, deviceId: "dev-1" };
    const ensure = () => access.ensureHostService(destination, fileSpec({}));
    answerOf = () => ({ ok: false, error: review });
    await expect(ensure()).rejects.toBeInstanceOf(IsolatedRpcError);
    state = { reports: [], person: () => "a".repeat(32) };
    await expect(
      access.hostRequest(destination, {
        service: "agents",
        body: new Uint8Array(),
        timeoutMs: 1000,
      }),
    ).rejects.toBeInstanceOf(IsolatedRpcError);
    for (const fields of [
      { code: "not_owner" },
      { details: { reason: "disabled" } },
      { startReviewRequested: false },
      { startReviewRequested: "true" },
      { decisionId: "private" },
      { message: "private" },
    ]) {
      answerOf = () => ({ ok: false, error: { ...review, ...fields } });
      await expect(ensure()).rejects.toBeInstanceOf(IsolatedRpcError);
    }
  });

  it("rejects oversized service file totals before opening a host upload", async () => {
    const half = new Uint8Array(32 * 1024 * 1024);
    await expect(
      access.ensureHostService(
        { person: facade, deviceId: "dev-1" },
        fileSpec({ "main.js": half, "lib.js": half, extra: new Uint8Array(1) }),
      ),
    ).rejects.toMatchObject({
      code: "invalid_request",
      message:
        "Service files total 67108865 bytes. Reduce the combined file size to 67108864 bytes or less.",
    });
    expect(sent).toHaveLength(0);
  });

  it("sends the mapped reference and the files in path order, through an upload when large", async () => {
    const big = new Uint8Array(8 * 1024 * 1024 + 2048).fill(2);
    await expect(
      access.ensureHostService(
        { person: facade, deviceId: "dev-1" },
        fileSpec({ "z.js": new Uint8Array([1]), "main.js": big }),
      ),
    ).resolves.toEqual(status);
    expect(sent[0]).toEqual({
      method: "openUpload",
      args: [
        { at: { person: INVOCATION_PERSON, deviceId: "dev-1" }, size: big.length + 1, files: true },
      ],
    });
    const ensure = sent.find((frame) => frame.method === "ensureHostService");
    expect(ensure?.args[0]).toMatchObject({
      at: { person: INVOCATION_PERSON, deviceId: "dev-1" },
      spec: {
        host: true,
        files: [
          ["main.js", big.length],
          ["z.js", 1],
        ],
      },
      upload: "0f0e0d0c-0b0a-4908-8706-050403020100",
    });
  });

  it("refuses a handle this invocation did not hand out, and without a person invocation", async () => {
    // a copy or a handle kept from another invocation: not a scope the kernel issued
    expect(
      await failure(() =>
        access.hostRequest(
          { person: { ...facade }, deviceId: "dev-1" },
          { service: "agents", body: new Uint8Array(0), timeoutMs: 1 },
        ),
      ),
    ).toEqual({ code: "invalid_request", message: HOST_SCOPE_TEXT });
    // a tool scope's host calls do not cross; outside a person invocation nothing does
    expect(
      await failure(() =>
        access.ensureHostService({ call: {} as never, deviceId: "dev-1" }, fileSpec({})),
      ),
    ).toMatchObject({ code: "capability_missing" });
    state = { reports: [] };
    for (const run of [
      () => access.personalDevices({ orgId: "org-a", accountId: "owner" }),
      () => access.ensureHostService({ person: facade, deviceId: "dev-1" }, fileSpec({})),
    ])
      expect(await failure(run)).toMatchObject({ code: "capability_missing" });
    // stopHostService has no isolated caller and stays refused
    state = { reports: [], person: () => INVOCATION_PERSON };
    expect(
      await failure(() => access.stopHostService({ person: facade, deviceId: "dev-1" }, "agents")),
    ).toMatchObject({ code: "capability_missing" });
    expect(sent).toHaveLength(0);
  });

  it("sends personalDevices' org and account for the host to compare", async () => {
    answerOf = () => ({ ok: true, value: [device] });
    await expect(access.personalDevices({ orgId: "org-a", accountId: "owner" })).resolves.toEqual([
      device,
    ]);
    expect(sent).toEqual([
      { method: "personalDevices", args: [{ orgId: "org-a", accountId: "owner" }] },
    ]);
  });
});

it("leaves a config-declared archive's device realm to activation (#2278 L1)", () => {
  const section = {
    entry: "./dist/index.mjs",
    manifest: {
      name: "realm",
      version: "1.0.0",
      sdk: "^0.1.0-rc.0",
      provides: [],
      requires: [],
      optional: [],
      config: { deployment: [] },
      permissions: { deviceAccess: { services: ["agents"], hostServices: ["agents"] } },
    },
  };
  expect(() => assertIsolatedBootSection(section)).not.toThrow();
  expect(() => assertIsolatedSection(section)).toThrow(/requires trusted execution/);
  expect(() => assertIsolatedSection(section, { deviceFullAccess: true })).not.toThrow();
  const unsupported = {
    ...section,
    manifest: { ...section.manifest, provides: ["unsupported@1"] },
  };
  expect(() => assertIsolatedBootSection(unsupported)).toThrow();
});
