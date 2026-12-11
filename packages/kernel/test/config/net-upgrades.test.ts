import { describe, expect, it } from "vitest";
import { resolveConfig } from "../../src/config/load.js";
import { OrgCapacityOverride } from "../../src/extensions/isolated/capacity-overrides.schemas.js";
import { privateEndpointEngineProblem } from "../../src/net/private-endpoints.js";

// net.upgrades and the upgrade fields of net.privateEndpoints (plan task 3.1c): the defaults,
// existing aliases unchanged, and the load-time refusals.

const base = {
  db: { url: "postgres://u:p@localhost/db" },
  redis: { url: "redis://localhost:6379" },
  masterKey: Buffer.alloc(32, 1).toString("base64"),
};
const alias = (over: Record<string, unknown> = {}) => ({
  origin: "http://engine.internal:2375",
  plugins: ["device-docker"],
  ...over,
});
const withAlias = (over: Record<string, unknown>) =>
  resolveConfig({ ...base, net: { privateEndpoints: { engine: alias(over) } } }, {});
const refusal = (load: () => unknown): string => {
  try {
    load();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("the configuration loaded");
};

describe("net.upgrades", () => {
  it("defaults to the plan's caps", () => {
    expect(resolveConfig(base, {}).net.upgrades).toEqual({
      handshakeTimeoutMs: 10_000,
      idleSeconds: 300,
      pingSeconds: 30,
      maxMessageBytes: 1024 * 1024,
      perInstancePerOrg: 16,
      perExtension: 32,
      perOrg: 64,
      bytesPerMinutePerExtension: 64 * 1024 * 1024,
    });
  });

  it("is read from the environment", () => {
    const c = resolveConfig(base, {
      CAPYBARA_NET__UPGRADES__PER_ORG: "8",
      CAPYBARA_NET__UPGRADES__IDLE_SECONDS: "60",
    });
    expect(c.net.upgrades.perOrg).toBe(8);
    expect(c.net.upgrades.idleSeconds).toBe(60);
  });

  it("refuses out-of-range caps", () => {
    expect(refusal(() => resolveConfig({ ...base, net: { upgrades: { perOrg: 0 } } }, {}))).toMatch(
      /net\.upgrades\.perOrg/,
    );
  });
});

describe("net.privateEndpoints operations, upgradeTokens and limits", () => {
  it("keeps an existing alias a fetch-only alias", () => {
    const c = withAlias({});
    expect(c.net.privateEndpoints.engine?.operations).toEqual(["fetch"]);
    expect(c.net.privateEndpoints.engine?.upgradeTokens).toBeUndefined();
    expect(c.net.privateEndpoints.engine?.limits).toBeUndefined();
  });

  it("loads an upgrade alias with its tokens and limits", () => {
    const c = withAlias({
      operations: ["fetch", "upgrade"],
      upgradeTokens: ["tcp"],
      limits: { maxConnections: 4, maxBytesIn: 1_000_000, idleSeconds: 60 },
    });
    expect(c.net.privateEndpoints.engine).toMatchObject({
      operations: ["fetch", "upgrade"],
      upgradeTokens: ["tcp"],
      limits: { maxConnections: 4, maxBytesIn: 1_000_000, idleSeconds: 60 },
    });
  });

  it("refuses an unknown or repeated operation", () => {
    expect(refusal(() => withAlias({ operations: ["connect"] }))).toMatch(
      /net\.privateEndpoints\.engine\.operations/,
    );
    expect(refusal(() => withAlias({ operations: ["fetch", "fetch"] }))).toMatch(
      /must not repeat an operation/,
    );
  });

  it("requires upgradeTokens exactly for an upgrade alias", () => {
    expect(refusal(() => withAlias({ operations: ["upgrade"] }))).toMatch(
      /lists its upgradeTokens/,
    );
    expect(refusal(() => withAlias({ upgradeTokens: ["tcp"] }))).toMatch(
      /upgradeTokens need upgrade/,
    );
    expect(
      refusal(() => withAlias({ operations: ["upgrade"], upgradeTokens: ["websocket"] })),
    ).toMatch(/websocket is the websocket operation/);
    expect(refusal(() => withAlias({ operations: ["upgrade"], upgradeTokens: ["a b"] }))).toMatch(
      /HTTP token/,
    );
  });

  it("refuses limits on a fetch-only alias and an idle limit looser than net.upgrades", () => {
    expect(refusal(() => withAlias({ limits: { maxConnections: 1 } }))).toMatch(
      /limits apply to upgraded connections/,
    );
    expect(
      refusal(() => withAlias({ operations: ["websocket"], limits: { idleSeconds: 600 } })),
    ).toMatch(/may only tighten net\.upgrades\.idleSeconds/);
  });

  it("keeps refusing an alias on the isolation Engine API's port, whatever its operations", () => {
    // the cross-section check config/load.ts runs after the schema
    const c = withAlias({ operations: ["upgrade"], upgradeTokens: ["tcp"] });
    expect(
      privateEndpointEngineProblem({
        net: c.net,
        extensionHost: { isolation: { engineUrl: "http://isolation-engine:2375" } },
      }),
    ).toMatch(/must not use port 2375 of the extension isolation Engine API/);
  });
});

describe("capacity override maxUpgrades", () => {
  it("accepts a lower per-org share and refuses a negative one", () => {
    expect(OrgCapacityOverride.parse({ maxUpgrades: 4 })).toEqual({ maxUpgrades: 4 });
    expect(OrgCapacityOverride.safeParse({ maxUpgrades: -1 }).success).toBe(false);
  });
});
