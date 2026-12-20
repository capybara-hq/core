import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  configJsonSchema,
  type ExtensionContext,
  type ExtensionManifest,
  MODEL_PROVIDER_EXTENSION_POINT_V2 as point,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fake from "../../../../plugins/model-fake/src/index.js";
import { executionDecision } from "../../src/extensions/execution-realm.js";
import { isolatedModelStart, reviewedIsolatedRevisionOf } from "../../src/extensions/host.js";
import {
  assertIsolatedSection,
  isolatedDeploymentSchema,
} from "../../src/extensions/isolated/admission.js";
import { ChildRegistrationLedger } from "../../src/extensions/isolated/child-registration.js";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { ModelInputs } from "../../src/extensions/isolated/codecs/model-input.js";
import {
  bindModelProvider,
  modelProviderRegistration,
} from "../../src/extensions/isolated/codecs/model-provider.js";
import {
  type ConfiguredExtensionPackage,
  readConfiguredExtensionPackage,
  stageConfiguredExtensionPackage,
} from "../../src/extensions/isolated/configured-package.js";
import { IsolatedExtensionQuota, type IsolatedLanes } from "../../src/extensions/isolated/lanes.js";
import {
  bindIsolatedModelProvider,
  IsolatedModelRefusal,
  isolatedModelLanes,
} from "../../src/extensions/isolated/model-lane.js";
import { MODEL_RESOLUTION } from "../../src/extensions/isolated/model-resolution.js";
import { revisionPlacementOf } from "../../src/extensions/isolated/tier.js";
import {
  testAdmissionFor,
  testIsolatedPointsFor,
  testModelLoadMemberFor,
} from "../../src/extensions/isolation-test-seam.js";
import { permissionSetOfPackage } from "../../src/extensions/package.js";
import { permissionKeys } from "../../src/extensions/permission-set.js";
import { ExtensionRevisionApprovals } from "../../src/extensions/revision-approvals.js";
import { missingGrantRealms } from "../../src/extensions/revision-grants.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import {
  KERNEL_ISOLATION_TEST_SEAMS,
  type KernelIsolationTestSeams,
} from "../../src/lifecycle/tokens.js";
import { RunExecution } from "../../src/runtime/run-execution.js";
import { packModelFixture } from "./isolated-model-archive.js";

let manifest: ExtensionManifest;
let dir: string;
let archive: ConfiguredExtensionPackage;
let options: KernelIsolationTestSeams;
const plugin = "model-fake";
const version = fake.version;
// Pack once during collection so a cold pack-plugin process does not consume the setup hook.
const bytes = await packModelFixture();
const revision = () => ({ plugin, version, sha512: archive.sha512 });
// the seam's admission of model-provider@2, as the host merges it into the revision's grant
const grant = () => testAdmissionFor(options, plugin);
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "model-placement-"));
  const file = join(dir, "model.tgz");
  await writeFile(file, bytes);
  archive = await readConfiguredExtensionPackage(file, dir);
  const { entryUrl } = await stageConfiguredExtensionPackage(archive, join(dir, "cache"));
  manifest = (await import(entryUrl)).default as ExtensionManifest;
  expect(archive.sha512).toBe(createHash("sha512").update(bytes).digest("hex"));
  options = {
    [KERNEL_ISOLATION_TEST_SEAMS]: { admission: { [plugin]: { modelProviderFixture: true } } },
  };
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const methods = { listModels: true, stream: true, embed: true, generateImage: true, point };
const mandatory = { listModels: vi.fn(), stream: vi.fn() };
const send = vi.fn();
const signal = new AbortController().signal;
const transport = {
  get sha512() {
    return archive.sha512;
  },
  list: vi.fn(),
  chat: vi.fn(),
  image: vi.fn(),
  embedding: () => ({
    info: { maxInputTokens: 512, maxBatch: 4, dimensions: [8, 16], defaultDimensions: 8 },
    dispatch: {
      signal,
      deadline: performance.now() + 60000,
      inputs: new ModelInputs(new CodecSinkBudget()),
      send,
    },
  }),
};
const reviewed = () => ({ sha512: archive.sha512, review: { section: archive.review.section } });

