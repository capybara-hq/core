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
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import fake from "../../../../plugins/model-fake/src/index.js";
import { executionDecision } from "../../src/extensions/execution-realm.js";
import {
  assertIsolatedSection,
  deploymentConfigIsolatable,
} from "../../src/extensions/isolated/admission.js";
import { ChildRegistrationLedger } from "../../src/extensions/isolated/child-registration.js";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { ModelInputs } from "../../src/extensions/isolated/codecs/model-input.js";
import {
  bindModelFixture,
  modelFixtureRegistration,
} from "../../src/extensions/isolated/codecs/model-provider.js";
import {
  type ConfiguredExtensionPackage,
  readConfiguredExtensionPackage,
  stageConfiguredExtensionPackage,
} from "../../src/extensions/isolated/configured-package.js";
import { IsolatedExtensionQuota, type IsolatedLanes } from "../../src/extensions/isolated/lanes.js";
import { registryFixture } from "../../src/extensions/isolated/model-lane.js";
import { MODEL_RESOLUTION } from "../../src/extensions/isolated/model-resolution.js";
import {
  testIsolatedPointsFor,
  testSectionGrantFor,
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
const grant = (source = archive.review.section) =>
  testSectionGrantFor(options, plugin, { section: source, sha512: archive.sha512 });
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "model-placement-"));
  const file = join(dir, "model.tgz");
  await writeFile(file, bytes);
  archive = await readConfiguredExtensionPackage(file, dir);
  const { entryUrl } = await stageConfiguredExtensionPackage(archive, join(dir, "cache"));
  manifest = (await import(entryUrl)).default as ExtensionManifest;
  options = {
    [KERNEL_ISOLATION_TEST_SEAMS]: {
      modelProviderFixture: {
        plugin,
        version,
        point,
        sha512: createHash("sha512").update(bytes).digest("hex"),
        embeddingModel: "emb-1",
      },
    },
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
    signal,
    deadline: performance.now() + 60000,
    inputs: new ModelInputs(new CodecSinkBudget()),
    send,
  }),
};

it("admits the chat load archive only by exact identity and without embedding privileges", () => {
  const identity = {
    plugin: "isolation-load-model",
    version: "0.1.0",
    sha512: archive.sha512,
  } as const;
  const pin = { ...identity, point } as const;
  const seam = { [KERNEL_ISOLATION_TEST_SEAMS]: { modelProviderFixture: pin } };
  expect(testIsolatedPointsFor(seam, identity)).toEqual([point]);
  expect(testIsolatedPointsFor(seam, identity.plugin)).toBeUndefined();
  expect(testIsolatedPointsFor({}, identity)).toBeUndefined();
  expect(testIsolatedPointsFor(seam, { ...identity, sha512: "0".repeat(128) })).toBeUndefined();
  for (const change of [{ version: "0.1.1" }, { embeddingModel: "emb-1" }]) {
    const altered = {
      [KERNEL_ISOLATION_TEST_SEAMS]: { modelProviderFixture: { ...pin, ...change } },
    } as KernelIsolationTestSeams;
    expect(testIsolatedPointsFor(altered, { ...identity, ...change })).toBeUndefined();
  }
});

it("restricts driver accounts to matching pinned load streams outside real claims", async () => {
  const {
    sha512,
    review: { section },
  } = archive;
  const quota = new IsolatedExtensionQuota();
  const preflight = vi.spyOn(quota, "admitPreflight");
  let orgId = "a";
  const read = vi.fn(() => ({ orgId, accountId: "driver" }));
  const bind = (load: boolean, digest = sha512) => {
    const identity = load
      ? { name: "isolation-load-model" as const, version: "0.1.0" as const }
      : { name: plugin, version };
    const pin = load
      ? ({ plugin: "isolation-load-model", version: "0.1.0", point, sha512: digest } as const)
      : ({ plugin, version, point, sha512: digest, embeddingModel: "emb-1" } as const);
    const seam = {
      [KERNEL_ISOLATION_TEST_SEAMS]: { modelProviderFixture: pin, readModelLoadMember: read },
    };
    return registryFixture(
      seam,
      { ...section, ...identity, manifest: { ...section.manifest, ...identity } },
      sha512,
      [{ ...methods, embed: !load, generateImage: !load }],
      { modelFixtureDigest: sha512 } as IsolatedLanes,
      {
        revision: "rev",
        roles: ["worker"],
        quota,
        budget: new CodecSinkBudget(),
        draining: signal,
        authorize: async () => undefined,
        config: async () => ({ ok: true }),
      },
    );
  };
  expect(() => bind(true, "0".repeat(128))).toThrow();
  const load = bind(true);
  const probe = async (provider: typeof load) => {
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
      () => probe(load),
      account,
    );
  }
  expect(read).not.toHaveBeenCalled();
  await withOrgScope("a", () => probe(load));
  orgId = "b";
  await withOrgScope("a", () => probe(load));
  expect(preflight.mock.calls.map((call) => call[3])).toEqual([
    "service",
    "account:owner",
    "service",
    "account:driver",
  ]);
});

