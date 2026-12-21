import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/errors.js";
import { executionDecision } from "../../src/extensions/execution-realm.js";
import { buildPermissionSet, permissionKeys } from "../../src/extensions/permission-set.js";
import { grantPurposeRows } from "../../src/extensions/review-hash.js";
import {
  continuityProblem,
  type PublisherIdentity,
  type RevisionGrant,
} from "../../src/extensions/revision-grants.js";
import {
  buildRevisionReview,
  checkAcknowledgement,
  type RevisionReviewInput,
  revisionPlacement,
} from "../../src/extensions/revision-review.js";

/**
 * The re-consent rules of a revision review (extension permission model spec, "Review, updates
 * and provenance" step 4; plan task 1.3a) and the per-realm full-access acknowledgement (1.3d).
 * Re-consent is exactly "not a continuation" of the install's approved grant.
 */

const network = { zh: "调用接口", en: "Calls the API" };
const secrets = { zh: "写入密钥", en: "Writes secrets" };
const sha = (seed: string) => createHash("sha512").update(seed).digest("hex");
const identity: PublisherIdentity = {
  issuer: "https://token.actions.githubusercontent.com",
  identity: "https://github.com/acme/plugins/.github/workflows/release.yml",
  repository: "https://github.com/acme/plugins",
  repositoryId: "1",
  ownerId: "2",
  workflow: ".github/workflows/release.yml",
  refClass: "refs/heads/main",
};
const verified = { evidence: "verified" as const, identity };

const setOf = (
  o: { secrets?: boolean; en?: string; zh?: string; setup?: boolean; bare?: boolean } = {},
) =>
  buildPermissionSet({
    provides: [],
    config: { deployment: [] },
    tables: [],
    permissions: {
      network: ["api.example.com"],
      ...(o.secrets && { secrets: true }),
      ...(o.setup && { setupChecks: ["probe"] }),
    },
    ...(!o.bare && {
      purposes: new Map([
        [
          "permissions.network:api.example.com",
          { ...network, ...(o.en && { en: o.en }), ...(o.zh && { zh: o.zh }) },
        ],
        ...(o.secrets ? ([["permissions.secrets", secrets]] as const) : []),
        ...(o.setup ? ([["setup.check:probe", { zh: "检查", en: "Checks" }]] as const) : []),
      ]),
    }),
  });

const section = { manifest: { config: { deployment: [] } } } as never;

/** The approved grant of the previous revision: the base set, on a host without isolation. */
const previousGrant = (over: Partial<RevisionGrant> = {}): RevisionGrant => {
  const set = setOf();
  const decision = executionDecision({
    keys: permissionKeys(set),
    server: true,
    host: "not_configured",
  });
  const rows = grantPurposeRows(set, decision).rows;
  return {
    revision: { plugin: "p", version: "1.0.0", sha512: sha("1") },
    generation: 1,
    keys: rows.map((r) => r.key),
    purposes: rows,
    purposesDigest: "0".repeat(64),
    realms: decision.fullAccess,
    reviewHash: "review:v1:old",
    approvalScope: { mode: "optional" },
    source: "operator_cli",
    authority: "operator",
    publisher: identity,
    publisherEvidence: "verified",
    continuedFrom: null,
    state: "approved",
    revokedByKeys: false,
    disabledKeys: [],
    retiredKeys: [],
    retiredForcing: {},
    approvedBy: null,
    approvedAt: new Date(0),
    stateChangedBy: null,
    stateChangedAt: null,
    ...over,
  };
};

const review = (over: Partial<RevisionReviewInput> = {}) =>
  buildRevisionReview({
    revision: { plugin: "p", version: "1.1.0", sha512: sha("2") },
    pkg: { section },
    set: setOf(),
    host: "not_configured",
    approvalScope: { mode: "optional" },
    publisher: verified,
    previous: previousGrant(),
    ...over,
  });

