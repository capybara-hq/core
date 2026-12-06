import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildPermissionSet } from "../../src/extensions/permission-set.js";
import {
  continuityReviewHash,
  purposeRowsOf,
  resolveRevisionGrant,
  scopeWider,
  warningsPurpose,
} from "../../src/extensions/revision-approvals.js";
import type { RevisionGrant } from "../../src/extensions/revision-grants.js";

/**
 * The admission decision of plan tasks 1.2b and 1.5a, as a pure function: each revision resolves
 * against its own live grant (never an older or newer version's); `wouldServe` is what admission
 * does with it.
 */

const network = { zh: "调用接口", en: "Calls the API" };
const storage = { zh: "存储附件", en: "Stores attachments" };
const sha = (seed: string) => createHash("sha512").update(seed).digest("hex");

const setOf = (purposes: Record<string, { zh: string; en: string }>) =>
  buildPermissionSet({
    provides: [],
    config: { deployment: [] },
    tables: [],
    permissions: { network: ["api.example.com"], storage: true },
    purposes: new Map(Object.entries(purposes)),
  });
const complete = setOf({
  "permissions.network:api.example.com": network,
  "permissions.storage": storage,
});
const KEYS = ["permissions.network:api.example.com", "permissions.storage"];

const grantOf = (version: string, over: Partial<RevisionGrant> = {}): RevisionGrant => ({
  revision: { plugin: "p", version, sha512: sha(version) },
  generation: 1,
  keys: KEYS,
  purposes: [
    { key: KEYS[0] as string, ...network },
    { key: KEYS[1] as string, ...storage },
  ],
  purposesDigest: "0".repeat(64),
  realms: {},
  reviewHash: "r",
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
  approvedBy: "admin",
  approvedAt: new Date(0),
  stateChangedBy: null,
  stateChangedAt: null,
  ...over,
});

const resolve = resolveRevisionGrant;

const withWarnings = (digest: string) =>
  buildPermissionSet({
    provides: [],
    config: { deployment: [] },
    tables: [],
    permissions: { network: ["api.example.com"], storage: true },
    purposes: new Map([
      ["permissions.network:api.example.com", network],
      ["permissions.storage", storage],
    ]),
    warningsDigest: digest,
  });

const revision = (version: string, sha512: string | null = sha(version)) => ({
  plugin: "p",
  version,
  sha512,
});

describe("resolveRevisionGrant", () => {
  it("serves a revision whose own grant covers every key", () => {
    expect(
      resolve({
        revision: revision("1.0.0"),
        set: complete,
        required: false,
        own: grantOf("1.0.0"),
        approved: undefined,
      }),
    ).toMatchObject({ status: "granted", generation: 1, refusedKeys: [], wouldServe: true });
  });

  it("serves the rest and lists the revoked and retired keys of a partially revoked grant", () => {
    const decision = resolve({
      revision: revision("1.0.0"),
      set: complete,
      required: false,
      own: grantOf("1.0.0", { state: "partially_revoked", disabledKeys: ["permissions.storage"] }),
      approved: undefined,
    });
    expect(decision).toMatchObject({
      status: "partially_revoked",
      refusedKeys: ["permissions.storage"],
      wouldServe: true,
    });
    expect(
      resolve({
        revision: revision("1.0.0"),
        set: complete,
        required: false,
        own: grantOf("1.0.0", { retiredKeys: [KEYS[0] as string] }),
        approved: undefined,
      }).refusedKeys,
    ).toEqual([KEYS[0]]);
  });

  it("does not serve a revision without a grant of its own", () => {
    expect(
      resolve({
        revision: revision("1.0.0"),
        set: complete,
        required: true,
        own: undefined,
        approved: undefined,
      }),
    ).toMatchObject({ status: "missing_grant", required: true, wouldServe: false });
  });

  it("asks to republish with purposes when keys lack them", () => {
    expect(
      resolve({
        revision: revision("1.0.0"),
        set: setOf({ "permissions.storage": storage }),
        required: false,
        own: undefined,
        approved: undefined,
      }),
    ).toMatchObject({
      status: "missing_purposes",
      missingPurposes: ["permissions.network:api.example.com"],
      wouldServe: false,
    });
  });

  it("reports an unknown digest until the backfill records the sha512", () => {
    expect(
      resolve({
        revision: revision("1.0.0", null),
        set: complete,
        required: false,
        own: undefined,
        approved: undefined,
      }),
    ).toMatchObject({ status: "unknown_digest", wouldServe: false });
  });

  it("never inherits another version's grant: an upgrade or a rollback waits for its own", () => {
    for (const version of ["2.0.0", "0.9.0"]) {
      expect(
        resolve({
          revision: revision(version),
          set: complete,
          required: false,
          own: undefined,
          approved: grantOf("1.0.0"),
        }),
      ).toMatchObject({
        status: "missing_grant",
        wouldServe: false,
        continuity: "continuity needs the same verified publisher",
      });
    }
  });

  it("explains why the approved revision's grant would not continue", () => {
    expect(
      resolve({
        revision: revision("2.0.0"),
        set: complete,
        required: false,
        own: undefined,
        approved: grantOf("1.0.0", {
          state: "partially_revoked",
          disabledKeys: [KEYS[1] as string],
        }),
      }).continuity,
    ).toBe("permissions.storage is not served by the grant it continues");
  });
});