it("admits model-provider@2 only through the seam's admission flag, never by identity", () => {
  expect(testIsolatedPointsFor(options, plugin)).toEqual([point]);
  expect(testIsolatedPointsFor(options, revision())).toEqual([point]);
  expect(testIsolatedPointsFor(options, "other")).toBeUndefined();
  expect(testIsolatedPointsFor({}, revision())).toBeUndefined();
  // an archive pin in the old shape names nothing any more
  const pinned = {
    [KERNEL_ISOLATION_TEST_SEAMS]: {
      modelProviderFixture: { plugin, version, sha512: archive.sha512, point },
    },
  } as unknown as KernelIsolationTestSeams;
  expect(testIsolatedPointsFor(pinned, revision())).toBeUndefined();
  expect(testAdmissionFor(pinned, plugin)).toBeUndefined();
});

it("reaches the load member reader only through the seam, for a plugin the seam admits", () => {
  const read = () => ({ orgId: "a", accountId: "driver" });
  const seam = (flags: object) =>
    ({
      [KERNEL_ISOLATION_TEST_SEAMS]: { admission: { [plugin]: flags }, readModelLoadMember: read },
    }) as KernelIsolationTestSeams;
  expect(testModelLoadMemberFor(seam({ modelProviderFixture: true }), plugin)).toBe(read);
  expect(testModelLoadMemberFor(seam({ modelProviderFixture: true }), "other")).toBeUndefined();
  expect(testModelLoadMemberFor(seam({ channelFixture: true }), plugin)).toBeUndefined();
  expect(testModelLoadMemberFor(seam({}), plugin)).toBeUndefined();
  expect(testModelLoadMemberFor(Object.create(seam({ modelProviderFixture: true })), plugin)).toBe(
    undefined,
  );
  expect(testModelLoadMemberFor(undefined, plugin)).toBeUndefined();
  expect(testModelLoadMemberFor(options, plugin)).toBeUndefined();
});

it("restricts driver accounts to matching load streams outside real claims", async () => {
  const {
    sha512,
    review: { section },
  } = archive;
  const quota = new IsolatedExtensionQuota();
  const preflight = vi.spyOn(quota, "admitPreflight");
  let orgId = "a";
  const read = vi.fn(() => ({ orgId, accountId: "driver" }));
  const load = "isolation-load-model";
  const bind = (seamed: boolean, digest = sha512) => {
    const seam = {
      [KERNEL_ISOLATION_TEST_SEAMS]: {
        admission: { [load]: { modelProviderFixture: true as const } },
        readModelLoadMember: read,
      },
    };
    const identity = { name: load, version: "0.1.0" };
    return bindIsolatedModelProvider(
      {
        section: { ...section, ...identity, manifest: { ...section.manifest, ...identity } },
        sha512,
        grant: { modelProviderFixture: true },
      },
      [{ ...methods, embed: false, generateImage: false }],
      { modelDigest: digest } as unknown as IsolatedLanes,
      {
        revision: "rev",
        roles: ["worker"],
        quota,
        budget: new CodecSinkBudget(),
        draining: signal,
        authorize: async () => undefined,
        config: async () => ({ ok: true }),
      },
      seamed ? testModelLoadMemberFor(seam, load) : undefined,
    );
  };
  expect(() => bind(true, "0".repeat(128))).toThrow(IsolatedModelRefusal);
  const loaded = bind(true);
  const probe = async (provider: typeof loaded) => {
    const opts = {
      orgId: "a",
      signal,
      [MODEL_RESOLUTION]: {
        scope: "org",
        orgId: "a",
        info: { id: "paced", kind: "chat" },
        mediaBytes: 1024,
        idleMs: 10000,
      },
    };
    const attempt = async () =>
      provider
        .stream(
          {
            model: "paced",
            system: [],
            tools: [],
            messages: [],
            params: { accountId: "forged" },
            maxOutputTokens: 1,
          },
          opts,
        )
        [Symbol.asyncIterator]()
        .next();
    await expect(attempt()).rejects.toThrow();
  };
  await withOrgScope("a", () => probe(bind(false)));
  expect(read).not.toHaveBeenCalled();
  const execution = new RunExecution(undefined as never, undefined as never, undefined as never);
  for (const account of ["owner", undefined]) {
    await execution.withClaim(
      { orgId: "a", rootId: "root", conversationId: "chat", runId: "run", executionId: "active" },
      () => true,
      () => probe(loaded),
      account,
    );
  }
  expect(read).not.toHaveBeenCalled();
  await withOrgScope("a", () => probe(loaded));
  orgId = "b";
  await withOrgScope("a", () => probe(loaded));
  expect(preflight.mock.calls.map((call) => call[3])).toEqual([
    "service",
    "account:owner",
    "service",
    "account:driver",
  ]);
});

