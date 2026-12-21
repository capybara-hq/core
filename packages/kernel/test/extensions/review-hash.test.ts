import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { executionDecision } from "../../src/extensions/execution-realm.js";
import { buildPermissionSet, permissionKeys } from "../../src/extensions/permission-set.js";
import { permissionGroups } from "../../src/extensions/permission-view.js";
import {
  fullAccessPurpose,
  grantPurposeRows,
  type ReviewInput,
  reviewDisplay,
  revisionReviewHash,
} from "../../src/extensions/review-hash.js";
import type { RevisionGrant } from "../../src/extensions/revision-grants.js";
import { privateEndpointReview } from "../../src/net/private-endpoints.js";
import { unmarkedProviders } from "../helpers/unmarked-provider.js";

unmarkedProviders();

/**
 * The reviewed display and its hash (plan task 1.2e): stable for the same review, different when
 * anything the approver is shown changes.
 */

const network = { zh: "调用接口", en: "Calls the API" };
const secrets = { zh: "写入密钥", en: "Writes secrets" };
const sha = (seed: string) => createHash("sha512").update(seed).digest("hex");

const setOf = (opts: { secrets?: boolean; warnings?: string; en?: string } = {}) =>
  buildPermissionSet({
    provides: [],
    config: { deployment: [] },
    tables: [],
    permissions: { network: ["api.example.com"], ...(opts.secrets && { secrets: true }) },
    purposes: new Map([
      ["permissions.network:api.example.com", { ...network, ...(opts.en && { en: opts.en }) }],
      ...(opts.secrets ? ([["permissions.secrets", secrets]] as const) : []),
    ]),
    ...(opts.warnings && { warningsDigest: opts.warnings }),
  });

const input = (over: Partial<ReviewInput> = {}): ReviewInput => {
  const set = over.set ?? setOf();
  return {
    revision: { plugin: "p", version: "1.0.0", sha512: sha("1") },
    set,
    host: "available",
    server: true,
    approvalScope: { mode: "all" },
    authority: "super_admin",
    publisher: { evidence: "none" },
    ...over,
  };
};
const hash = (over: Partial<ReviewInput> = {}) => revisionReviewHash(reviewDisplay(input(over)));

const previousOf = (rows: ReturnType<typeof grantPurposeRows>["rows"]): RevisionGrant => ({
  revision: { plugin: "p", version: "0.9.0", sha512: sha("0") },
  generation: 1,
  keys: rows.map((row) => row.key),
  purposes: rows,
  purposesDigest: "0".repeat(64),
  realms: {},
  reviewHash: "review:v1:old",
  approvalScope: { mode: "all" },
  source: "review",
  authority: "super_admin",
  publisher: null,
  publisherEvidence: "none",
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
});

