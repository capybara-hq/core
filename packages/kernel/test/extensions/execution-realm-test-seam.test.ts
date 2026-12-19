import { describe, expect, it } from "vitest";
import {
  CONFIG_SCHEMA_UNSUPPORTED_KEY,
  DEVICE_ACCESS_SEAM_ENTRY,
  executionDecision,
  HOST_NO_ISOLATION_KEY,
} from "../../src/extensions/execution-realm.js";
import { testIsolatedPointsFor } from "../../src/extensions/isolation-test-seam.js";
import { buildPermissionSet, permissionKeys } from "../../src/extensions/permission-set.js";
import {
  type ReviewInput,
  reviewDisplay,
  revisionReviewHash,
} from "../../src/extensions/review-hash.js";
import { checkAcknowledgement, type RevisionReview } from "../../src/extensions/revision-review.js";
import { KERNEL_ISOLATION_TEST_SEAMS } from "../../src/lifecycle/tokens.js";

/**
 * The isolation test seam in the execution decision (tests only, #1519): the points derived from
 * a plugin's admission flags fit isolation like the catalog's isolated points. They only drop
 * those provider forcing keys; every other key forces its realm as before, and without them the
 * decision and the review hash are unchanged.
 */

const purpose = { en: "Serves models", zh: "提供模型" };
const PROVIDER = "execution.provider.unsupported:model-provider@2";
const providerSet = buildPermissionSet({
  provides: ["model-provider@2"],
  config: { deployment: [] },
  tables: [],
  permissions: { network: ["api.example.com"] },
  purposes: new Map([
    ["provides:model-provider@2", purpose],
    ["permissions.network:api.example.com", purpose],
  ]),
});
const PROVIDER_KEYS = permissionKeys(providerSet);
const RAW_EGRESS = "permissions.fullaccess.rawegress";

const review = (over: Partial<ReviewInput> = {}): ReviewInput => ({
  revision: { plugin: "p", version: "1.0.0", sha512: "a".repeat(128) },
  set: providerSet,
  host: "available",
  server: true,
  approvalScope: { mode: "all" },
  authority: "super_admin",
  publisher: { evidence: "none" },
  ...over,
});

describe("executionDecision without the isolation test seam", () => {
  it("keeps an unmarked provider in server full access with its provider forcing key", () => {
    expect(PROVIDER_KEYS).toEqual([
      "permissions.network:api.example.com",
      "provides:model-provider@2",
    ]);
    expect(executionDecision({ keys: PROVIDER_KEYS, server: true, host: "available" })).toEqual({
      kind: "code",
      server: { mode: "full-access", forcingKeys: [PROVIDER] },
      browser: { mode: "none" },
      device: { mode: "none" },
      fullAccess: { server: [PROVIDER] },
      unknownKeys: [],
      confirmable: true,
    });
  });

  it("keeps the review hash the catalog alone gives", () => {
    const display = reviewDisplay(review());
    expect(display.execution).toEqual({
      kind: "code",
      server: "full-access",
      browser: "none",
      device: "none",
      realms: { server: [PROVIDER] },
      confirmable: true,
    });
    // Only the catalog changes this existing review. An old confirmation cannot be replayed.
    expect(revisionReviewHash({ ...display, catalog: 12 })).toBe(
      "review:v1:1374909f3f2793cad6ce2f6c6d6710a2daf0c7fc466ff7f8f15416fa3c5d0400",
    );
    const previous = revisionReviewHash({ ...display, catalog: 13 });
    expect(previous).toBe(
      "review:v1:55496c98c34dc55a7a94af5df318bdd26cfd68b2ac0ab93a641d3827b4106a65",
    );
    const hash = revisionReviewHash(display);
    expect(revisionReviewHash(reviewDisplay(review({ testIsolatedPoints: undefined })))).toBe(hash);
    const current: Pick<RevisionReview, "hash" | "acknowledge" | "display"> = {
      hash,
      display,
      acknowledge: ["server"],
    };
    expect(() =>
      checkAcknowledgement(current, { reviewHash: previous, realms: ["server"] }),
    ).toThrow(/another review/);
    expect(() =>
      checkAcknowledgement(current, { reviewHash: hash, realms: ["server"] }),
    ).not.toThrow();
  });
});