describe("buildRevisionReview: re-consent matrix", () => {
  it("continues a model provider without its former server exception", () => {
    const set = buildPermissionSet({
      provides: ["model-provider@2"],
      config: { deployment: [] },
      tables: [],
      permissions: {},
      purposes: new Map([["provides:model-provider@2", network]]),
    });
    const realms = { server: ["execution.provider.unsupported:model-provider@2"] };
    const purposes = grantPurposeRows(set, { fullAccess: realms }).rows;
    const previous = previousGrant({ realms, purposes, keys: purposes.map((row) => row.key) });
    const result = review({ set, previous, host: "available" });
    expect(result.consent).toEqual({ kind: "continuity" });
    expect(result.acknowledge).toEqual([]);
  });
  it("continues an unchanged revision from the same verified publisher, with nothing to acknowledge", () => {
    const r = review();
    expect(r.consent).toEqual({ kind: "continuity" });
    expect(r.acknowledge).toEqual([]);
    expect(r.hash).toMatch(/^review:v1:[0-9a-f]{64}$/);
    expect(r.blocked).toBeUndefined();
  });

  it("isolates a device-only surface while preserving the previous full-access review", () => {
    const service = "permissions.deviceaccess:browser";
    const set = buildPermissionSet({
      provides: [],
      config: { deployment: [] },
      tables: [],
      permissions: { deviceAccess: { services: ["browser"] } },
      purposes: new Map([[service, { en: "Browse", zh: "浏览" }]]),
    });
    const realms = { server: [service] };
    const purposes = grantPurposeRows(set, { fullAccess: realms }).rows;
    const previous = previousGrant({ realms, purposes, keys: purposes.map((r) => r.key) });
    const result = review({ set, previous, host: "available" });
    expect(result.display.previous?.realms).toEqual(realms);
    expect(result.display.execution.server).toBe("isolated");
    expect(result.display.execution.realms).toEqual({});
    expect(result.acknowledge).toEqual([]);
    expect(result.consent).toEqual({ kind: "continuity" });
  });

  it.each(["permissions.deviceaccess:browser", "permissions.deviceaccess.host:browser"])(
    "requires review when adding %s",
    (key) => {
      const browser = "permissions.deviceaccess:browser";
      const host = key !== browser;
      const purpose = { en: "Browse", zh: "浏览" };
      const set = buildPermissionSet({
        provides: [],
        config: { deployment: [] },
        tables: [],
        permissions: {
          network: ["api.example.com"],
          deviceAccess: { services: ["browser"], ...(host && { hostServices: ["browser"] }) },
        },
        purposes: new Map([
          ["permissions.network:api.example.com", network],
          [browser, purpose],
          [key, purpose],
        ]),
      });
      // Keep even the full-access rows so only the newly requested key can trigger review.
      const decision = executionDecision({
        keys: permissionKeys(set),
        server: true,
        host: "not_configured",
      });
      const purposes = grantPurposeRows(set, decision).rows.filter((row) => row.key !== key);
      const previous = previousGrant({
        keys: purposes.map((row) => row.key),
        purposes,
        realms: decision.fullAccess,
      });
      const { consent } = review({ set, previous });
      expect(consent).toMatchObject({
        kind: "review",
        reason: expect.stringContaining(`${key} is not served`),
      });
    },
  );

  it.each(["dial-in", "engine", "cloud"])("refuses legacy continuity into %s", (transport) => {
    const base = "execution.provider.unsupported:device-provider@2";
    const qualified = `${base}:${transport}`;
    const candidate = {
      realms: { server: [qualified] },
      approvalScope: { mode: "optional" as const },
      publisher: verified,
      purposes: previousGrant().purposes,
    };
    // An otherwise matching key cannot rescue a grant that also contains the legacy key.
    const qualifiedOnly = previousGrant({ realms: { server: [qualified] } });
    expect(continuityProblem(qualifiedOnly, candidate)).toBeUndefined();
    for (const server of [[base], [base, qualified]]) {
      expect(continuityProblem(previousGrant({ realms: { server } }), candidate)).toMatch(
        /transport/,
      );
    }
  });

  it("does not continue an unqualified device provider grant", () => {
    const previous = previousGrant({
      realms: { server: ["host.no-isolation", "execution.provider.unsupported:device-provider@2"] },
    });
    expect(review({ previous }).consent.kind).toBe("review");
    expect(review({ previous, host: "available" }).consent.kind).toBe("review");
    expect(
      review({
        own: { ...previous, revision: { plugin: "p", version: "1.1.0", sha512: sha("2") } },
        host: "available",
      }).consent.kind,
    ).toBe("review");
  });

  it("continues a narrower revision (a removed key)", () => {
    const narrower = previousGrant({
      keys: [...previousGrant().keys, "permissions.secrets"],
      purposes: [...previousGrant().purposes, { key: "permissions.secrets", ...secrets }],
    });
    expect(review({ previous: narrower }).consent).toEqual({ kind: "continuity" });
  });

  it.each<[string, Partial<RevisionReviewInput>, string]>([
    ["a new key", { set: setOf({ secrets: true }) }, "permissions.secrets is not served"],
    ["a new informational row", { set: setOf({ setup: true }) }, "setup.check:probe is not served"],
    [
      "a changed English purpose",
      { set: setOf({ en: "Calls the API." }) },
      "the purpose of permissions.network:api.example.com changed",
    ],
    [
      "a changed Chinese purpose",
      { set: setOf({ zh: "调用接口。" }) },
      "the purpose of permissions.network:api.example.com changed",
    ],
    ["a widened scope", { approvalScope: { mode: "all" } }, "the all scope is wider than optional"],
    [
      "a pin-only publisher (#1368)",
      { publisher: { evidence: "pin_only" } },
      "continuity needs the same verified publisher",
    ],
    [
      "an unverified publisher",
      { publisher: { evidence: "none" } },
      "continuity needs the same verified publisher",
    ],
    [
      "another verified publisher",
      {
        publisher: {
          evidence: "verified",
          identity: { ...identity, repository: "https://github.com/acme/fork" },
        },
      },
      "continuity needs the same verified publisher",
    ],
    [
      "a revoked key of the approved grant",
      {
        previous: previousGrant({
          state: "partially_revoked",
          disabledKeys: ["permissions.network:api.example.com"],
        }),
      },
      "permissions.network:api.example.com is not served",
    ],
    [
      "full access the approved grant does not cover (a retired host.no-isolation coming back)",
      { previous: previousGrant({ retiredForcing: { server: ["host.no-isolation"] } }) },
      "full access for server is not covered",
    ],
    ["no approved revision", { previous: undefined }, "there is no approved revision to continue"],
  ])("re-consents %s", (_name, over, reason) => {
    const r = review(over);
    expect(r.consent.kind).toBe("review");
    expect(r.consent.kind === "review" && r.consent.reason).toContain(reason);
    // a review grant for a host without isolation needs server full access acknowledged
    expect(r.acknowledge).toEqual(["server"]);
  });

  it("re-consents full access newly forced on a host that lost isolation", () => {
    const isolated = previousGrant({
      keys: ["permissions.network:api.example.com"],
      purposes: [{ key: "permissions.network:api.example.com", ...network }],
      realms: {},
    });
    expect(review({ previous: isolated, host: "available" }).consent).toEqual({
      kind: "continuity",
    });
    const r = review({ previous: isolated, host: "not_configured" });
    expect(r.consent).toMatchObject({ kind: "review" });
    expect(r.acknowledge).toEqual(["server"]);
  });

  it("keeps a live grant of the exact revision, and reviews a revoked one again", () => {
    const own = previousGrant({ revision: { plugin: "p", version: "1.1.0", sha512: sha("2") } });
    expect(review({ own }).consent).toEqual({ kind: "granted", generation: 1 });
    expect(review({ own }).acknowledge).toEqual([]);
    const revoked = review({ own: { ...own, state: "revoked" } });
    expect(revoked.consent).toEqual({
      kind: "review",
      reason: "its grant is revoked; only a new review restores it",
    });
  });

  it("blocks reopening a grant revoked key by key down to every key, pointing at restore", () => {
    const own = previousGrant({ revision: { plugin: "p", version: "1.1.0", sha512: sha("2") } });
    const all = review({ own: { ...own, state: "revoked", disabledKeys: [...own.keys] } });
    expect(all.blocked).toMatch(/stay revoked through a new review; restore/);
    expect(all.blocked).toMatch(/capybara bootstrap approve --review-hash <hash> --restore/);
    expect(all.consent).toMatchObject({ kind: "review", reason: all.blocked });
  });

  it("blocks reopening a grant whose carried revocations include the forced full access", () => {
    const own = previousGrant({ revision: { plugin: "p", version: "1.1.0", sha512: sha("2") } });
    const full = own.keys.find((key) => key.startsWith("execution.full-access:")) as string;
    expect(full).toBeDefined();
    // the realm revoked, then the whole grant: the reopened grant would never serve the server
    const r = review({ own: { ...own, state: "revoked", disabledKeys: [full] } });
    expect(r.blocked).toMatch(/the full access this host forces/);
    expect(r.consent).toMatchObject({ kind: "review", reason: r.blocked });
  });

  it("shows the key-by-key revocations a review of a revoked grant carries over", () => {
    const own = previousGrant({ revision: { plugin: "p", version: "1.1.0", sha512: sha("2") } });
    // an ordinary key (a carried full-access key of a forced realm blocks the review instead)
    const kept = own.keys.find((key) => !key.startsWith("execution.full-access:")) as string;
    const rest = own.keys.filter((key) => key !== kept);
    // one key revoked, then the whole grant: a review restores the rest, not that key
    const r = review({ own: { ...own, state: "revoked", disabledKeys: [kept] } });
    expect(r.blocked).toBeUndefined();
    expect(r.consent).toEqual({
      kind: "review",
      reason: `its grant is revoked; a new review restores it, but ${kept} stay revoked until restored`,
    });
    expect(r.display.rows.find((row) => row.key === kept)?.change).toBe("withdrawn");
    for (const key of rest) {
      expect(r.display.rows.find((row) => row.key === key)?.change).not.toBe("withdrawn");
    }
  });

  it("an automatic grant is replaced by a review, and in production neither kept nor continued", () => {
    const auto = { source: "auto", authority: "auto" } as const;
    const refused = "NODE_ENV is production";
    const own = previousGrant({
      ...auto,
      revision: { plugin: "p", version: "1.1.0", sha512: sha("2") },
    });
    // where automatic grants count, automatic approval keeps it; a person's review replaces it
    expect(review({ own, authority: "auto" }).consent).toEqual({ kind: "granted", generation: 1 });
    expect(review({ own }).consent).toEqual({
      kind: "review",
      reason: "its grant was made by automatic approval; a review replaces it",
    });
    const mine = review({ own, autoRefused: refused });
    expect(mine.consent).toEqual({
      kind: "review",
      reason: `its grant was made by automatic approval, which does not count here (${refused}); review it`,
    });
    expect(mine.display.authority).toBe("super_admin");
    const continued = review({ previous: previousGrant(auto), autoRefused: refused });
    expect(continued.consent).toEqual({
      kind: "review",
      reason: `the approved revision's grant was made by automatic approval, which does not count here (${refused})`,
    });
    expect(continued.display.authority).toBe("super_admin");
    expect(review({ previous: previousGrant(auto) }).consent).toEqual({ kind: "continuity" });
  });

  it("reviews again a revision whose grant does not cover what this host forces now", () => {
    // reviewed on a host with isolation: no full access in the grant
    const own = previousGrant({
      revision: { plugin: "p", version: "1.1.0", sha512: sha("2") },
      keys: previousGrant().keys.filter((key) => !key.startsWith("execution.full-access:")),
      realms: {},
    });
    expect(review({ own, host: "available" }).consent).toEqual({ kind: "granted", generation: 1 });
    // the host lost isolation: server full access is forced by host.no-isolation
    const lost = review({ own, host: "not_configured" });
    expect(lost.consent).toEqual({
      kind: "review",
      reason: "its grant does not cover full access for server (host.no-isolation); review it",
    });
    expect(lost.acknowledge).toEqual(["server"]);
    // a retired host reason is not covered either
    const retired = previousGrant({
      revision: { plugin: "p", version: "1.1.0", sha512: sha("2") },
      retiredForcing: { server: ["host.no-isolation"] },
    });
    expect(review({ own: retired }).consent).toMatchObject({ kind: "review" });
  });

  it("reviews a downgrade: a rollback never continues", () => {
    const r = review({ revision: { plugin: "p", version: "0.9.0", sha512: sha("0") } });
    expect(r.consent).toEqual({
      kind: "review",
      reason: "a version below the approved one is a rollback: it needs its own grant",
    });
  });

  it("reviews a wider scope than the revision's own live grant covers", () => {
    const own = previousGrant({ revision: { plugin: "p", version: "1.1.0", sha512: sha("2") } });
    expect(review({ own, approvalScope: { mode: "all" } }).consent).toEqual({
      kind: "review",
      reason:
        "the live grant of this revision covers the optional scope only; review the all scope",
    });
    expect(review({ own, approvalScope: { mode: "named", orgs: ["a"] } }).consent).toEqual({
      kind: "granted",
      generation: 1,
    });
  });

  it("shows the authority the confirm exercises: a continuation carries its source's", () => {
    expect(review().display.authority).toBe("operator");
    expect(review({ previous: undefined }).display.authority).toBe("super_admin");
  });

  it("blocks a grant for a revision without purposes", () => {
    expect(review({ set: setOf({ bare: true }) }).blocked).toBe(
      "missing purposes: permissions.network:api.example.com; republish with purposes",
    );
    const own = previousGrant({ state: "revoked" });
    const alsoRevoked = review({
      set: setOf({ bare: true }),
      own: { ...own, disabledKeys: [...own.keys] },
    });
    expect(alsoRevoked.blocked).toContain("missing purposes");
    expect(alsoRevoked.blockKind).toBeUndefined();
  });

  it("binds the prepared scope into the hash", () => {
    expect(review({ approvalScope: { mode: "named", orgs: ["b", "a"] } }).hash).toBe(
      review({ approvalScope: { mode: "named", orgs: ["a", "b"] } }).hash,
    );
    expect(review({ approvalScope: { mode: "all" } }).hash).not.toBe(review().hash);
  });
});