it("admits the point only under the seam's flag, without enabling default registration", async () => {
  const { section } = archive.review;
  // not marked (ISOLATED_SINCE): without the seam's flag the section does not fit the tier
  expect(() => assertIsolatedSection(section)).toThrow();
  expect(() => assertIsolatedSection(section, {})).toThrow();
  expect(() => assertIsolatedSection(section, grant())).not.toThrow();
  const points = testIsolatedPointsFor(options, revision());
  expect(points).toEqual([point]);
  const keys = permissionKeys(permissionSetOfPackage(archive.review));
  const decide = (extra: string[] = [], seamed = true) =>
    executionDecision({
      server: true,
      host: "available",
      keys: [...keys, ...extra],
      testIsolatedPoints: seamed ? points : undefined,
    });
  expect(decide([], false).server.mode).toBe("full-access");
  expect(decide().server.mode).toBe("isolated");
  expect(decide(["permissions.fullaccess.rawegress"]).server.mode).toBe("full-access");
  expect(missingGrantRealms(keys, {})).toContain("server");
  expect(missingGrantRealms(keys, {}, points)).toEqual([]);
  expect(() => new ChildRegistrationLedger().runners().provide(point, mandatory)).toThrow();
  expect(staticManifestOf(manifest)).toEqual(section.manifest);
  const registration = modelProviderRegistration();
  await manifest.setup({ provide: registration.provide, kv: {} } as unknown as ExtensionContext);
  const { descriptor } = registration.finish();
  expect(descriptor).toEqual(methods);
  expect(bindModelProvider(reviewed(), grant(), [descriptor], transport).stream).toBe(
    transport.chat,
  );
  // the binding re-checks the admission: no flag, no isolated model provider
  expect(() => bindModelProvider(reviewed(), undefined, [descriptor], transport)).toThrow();
});

it.each([{ sha512: "0".repeat(128) }, { sha512: "bad" }, { sha512: "A".repeat(128) }])(
  "refuses a transport or revision digest the reviewed archive does not have %j",
  (change) => {
    expect(() =>
      bindModelProvider(reviewed(), grant(), [methods], { ...transport, ...change }),
    ).toThrow();
    expect(() =>
      bindModelProvider({ ...reviewed(), ...change }, grant(), [methods], transport),
    ).toThrow();
    // a digest that is no reviewed sha512 is refused even when the lanes report the same one
    if (change.sha512 !== "0".repeat(128))
      expect(() =>
        bindModelProvider({ ...reviewed(), ...change }, grant(), [methods], {
          ...transport,
          ...change,
        }),
      ).toThrow();
  },
);

it("refuses lanes started for another archive than the reviewed revision", () => {
  const host = {
    revision: "rev",
    roles: ["worker"] as const,
    quota: new IsolatedExtensionQuota(),
    budget: new CodecSinkBudget(),
    draining: signal,
    authorize: async () => undefined,
    config: async () => ({ ok: true }),
  };
  const bind = (digest: string | undefined) =>
    bindIsolatedModelProvider(
      { section: archive.review.section, sha512: archive.sha512, grant: grant() },
      [methods],
      { modelDigest: digest } as unknown as IsolatedLanes,
      host,
    );
  for (const digest of ["0".repeat(128), undefined])
    expect(() => bind(digest)).toThrow(
      expect.objectContaining({ reason: "revision_digest", code: "agent.model_unavailable" }),
    );
  expect(() => bind(archive.sha512)).not.toThrow();
});

