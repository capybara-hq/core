import { createHash } from "node:crypto";
import { type IdentityPolicy, identityPolicySchema, SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import type { MergedBootstrapManifest } from "../../src/extensions/bootstrap-extra.js";
import {
  type BootstrapReview,
  type BootstrapReviewEntry,
  BootstrapReviewService,
  type BootstrapRevisionInput,
  BootstrapStartGateError,
  bootstrapBatchHash,
  bootstrapRevisionDisplay,
  classifyBootstrapArchive,
  integrityHex,
  preseedReviewReport,
} from "../../src/extensions/bootstrap-review.js";
import type { DesiredExtension } from "../../src/extensions/installs.js";
import {
  GrantReadError,
  installedExtensionTier,
  keepsServingAdmission,
} from "../../src/extensions/isolated/tier.js";
import { readExtensionPackage } from "../../src/extensions/package.js";
import type { RevisionGrant } from "../../src/extensions/revision-grants.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz, tgz } from "../helpers/plugin-packages.js";

/**
 * The bootstrap batch review (plan task 1.3c), pure parts: the batch hash binds the ordered batch,
 * each revision's display and the host profile but not the grant state; the display of an
 * extra-manifest sign-in provider follows the common contract (#1371); and the tier admits that pin
 * in process only under a live server full-access grant of its exact revision.
 */

const entry = (over: Partial<BootstrapReviewEntry> = {}): BootstrapReviewEntry => ({
  name: "alpha",
  version: "1.0.0",
  sha512: "a".repeat(128),
  origin: "manifest",
  required: true,
  builtin: true,
  scope: "all",
  status: "approvable",
  reviewHash: `review:v1:${"1".repeat(64)}`,
  ...over,
});

describe("bootstrap batch hash", () => {
  const batch = [entry(), entry({ name: "beta", required: false, builtin: false })];
  const hash = bootstrapBatchHash("available", batch);

  it("is stable and shaped bootstrap:v1:<sha256>", () => {
    expect(hash).toMatch(/^bootstrap:v1:[0-9a-f]{64}$/);
    expect(
      bootstrapBatchHash(
        "available",
        batch.map((e) => ({ ...e })),
      ),
    ).toBe(hash);
  });

  it("does not change when a revision is granted", () => {
    const granted = batch.map((e) => ({ ...e, status: "granted" as const, generation: 1 }));
    expect(bootstrapBatchHash("available", granted)).toBe(hash);
  });

  it("changes when a revision's grant is revoked or retired", () => {
    const revoked = [
      { ...entry(), status: "revoked" as const, terminal: { generation: 1, state: "revoked" } },
      batch[1] as BootstrapReviewEntry,
    ];
    expect(bootstrapBatchHash("available", revoked)).not.toBe(hash);
  });

  it.each([
    ["the host profile", () => bootstrapBatchHash("not_configured", batch)],
    ["the order", () => bootstrapBatchHash("available", [...batch].reverse())],
    [
      "a revision's display",
      () =>
        bootstrapBatchHash("available", [
          entry({ reviewHash: `review:v1:${"2".repeat(64)}` }),
          batch[1] as BootstrapReviewEntry,
        ]),
    ],
    [
      "a revision's digest",
      () =>
        bootstrapBatchHash("available", [
          entry({ sha512: "b".repeat(128) }),
          batch[1] as BootstrapReviewEntry,
        ]),
    ],
    [
      "whether it is required",
      () =>
        bootstrapBatchHash("available", [
          entry({ required: false }),
          batch[1] as BootstrapReviewEntry,
        ]),
    ],
    [
      "an extra entry",
      () => bootstrapBatchHash("available", [...batch, entry({ name: "gamma", origin: "extra" })]),
    ],
    [
      "an archive that could not be read",
      () =>
        bootstrapBatchHash("available", [
          (({ reviewHash: _, ...rest }) => rest)(entry({ status: "unavailable" })),
          batch[1] as BootstrapReviewEntry,
        ]),
    ],
  ])("changes with %s", (_label, other) => {
    expect(other()).not.toBe(hash);
  });

  it("reads a pin's integrity as hex", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    expect(integrityHex(integrity)).toBe(createHash("sha512").update(bytes).digest("hex"));
  });
});

/** A sign-in provider like Google: identity-source@1, which the isolated tier cannot serve. */
async function signInTgz(identityPolicy?: IdentityPolicy): Promise<Uint8Array> {
  return pluginTgz({
    manifest: { name: "fake-signin", version: "1.0.0" },
    extension: {
      manifest: {
        provides: [
          { value: "identity-source@1", purpose: { zh: "提供登录", en: "Provides sign-in" } },
        ],
        ...(identityPolicy && { permissions: { identityPolicy } }),
      } as never,
    },
  });
}