describe("executionDecision with the isolation test seam", () => {
  const points = ["model-provider@2"];

  it("places the named fixture point's server isolated", () => {
    expect(
      executionDecision({
        keys: PROVIDER_KEYS,
        server: true,
        host: "available",
        testIsolatedPoints: points,
      }),
    ).toEqual({
      kind: "code",
      server: { mode: "isolated" },
      browser: { mode: "none" },
      device: { mode: "none" },
      fullAccess: {},
      unknownKeys: [],
      confirmable: true,
    });
    const display = reviewDisplay(review({ testIsolatedPoints: points }));
    expect(display.execution).toMatchObject({ server: "isolated", realms: {} });
    expect(revisionReviewHash(display)).not.toBe(revisionReviewHash(reviewDisplay(review())));
  });

  it("only tightens: every other forcing key still forces its realm", () => {
    const withRawEgress = [...PROVIDER_KEYS, RAW_EGRESS];
    const d = executionDecision({
      keys: withRawEgress,
      server: true,
      client: {},
      host: "available",
      testIsolatedPoints: points,
    });
    expect(d.server).toEqual({ mode: "full-access", forcingKeys: [RAW_EGRESS] });
    expect(d.browser).toEqual({ mode: "full-access", forcingKeys: ["permissions.client"] });
    expect(d.fullAccess).toEqual({ server: [RAW_EGRESS], browser: ["permissions.client"] });

    // a host without isolation keeps its own reason
    expect(
      executionDecision({
        keys: PROVIDER_KEYS,
        server: true,
        host: "not_configured",
        testIsolatedPoints: points,
      }).server,
    ).toEqual({ mode: "full-access", forcingKeys: [HOST_NO_ISOLATION_KEY] });
    // a failing supervisor stays fail closed
    expect(
      executionDecision({
        keys: PROVIDER_KEYS,
        server: true,
        host: "failing",
        testIsolatedPoints: points,
      }).server,
    ).toEqual({ mode: "unavailable", reason: "isolation_unavailable" });
    // a config schema outside the isolated subset still forces
    expect(
      executionDecision({
        keys: PROVIDER_KEYS,
        server: true,
        host: "available",
        configSchemaIsolatable: false,
        testIsolatedPoints: points,
      }).server,
    ).toEqual({ mode: "full-access", forcingKeys: [CONFIG_SCHEMA_UNSUPPORTED_KEY] });
    // an unknown key still forces and blocks confirmation
    const unknown = executionDecision({
      keys: [...PROVIDER_KEYS, "permissions.unknownthing"],
      server: true,
      host: "available",
      testIsolatedPoints: points,
    });
    expect(unknown.server).toEqual({
      mode: "full-access",
      forcingKeys: ["permissions.unknownthing"],
    });
    expect(unknown.confirmable).toBe(false);
    // a point it does not name still forces
    expect(
      executionDecision({
        keys: ["provides:channel@1", ...PROVIDER_KEYS],
        server: true,
        host: "available",
        testIsolatedPoints: points,
      }).server,
    ).toEqual({
      mode: "full-access",
      forcingKeys: ["execution.provider.unsupported:channel@1"],
    });
  });

  it("adds no realm to a revision without the point", () => {
    const keys = ["permissions.network:api.example.com"];
    const before = executionDecision({ keys, server: true, host: "available" });
    expect(
      executionDecision({ keys, server: true, host: "available", testIsolatedPoints: points }),
    ).toEqual(before);
    expect(before.server).toEqual({ mode: "isolated" });
    expect(
      executionDecision({ keys: [], server: false, host: "available", testIsolatedPoints: points }),
    ).toMatchObject({ kind: "declarative", fullAccess: {} });
  });
});

