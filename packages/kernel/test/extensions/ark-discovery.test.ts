import type {
  ArkDiscovery,
  ExtensionManifest,
  ModelCallOptions,
  ModelProvider,
  SetupCheckArgs,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createExtensionContext, type KernelDeps } from "../../src/ctx/create-ctx.js";
import { createDb } from "../../src/db/pool.js";
import { arkDeploymentSchema, arkDiscovery } from "../../src/extensions/ark-discovery.js";
import { InflightTracker, trackCalls } from "../../src/extensions/inflight.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import {
  invokeChildModel,
  modelProviderRegistration,
} from "../../src/extensions/isolated/child-model.js";
import { ChildRegistrationLedger } from "../../src/extensions/isolated/child-registration.js";
import { CodecInvocation } from "../../src/extensions/isolated/codecs/index.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import type { StreamWriter } from "../../src/extensions/isolated/rpc-stream.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { hiddenConfigPaths, withoutPaths } from "../../src/push/credential-mask.js";

const management = { accessKeyId: "AKLTEXAMPLE", secretAccessKey: "c2VjcmV0LWV4YW1wbGU=" };
const config = { region: "cn-beijing", management };
const page = { PageNumber: 1, PageSize: 100 };
const item = {
  Id: "ep-1",
  Name: "example",
  Status: "Running",
  ModelReference: { FoundationModel: { Name: "model", ModelVersion: "1" } },
};
const canary = "UNKNOWN_VENDOR_FIELD";
const raw = {
  Result: { Items: [{ ...item, extra: canary }], TotalCount: 1, extra: canary },
  extra: canary,
};
function fixture(response: unknown = raw, status = 200, region = "cn-beijing", present = true) {
  const send = vi.fn(async (_url: string, _init: RequestInit) =>
    response === null ? new Response(null, { status }) : Response.json(response, { status }),
  );
  const grant = vi.fn(async () => true);
  const discovery = arkDiscovery(present ? { ...config, region } : { region }, {
    grant,
    send,
    signal: new AbortController().signal,
    now: () => new Date("2026-11-08T01:02:03.456Z"),
  });
  return { send, grant, discovery };
}
it.each([
  "Action",
  "Version",
  "host",
  "region",
  "query",
  "body",
  "Authorization",
  "X-Date",
  "X-Content-Sha256",
  "signature",
  "credential",
  "accessKeyId",
  "secretAccessKey",
])("rejects caller %s", async (key) => {
  const { discovery, send } = fixture();
  expect(await discovery.listEndpoints({ ...page, [key]: "other" })).toEqual({
    ok: false,
    reason: "management_refused",
  });
  expect(send).not.toHaveBeenCalled();
});
it("rejects regions outside the profile", async () => {
  const { discovery, send } = fixture(raw, 200, "us-west-1");
  expect((await discovery.listEndpoints(page)).ok).toBe(false);
  expect(send).not.toHaveBeenCalled();
});
it("matches the Ark plugin's fixed V4 vector and drops vendor extras", async () => {
  const { send, discovery } = fixture();
  expect(await discovery.listEndpoints(page)).toEqual({
    ok: true,
    Result: { Items: [item], TotalCount: 1 },
  });
  const call = send.mock.calls[0];
  if (!call) throw new Error("Expected a signed request");
  const [url, init] = call;
  expect(url).toBe(
    "https://ark.cn-beijing.volcengineapi.com/?Action=ListEndpoints&Version=2024-01-01",
  );
  expect(new Headers(init.headers).get("authorization")).toBe(
    "HMAC-SHA256 Credential=AKLTEXAMPLE/20261108/cn-beijing/ark/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=978c2a8abf05958ba5919a095a442e8b44fac10336af30af43c7e92bde59ea31",
  );
});
it.each(["AccessDenied", "PermissionDenied", "Forbidden.NoPermission"])(
  "reduces %s to a fixed reason",
  async (Code) => {
    const { discovery, send } = fixture(
      { ResponseMetadata: { Error: { Code, Message: canary } }, extra: management },
      403,
    );
    expect(await discovery.listEndpoints(page)).toEqual({
      ok: false,
      reason: "management_access_denied",
    });
    expect(send).toHaveBeenCalledOnce();
  },
);
it("rejects a revoked second page", async () => {
  const { discovery, grant, send } = fixture();
  expect((await discovery.listEndpoints(page)).ok).toBe(true);
  grant.mockResolvedValue(false);
  expect(await discovery.listEndpoints({ ...page, PageNumber: 2 })).toEqual({
    ok: false,
    reason: "management_refused",
  });
  expect(send).toHaveBeenCalledOnce();
});
it.each([true, false])(
  "keeps management out of extension config and plugin refinements (inProcess=%s)",
  (inProcess) => {
    const refine = vi.fn(() => true);
    const manifest = {
      provides: ["model-provider@2"],
      permissions: { arkDiscovery: {} },
      config: { deployment: z.object({ management: z.unknown().refine(refine) }) },
    } as unknown as ExtensionManifest;
    const schema = arkDeploymentSchema(manifest, {
      type: "object",
      properties: {
        region: { type: "string" },
        management: {
          type: "object",
          properties: {
            accessKeyId: { type: "string", "x-secret": true },
            secretAccessKey: { type: "string", "x-secret": true },
          },
        },
      },
    });
    const parsed = schema.parse(config);
    expect(parsed).toEqual(config);
    expect(refine).not.toHaveBeenCalled();
    expect(withoutPaths(parsed, hiddenConfigPaths(manifest, inProcess))).toEqual({
      region: "cn-beijing",
    });
  },
);