const SIGN_IN_POLICY = identityPolicySchema.parse({
  label: { en: "Example", zh: "示例" },
  authorizeUrl: "https://identity.example/authorize",
  tokenUrl: "https://identity.example/token",
  body: "form",
  clientIdField: "clientId",
  clientSecretField: "clientSecret",
  publicFields: [],
  pkce: true,
  purpose: { en: "Sign in with Example.", zh: "使用示例登录。" },
  verification: {
    kind: "oidc",
    issuers: ["https://identity.example"],
    jwksUrl: "https://identity.example/jwks",
    algorithms: ["RS256"],
    requiredClaims: [],
  },
  mapping: { subject: "sub", tenant: { kind: "claim", field: "hd" } },
});

async function inputOf(
  tgz: Uint8Array,
  origin: BootstrapRevisionInput["origin"],
): Promise<BootstrapRevisionInput & { artifact: { kind: "extension" } }> {
  const pkg = await readExtensionPackage(tgz, {
    maxBytes: 64 * 1024 * 1024,
    hostSdkVersion: SDK_VERSION,
  });
  return {
    name: "fake-signin",
    version: "1.0.0",
    origin,
    required: false,
    builtin: false,
    scope: "optional",
    sha512: createHash("sha512").update(tgz).digest("hex"),
    artifact: { kind: "extension", pkg },
  };
}

describe("#1371: an extra-manifest sign-in pin under the common review", () => {
  it("is reviewed for the isolated tier from either manifest (catalog 11 marks identity-source@1)", async () => {
    const tgz = await signInTgz(SIGN_IN_POLICY);
    for (const origin of ["extra", "manifest"] as const) {
      const display = bootstrapRevisionDisplay(await inputOf(tgz, origin), {
        host: "available",
        authority: "operator",
        previous: undefined,
      });
      expect(display.execution.server).toBe("isolated");
      expect(display.execution.realms).toEqual({});
      const keys = display.rows.map((r) => r.key);
      expect(keys).toContain("provides:identity-source@1");
      expect(keys).not.toContain("execution.full-access:server");
      expect(display.missingPurposes).toEqual([]);
      expect(display.publisher).toEqual({ evidence: "pin_only" });
    }
  });

  it("without an identity policy, stays in process under the kernel's shape key", async () => {
    const display = bootstrapRevisionDisplay(await inputOf(await signInTgz(), "extra"), {
      host: "available",
      authority: "operator",
      previous: undefined,
    });
    expect(display.execution.server).toBe("full-access");
    expect(display.execution.realms).toEqual({ server: ["execution.identity.unsupported"] });
  });

  it("is admitted in process only under a live server full-access grant of its exact revision", async () => {
    const tgz = await signInTgz();
    const sha512 = createHash("sha512").update(tgz).digest("hex");
    const sha256 = createHash("sha256").update(tgz).digest("hex");
    const manifest: MergedBootstrapManifest = {
      schemaVersion: 1,
      plugins: [
        {
          name: "fake-signin",
          version: "1.0.0",
          source: "npm",
          npm: "@test/plugin-fake-signin",
          integrity: `sha512-${createHash("sha512").update(tgz).digest("base64")}`,
          required: false,
        },
      ],
      extra: { marketplaces: [], plugins: ["fake-signin"] },
    };
    const desired = {
      name: "fake-signin",
      version: "1.0.0",
      sha256,
      source: "bootstrap",
    } as DesiredExtension;
    const blobs = { get: async () => tgz };
    const grant = (realms: RevisionGrant["realms"], over: Partial<RevisionGrant> = {}) =>
      ({
        revision: { plugin: "fake-signin", version: "1.0.0", sha512 },
        keys: ["execution.full-access:server", "provides:identity-source@1"],
        realms,
        disabledKeys: [],
        retiredKeys: [],
        retiredForcing: {},
        state: "approved",
        source: "operator_cli",
        ...over,
      }) as unknown as RevisionGrant;
    const tier = (g: RevisionGrant | undefined, bytes = blobs) =>
      installedExtensionTier(desired, async () => manifest, bytes, true, undefined, {
        reviewedGrant: async (rev) => {
          expect(rev).toEqual({ plugin: "fake-signin", version: "1.0.0", sha512 });
          return g;
        },
      });

    expect(await tier(undefined)).toBe("isolated");
    expect(await tier(grant({}))).toBe("isolated");
    expect(
      await tier(
        grant(
          { server: ["execution.provider.unsupported:identity-source@1"] },
          { disabledKeys: ["execution.full-access:server"] },
        ),
      ),
    ).toBe("isolated");
    expect(
      await tier(grant({ server: ["execution.provider.unsupported:identity-source@1"] })),
    ).toBe("trusted");
    // bytes that differ from the pin are refused even under a grant
    expect(
      await tier(grant({ server: ["execution.provider.unsupported:identity-source@1"] }), {
        get: async () => new Uint8Array([1]),
      }),
    ).toBe("refused");
    // a grant approved before catalog 11 marked the point keeps the pin in process until 2.5b's
    // ForcingKeyRetirement retires its provider key (#1458): then the realm is gone, and so is the
    // in-process tier
    const forced = { server: ["execution.provider.unsupported:identity-source@1"] };
    expect(
      await tier(
        grant(forced, {
          retiredForcing: { server: ["execution.provider.unsupported:identity-source@1"] },
          retiredKeys: ["execution.full-access:server"],
        }),
      ),
    ).toBe("isolated");
    // only a grant a human made places it in process: never an automatic or continuity one
    expect(await tier(grant(forced, { source: "auto" }))).toBe("isolated");
    expect(await tier(grant(forced, { source: "continuity" }))).toBe("isolated");
    expect(await tier(grant(forced, { state: "revoked" }))).toBe("isolated");
    // a host reason retired by 1.3b's retirement no longer covers the server realm
    const hostOnly = grant({ server: ["host.no-isolation"] });
    expect(await tier(hostOnly)).toBe("trusted");
    expect(
      await tier(
        grant(
          { server: ["host.no-isolation"] },
          {
            retiredForcing: { server: ["host.no-isolation"] },
            retiredKeys: ["execution.full-access:server"],
          },
        ),
      ),
    ).toBe("isolated");
    // a failed read is no refusal: the host keeps a serving pin
    await expect(
      installedExtensionTier(desired, async () => manifest, blobs, true, undefined, {
        reviewedGrant: async () => {
          throw new Error("pg down");
        },
      }),
    ).rejects.toBeInstanceOf(GrantReadError);
    // without the grant lookup (another caller) nothing changes: isolated
    expect(await installedExtensionTier(desired, async () => manifest, blobs, true)).toBe(
      "isolated",
    );
  });
});