it.each(["embed", "generateImage"] as const)("rejects %s on the chat-only load pin", (method) => {
  const plugin = "isolation-load-model";
  const version = "0.1.0";
  const { sha512 } = archive;
  const pin = { plugin, version, sha512, point } as const;
  const seam = { [KERNEL_ISOLATION_TEST_SEAMS]: { modelProviderFixture: pin } };
  const { section } = archive.review;
  const identity = { name: plugin, version };
  const loadArchive = {
    sha512,
    review: {
      section: { ...section, ...identity, manifest: { ...section.manifest, ...identity } },
    },
  };
  const chat = { ...methods, embed: false, generateImage: false };
  expect(() => bindModelFixture(seam, loadArchive, [chat], transport)).not.toThrow();
  expect(() =>
    bindModelFixture(seam, loadArchive, [{ ...chat, [method]: true }], transport),
  ).toThrow();
});

it("admits only the pinned archive, without enabling default registration", async () => {
  const { section } = archive.review;
  expect(testIsolatedPointsFor(options, plugin)).toBeUndefined();
  expect(testIsolatedPointsFor({}, revision())).toBeUndefined();
  expect(() => assertIsolatedSection(section)).toThrow();
  expect(() => assertIsolatedSection(section, grant())).not.toThrow();
  expect(() => assertIsolatedSection(structuredClone(section), grant())).toThrow();
  expect(() => bindModelFixture({}, archive, [methods], transport)).toThrow();
  const points = testIsolatedPointsFor(options, revision());
  expect(points).toEqual([point]);
  const keys = permissionKeys(permissionSetOfPackage(archive.review));
  const decide = (extra: string[] = []) =>
    executionDecision({
      server: true,
      host: "available",
      keys: [...keys, ...extra],
      testIsolatedPoints: points,
    });
  expect(decide().server.mode).toBe("isolated");
  expect(decide(["permissions.fullaccess.rawegress"]).server.mode).toBe("full-access");
  expect(missingGrantRealms(keys, {})).toContain("server");
  expect(missingGrantRealms(keys, {}, points)).toEqual([]);
  expect(() => new ChildRegistrationLedger().runners().provide(point, mandatory)).toThrow();
  expect(staticManifestOf(manifest)).toEqual(section.manifest);
  const registration = modelFixtureRegistration();
  await manifest.setup({ provide: registration.provide, kv: {} } as unknown as ExtensionContext);
  const { descriptor, provider } = registration.finish();
  expect(descriptor).toEqual(methods);
  expect((await provider.listModels()).find((m) => m.id === "emb-1")?.embedding).toEqual({
    maxBatch: 4,
    maxInputTokens: 512,
    dimensions: [8, 16],
    defaultDimensions: 8,
  });
  if (!provider.embed) throw new Error("Missing fixture embedding");
  for (const text of ["x".repeat(2044), "🌐".repeat(1024)]) {
    const reply = await provider.embed({ model: "emb-1", input: [text] }, { signal });
    expect(reply.usage.inputTokens).toBe(Math.ceil(text.length / 4));
  }
  expect(bindModelFixture(options, archive, [descriptor], transport).stream).toBe(transport.chat);
});

it.each([
  { sha512: "0".repeat(128) },
  { sha512: "bad" },
  { sha512: null },
  { version: "0.0.0" },
  { plugin: "ark" },
  { plugin: "bailian" },
])("does not apply the fixture exception to a different revision %j", (change) => {
  expect(testIsolatedPointsFor(options, { ...revision(), ...change })).toBeUndefined();
});

it.each([
  { point: "model-provider@1" },
  { plugin: "ark" },
  { embeddingModel: "other" },
  { version: "0.0.0" },
  { sha512: "bad" },
  { sha512: "1".repeat(128) },
])("refuses mismatched test admission %j", (change) => {
  const altered = {
    [KERNEL_ISOLATION_TEST_SEAMS]: {
      modelProviderFixture: {
        ...options[KERNEL_ISOLATION_TEST_SEAMS]?.modelProviderFixture,
        ...change,
      },
    },
  } as KernelIsolationTestSeams;
  expect(testIsolatedPointsFor(altered, revision())).toBeUndefined();
  const { section } = archive.review;
  expect(() =>
    assertIsolatedSection(
      section,
      testSectionGrantFor(altered, plugin, { section, sha512: archive.sha512 }),
    ),
  ).toThrow();
  expect(() => bindModelFixture(altered, archive, [methods], transport)).toThrow();
});

