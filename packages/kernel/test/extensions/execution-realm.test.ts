import {
  ISOLATED_EXTENSION_POINTS,
  PERMISSION_FAMILIES,
  PERMISSION_REALM_FIT,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  describeExecution,
  executionDecision,
  fullAccessKeys,
  HOST_NO_ISOLATION_KEY,
} from "../../src/extensions/execution-realm.js";

/**
 * The execution decision table of the extension permission model spec ("Purpose and boundary"),
 * one case per row, plus the catalog's realm fit (plan task 1.2e).
 */

const ISOLATED_KEYS = ["permissions.kv", "permissions.network:api.example.com", "table:todos"];

describe("executionDecision: spec rows", () => {
  it("declarative assets only: no extension process", () => {
    expect(executionDecision({ keys: [], server: false, host: "available" })).toEqual({
      kind: "declarative",
      server: { mode: "none" },
      browser: { mode: "none" },
      device: { mode: "none" },
      fullAccess: {},
      unknownKeys: [],
    });
  });

  it("every server declaration isolatable and the supervisor available: isolated", () => {
    const d = executionDecision({ keys: ISOLATED_KEYS, server: true, host: "available" });
    expect(d).toMatchObject({ kind: "code", server: { mode: "isolated" }, fullAccess: {} });
    expect(fullAccessKeys(d)).toEqual([]);
  });

  it("an isolated point (trigger-source@1) stays isolated", () => {
    expect(ISOLATED_EXTENSION_POINTS).toContain("trigger-source@1");
    const d = executionDecision({
      keys: ["provides:trigger-source@1", "requires:trigger-source@1"],
      server: true,
      host: "available",
    });
    expect(d.server).toEqual({ mode: "isolated" });
  });

  it("host configured without isolation: server full access forced by host.no-isolation", () => {
    const d = executionDecision({ keys: ISOLATED_KEYS, server: true, host: "not_configured" });
    expect(d.server).toEqual({ mode: "full-access", forcingKeys: [HOST_NO_ISOLATION_KEY] });
    expect(d.fullAccess).toEqual({ server: [HOST_NO_ISOLATION_KEY] });
    expect(fullAccessKeys(d)).toEqual(["execution.full-access:server"]);
  });

  it("supervisor configured but failing: isolation unavailable, never an in-process fallback", () => {
    const d = executionDecision({ keys: ISOLATED_KEYS, server: true, host: "failing" });
    expect(d.server).toEqual({ mode: "unavailable", reason: "isolation_unavailable" });
    expect(d.fullAccess).toEqual({});
  });

  it("declarations without an isolated contract force server full access, each a forcing key", () => {
    const d = executionDecision({
      keys: [
        ...ISOLATED_KEYS,
        "provides:model-provider@2",
        "requires:channel@1",
        "permissions.secrets",
        "permissions.http.member:GET /x",
        "permissions.fullaccess.rawegress",
      ],
      server: true,
      host: "available",
    });
    expect(d.server).toEqual({
      mode: "full-access",
      forcingKeys: [
        "execution.provider.unsupported:model-provider@2",
        "permissions.fullaccess.rawegress",
        "permissions.http.member:GET /x",
        "permissions.secrets",
        "requires:channel@1",
      ],
    });
  });

  it("an unsupported contract runs in process even while the supervisor is failing", () => {
    const d = executionDecision({
      keys: ["provides:model-provider@2"],
      server: true,
      host: "failing",
    });
    expect(d.server.mode).toBe("full-access");
  });

  it("an unsupported contract on a host without isolation also lists host.no-isolation", () => {
    const d = executionDecision({
      keys: ["provides:model-provider@2"],
      server: true,
      host: "not_configured",
    });
    expect(d.server).toEqual({
      mode: "full-access",
      forcingKeys: ["execution.provider.unsupported:model-provider@2", HOST_NO_ISOLATION_KEY],
    });
  });

  it("a client declaring the isolated realm runs isolated; in page or undeclared needs browser full access", () => {
    const keys = [...ISOLATED_KEYS, "permissions.client", "ui.component:hud"];
    expect(
      executionDecision({ keys, server: true, client: { realm: "isolated" }, host: "available" })
        .browser,
    ).toEqual({ mode: "isolated" });
    for (const client of [{ realm: "inPage" as const }, {}]) {
      expect(executionDecision({ keys, server: true, client, host: "available" }).browser).toEqual({
        mode: "full-access",
        forcingKeys: ["permissions.client", "ui.component:hud"],
      });
    }
    // a client entry with no client declaration is still in the page
    expect(
      executionDecision({ keys: [], server: false, client: {}, host: "available" }),
    ).toMatchObject({
      kind: "code",
      server: { mode: "none" },
      browser: { mode: "full-access", forcingKeys: ["permissions.client"] },
    });
  });

  it("a service outside the device sandbox forces device full access", () => {
    const d = executionDecision({
      keys: [...ISOLATED_KEYS, "permissions.deviceaccess.host:proxy"],
      server: true,
      host: "available",
    });
    expect(d.server).toEqual({ mode: "isolated" });
    expect(d.device).toEqual({
      mode: "full-access",
      forcingKeys: ["permissions.deviceaccess.host:proxy"],
    });
    expect(fullAccessKeys(d)).toEqual(["execution.full-access:device"]);
  });

  it("an unknown key is reported and fails closed into server full access", () => {
    const d = executionDecision({
      keys: ["permissions.unknownthing"],
      server: true,
      host: "available",
    });
    expect(d.unknownKeys).toEqual(["permissions.unknownthing"]);
    expect(d.server).toEqual({ mode: "full-access", forcingKeys: ["permissions.unknownthing"] });
  });

  it("describes the decision on one line", () => {
    expect(
      describeExecution(
        executionDecision({ keys: ["permissions.secrets"], server: true, host: "available" }),
      ),
    ).toBe("server: full access (forced by permissions.secrets)");
    expect(
      describeExecution(executionDecision({ keys: [], server: false, host: "available" })),
    ).toBe("declarative only: no extension process");
  });
});

describe("PERMISSION_REALM_FIT", () => {
  it("says where every catalog family runs", () => {
    for (const family of PERMISSION_FAMILIES)
      expect(PERMISSION_REALM_FIT[family], family).toBeDefined();
    expect(Object.keys(PERMISSION_REALM_FIT).sort()).toEqual([...PERMISSION_FAMILIES].sort());
  });

  it("matches today's isolated admission: trusted-only capabilities never fit isolation", () => {
    for (const family of [
      "permissions.secrets",
      "permissions.http",
      "permissions.hooks.policy",
      "permissions.dialin",
      "permissions.deviceaccess",
      "ui.embed",
      "permissions.fullaccess.rawegress",
    ] as const) {
      expect(PERMISSION_REALM_FIT[family], family).toBe("server");
    }
    expect(PERMISSION_REALM_FIT["permissions.client"]).toBe("browser");
    expect(PERMISSION_REALM_FIT["ui.component"]).toBe("browser");
    expect(PERMISSION_REALM_FIT["permissions.deviceaccess.host"]).toBe("device");
  });
});