describe("classifying a git pin's tree", () => {
  const git = { source: "git" as const };
  it("is declarative only without a plugin.json (a Claude Code plugin)", async () => {
    const skills = await tgz([
      { name: "package/.claude-plugin/plugin.json", data: JSON.stringify({ name: "skills" }) },
      { name: "package/skills/a/SKILL.md", data: "---\nname: a\ndescription: A\n---\nbody" },
    ]);
    expect(await classifyBootstrapArchive(git, skills, 1 << 24)).toEqual({ kind: "declarative" });
  });

  it("is unavailable, never declarative, with a malformed plugin.json", async () => {
    const broken = await tgz([
      { name: "package/package.json", data: JSON.stringify({ name: "@t/x", version: "1.0.0" }) },
      { name: "package/.capybara-plugin/plugin.json", data: "{ not json" },
    ]);
    expect(await classifyBootstrapArchive(git, broken, 1 << 24)).toMatchObject({
      kind: "unavailable",
    });
  });
});

describe("#1602: incomplete review vs stale preseed reporting", () => {
  const preseeded = [`bootstrap:v1:${"f".repeat(64)}`];

  function makeReview(
    entries: BootstrapReviewEntry[],
    complete = entries.every((e) => e.status !== "unavailable"),
  ): BootstrapReview {
    return {
      hash: bootstrapBatchHash("available", entries),
      host: "available",
      entries,
      complete,
    };
  }

  function stubService(review: BootstrapReview, approvedReviews: readonly string[]) {
    const logs: Record<string, unknown>[] = [];
    const logger = createLogger("info", { write: (line) => logs.push(JSON.parse(line)) });
    const config = {
      get: () => ({
        bootstrap: { approvedReviews },
        extensionPermissions: { autoApprove: false },
      }),
    };
    const approvals = { startGate: async () => ({ missingRequired: [] }) };
    const service = new BootstrapReviewService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      approvals as never,
      {} as never,
      config as never,
      logger,
    );
    vi.spyOn(service, "collect").mockResolvedValue([]);
    vi.spyOn(service, "review").mockResolvedValue(review);
    return { service, logs };
  }

  it("reports an incomplete review with unavailable pin names instead of a stale preseed", () => {
    const rev = makeReview([
      entry({ name: "alpha", status: "granted", serving: true }),
      entry({ name: "beta", required: false, status: "unavailable", problem: "not stored" }),
      entry({ name: "gamma", required: false, status: "unavailable", problem: "not stored" }),
    ]);
    const report = preseedReviewReport(rev, preseeded, { pending: false, missingRequired: false });
    expect(report).toMatchObject({
      reason: "incomplete",
      level: "info",
      fields: {
        preseeded,
        unavailable: ["beta", "gamma"],
        command: "capybara bootstrap review",
      },
    });
    expect(report?.message).toContain("incomplete");
    expect(report?.message).toContain("beta, gamma");
    expect(report?.message).not.toContain("stale");
    expect(report?.fields).not.toHaveProperty("hash");
  });

  it("warns on an incomplete review when approvals are pending or required pins are missing", () => {
    const rev = makeReview([
      entry({ name: "alpha", required: true, status: "unavailable", problem: "not stored" }),
    ]);
    const report = preseedReviewReport(rev, preseeded, { pending: false, missingRequired: true });
    expect(report?.reason).toBe("incomplete");
    expect(report?.level).toBe("warn");
    expect(report?.fields.unavailable).toEqual(["alpha"]);
  });

  it("reports a stale preseed with the current hash and approve command when the review is complete", () => {
    const rev = makeReview([entry({ name: "alpha", status: "approvable" })]);
    const report = preseedReviewReport(rev, preseeded, { pending: true, missingRequired: true });
    expect(report).toMatchObject({
      reason: "stale",
      level: "warn",
      fields: {
        preseeded,
        hash: rev.hash,
        command: `capybara bootstrap approve --review-hash ${rev.hash}`,
      },
    });
    expect(report?.message).toContain("the preseed is stale");
    expect(report?.fields).not.toHaveProperty("unavailable");
  });

  it("returns undefined when no preseed is configured or the complete hash matches", () => {
    const rev = makeReview([entry({ name: "alpha", status: "granted", serving: true })]);
    expect(
      preseedReviewReport(rev, [], { pending: false, missingRequired: false }),
    ).toBeUndefined();
    expect(
      preseedReviewReport(rev, [rev.hash], { pending: false, missingRequired: false }),
    ).toBeUndefined();
  });

  it("atStart logs incomplete review (not stale preseed) when optional pins are unavailable offline", async () => {
    const rev = makeReview([
      entry({ name: "alpha", required: true, status: "granted", serving: true }),
      entry({ name: "optional-kept", required: false, status: "unavailable" }),
    ]);
    const { service, logs } = stubService(rev, preseeded);
    const result = await service.atStart({ declared: false, enforce: true });
    expect(result?.missingRequired).toEqual([]);
    expect(result?.unavailable).toEqual(["optional-kept"]);
    expect(result?.command).toBe("capybara bootstrap review");
    expect(logs.find((l) => String(l.msg).includes("stale"))).toBeUndefined();
    expect(logs.find((l) => String(l.msg).includes("incomplete"))).toMatchObject({
      level: "info",
      preseeded,
      unavailable: ["optional-kept"],
      command: "capybara bootstrap review",
    });
  });

  it("atStart enforces and lists unavailable pins when a required pin is unavailable offline", async () => {
    const rev = makeReview([entry({ name: "req-missing", required: true, status: "unavailable" })]);
    const { service, logs } = stubService(rev, preseeded);
    let caught: unknown;
    try {
      await service.atStart({ declared: false, enforce: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BootstrapStartGateError);
    const gateErr = caught as BootstrapStartGateError;
    expect(gateErr.gate).toMatchObject({
      missingRequired: ["req-missing@1.0.0"],
      unavailable: ["req-missing"],
      command: "capybara bootstrap review",
    });
    expect(gateErr.message).toContain("incomplete (unavailable: req-missing)");
    expect(gateErr.message).toContain("capybara bootstrap review");
    expect(logs.find((l) => String(l.msg).includes("stale"))).toBeUndefined();
    expect(logs.find((l) => String(l.msg).includes("incomplete"))).toMatchObject({
      level: "warn",
      unavailable: ["req-missing"],
      command: "capybara bootstrap review",
    });
    expect(logs.find((l) => String(l.msg).includes("missing required approval"))).toMatchObject({
      level: "error",
      missingRequired: ["req-missing@1.0.0"],
      unavailable: ["req-missing"],
      command: "capybara bootstrap review",
    });
  });

  it("atStart still logs a stale preseed with the batch hash when the review is complete", async () => {
    const rev = makeReview([entry({ name: "alpha", required: true, status: "approvable" })]);
    const { service, logs } = stubService(rev, preseeded);
    const result = await service.atStart({ declared: false, enforce: false });
    expect(result?.hash).toBe(rev.hash);
    expect(result?.unavailable).toBeUndefined();
    expect(result?.command).toBe(`capybara bootstrap approve --review-hash ${rev.hash}`);
    expect(logs.find((l) => String(l.msg).includes("the preseed is stale"))).toMatchObject({
      level: "warn",
      preseeded,
      hash: rev.hash,
      command: `capybara bootstrap approve --review-hash ${rev.hash}`,
    });
  });
});