describe("full access, scope and realms (plan task 1.3a)", () => {
  it("waits for an acknowledged review when full access is needed and there is no grant", () => {
    expect(
      resolve({
        revision: revision("1.0.0"),
        set: complete,
        required: false,
        own: undefined,
        approved: undefined,
        fullAccess: true,
      }),
    ).toMatchObject({ status: "awaiting_acknowledgement", wouldServe: false });
  });

  it("reports an item scope wider than the grant's, and serves under the grant", () => {
    const own = grantOf("1.0.0", { approvalScope: { mode: "optional" } });
    const base = { revision: revision("1.0.0"), set: complete, required: false, own };
    expect(resolve({ ...base, approved: undefined, itemScope: { mode: "all" } })).toMatchObject({
      status: "scope_exceeds_grant",
      wouldServe: true,
    });
    expect(
      resolve({ ...base, approved: undefined, itemScope: { mode: "optional" } }),
    ).toMatchObject({ status: "granted" });
  });

  it("does not serve a realm its own grant does not cover", () => {
    const decision = resolve({
      revision: revision("1.0.0"),
      set: complete,
      required: false,
      own: grantOf("1.0.0"),
      approved: undefined,
      uncovered: { server: ["host.no-isolation"], device: [] },
    });
    expect(decision).toMatchObject({
      status: "realm_uncovered",
      wouldServe: false,
      uncoveredForcing: { server: ["host.no-isolation"] },
    });
    expect(
      resolve({
        revision: revision("1.0.0"),
        set: complete,
        required: false,
        own: grantOf("1.0.0"),
        approved: undefined,
        uncovered: { server: [] },
      }).status,
    ).toBe("granted");
  });

  it("orders scopes all ⊇ optional ⊇ named, named by its orgs", () => {
    expect(scopeWider({ mode: "all" }, { mode: "optional" })).toBe(true);
    expect(scopeWider({ mode: "optional" }, { mode: "all" })).toBe(false);
    expect(scopeWider({ mode: "optional" }, { mode: "named", orgs: ["a"] })).toBe(true);
    expect(scopeWider({ mode: "named", orgs: ["a", "b"] }, { mode: "named", orgs: ["a"] })).toBe(
      true,
    );
    expect(scopeWider({ mode: "named", orgs: ["a"] }, { mode: "named", orgs: ["a", "b"] })).toBe(
      false,
    );
  });
});