describe("testIsolatedPointsFor", () => {
  const seams = (admission: Record<string, unknown>) =>
    ({ [KERNEL_ISOLATION_TEST_SEAMS]: { admission } }) as never;

  it("keeps device-provider@2 out of production and unrelated revisions", () => {
    const input = {
      keys: ["provides:device-provider@2"],
      server: true,
      host: "available" as const,
    };
    const test = seams({ p: { deviceProviderFixture: true } });
    expect(testIsolatedPointsFor(test, "other")).toBeUndefined();
    expect(executionDecision(input)).toMatchObject({ server: { mode: "full-access" } });
    expect(
      executionDecision({ ...input, testIsolatedPoints: testIsolatedPointsFor(test, "p") }),
    ).toMatchObject({ server: { mode: "isolated" } });
  });

  it("derives the points only from the named plugin's fixture flags", () => {
    expect(testIsolatedPointsFor(seams({ p: { conversationTargetFixture: true } }), "p")).toEqual([
      "conversation-target@1",
    ]);
    expect(testIsolatedPointsFor(undefined, "p")).toBeUndefined();
    expect(testIsolatedPointsFor({}, "p")).toBeUndefined();
    expect(
      testIsolatedPointsFor(seams({ other: { pushProviderFixture: true } }), "p"),
    ).toBeUndefined();
    expect(testIsolatedPointsFor(seams({ p: { browserFullAccess: true } }), "p")).toBeUndefined();
    expect(testIsolatedPointsFor(seams({ p: { pushProviderFixture: true } }), "p")).toEqual([
      "push-provider@1",
    ]);
    expect(testIsolatedPointsFor(seams({ p: { identitySourceFixture: true } }), "p")).toEqual([
      "identity-source@1",
    ]);
    expect(
      testIsolatedPointsFor(
        seams({ p: { identitySourceFixture: true, pushProviderFixture: true } }),
        "p",
      ),
    ).toEqual(["identity-source@1", "push-provider@1"]);
    expect(
      testIsolatedPointsFor(
        seams({
          p: {
            embedsFixture: true,
            httpRoutesFixture: true,
            webFetchFixture: true,
            connectorFixture: true,
          },
        }),
        "p",
      ),
    ).toBeUndefined();
  });

  it("accepts no free-form point and no inherited name", () => {
    expect(
      testIsolatedPointsFor(
        seams({ p: { points: ["model-provider@2"], pushProviderFixture: "yes" } }),
        "p",
      ),
    ).toBeUndefined();
    expect(testIsolatedPointsFor(seams({}), "__proto__")).toBeUndefined();
    expect(testIsolatedPointsFor(seams({}), "constructor")).toBeUndefined();
  });
});

describe("the isolation test seams and fixture trust", () => {
  it("migrateAll refuses them together before touching the database", async () => {
    const { migrateAll } = await import("../../src/kernel.js");
    const { KERNEL_FIXTURE_TRUST } = await import("../../src/lifecycle/tokens.js");
    // a config with no reachable database: the refusal comes first
    const config = { db: { url: "postgresql://unreachable.invalid/db", connectTimeoutMs: 1 } };
    await expect(
      migrateAll(config as never, {
        [KERNEL_FIXTURE_TRUST]: true,
        [KERNEL_ISOLATION_TEST_SEAMS]: { admission: { fixture: { pushProviderFixture: true } } },
      }),
    ).rejects.toThrow("Fixture trust and the isolation test seams cannot be combined");
  });
});