it.each([true, false])(
  "delivers only management presence at setup, listing and deployment check (inProcess=%s)",
  async (inProcess) => {
    const seen: unknown[] = [];
    const log = vi.fn();
    const db = createDb("postgres://unused@127.0.0.1:1/unused", 1);
    const deps = {
      db,
      keyring: { deriveKey: () => ({ current: Buffer.alloc(32, 1) }) },
      locks: { lease: async () => false },
      runWorkers: false,
      log: { info: log, warn: log, error: log, debug: log },
      arkConfig: async () => ({ ok: true, source: "copy", config }),
    } as unknown as KernelDeps;
    const manifest = {
      sdk: "^0.1.0-rc.0",
      setup() {},
      name: "ark",
      version: "1.0.0",
      provides: ["model-provider@2"],
      permissions: {
        arkDiscovery: {
          profile: "ark-v1",
          action: "ListEndpoints",
          accessKeyId: "management.accessKeyId",
          secretAccessKey: "management.secretAccessKey",
          purpose: { en: "List", zh: "列表" },
        },
        setupChecks: ["management"],
      },
    } as ExtensionManifest;
    const ctx = createExtensionContext(deps, manifest, config, undefined, {
      sha256: "a".repeat(64),
      inProcess,
      db,
    });
    const inspect = async (args: { arkDiscovery?: ArkDiscovery; config?: unknown }) => {
      seen.push(args);
      expect(args.config).toEqual({ region: config.region });
      expect(args.arkDiscovery?.present).toBe(true);
      expect(await args.arkDiscovery?.listEndpoints(page)).toEqual({
        ok: false,
        reason: "management_refused",
      });
    };
    try {
      seen.push(ctx.config);
      ctx.provide("model-provider@2", {
        listModels: async (opts = {}) => {
          await inspect(opts);
          return [];
        },
        stream() {
          throw new Error("unused");
        },
      } as ModelProvider);
      const tracker = new InflightTracker("ark");
      const served = trackCalls(ctx.provided.get("model-provider@2") as ModelProvider, tracker);
      const listing = served.listModels({ config: ctx.config });
      expect(tracker.size).toBe(1);
      expect(await listing).toEqual([]);
      expect(tracker.size).toBe(0);
      await withOrgScope("org", () => served.listModels({ orgId: "org", config: ctx.config }));
      ctx.setup.check("management", {
        place: "extension-deployment",
        run: async (args) => {
          await inspect(args);
          return { status: "ok" };
        },
      });
      const check = ctx.setupChecks.get("management");
      expect(check).toBeDefined();
      await check?.run({
        orgId: null,
        locale: "en",
        mode: null,
        signal: new AbortController().signal,
        config: ctx.config,
        target: { kind: "extension-deployment", plugin: "ark", config: ctx.config },
      });
      expect(seen).toHaveLength(4);
      for (const key of Object.values(management)) {
        expect(JSON.stringify([seen, log.mock.calls])).not.toContain(key);
        expect(Object.values(process.env).includes(key)).toBe(false);
      }
    } finally {
      await ctx.close();
    }
  },
);