describe("checkAcknowledgement (1.3d)", () => {
  const r = review({ previous: undefined });
  const code = (f: () => void) => {
    try {
      f();
      return "ok";
    } catch (e) {
      return e instanceof ApiError ? e.code : String(e);
    }
  };

  it("accepts the exact realms for the review's hash", () => {
    expect(code(() => checkAcknowledgement(r, { reviewHash: r.hash, realms: ["server"] }))).toBe(
      "ok",
    );
  });

  it("refuses an absent acknowledgement when the review needs full access", () => {
    expect(code(() => checkAcknowledgement(r, undefined))).toBe("plugin.full_access_ack_invalid");
  });

  it.each([
    ["another hash", { reviewHash: `review:v1:${"0".repeat(64)}`, realms: ["server" as const] }],
    ["a missing realm", { reviewHash: r.hash, realms: [] }],
    ["an extra realm", { reviewHash: r.hash, realms: ["server" as const, "browser" as const] }],
  ])("refuses %s", (_name, ack) => {
    expect(code(() => checkAcknowledgement(r, ack))).toBe("plugin.full_access_ack_invalid");
  });

  it("refuses any realm for a review that needs none (a continuation)", () => {
    const c = review();
    expect(code(() => checkAcknowledgement(c, { reviewHash: c.hash, realms: ["server"] }))).toBe(
      "plugin.full_access_ack_invalid",
    );
    expect(code(() => checkAcknowledgement(c, { reviewHash: c.hash, realms: [] }))).toBe("ok");
  });
});