describe("revisionReviewHash", () => {
  it("binds the silent tool separately from its registration and displays its risk and purpose", () => {
    const tool = "permissions.tools:read";
    const silent = "permissions.tools.silent:read";
    const purpose = { zh: "读取事项时无需确认", en: "Read project items without asking" };
    const ordinary = { zh: "读取事项", en: "Read project items" };
    const set = (allow: boolean, text = purpose) =>
      buildPermissionSet({
        provides: [],
        config: { deployment: [] },
        tables: [],
        permissions: { tools: ["read"], ...(allow && { silentTools: ["read"] }) },
        purposes: new Map([[tool, ordinary], ...(allow ? ([[silent, text]] as const) : [])]),
      });
    const review = reviewDisplay(input({ set: set(true) }));
    expect(review.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: tool, family: "permissions.tools", risk: "standard" }),
        expect.objectContaining({
          key: silent,
          family: "permissions.tools.silent",
          risk: "sensitive",
          reason: expect.stringContaining("without asking"),
          ...purpose,
        }),
      ]),
    );
    const groups = (keys: string[]) => permissionGroups(set(true), new Set(keys));
    expect(groups([tool, silent]).map(({ category }) => category)).toEqual([
      "tools",
      "silentTools",
    ]);
    for (const keys of [[], [tool], [tool, silent]]) {
      expect(groups(keys)[1]).toMatchObject({
        category: "silentTools",
        sensitive: true,
        items: ["read"],
        entries: [
          {
            value: "read",
            sensitive: true,
            reason: "silent_tool",
            purpose,
            granted: keys.includes(silent),
          },
        ],
      });
    }
    expect(hash({ set: set(true) })).not.toBe(hash({ set: set(false) }));
    expect(hash({ set: set(true, { ...purpose, en: "Read tasks without asking" }) })).not.toBe(
      hash({ set: set(true) }),
    );
  });

  it("keeps the cloud forcing key on third-party device providers", () => {
    const set = buildPermissionSet({
      provides: ["device-provider@2"],
      config: { deployment: [] },
      tables: [],
      permissions: {},
    });
    expect(reviewDisplay(input({ set })).execution).toMatchObject({
      server: "full-access",
      realms: { server: ["execution.provider.unsupported:device-provider@2:cloud"] },
    });
  });

  it("requires a new review for every Engine name, purpose and catalog change", () => {
    const named = (name: string, en: string) =>
      buildPermissionSet({
        provides: [],
        config: { deployment: [] },
        tables: [],
        permissions: { net: { deviceEngine: [{ name, purpose: { zh: "命令", en } }] } },
      });
    const set = named("docker", "Run");
    const display = reviewDisplay(input({ set }));
    expect(display.catalog).toBe(20);
    expect(hash({ set })).not.toBe(revisionReviewHash({ ...display, catalog: 19 }));
    expect(hash({ set })).not.toBe(hash({ set: named("other", "Run") }));
    expect(hash({ set })).not.toBe(hash({ set: named("docker", "Execute") }));
  });

  it("binds a private endpoint alias and its purpose, never the alias's configured origin", () => {
    const store = { zh: "访问内部存储", en: "Reach the internal store" };
    const aliased = (alias: string, purpose = store) =>
      buildPermissionSet({
        provides: [],
        config: { deployment: [] },
        tables: [],
        permissions: { net: { privateEndpoints: [{ alias, purpose }] } },
      });
    const base = hash({ set: aliased("object-store") });
    // another purpose or another alias is another review
    expect(hash({ set: aliased("object-store", { ...store, en: "Reach the bucket" }) })).not.toBe(
      base,
    );
    expect(hash({ set: aliased("s3-store") })).not.toBe(base);
    // the origin an operator configures is shown beside the review but is no input of its hash
    const keys = permissionKeys(aliased("object-store"));
    const shown = (origin: string) =>
      privateEndpointReview("p", keys, { "object-store": { origin, plugins: ["p"] } });
    expect(shown("http://a.internal:9000")).not.toEqual(shown("http://b.internal:9000"));
    const display = reviewDisplay(input({ set: aliased("object-store") }));
    expect(JSON.stringify(display)).not.toMatch(/internal:9000/);
    expect(revisionReviewHash(display)).toBe(base);
  });

  it("is stable for the same review, whatever the order of named orgs", () => {
    expect(hash()).toMatch(/^review:v1:[0-9a-f]{64}$/);
    expect(hash()).toBe(hash());
    expect(hash({ approvalScope: { mode: "named", orgs: ["b", "a", "a"] } })).toBe(
      hash({ approvalScope: { mode: "named", orgs: ["a", "b"] } }),
    );
  });

  it.each<[string, Partial<ReviewInput>]>([
    ["the revision digest", { revision: { plugin: "p", version: "1.0.0", sha512: sha("2") } }],
    ["a purpose string", { set: setOf({ en: "Calls the API." }) }],
    ["a new key", { set: setOf({ secrets: true }) }],
    ["the migration warnings", { set: setOf({ warnings: "abc" }) }],
    ["the org scope", { approvalScope: { mode: "optional" } }],
    ["the named orgs", { approvalScope: { mode: "named", orgs: ["a"] } }],
    ["the authority", { authority: "operator" }],
    ["the publisher evidence", { publisher: { evidence: "pin_only" } }],
    ["the attestation digest", { evidenceDigest: "e".repeat(64) }],
    ["the host isolation", { host: "not_configured" }],
    ["a client entry", { client: {} }],
  ])("changes with %s", (_name, over) => {
    expect(hash(over)).not.toBe(hash());
  });

  it("changes when the config schema leaves the isolated subset", () => {
    const set = buildPermissionSet({
      provides: [],
      config: { deployment: [{ path: "apiKey", secret: false }] },
      tables: [],
      permissions: {},
      purposes: new Map([["config.deployment:apiKey", network]]),
    });
    expect(hash({ set, configSchemaIsolatable: false })).not.toBe(hash({ set }));
  });

  it("changes when the previous grant's revocations change", () => {
    const rows = grantPurposeRows(
      setOf(),
      executionDecision({ keys: [], server: true, host: "available" }),
    ).rows;
    const previous = previousOf(rows);
    expect(
      hash({
        previous: {
          ...previous,
          state: "partially_revoked",
          disabledKeys: ["permissions.network:api.example.com"],
        },
      }),
    ).not.toBe(hash({ previous }));
  });

  it("changes with the previous approval", () => {
    const rows = grantPurposeRows(
      setOf(),
      executionDecision({ keys: [], server: true, host: "available" }),
    ).rows;
    expect(hash({ previous: previousOf(rows) })).not.toBe(hash());
  });
});