describe("isolatedModelLanes", () => {
  const roles = ["api", "worker"] as const;
  const section = () => archive.review.section;
  const loaded = () => section().manifest;
  it("keys the lanes by the reviewed revision's archive digest", () => {
    expect(isolatedModelLanes(section(), loaded(), revision(), roles)).toEqual({
      sha512: archive.sha512,
      warmRole: "worker",
    });
    expect(isolatedModelLanes(section(), loaded(), revision(), ["api"])?.warmRole).toBe("api");
  });
  it.each([
    { reviewed: undefined },
    { reviewed: { sha512: "bad" } },
    { reviewed: { sha512: "A".repeat(128) } },
    { reviewed: { plugin: "other" } },
    { reviewed: { version: "0.0.0" } },
    { roles: [] },
  ])("refuses a model provider without its exact reviewed revision %j", (change) => {
    const reviewedRevision =
      "reviewed" in change ? change.reviewed && { ...revision(), ...change.reviewed } : revision();
    const servingRoles = "roles" in change ? change.roles : roles;
    expect(() =>
      isolatedModelLanes(section(), loaded(), reviewedRevision, servingRoles as never),
    ).toThrow();
  });
  it("refuses a module that is not the reviewed one or provides the point undeclared", () => {
    expect(() =>
      isolatedModelLanes(section(), { ...loaded(), version: "9.9.9" }, revision(), roles),
    ).toThrow();
    const plain = { ...section(), manifest: { ...section().manifest, provides: [] } };
    expect(() => isolatedModelLanes(plain, loaded(), revision(), roles)).toThrow();
    expect(isolatedModelLanes(plain, plain.manifest, undefined, roles)).toBeUndefined();
  });
});

it("admits the stock model-fake deployment schema and preserves its cache settings", () => {
  const deployment = fake.config?.deployment;
  if (!deployment) throw new Error("Missing deployment schema");
  const original = {
    entry: "./dist/index.mjs",
    manifest: staticManifestOf(fake),
    configSchemas: { deployment: configJsonSchema(deployment) },
  };
  const schema = isolatedDeploymentSchema(original.configSchemas.deployment);
  const config = {
    models: [
      { id: "default" },
      { id: "disabled", noCache: true },
      {
        id: "custom",
        cache: {
          mechanism: "explicit",
          ttlOptions: [300],
          defaultTtl: 300,
          ttlIsMinimum: false,
          refreshOnHit: true,
          ttlClock: "request_start",
          guaranteed: true,
        },
      },
    ],
  };
  expect(schema.parse(config)).toEqual(config);
  expect(deployment.parse(config)).toEqual(config);
  assertIsolatedSection(original, grant());
});
it.each([
  ["provides", "conversation-target@1"],
  ["provides", "context@1"],
  ["optional", "context@1"],
  ["requires", "context@1"],
  ["optional", "conversation-target@1"],
  ["requires", "conversation-target@1"],
] as const)("refuses extra %s %s, even a marked point, beside the model point", (field, value) => {
  const section = structuredClone(archive.review.section);
  section.manifest[field].push({ value, purpose: { en: "test", zh: "测试" } });
  expect(() => assertIsolatedSection(section, grant())).toThrow();
  expect(() =>
    bindModelProvider(
      { sha512: archive.sha512, review: { section } },
      grant(),
      [methods],
      transport,
    ),
  ).toThrow();
});
it("does not drop any other forcing key or waive supervisor availability", () => {
  const keys = permissionKeys(permissionSetOfPackage(archive.review));
  const points = testIsolatedPointsFor(options, revision());
  const decision = executionDecision({
    keys,
    server: true,
    testIsolatedPoints: points,
    host: "not_configured",
  });
  expect(decision.server.mode).toBe("full-access");
});