it("does not relax the original fake's unsupported deployment schema", () => {
  const deployment = fake.config?.deployment;
  if (!deployment) throw new Error("Missing deployment schema");
  const original = {
    ...archive.review.section,
    manifest: staticManifestOf(fake),
    configSchemas: { deployment: configJsonSchema(deployment) },
  };
  expect(deploymentConfigIsolatable(original)).toBe(false);
  expect(() => assertIsolatedSection(original, grant(original))).toThrow();
});
it.each(["provides", "optional", "requires"] as const)(
  "refuses extra %s even for an otherwise isolated point",
  (field) => {
    const section = structuredClone(archive.review.section);
    section.manifest[field].push({
      value: "conversation-target@1",
      purpose: { en: "test", zh: "测试" },
    });
    expect(() => assertIsolatedSection(section, grant(section))).toThrow();
  },
);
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
  const section = structuredClone(archive.review.section);
  section.manifest.provides = [];
  expect(() => assertIsolatedSection(section, grant(section))).toThrow();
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
  expect(() => modelFixtureRegistration().provide(point, value)).toThrow();
});
it("requires one setup registration and seals it", () => {
  const child = modelFixtureRegistration();
  expect(() => child.provide("model-provider@1", mandatory)).toThrow();
  expect(() => modelFixtureRegistration().finish()).toThrow();
  const duplicate = modelFixtureRegistration();
  duplicate.provide(point, mandatory);
  expect(() => duplicate.provide(point, mandatory)).toThrow();
  expect(() => duplicate.finish()).toThrow();
  const valid = modelFixtureRegistration();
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
  expect(() => bindModelFixture(options, archive, callbacks, transport)).toThrow();
});
it.each([
  [true, true],
  [true, false],
  [false, true],
  [false, false],
])("projects only the declared methods (embed %s, image %s)", (embed, image) => {
  const child = modelFixtureRegistration();
  child.provide(point, {
    ...mandatory,
    ...(embed && { embed: vi.fn() }),
    ...(image && { generateImage: vi.fn() }),
  });
  const { descriptor } = child.finish();
  const bound = bindModelFixture(options, archive, [descriptor], transport);
  expect(bound.listModels).toBe(transport.list);
  expect(bound.stream).toBe(transport.chat);
  expect("embed" in bound).toBe(embed);
  expect("generateImage" in bound).toBe(image);
  if (image) expect(bound.generateImage).toBe(transport.image);
});
it("uses the exact fixture token rule per input and refuses the whole batch before RPC", async () => {
  const bound = bindModelFixture(options, archive, [methods], transport);
  const embed = bound.embed;
  if (!embed) throw new Error("Missing fixture embed");
  for (const request of [
    { model: "emb-1", input: ["a", "x".repeat(2049)] },
    { model: "emb-1", input: ["🌐".repeat(1025), ""] },
    { model: "other", input: ["a"] },
    { model: "emb-1", input: ["1", "2", "3", "4", "5"] },
  ])
    await expect(embed(request, { signal })).rejects.toMatchObject({ kind: "invalid_request" });
  expect(send).not.toHaveBeenCalled();
  const input = ["x".repeat(2044), "🌐".repeat(1024)];
  send.mockResolvedValueOnce({
    type: "embedding",
    vectors: input.map(() => Array(8).fill(0)),
    usage: { inputTokens: 1023 },
  });
  await expect(embed({ model: "emb-1", input }, { signal })).resolves.toMatchObject({
    usage: { inputTokens: 1023 },
  });
  expect(send).toHaveBeenCalledOnce();
});

it("rejects a different transport revision and an inherited test seam", () => {
  expect(() =>
    bindModelFixture(options, archive, [methods], { ...transport, sha512: "0".repeat(128) }),
  ).toThrow();
  expect(() => bindModelFixture(Object.create(options), archive, [methods], transport)).toThrow();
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

it("does not extend configured fixture placement to installed revision promotion", async () => {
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
    options,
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
  expect(() => assertIsolatedSection(section, grant(section))).not.toThrow();
  section.manifest.permissions.credentialPlacements = [{ ...placement, pathPrefix: "/chat" }];
  expect(() => assertIsolatedSection(section, grant(section))).toThrow("reviewed vendor request");
});