describe("revisionPlacement: where each realm runs on a host (#1512)", () => {
  const withClient = {
    manifest: { config: { deployment: [] } },
    client: { entry: "client/index.js" },
  } as never;
  it("follows the host: in-process without isolation, isolated with it, unavailable when failing", () => {
    expect(revisionPlacement({ section }, setOf(), "not_configured")).toEqual({
      server: "full-access",
      browser: "none",
      device: "none",
    });
    expect(revisionPlacement({ section }, setOf(), "available")).toEqual({
      server: "isolated",
      browser: "none",
      device: "none",
    });
    expect(revisionPlacement({ section }, setOf(), "failing")).toEqual({
      server: "unavailable",
      browser: "none",
      device: "none",
    });
  });
  it("isolates member routes and channels while clients still require browser full access", () => {
    const route = buildPermissionSet({
      provides: [],
      config: { deployment: [] },
      tables: [],
      permissions: { http: [{ method: "GET", path: "/probe", access: "member" }] },
    });
    expect(revisionPlacement({ section }, route, "available").server).toBe("isolated");
    const channel = buildPermissionSet({
      provides: ["channel@1"],
      config: { deployment: [] },
      tables: [],
    });
    expect(revisionPlacement({ section }, channel, "available").server).toBe("isolated");
    expect(revisionPlacement({ section: withClient }, setOf(), "available").browser).toBe(
      "full-access",
    );
  });
});