it.each([
  { stream: vi.fn() },
  { listModels: vi.fn() },
  { ...mandatory, stream: 0 },
  { ...mandatory, embed: "yes" },
  { ...mandatory, generateImage: null },
  { ...mandatory, other: vi.fn() },
  Object.create(mandatory),
])("rejects an invalid child implementation %#", (value) => {
  expect(() => modelProviderRegistration().provide(point, value)).toThrow();
});
it("requires one setup registration and seals it", () => {
  const child = modelProviderRegistration();
  expect(() => child.provide("model-provider@1", mandatory)).toThrow();
  expect(() => modelProviderRegistration().finish()).toThrow();
  const duplicate = modelProviderRegistration();
  duplicate.provide(point, mandatory);
  expect(() => duplicate.provide(point, mandatory)).toThrow();
  expect(() => duplicate.finish()).toThrow();
  const valid = modelProviderRegistration();
  valid.provide(point, mandatory);
  valid.finish();
  expect(() => valid.finish()).toThrow();
  expect(() => valid.provide(point, mandatory)).toThrow();
});
it.each([
  { callbacks: [] },
  { callbacks: [methods, methods] },
  { callbacks: [{ ...methods, point: "model-provider@1" }] },
  { callbacks: [{ ...methods, listModels: false }] },
  { callbacks: [{ ...methods, stream: false }] },
  { callbacks: [{ ...methods, embed: 1 }] },
  { callbacks: [{ ...methods, generateImage: "true" }] },
  { callbacks: [{ ...methods, method: "model.stream" }] },
])("rejects a forged or incomplete descriptor %#", ({ callbacks }) => {
  expect(() => bindModelProvider(reviewed(), grant(), callbacks, transport)).toThrow();
});
it.each([
  [true, true],
  [true, false],
  [false, true],
  [false, false],
])("projects only the declared methods (embed %s, image %s)", (embed, image) => {
  const child = modelProviderRegistration();
  child.provide(point, {
    ...mandatory,
    ...(embed && { embed: vi.fn() }),
    ...(image && { generateImage: vi.fn() }),
  });
  const { descriptor } = child.finish();
  const bound = bindModelProvider(reviewed(), grant(), [descriptor], transport);
  expect(bound.listModels).toBe(transport.list);
  expect(bound.stream).toBe(transport.chat);
  expect("embed" in bound).toBe(embed);
  expect("generateImage" in bound).toBe(image);
  if (image) expect(bound.generateImage).toBe(transport.image);
});
it("counts each input with the kernel estimator and refuses the whole batch before RPC", async () => {
  const bound = bindModelProvider(reviewed(), grant(), [methods], transport);
  const embed = bound.embed;
  if (!embed) throw new Error("Missing embed");
  // ASCII ÷ 4 plus one per other UTF-16 code unit (runtime/context/tokens.ts): limit 512
  for (const request of [
    { model: "emb-1", input: ["a", "x".repeat(2049)] },
    { model: "emb-1", input: ["🌐".repeat(257), ""] },
    { model: "emb-1", input: ["中".repeat(513)] },
    { model: "emb-1", input: ["1", "2", "3", "4", "5"] },
    { model: "emb-1", input: [] },
    { model: "emb-1", input: ["a"], dimensions: 12 },
  ])
    await expect(embed(request, { signal })).rejects.toMatchObject({ kind: "invalid_request" });
  expect(send).not.toHaveBeenCalled();
  const input = ["x".repeat(2048), "🌐".repeat(256)];
  send.mockResolvedValueOnce({
    type: "embedding",
    vectors: input.map(() => Array(8).fill(0)),
    usage: { inputTokens: 1024 },
  });
  await expect(embed({ model: "emb-1", input }, { signal })).resolves.toMatchObject({
    usage: { inputTokens: 1024 },
  });
  expect(send).toHaveBeenCalledOnce();
});