it.each([
  ["success", 200, raw, true],
  ["management_credentials_invalid", 401, null, true],
  [
    "management_credentials_invalid",
    401,
    { ResponseMetadata: { Error: { Code: "InvalidAccessKey", Message: canary } } },
    true,
  ],
  ["management_access_denied", 403, null, true],
  ...[
    "InvalidAccessKeyId.NotFound",
    "SignatureDoesNotMatch",
    "InvalidCredential.Token",
    "InvalidAuthorizationHeader",
  ].map(
    (Code) =>
      [
        "management_credentials_invalid",
        200,
        { ResponseMetadata: { Error: { Code, Message: canary } } },
        true,
      ] as const,
  ),
  ["management_vendor_error", 429, null, true],
  [
    "management_access_denied",
    403,
    { ResponseMetadata: { Error: { Code: "AccessDenied", Message: canary } } },
    true,
  ],
  [
    "management_access_denied",
    200,
    { ResponseMetadata: { Error: { Code: "PermissionDenied", Message: canary } } },
    true,
  ],
  [
    "management_vendor_error",
    500,
    { ResponseMetadata: { Error: { Code: "Busy", Message: canary } } },
    true,
  ],
  ["management_invalid_response", 200, { Result: { Items: canary } }, true],
  ["management_transport", 200, raw, true],
  ["management_unavailable", 200, raw, false],
  ["management_refused", 200, raw, false],
] as const)(
  "routes isolated setup through signed discovery for %s (HTTP %i)",
  async (expected, status, body, sent) => {
    const { discovery, send, grant } = fixture(
      body,
      status,
      config.region,
      expected !== "management_unavailable",
    );
    if (expected === "management_transport") send.mockRejectedValueOnce(new Error(canary));
    if (expected === "management_refused") grant.mockResolvedValue(false);
    const signal = new AbortController().signal;
    const frames: unknown[] = [];
    const broker = createIsolatedBroker({
      ctx: {},
      plugin: "ark",
      revision: "test",
      current: () => true,
    } as unknown as Parameters<typeof createIsolatedBroker>[0]);
    const ledger = new ChildRegistrationLedger(
      undefined,
      undefined,
      async <T>(domain: string, method: string, args: unknown[]) => {
        const result = await broker(
          `broker.${domain}.${method}`,
          args,
          { mode: "setupCheck", signal, cleanup: new Set(), arkDiscovery: discovery },
          signal,
        );
        frames.push(args, result);
        return result as T;
      },
    );
    ledger.runners().setup.check("management", {
      place: "extension-deployment",
      run: async (args: SetupCheckArgs) => {
        frames.push(args);
        const reply = await args.arkDiscovery?.listEndpoints(page);
        if (expected !== "success") {
          expect(reply).toStrictEqual({ ok: false, reason: expected });
          if (!reply || reply.ok) throw new Error("Expected a fixed reason");
          return { status: "failing", reason: { en: reply.reason, zh: reply.reason } };
        }
        expect(reply).toEqual({ ok: true, Result: { Items: [item], TotalCount: 1 } });
        return { status: "ok" };
      },
    });
    ledger.seal();
    const result = await ledger.handler("setup.check:management")(
      [{ target: { kind: "extension-deployment" }, arkDiscovery: { present: discovery.present } }],
      signal,
      { region: config.region },
    );
    expect(result).toEqual(
      expected === "success"
        ? { status: "ok" }
        : { status: "failing", reason: { en: expected, zh: expected } },
    );
    expect(send).toHaveBeenCalledTimes(sent ? 1 : 0);
    if (sent) {
      expect(send).toHaveBeenCalledWith(
        "https://ark.cn-beijing.volcengineapi.com/?Action=ListEndpoints&Version=2024-01-01",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            authorization: expect.stringMatching(/^HMAC-SHA256 /),
          }),
        }),
      );
    }
    frames.push(result);
    for (const value of [canary, ...Object.values(management), "Signature="])
      expect(JSON.stringify(frames)).not.toContain(value);
  },
);