it("binds separate super-admin consent for platform credentials to the current review", () => {
  const set = setOf();
  set.permissions.credentialPlacements = [
    {
      platformCredential: true,
      id: "login-app",
      operation: "directory.listMembers",
      scheme: "credential-exchange",
      destination: { kind: "config-url", field: "apiUrl" },
      pathPrefix: "/open-apis/tenant/v2/tenant/query",
      method: "GET",
      placement: { kind: "bearer" },
      purpose: network,
      exchange: {
        destination: { kind: "config-url", field: "apiUrl" },
        path: "/open-apis/auth/v3/tenant_access_token/internal",
        fields: [
          { name: "app_id", configField: "appId" },
          { name: "app_secret", configField: "appSecret" },
        ],
        tokenPath: ["tenant_access_token"],
        expiresInPath: ["expire"],
      },
    },
  ];
  const r = review({ set });
  expect(r.consent).toMatchObject({ kind: "review", reason: expect.stringContaining("login-app") });
  const row = r.display.rows.find((row) => row.platformCredential);
  if (!row) throw new Error("Missing platform credential warning");
  expect(row.en).toContain("Organization calls use a platform credential");
  expect(row.zh).toContain("组织调用将使用平台凭据");
  for (const text of [row.en, row.zh])
    for (const detail of [
      "directory.listMembers",
      "appId",
      "appSecret",
      "GET",
      "apiUrl",
      "/open-apis/tenant/v2/tenant/query",
      "POST",
      "/open-apis/auth/v3/tenant_access_token/internal",
    ])
      expect(text).toContain(detail);
  const ack = { reviewHash: r.hash, realms: r.acknowledge, platformCredentialKeys: [row.key] };
  expect(() => checkAcknowledgement(r, undefined)).toThrow();
  expect(() => checkAcknowledgement(r, { reviewHash: r.hash, realms: r.acknowledge })).toThrow();
  expect(() => checkAcknowledgement(r, { ...ack, reviewHash: "old" })).toThrow();
  expect(() => checkAcknowledgement(r, { ...ack, platformCredentialKeys: ["forged"] })).toThrow();
  expect(() =>
    checkAcknowledgement(r, { ...ack, platformCredentialKeys: [row.key, row.key] }),
  ).toThrow();
  expect(() => checkAcknowledgement(r, ack)).not.toThrow();
  const operator = review({ set, authority: "operator" });
  expect(() => checkAcknowledgement(operator, { ...ack, reviewHash: operator.hash })).toThrow();
});

