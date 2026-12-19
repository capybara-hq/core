import { describe, expect, it } from "vitest";
import {
  fullAccessAcknowledgement,
  type PermissionReviewRow,
  permissionReviewModel,
  permissionUpgradeDiff,
  type ReviewRealm,
  type RevisionPermissionReview,
  shortKey,
} from "../src/lib/permission-review";

/** The confirm page's view model (option A, #1512): realms with reasons, tiers grouped. */

const row = (
  key: string,
  family: string,
  risk: PermissionReviewRow["risk"],
  en = "Drives the browser",
): PermissionReviewRow => ({
  key,
  family,
  zh: en,
  en,
  risk,
  reason: null,
  change: "added",
});

const review = (
  rows: PermissionReviewRow[],
  realms: RevisionPermissionReview["display"]["execution"]["realms"],
): RevisionPermissionReview => ({
  hash: `review:v1:${"1".repeat(64)}`,
  acknowledge: Object.keys(realms) as RevisionPermissionReview["acknowledge"],
  display: {
    rows,
    missingPurposes: [],
    unknownKeys: [],
    removed: [],
    execution: { realms },
    approvalScope: { mode: "optional", orgs: [] },
    publisher: { evidence: "none" },
    previous: null,
  },
});

describe("permissionReviewModel", () => {
  it("groups by family and identical purpose, folds standard and leaves the full-access rows out", () => {
    const r = review(
      [
        row("execution.full-access:server", "execution.full-access", "fullAccess"),
        row("permissions.tools:browser_click", "permissions.tools", "standard"),
        row("permissions.tools:browser_type", "permissions.tools", "standard"),
        row("permissions.tools:browser_shot", "permissions.tools", "standard", "Takes screenshots"),
        row("permissions.http:POST /ui/stream-ticket", "permissions.http", "sensitive", "Streams"),
        row("permissions.http:GET /ui/state", "permissions.http", "sensitive", "Streams"),
      ],
      { server: ["permissions.http:POST /ui/stream-ticket", "permissions.http:GET /ui/state"] },
    );
    const model = permissionReviewModel(r);
    expect(model.attention.map((t) => t.risk)).toEqual(["sensitive"]);
    expect(model.attention[0]?.groups).toEqual([
      {
        family: "permissions.http",
        zh: "Streams",
        en: "Streams",
        reason: null,
        keys: ["POST /ui/stream-ticket", "GET /ui/state"],
      },
    ]);
    const standard = model.quiet[0];
    expect(standard).toMatchObject({ risk: "standard", count: 3, purposes: 2 });
    expect(standard?.groups.map((g) => g.keys)).toEqual([
      ["browser_click", "browser_type"],
      ["browser_shot"],
    ]);
  });

  it("names where each realm runs and counts the forcing keys by family", () => {
    const r = review(
      [
        row("permissions.http:GET /a", "permissions.http", "sensitive"),
        row("permissions.http:GET /b", "permissions.http", "sensitive"),
      ],
      {
        server: [
          "host.no-isolation",
          "execution.provider.unsupported:context@1",
          "execution.identity.unsupported",
          "permissions.http:GET /a",
          "permissions.http:GET /b",
        ],
      },
    );
    const [server, browser] = permissionReviewModel(r, {
      server: "full-access",
      browser: "none",
      device: "none",
    }).realms;
    expect(server).toEqual({
      realm: "server",
      placement: "full-access",
      reasons: [
        { kind: "host" },
        { kind: "provider", point: "context@1" },
        { kind: "identity" },
        { kind: "family", family: "permissions.http", count: 2 },
      ],
    });
    expect(browser).toEqual({ realm: "browser", placement: "none", reasons: [] });
  });

  it("lists the device only with full access; without a live placement reads the display's", () => {
    const realms = permissionReviewModel(review([], {})).realms;
    expect(realms.map((r) => [r.realm, r.placement])).toEqual([
      ["server", "none"],
      ["browser", "none"],
    ]);
    const device = permissionReviewModel(
      review([], { device: ["permissions.deviceaccess.host:svc"] }),
    ).realms;
    expect(device.map((r) => r.realm)).toEqual(["server", "browser", "device"]);
  });

  it("names each device host service instead of counting its family (5.1e PR 4b)", () => {
    const device = permissionReviewModel(
      review([], {
        device: ["permissions.deviceaccess.host:agents", "permissions.deviceaccess.host:indexer"],
      }),
    ).realms.find((r) => r.realm === "device");
    expect(device?.reasons).toEqual([
      { kind: "hostService", service: "agents" },
      { kind: "hostService", service: "indexer" },
    ]);
    // a server forcing key with the same prefix is not a device host service
    const server = permissionReviewModel(
      review([], { server: ["permissions.deviceaccess.host:agents"] }),
    ).realms.find((r) => r.realm === "server");
    expect(server?.reasons).toEqual([
      { kind: "family", family: "permissions.deviceaccess.host", count: 1 },
    ]);
  });

  it("binds the full-access acknowledgement to the review's hash and every realm", () => {
    const r = review([], { server: [], device: [] });
    const ack = { reviewHash: r.hash, realms: ["server", "device"] as ReviewRealm[] };
    expect(fullAccessAcknowledgement(r, ack)).toEqual(ack);
    expect(
      fullAccessAcknowledgement(r, { ...ack, reviewHash: `review:v1:${"2".repeat(64)}` }),
    ).toBe(undefined);
    expect(fullAccessAcknowledgement(r, { ...ack, realms: ["server"] })).toBe(undefined);
  });

  it("displays withdrawn permissions in the changes and excludes them from the serving tiers", () => {
    const server = {
      ...row("execution.full-access:server", "execution.full-access", "fullAccess"),
      change: "withdrawn" as const,
    };
    const secrets = {
      ...row("permissions.secrets", "permissions.secrets", "sensitive"),
      change: "withdrawn" as const,
    };
    const r = review([server, secrets], {});
    r.display.previous = {
      approvalScope: { mode: "named", orgs: ["a"] },
      publisher: { evidence: "none" },
    };
    const model = permissionReviewModel(r, {
      server: "full-access",
      browser: "none",
      device: "none",
    });
    expect(model.realms[0]).toMatchObject({ realm: "server", placement: "unavailable" });
    expect(model.attention).toEqual([]);
    expect(permissionUpgradeDiff(r.display)).toMatchObject({
      withdrawn: [server, secrets],
      broadened: [],
    });
  });

  it("shortKey drops the family prefix only", () => {
    expect(shortKey("permissions.tools:browser_click")).toBe("browser_click");
    expect(shortKey("permissions.http:POST /a:b")).toBe("POST /a:b");
    expect(shortKey("permissions.secrets")).toBe("permissions.secrets");
  });
});
