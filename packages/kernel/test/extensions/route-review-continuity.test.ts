import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineExtension, type HttpPermission } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computePermissionSet, permissionKeys } from "../../src/extensions/permission-set.js";
import { permissionGroups, reviewHash } from "../../src/extensions/permission-view.js";
import { purposeRowsOf } from "../../src/extensions/revision-approvals.js";
import {
  type ContinuationCandidate,
  continuityProblem,
  type RevisionGrant,
} from "../../src/extensions/revision-grants.js";

/**
 * A route's permission key is its method, path and access (coordinator decision B, plan task
 * 3.2c): its other facts (surfaces, response mode, headers, limits) are bound to the revision,
 * enforced by the kernel and shown in the review, but a revision changing only them continues its
 * predecessor's grant; a revision changing a route's access never does.
 */

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "route-review-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const purpose = { zh: "看板的卡片数据", en: "The board's card data" };
const PUBLISHER = { kind: "npm", name: "@acme/board" };

/** A board extension: the embed page `board` and its data route `/ui/cards` as given. */
const board = (cards: HttpPermission & { purpose: typeof purpose }) =>
  computePermissionSet(
    defineExtension({
      name: "board",
      version: "1.0.0",
      sdk: "^0.1.0-rc.0",
      provides: [],
      ui: [
        {
          id: "board",
          title: { zh: "看板", en: "Board" },
          slot: "org.page",
          kind: "embed",
          path: "/ui/board",
        },
      ],
      permissions: {
        http: [{ method: "GET", path: "/ui/board", access: "public", purpose }, cards],
        ui: { embeds: ["board"] },
      },
      setup() {},
    }),
    dir,
  );

/** The live grant of a reviewed revision with `set`'s keys and purposes. */
const grantOf = (set: Awaited<ReturnType<typeof board>>) =>
  ({
    keys: permissionKeys(set),
    purposes: purposeRowsOf(set).rows,
    disabledKeys: [],
    retiredKeys: [],
    realms: {},
    retiredForcing: {},
    approvalScope: { mode: "all" },
    publisher: PUBLISHER,
    publisherEvidence: "verified",
  }) as unknown as RevisionGrant;

const candidateOf = (set: Awaited<ReturnType<typeof board>>) =>
  ({
    purposes: purposeRowsOf(set).rows,
    realms: {},
    approvalScope: { mode: "all" },
    publisher: { evidence: "verified", identity: PUBLISHER },
  }) as unknown as ContinuationCandidate;

describe("route facts and access in reviews and grant continuity", () => {
  it("a revision changing only a route's facts keeps its keys and continues the grant", async () => {
    const before = await board({
      method: "GET",
      path: "/ui/cards",
      access: "embed",
      surfaces: ["board"],
      purpose,
    });
    const after = await board({
      method: "GET",
      path: "/ui/cards",
      access: "embed",
      surfaces: ["board"],
      response: "stream",
      headers: ["x-board-version"],
      limits: { perMinute: 30, streamSeconds: 600 },
      purpose,
    });
    expect(permissionKeys(after)).toEqual(permissionKeys(before));
    expect(reviewHash(after)).toBe(reviewHash(before));
    expect(continuityProblem(grantOf(before), candidateOf(after))).toBeUndefined();
    // the review still shows them beside the route
    const route = permissionGroups(after)
      .find((g) => g.category === "embedRoutes")
      ?.entries.find((e) => e.value === "GET /ui/cards (embed)")?.route;
    expect(route).toEqual({
      access: "embed",
      surfaces: ["board"],
      response: "stream",
      headers: ["x-board-version"],
      limits: { perMinute: 30, streamSeconds: 600 },
    });
  });

  it("a revision changing a route's access does not continue the grant: it goes to review", async () => {
    const embed = await board({
      method: "GET",
      path: "/ui/cards",
      access: "embed",
      surfaces: ["board"],
      purpose,
    });
    for (const access of ["public", "member"] as const) {
      const changed = await board({ method: "GET", path: "/ui/cards", access, purpose });
      expect(permissionKeys(changed)).not.toEqual(permissionKeys(embed));
      expect(continuityProblem(grantOf(embed), candidateOf(changed))).toBe(
        `permissions.http.${access}:GET /ui/cards is not served by the grant it continues`,
      );
    }
  });

  it("marks a route whose response mode differs from the approved revision's (#1856 L3)", async () => {
    const set = await board({
      method: "GET",
      path: "/ui/cards",
      access: "embed",
      surfaces: ["board"],
      response: "stream",
      purpose,
    });
    const route = (approved?: Map<string, string>) =>
      permissionGroups(set, undefined, approved)
        .find((g) => g.category === "embedRoutes")
        ?.entries.find((e) => e.value === "GET /ui/cards (embed)")?.route;
    const key = "permissions.http.embed:GET /ui/cards";
    expect(route(new Map([[key, "unary"]]))?.responseChanged).toEqual({ from: "unary" });
    // the same mode, no approved revision, or another key: nothing marked
    expect(route(new Map([[key, "stream"]]))).not.toHaveProperty("responseChanged");
    expect(route()).not.toHaveProperty("responseChanged");
    expect(route(new Map([["permissions.http.public:GET /ui/cards", "unary"]]))).not.toHaveProperty(
      "responseChanged",
    );
  });
});