describe("reviewDisplay", () => {
  it("marks a key the previous grant revoked as regranted, never retained", () => {
    const set = setOf({ secrets: true });
    const rows = grantPurposeRows(
      set,
      executionDecision({ keys: permissionKeys(set), server: true, host: "available" }),
    ).rows;
    const previous = {
      ...previousOf(rows),
      state: "partially_revoked" as const,
      disabledKeys: ["permissions.secrets"],
    };
    const display = reviewDisplay(input({ set, previous }));
    expect(display.rows.find((row) => row.key === "permissions.secrets")?.change).toBe("regranted");
    expect(display.rows.some((row) => row.key === "execution.full-access:server")).toBe(false);
    expect(display.execution.server).toBe("isolated");
  });

  it("shows each row with its risk and change against the previous approval", () => {
    const set = setOf({ secrets: true, en: "Calls the API now" });
    const previous = previousOf([
      { key: "permissions.network:api.example.com", ...network },
      { key: "permissions.storage", zh: "存储", en: "Stores" },
    ]);
    const display = reviewDisplay(input({ set, previous }));
    expect(display.rows.find((row) => row.key === "permissions.secrets")?.reason).toEqual(
      expect.any(String),
    );
    expect(display.rows.map((row) => [row.key, row.change, row.risk])).toEqual([
      ["permissions.network:api.example.com", "purpose_changed", "sensitive"],
      ["permissions.secrets", "added", "sensitive"],
    ]);
    expect(display.removed).toEqual(["permissions.storage"]);
    expect(display.execution).toEqual({
      kind: "code",
      server: "isolated",
      browser: "none",
      device: "none",
      realms: {},
      confirmable: true,
    });
    expect(display.previous).toEqual({
      revision: previous.revision,
      generation: 1,
      reviewHash: "review:v1:old",
      state: "approved",
      disabledKeys: [],
      retiredKeys: [],
      retiredForcing: {},
      realms: {},
      approvalScope: { mode: "all", orgs: [] },
      publisher: { evidence: "none", identity: null },
    });
  });

  describe("full-access rows against the forcing keys the previous grant still serves", () => {
    const server = "execution.full-access:server";
    const provider = "execution.provider.unsupported:model-provider@999";
    const modelSet = buildPermissionSet({
      provides: ["model-provider@999"],
      config: { deployment: [] },
      tables: [],
      permissions: {},
      purposes: new Map([
        ["provides:model-provider@999", { zh: "提供模型", en: "Provides models" }],
      ]),
    });
    const previousFor = (over: Partial<RevisionGrant> = {}): RevisionGrant => {
      const rows = grantPurposeRows(modelSet, { fullAccess: { server: [provider] } }).rows;
      return { ...previousOf(rows), realms: { server: [provider] }, ...over };
    };
    const changeOf = (host: ReviewInput["host"], previous: RevisionGrant) =>
      reviewDisplay(input({ set: modelSet, host, previous })).rows.find((row) => row.key === server)
        ?.change;

    it("keeps the row retained when the forcing keys are covered", () => {
      expect(changeOf("available", previousFor())).toBe("retained");
    });

    it("keeps the row retained when the forcing keys shrink", () => {
      expect(
        changeOf("available", previousFor({ realms: { server: [provider, "host.no-isolation"] } })),
      ).toBe("retained");
    });

    it("marks a revoked full-access key coming back as regranted, not broadened", () => {
      const previous = previousFor({ state: "partially_revoked", disabledKeys: [server] });
      expect(changeOf("not_configured", previous)).toBe("regranted");
      expect(changeOf("available", previous)).toBe("regranted");
    });

    it("marks the row broadened when a new forcing key joins (host.no-isolation)", () => {
      expect(changeOf("not_configured", previousFor())).toBe("broadened");
    });

    it("marks a retired forcing key coming back as broadened, never retained", () => {
      const previous = previousFor({
        realms: { server: [provider, "host.no-isolation"] },
        retiredForcing: { server: ["host.no-isolation"] },
      });
      expect(changeOf("not_configured", previous)).toBe("broadened");
      const display = reviewDisplay(input({ set: modelSet, host: "not_configured", previous }));
      expect(display.previous?.realms).toEqual({ server: [provider] });
      expect(display.previous?.retiredForcing).toEqual({ server: ["host.no-isolation"] });
    });

    it("shows the previous grant's scope and publisher", () => {
      const identity = { issuer: "https://token.actions.githubusercontent.com", identity: "x" };
      const display = reviewDisplay(
        input({
          set: modelSet,
          previous: previousFor({
            approvalScope: { mode: "named", orgs: ["b", "a"] },
            publisher: identity,
            publisherEvidence: "verified",
          }),
        }),
      );
      expect(display.previous).toMatchObject({
        approvalScope: { mode: "named", orgs: ["a", "b"] },
        publisher: { evidence: "verified", identity },
      });
    });
  });

  it("binds the migration warnings and the full-access rows the kernel writes", () => {
    const set = setOf({ warnings: "abc" });
    const decision = executionDecision({
      keys: permissionKeys(set),
      server: true,
      host: "not_configured",
    });
    const { rows, missing } = grantPurposeRows(set, decision);
    expect(missing).toEqual([]);
    expect(rows.map((row) => row.key)).toEqual([
      "execution.full-access:server",
      "migration.warnings:abc",
      "permissions.network:api.example.com",
    ]);
    expect(rows[0]).toEqual(fullAccessPurpose("server"));
    // one fixed sentence per realm: shrinking forcing keys keeps the row identical for continuity
    expect(fullAccessPurpose("server").en).not.toContain("host.no-isolation");
  });

  it("shows raw egress with its purpose as server full access, its forcing key", () => {
    const purpose = { zh: "WebSocket 长连接", en: "WebSocket long connection" };
    const set = buildPermissionSet({
      provides: [],
      config: { deployment: [] },
      tables: [],
      permissions: { fullAccess: { rawEgress: { purpose } } },
    });
    const display = reviewDisplay(input({ set }));
    expect(display.missingPurposes).toEqual([]);
    expect(display.execution.server).toBe("full-access");
    expect(display.execution.realms).toEqual({ server: ["permissions.fullaccess.rawegress"] });
    expect(display.rows.map((row) => [row.key, row.risk, row.en])).toEqual([
      ["execution.full-access:server", "fullAccess", fullAccessPurpose("server").en],
      ["permissions.fullaccess.rawegress", "fullAccess", purpose.en],
    ]);
    // the purpose is part of what the approver confirms
    const other = buildPermissionSet({
      provides: [],
      config: { deployment: [] },
      tables: [],
      permissions: { fullAccess: { rawEgress: { purpose: { ...purpose, en: "Other" } } } },
    });
    expect(hash({ set })).not.toBe(hash({ set: other }));
  });

  it("lists declarations without a purpose", () => {
    const set = buildPermissionSet({
      provides: [],
      config: { deployment: [] },
      tables: [],
      permissions: { network: ["api.example.com"] },
    });
    expect(reviewDisplay(input({ set })).missingPurposes).toEqual([
      "permissions.network:api.example.com",
    ]);
  });
});