describe("migration warnings, keys and automatic grants", () => {
  it("binds the warnings digest with a kernel-written purpose and serves a grant that has it", () => {
    const set = withWarnings("abc");
    const { rows, missing } = purposeRowsOf(set);
    expect(missing).toEqual([]);
    expect(rows.find((row) => row.key === "migration.warnings:abc")).toEqual(
      warningsPurpose("migration.warnings:abc"),
    );
    const own = grantOf("1.0.0", {
      keys: rows.map((row) => row.key),
      purposes: rows,
    });
    expect(
      resolve({ revision: revision("1.0.0"), set, required: false, own, approved: undefined }),
    ).toMatchObject({ status: "granted", refusedKeys: [], ungrantedKeys: [] });
  });

  it("refuses continuity when the migration warnings changed", () => {
    const before = purposeRowsOf(withWarnings("abc")).rows;
    const approved = grantOf("1.0.0", { keys: before.map((row) => row.key), purposes: before });
    expect(
      resolve({
        revision: revision("2.0.0"),
        set: withWarnings("def"),
        required: false,
        own: undefined,
        approved,
      }).continuity,
    ).toBe("migration.warnings:def is not served by the grant it continues");
  });

  it("waits for a review when the grant never had a key, telling it from revoked keys (required too)", () => {
    const decision = resolve({
      revision: revision("1.0.0"),
      set: complete,
      required: true,
      own: grantOf("1.0.0", {
        keys: [KEYS[0] as string],
        purposes: [{ key: KEYS[0] as string, ...network }],
        state: "partially_revoked",
        disabledKeys: [KEYS[0] as string],
      }),
      approved: undefined,
    });
    expect(decision).toMatchObject({
      status: "missing_grant",
      required: true,
      refusedKeys: [KEYS[0]],
      ungrantedKeys: [KEYS[1]],
      wouldServe: false,
    });
    // only revoked keys: the rest of the revision keeps serving
    expect(
      resolve({
        revision: revision("1.0.0"),
        set: complete,
        required: true,
        own: grantOf("1.0.0", { state: "partially_revoked", disabledKeys: [KEYS[0] as string] }),
        approved: undefined,
      }),
    ).toMatchObject({ status: "partially_revoked", refusedKeys: [KEYS[0]], wouldServe: true });
  });

  it("refuses a live auto grant where automatic approval is not valid, and serves it elsewhere", () => {
    const own = grantOf("1.0.0", { source: "auto", authority: "auto" });
    const input = {
      revision: revision("1.0.0"),
      set: complete,
      required: true,
      own,
      approved: undefined,
    };
    expect(resolve(input)).toMatchObject({ status: "granted", wouldServe: true });
    expect(
      resolve({ ...input, autoRefused: "extensionPermissions.autoApprove is refused" }),
    ).toMatchObject({ status: "auto_refused", generation: 1, wouldServe: false });
    // a continuation of an auto grant carries its authority: refused the same way
    expect(
      resolve({
        ...input,
        own: grantOf("1.0.0", { source: "continuity", authority: "auto" }),
        autoRefused: "refused",
      }),
    ).toMatchObject({ status: "auto_refused", wouldServe: false });
    // a person's grant is unaffected
    expect(resolve({ ...input, own: grantOf("1.0.0"), autoRefused: "refused" })).toMatchObject({
      status: "granted",
      wouldServe: true,
    });
  });
});

describe("purposeRowsOf", () => {
  it("returns one row per key with a purpose and lists the rest", () => {
    expect(purposeRowsOf(setOf({ "permissions.storage": storage }))).toEqual({
      rows: [{ key: "permissions.storage", ...storage }],
      missing: ["permissions.network:api.example.com"],
    });
  });
});

describe("continuityReviewHash", () => {
  it("binds the candidate, its purposes and the exact source generation", () => {
    const source = grantOf("1.0.0");
    const rows = source.purposes;
    const base = continuityReviewHash(source, revision("2.0.0") as never, rows);
    expect(base).toMatch(/^continuity:[0-9a-f]{64}$/);
    expect(
      continuityReviewHash({ ...source, generation: 2 }, revision("2.0.0") as never, rows),
    ).not.toBe(base);
    expect(continuityReviewHash(source, revision("2.1.0") as never, rows)).not.toBe(base);
  });
});