it("binds Telegram org Bot API consent to the reviewed origin and warns about clear text", () => {
  const set = setOf();
  set.permissions.net = { privateEndpoints: [{ alias: "telegram-api", purpose: network }] };
  set.permissions.channelCredentials = [
    { scheme: "telegram-bot", operation: "channel.verify", purpose: network },
  ];
  const revision = { plugin: "telegram", version: "1.0.0", sha512: sha("tg") };
  const first = review({ set, revision, telegramOrigin: "http://gw.internal" });
  const row = first.display.rows.find((r) => r.platformCredential);
  if (!row) throw new Error("Missing Telegram warning");
  expect(row.en).toContain("http://gw.internal");
  expect(row?.en).toContain("clear text");
  expect(row?.zh).toContain("明文");
  expect(() =>
    checkAcknowledgement(first, { reviewHash: first.hash, realms: first.acknowledge }),
  ).toThrow();
  const next = review({
    set,
    revision,
    telegramOrigin: "https://other.internal",
    own: previousGrant({ revision, keys: first.display.rows.map((r) => r.key) }),
  });
  expect(next.hash).not.toBe(first.hash);
  expect(next.consent.kind).toBe("review");
  expect(next.display.rows.find((r) => r.platformCredential)?.en).not.toContain("clear text");
  expect(() =>
    checkAcknowledgement(next, {
      reviewHash: first.hash,
      realms: first.acknowledge,
      platformCredentialKeys: [row.key],
    }),
  ).toThrow();
});