describe("the device access seam entry (5.1e)", () => {
  const SERVICE = "permissions.deviceaccess:browser";
  const LOOPBACK = "permissions.deviceaccess.loopbackports";
  const SITE = "permissions.deviceaccess.siteaccess";
  const HOST = "permissions.deviceaccess.host:agents";
  const NETWORK = "permissions.network:api.example.com";
  const decide = (keys: string[], testIsolatedPoints?: string[]) =>
    executionDecision({
      keys,
      server: true,
      host: "available",
      ...(testIsolatedPoints && { testIsolatedPoints }),
    });

  it("leaves the decision unchanged without the seam", () => {
    expect(decide([NETWORK, SERVICE, LOOPBACK, SITE]).server).toEqual({
      mode: "full-access",
      forcingKeys: [LOOPBACK, SITE, SERVICE],
    });
    expect(decide([NETWORK, SERVICE], ["model-provider@2"]).server).toEqual({
      mode: "full-access",
      forcingKeys: [SERVICE],
    });
  });

  it("drops exactly the three server families' forcing keys and places the server isolated", () => {
    const decision = decide([NETWORK, SERVICE, LOOPBACK, SITE], [DEVICE_ACCESS_SEAM_ENTRY]);
    expect(decision.server).toEqual({ mode: "isolated" });
    expect(decision.browser).toEqual({ mode: "none" });
    expect(decision.device).toEqual({ mode: "none" });
    expect(decision.fullAccess).toEqual({});
  });

  it("keeps the host family in the device realm and every other forcing key", () => {
    const decision = decide([NETWORK, SERVICE, HOST, RAW_EGRESS], [DEVICE_ACCESS_SEAM_ENTRY]);
    expect(decision.server).toEqual({ mode: "full-access", forcingKeys: [RAW_EGRESS] });
    expect(decision.device).toEqual({ mode: "full-access", forcingKeys: [HOST] });
    // Under the seam the hostServices rule is lifted (5.1e PR 4): a host service alone leaves the
    // server isolated, and its key forces only the device realm.
    const hostOnly = decide([SERVICE, HOST], [DEVICE_ACCESS_SEAM_ENTRY]);
    expect(hostOnly.server).toEqual({ mode: "isolated" });
    expect(hostOnly.device).toEqual({ mode: "full-access", forcingKeys: [HOST] });
    expect(hostOnly.fullAccess).toEqual({ device: [HOST] });
  });

  it("keeps the hostServices rule without the seam, and for any other seam point", () => {
    // production: the service key forces the server; a host key alone forces it by this rule
    for (const points of [undefined, ["model-provider@2"], ["device-provider@2"]]) {
      const hostOnly = decide([SERVICE, HOST], points);
      expect(hostOnly.server).toEqual({ mode: "full-access", forcingKeys: [SERVICE] });
      expect(hostOnly.device).toEqual({ mode: "full-access", forcingKeys: [HOST] });
      expect(decide([HOST], points).server).toEqual({ mode: "full-access", forcingKeys: [HOST] });
    }
    expect(decide([HOST], [DEVICE_ACCESS_SEAM_ENTRY]).server).toEqual({ mode: "isolated" });
    // a server another key forces keeps only its own keys, with or without the seam
    expect(decide([HOST, RAW_EGRESS], [DEVICE_ACCESS_SEAM_ENTRY]).server).toEqual({
      mode: "full-access",
      forcingKeys: [RAW_EGRESS],
    });
    // not configured: no isolated tier, the whole decision is the same either way (#2278 L4)
    expect(
      executionDecision({
        keys: [HOST],
        server: true,
        host: "not_configured",
        testIsolatedPoints: [DEVICE_ACCESS_SEAM_ENTRY],
      }),
    ).toEqual(executionDecision({ keys: [HOST], server: true, host: "not_configured" }));
  });

  it("never lets the seam entry stand for an extension point", () => {
    // a hand-made archive may list the entry's text as a point: it keeps forcing under the seam
    const decision = decide(["provides:device-access"], [DEVICE_ACCESS_SEAM_ENTRY]);
    expect(decision.server).toEqual({
      mode: "full-access",
      forcingKeys: ["provides:device-access"],
    });
  });

  it("is derived only from the named plugin's deviceAccessFixture flag", () => {
    const seams = (admission: Record<string, object>) =>
      ({ [KERNEL_ISOLATION_TEST_SEAMS]: { admission } }) as never;
    expect(
      testIsolatedPointsFor(seams({ browser: { deviceAccessFixture: true } }), "browser"),
    ).toEqual([DEVICE_ACCESS_SEAM_ENTRY]);
    expect(testIsolatedPointsFor(seams({ browser: { deviceAccessFixture: true } }), "other")).toBe(
      undefined,
    );
    expect(testIsolatedPointsFor(seams({ browser: {} }), "browser")).toBeUndefined();
    expect(testIsolatedPointsFor(undefined, "browser")).toBeUndefined();
    // not an extension point reference: it cannot stand for a real point
    expect(DEVICE_ACCESS_SEAM_ENTRY).not.toContain("@");
  });
});