describe("embedding facts from the host-resolved listing", () => {
  const emb = { maxInputTokens: 8, maxBatch: 2, dimensions: [4], defaultDimensions: 4 };
  const invoke = vi.fn();
  const authorize = vi.fn(async () => undefined);
  const bound = () =>
    bindIsolatedModelProvider(
      { section: archive.review.section, sha512: archive.sha512, grant: grant() },
      [methods],
      { modelDigest: archive.sha512, invoke } as unknown as IsolatedLanes,
      {
        revision: "rev",
        roles: ["worker"],
        quota: new IsolatedExtensionQuota(),
        budget: new CodecSinkBudget(),
        draining: signal,
        authorize,
        config: async () => ({ ok: true }),
      },
    );
  const call = (embedding: unknown, input: string[], model = "emb-x") =>
    withOrgScope("a", async () =>
      bound().embed?.({ model, input }, {
        orgId: "a",
        signal,
        [MODEL_RESOLUTION]: {
          scope: "org",
          orgId: "a",
          info: { id: "emb-x", kind: "embedding", embedding },
          mediaBytes: 0,
          idleMs: 1000,
        },
      } as never),
    );
  it("refuses an input over the listing's maxInputTokens before any call reaches the child", async () => {
    await expect(call(emb, ["x".repeat(33)])).rejects.toMatchObject({ kind: "invalid_request" });
    await expect(call(emb, ["中".repeat(9)])).rejects.toMatchObject({ kind: "invalid_request" });
    expect(authorize).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });
  it("refuses a resolution for another model as a wiring fault, not caller input", async () => {
    await expect(call(emb, ["a"], "emb-y")).rejects.toMatchObject({
      reason: "resolution",
      code: "agent.model_unavailable",
    });
    await expect(
      withOrgScope("a", async () =>
        bound().embed?.({ model: "emb-x", input: ["a"] }, { orgId: "a", signal } as never),
      ),
    ).rejects.toMatchObject({ reason: "resolution", code: "agent.model_unavailable" });
    expect(invoke).not.toHaveBeenCalled();
  });
  it.each([
    undefined,
    {},
    { ...emb, maxInputTokens: undefined },
    { ...emb, maxInputTokens: 0 },
    { ...emb, maxInputTokens: -1 },
    { ...emb, maxInputTokens: 1.5 },
    { ...emb, maxInputTokens: Number.POSITIVE_INFINITY },
    { ...emb, maxInputTokens: "8" },
    { ...emb, maxBatch: 0 },
    { ...emb, dimensions: [] },
    { ...emb, dimensions: [0] },
    { ...emb, defaultDimensions: 8 },
  ])("refuses a listing whose embedding facts are missing or invalid %j", async (embedding) => {
    await expect(call(embedding, ["a"])).rejects.toMatchObject({
      reason: "embedding_info",
      code: "agent.model_unavailable",
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });
});

it("still requires server full access for a consumer of the pinned model point", () => {
  const decision = executionDecision({
    keys: [`provides:${point}`, `requires:${point}`],
    server: true,
    host: "available",
    testIsolatedPoints: testIsolatedPointsFor(options, revision()),
  });
  expect(decision.server.mode).toBe("full-access");
  expect(decision.server).toMatchObject({ forcingKeys: [`requires:${point}`] });
});

it("plans installed revision promotion as without the seam when it does not name the plugin", async () => {
  const query = {
    selectFrom: () => query,
    select: () => query,
    where: () => query,
    forNoKeyUpdate: () => query,
    execute: async () => [],
  };
  const approvals = new ExtensionRevisionApprovals(
    { db: query } as never,
    {} as never,
    { live: async () => ({ keys: [`provides:${point}`], realms: {} }) } as never,
    {} as never,
    {} as never,
    undefined,
    { [KERNEL_ISOLATION_TEST_SEAMS]: { admission: { other: { modelProviderFixture: true } } } },
  );
  await expect(
    // biome-ignore lint/complexity/useLiteralKeys: exercise the promotion plan without a database transaction
    approvals["planPromotion"](
      revision(),
      { publisher: { evidence: "none" } },
      "upgrade",
      "unknown_digest",
    ),
  ).resolves.toEqual({
    status: "pending",
    reason: "review missing full access for server",
  });
});

it("refuses an unreviewed vendor path at admission", () => {
  const section = structuredClone(archive.review.section);
  section.configSchemas = {
    deployment: { type: "object", properties: { apiKey: { type: "string", "x-secret": true } } },
  };
  section.manifest.config.deployment = [{ path: "apiKey", secret: true, hot: false }];
  const placement = {
    id: "chat",
    operation: "model-provider.stream",
    method: "POST",
    scheme: "bearer",
    destination: { kind: "vendor-region", profile: "ark-v1" },
    field: "apiKey",
    pathPrefix: "/chat/completions",
    placement: { kind: "bearer" },
    purpose: { en: "Chat", zh: "对话" },
  } as const;
  section.manifest.permissions.credentialPlacements = [placement];
  expect(() => assertIsolatedSection(section, grant())).not.toThrow();
  section.manifest.permissions.credentialPlacements = [{ ...placement, pathPrefix: "/chat" }];
  expect(() => assertIsolatedSection(section, grant())).toThrow("reviewed vendor request");
});

describe("the reviewed identity of an isolated start (host wiring)", () => {
  const sha512 = "d".repeat(128);
  const row = { plugin: "p", version: "1.2.3", sha512 };
  const install = (over: object = {}) => ({
    source: "install" as const,
    sha256: "pkg-sha256",
    manifest: { name: "p", version: "1.2.3" },
    isolated: {
      root: "/r",
      section: archive.review.section,
      // never what an install's identity is taken from
      sha512: "f".repeat(128),
    },
    ...over,
  });
  it("takes an install's identity from its package row, never from the activation", async () => {
    const read = vi.fn(async () => row);
    expect(await reviewedIsolatedRevisionOf(install(), "pkg-sha256", read)).toEqual(row);
    expect(read).toHaveBeenCalledWith("p", "pkg-sha256");
    const started = await isolatedModelStart(install(), "pkg-sha256", read, options);
    expect(started.reviewed?.sha512).toBe(sha512);
  });
  it.each([
    ["a missing package row", async () => undefined, "pkg-sha256"],
    ["a row whose sha512 is not recorded", async () => null, "pkg-sha256"],
    ["another plugin's row", async () => ({ ...row, plugin: "q" }), "pkg-sha256"],
    ["a start of another package", async () => row, "other-sha256"],
  ])("refuses an install start with %s", async (_case, read, revision) => {
    const started = await isolatedModelStart(install(), revision, read, options);
    expect(started.reviewed).toBeUndefined();
    expect(() =>
      isolatedModelLanes(
        archive.review.section,
        archive.review.section.manifest,
        started.reviewed,
        ["worker"],
      ),
    ).toThrow();
  });
  it("refuses an install start whose package row is another version", async () => {
    const started = await isolatedModelStart(
      install(),
      "pkg-sha256",
      async () => ({ ...row, plugin: plugin, version: "0.0.0" }),
      options,
    );
    expect(() =>
      isolatedModelLanes(
        archive.review.section,
        archive.review.section.manifest,
        started.reviewed,
        ["worker"],
      ),
    ).toThrow();
  });
  it("takes a configured archive's identity only from the archive being started", async () => {
    const config = (isolated: object | undefined) => ({
      source: "config" as const,
      sha256: null,
      manifest: { name: "p", version: "1.2.3" },
      isolated: isolated as never,
    });
    const read = vi.fn(async () => row);
    const isolated = { sha512, digest: "archive-sha256" };
    expect(await reviewedIsolatedRevisionOf(config(isolated), "archive-sha256", read)).toEqual(row);
    expect(await reviewedIsolatedRevisionOf(config(isolated), "other", read)).toBeUndefined();
    expect(
      await reviewedIsolatedRevisionOf(
        config({ digest: "archive-sha256" }),
        "archive-sha256",
        read,
      ),
    ).toBeUndefined();
    expect(await reviewedIsolatedRevisionOf(config(undefined), "archive-sha256", read)).toBe(
      undefined,
    );
    expect(read).not.toHaveBeenCalled();
  });
  it("passes nothing model-specific for a section that provides no model", async () => {
    const plain = structuredClone(archive.review.section);
    plain.manifest.provides = [];
    const read = vi.fn(async () => row);
    expect(
      await isolatedModelStart(
        install({ isolated: { root: "/r", section: plain } }),
        "pkg-sha256",
        read,
        options,
      ),
    ).toEqual({});
    expect(read).not.toHaveBeenCalled();
  });
  it("hands the load member reader only from the seam that admits the plugin", async () => {
    const readMember = () => ({ orgId: "a", accountId: "x" });
    const seam = (flags: object) =>
      ({
        [KERNEL_ISOLATION_TEST_SEAMS]: {
          admission: { p: flags },
          readModelLoadMember: readMember,
        },
      }) as KernelIsolationTestSeams;
    const read = async () => row;
    expect(
      (
        await isolatedModelStart(
          install(),
          "pkg-sha256",
          read,
          seam({ modelProviderFixture: true }),
        )
      ).testModelLoadMember,
    ).toBe(readMember);
    expect(
      (await isolatedModelStart(install(), "pkg-sha256", read, seam({}))).testModelLoadMember,
    ).toBeUndefined();
  });
});

it("does not place a model archive isolated without the seam's flag", () => {
  const desired = {
    name: plugin,
    version,
    section: archive.review.section,
  };
  const grant = {
    keys: permissionKeys(permissionSetOfPackage(archive.review)),
    realms: {},
    disabledKeys: [],
    retiredKeys: [],
    retiredForcing: {},
    state: "approved" as const,
    generation: 1,
  };
  expect(revisionPlacementOf(desired, "available", grant).placement).not.toBe("isolated");
  expect(revisionPlacementOf(desired, "available", grant, [point]).placement).toBe("isolated");
  expect(
    revisionPlacementOf(desired, "available", grant, testIsolatedPointsFor({}, plugin)).placement,
  ).not.toBe("isolated");
});