it.each(["AccessDenied", "PermissionDenied", "Forbidden.NoPermission", "Access_Denied"])(
  "maps %s from successful HTTP status without forwarding the error",
  async (Code) => {
    const { discovery } = fixture({
      ResponseMetadata: { Error: { Code, Message: canary } },
      Result: raw.Result,
    });
    expect(await discovery.listEndpoints(page)).toEqual({
      ok: false,
      reason: "management_access_denied",
    });
  },
);
it("bounds the vendor body and rejects malformed or reflected discovery data", async () => {
  for (const body of [
    { ...raw, extra: "x".repeat(1024 * 1024) },
    { Result: { Items: [{ Id: management.accessKeyId }] } },
    { Result: { Items: [{ Id: management.secretAccessKey }] } },
    { Result: { Items: [{ Id: 12 }] } },
  ]) {
    expect(await fixture(body).discovery.listEndpoints(page)).toEqual({
      ok: false,
      reason: "management_invalid_response",
    });
  }
});
it("does not echo transport or vendor errors and never retries", async () => {
  const { send, discovery } = fixture(
    { ResponseMetadata: { Error: { Code: "Busy", Message: canary } } },
    500,
  );
  send.mockRejectedValueOnce(new Error(management.secretAccessKey));
  expect(await discovery.listEndpoints(page)).toEqual({
    ok: false,
    reason: "management_transport",
  });
  expect(await discovery.listEndpoints(page)).toEqual({
    ok: false,
    reason: "management_vendor_error",
  });
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([200, 403])(
  "only sends closed ListEndpoints replies over the model callback for HTTP %i",
  async (status) => {
    const { discovery } = fixture(
      status === 200
        ? raw
        : { ResponseMetadata: { Error: { Code: "AccessDenied", Message: canary } } },
      status,
    );
    const signal = new AbortController().signal;
    const frames: unknown[] = [];
    const broker = createIsolatedBroker({
      ctx: {},
      plugin: "ark",
      revision: "test",
      current: () => true,
    } as unknown as Parameters<typeof createIsolatedBroker>[0]);
    const lane = {
      invocation: "list",
      mode: "deployment",
      revision: "test",
      role: "worker",
      lane: "lane",
    } as const;
    const codec = new CodecInvocation(lane, {
      parentDeadline: performance.now() + 60000,
      maxTimeoutMs: 60000,
      maxReferences: 1,
    });
    const scope: Invocation = {
      mode: "deployment",
      codec,
      signal,
      arkDiscovery: discovery,
      credentialConfig: {
        operation: "model-provider.listModels",
        scope: "platform",
        source: "platform",
        config: { region: config.region },
      },
      model: {
        method: "model.listModels",
        sha512: "test",
        confirm: vi.fn(),
        settle: vi.fn(),
        read: vi.fn(),
      },
    };
    const registration = modelProviderRegistration();
    let reply: unknown;
    registration.provide("model-provider@2", {
      stream: vi.fn(),
      listModels: async (opts: ModelCallOptions) => {
        frames.push(opts);
        reply = await opts.arkDiscovery?.listEndpoints(page);
        return [];
      },
    });
    const args = [
      { inline: { method: "listModels" } },
      { config: { region: config.region }, credentialPresent: { "ark-v1:ListEndpoints": true } },
    ];
    frames.push(args);
    try {
      await invokeChildModel(
        registration.finish(),
        "model-provider.listModels",
        args,
        { signal },
        vi.fn(),
        { method: "model.listModels", writer: { append: vi.fn() } as unknown as StreamWriter },
        async (body) => {
          const value = await broker("broker.ark.listEndpoints", [body], scope, signal, lane);
          frames.push(body, value);
          return value as Awaited<ReturnType<ArkDiscovery["listEndpoints"]>>;
        },
      );
      expect(reply).toEqual(
        status === 200
          ? { ok: true, Result: { Items: [item], TotalCount: 1 } }
          : { ok: false, reason: "management_access_denied" },
      );
      for (const value of [canary, ...Object.values(management), "Signature="])
        expect(JSON.stringify(frames)).not.toContain(value);
    } finally {
      codec.close();
    }
  },
);

it.each(["setupCheck", "deployment"] as const)(
  "limits signed %s discovery to one request in flight",
  async (mode) => {
    const { call, send, codec } = discoveryCalls(mode);
    try {
      const first = call();
      await expect(call()).rejects.toThrow("refused");
      await expect(first).resolves.toMatchObject({ ok: true });
      await expect(call()).resolves.toMatchObject({ ok: true });
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      codec.close();
    }
  },
);

it.each(["setupCheck", "deployment"] as const)(
  "caps signed %s discovery at 50 pages per invocation",
  async (mode) => {
    const { call, send, codec } = discoveryCalls(mode);
    try {
      for (let i = 0; i < 50; i++) await expect(call()).resolves.toMatchObject({ ok: true });
      await expect(call()).rejects.toThrow("refused");
      expect(send).toHaveBeenCalledTimes(50);
    } finally {
      codec.close();
    }
  },
);

function discoveryCalls(mode: "setupCheck" | "deployment") {
  const { discovery, send } = fixture();
  const signal = new AbortController().signal;
  const broker = createIsolatedBroker({
    ctx: {},
    plugin: "ark",
    revision: "test",
    current: () => true,
  } as unknown as Parameters<typeof createIsolatedBroker>[0]);
  const codec = new CodecInvocation(
    { invocation: "list", mode: "deployment", revision: "test", role: "worker" },
    { parentDeadline: performance.now() + 60000, maxTimeoutMs: 60000, maxReferences: 1 },
  );
  const scope: Invocation = {
    mode,
    signal,
    arkDiscovery: discovery,
    ...(mode === "deployment" && {
      codec,
      model: {
        method: "model.listModels" as const,
        sha512: "test",
        confirm: vi.fn(),
        settle: vi.fn(),
        read: vi.fn(),
      },
    }),
  };
  return { send, codec, call: () => broker("broker.ark.listEndpoints", [page], scope, signal) };
}