it("requires a separate acknowledgement per model endpoint and fresh consent for a prefix change", () => {
  const set = setOf();
  set.permissions.net = { privateEndpoints: [{ alias: "llm-gateway", purpose: network }] };
  set.permissions.credentialPlacements = [
    {
      id: "chat",
      operation: "model-provider.stream",
      field: "apiKeys",
      scheme: "bearer",
      placement: { kind: "bearer" },
      method: "POST",
      pathPrefix: "/chat/completions",
      destination: { kind: "model-endpoint", field: "endpoints" },
      purpose: network,
    },
  ];
  const revision = { plugin: "openai-compatible", version: "1.0.0", sha512: sha("oaic") };
  const modelBindings = ["east", "west"].map((endpoint) => ({
    endpoint,
    prefix: "/v1",
    origin: "https://gw.internal",
  }));
  const first = review({ set, revision, modelBindings });
  const keys = first.display.rows.filter((r) => r.platformCredential).map((r) => r.key);
  expect(keys).toHaveLength(2);
  const ack = { reviewHash: first.hash, realms: first.acknowledge, platformCredentialKeys: keys };
  expect(() =>
    checkAcknowledgement(first, { ...ack, platformCredentialKeys: keys.slice(1) }),
  ).toThrow();
  expect(() => checkAcknowledgement(first, ack)).not.toThrow();
  const next = review({
    set,
    revision,
    modelBindings: modelBindings.map((b) => (b.endpoint === "east" ? { ...b, prefix: "/v2" } : b)),
    own: previousGrant({ revision, keys: first.display.rows.map((r) => r.key) }),
  });
  expect(next.hash).not.toBe(first.hash);
  expect(next.consent.kind).toBe("review");
  expect(
    next.display.rows.filter(
      (r) => r.platformCredential && keys.includes(r.key) && r.change !== "withdrawn",
    ),
  ).toHaveLength(1);
});
