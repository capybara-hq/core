import { createHash } from "node:crypto";
import {
  defineExtension,
  type PluginExtensionSection,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { OFFICIAL_MARKETPLACE_ID } from "../../src/catalog/publisher-policy.js";
import { HOST_NO_ISOLATION_KEY } from "../../src/extensions/execution-realm.js";
import type { DesiredExtension } from "../../src/extensions/installs.js";
import { assertIsolatedSection } from "../../src/extensions/isolated/admission.js";
import {
  assertPlacementFits,
  GrantReadError,
  installedExtensionTier,
  isolatedSectionGrant,
  keepsServingAdmission,
  type PinOnlyAdmission,
  sha512HexOfIntegrity,
  shadowExecutionOf,
} from "../../src/extensions/isolated/tier.js";
import {
  fullAccessKey,
  type RevisionGrant,
  type RevisionGrantState,
} from "../../src/extensions/revision-grants.js";
import type { GrantSurface } from "../../src/extensions/revocation-leases.js";

/**
 * Full-access realms in shadow mode (plan task 1.3b): the shadow execution decision per spec row,
 * the isolated admission reading the catalog's isolated points and a browser full-access grant,
 * and pin-only admission of a proofless official revision under its human-reviewed grant (#1368).
 */

const sectionOf = (
  manifest: Record<string, unknown>,
  extra: Partial<PluginExtensionSection> = {},
): PluginExtensionSection =>
  ({
    entry: "./dist/index.mjs",
    manifest: staticManifestOf(
      defineExtension({
        name: "realm",
        version: "1.0.0",
        sdk: "^0.1.0-rc.0",
        provides: [],
        permissions: {},
        setup() {},
        ...manifest,
      } as never),
    ),
    ...extra,
  }) as PluginExtensionSection;

const install = (section: PluginExtensionSection): DesiredExtension =>
  ({
    name: "realm",
    version: "1.0.0",
    sha256: "a".repeat(64),
    source: "catalog",
    required: false,
    migratedSha: null,
    section,
  }) as DesiredExtension;

const grant = (realms: GrantSurface["realms"], over: Partial<GrantSurface> = {}): GrantSurface => {
  const keys = (Object.keys(realms) as (keyof typeof realms)[]).map(fullAccessKey);
  return {
    keys: ["permissions.kv", ...keys],
    disabledKeys: [],
    retiredKeys: [],
    realms,
    retiredForcing: {},
    state: "approved" as RevisionGrantState,
    generation: 1,
    ...over,
  };
};

const kvOnly = sectionOf({ permissions: { kv: true } });
const withClient = sectionOf({ permissions: { kv: true, client: true } }, {
  client: { entry: "./dist/client.mjs" },
} as never);

describe("shadow execution decisions per spec row", () => {
  it("every server declaration isolatable and the supervisor available: isolated", () => {
    const e = shadowExecutionOf(install(kvOnly), "isolated", "available", undefined);
    expect(e).toMatchObject({ would: "isolated", diverges: false, uncovered: {} });
  });

  it("host without isolation: in process only under a grant covering host.no-isolation", () => {
    const covered = shadowExecutionOf(
      install(kvOnly),
      "trusted",
      "not_configured",
      grant({ server: [HOST_NO_ISOLATION_KEY] }),
    );
    expect(covered).toMatchObject({ would: "in_process", diverges: false, uncovered: {} });
    expect(covered.decision.fullAccess).toEqual({ server: [HOST_NO_ISOLATION_KEY] });

    // computed and shown, never refused: the legacy tier still governs
    const missing = shadowExecutionOf(install(kvOnly), "trusted", "not_configured", undefined);
    expect(missing).toMatchObject({
      would: "pending_review",
      diverges: true,
      uncovered: { server: [HOST_NO_ISOLATION_KEY] },
    });
  });

  it("supervisor configured but failing: isolation unavailable, never an in-process fallback", () => {
    const e = shadowExecutionOf(install(kvOnly), "trusted", "failing", undefined);
    expect(e).toMatchObject({ would: "unavailable", diverges: true });
    expect(e.decision.server).toEqual({ mode: "unavailable", reason: "isolation_unavailable" });
  });

  it("an unsupported contract runs in process under its reviewed full access", () => {
    const section = sectionOf({ provides: ["model-provider@2"] });
    const forcing = "execution.provider.unsupported:model-provider@2";
    expect(
      shadowExecutionOf(install(section), "trusted", "available", grant({ server: [forcing] })),
    ).toMatchObject({ would: "in_process", diverges: false });
    expect(shadowExecutionOf(install(section), "trusted", "available", undefined)).toMatchObject({
      would: "pending_review",
      uncovered: { server: [forcing] },
    });
  });

  it("a client entry beside an isolated server needs a browser grant", () => {
    const covered = shadowExecutionOf(
      install(withClient),
      "isolated",
      "available",
      grant({ browser: ["permissions.client"] }),
    );
    expect(covered).toMatchObject({ would: "isolated", uncovered: {} });
    expect(
      shadowExecutionOf(install(withClient), "isolated", "available", undefined),
    ).toMatchObject({ would: "pending_review", uncovered: { browser: ["permissions.client"] } });
  });

  it("a revoked server realm no longer covers its forcing keys", () => {
    const g = grant(
      { server: [HOST_NO_ISOLATION_KEY] },
      { disabledKeys: [fullAccessKey("server")], state: "partially_revoked" },
    );
    expect(shadowExecutionOf(install(kvOnly), "trusted", "not_configured", g)).toMatchObject({
      would: "pending_review",
      uncovered: { server: [HOST_NO_ISOLATION_KEY] },
    });
  });

  it("the supervisor available with a host reason still granted: retirement is due", () => {
    const e = shadowExecutionOf(
      install(kvOnly),
      "trusted",
      "available",
      grant({ server: [HOST_NO_ISOLATION_KEY] }),
    );
    expect(e).toMatchObject({ retireHostReason: true, would: "isolated", diverges: true });
  });

  it("a later loss of isolation never restores a retired host reason", () => {
    const retired = grant(
      { server: [HOST_NO_ISOLATION_KEY] },
      {
        retiredForcing: { server: [HOST_NO_ISOLATION_KEY] },
        retiredKeys: [fullAccessKey("server")],
      },
    );
    for (const host of ["not_configured", "failing"] as const) {
      const e = shadowExecutionOf(install(kvOnly), "trusted", host, retired);
      expect(e.retireHostReason).toBe(false);
      expect(e.hostReasonRetired).toBe(host === "not_configured");
      expect(e.would).toBe(host === "not_configured" ? "pending_review" : "unavailable");
    }
    // with the supervisor back the revision runs isolated, nothing is due
    expect(shadowExecutionOf(install(kvOnly), "trusted", "available", retired)).toMatchObject({
      would: "isolated",
      retireHostReason: false,
      hostReasonRetired: false,
    });
  });

  it("another forcing key keeps the reviewed exception after the host reason retires", () => {
    const section = sectionOf({ permissions: { secrets: true } });
    const g = grant(
      { server: ["permissions.secrets", HOST_NO_ISOLATION_KEY] },
      { retiredForcing: { server: [HOST_NO_ISOLATION_KEY] } },
    );
    expect(shadowExecutionOf(install(section), "trusted", "available", g)).toMatchObject({
      would: "in_process",
      uncovered: {},
      retireHostReason: false,
    });
  });
});

describe("isolated admission", () => {
  const admitted = (section: PluginExtensionSection, browserFullAccess?: boolean) => {
    try {
      assertIsolatedSection(section, browserFullAccess ? { browserFullAccess } : {});
      return true;
    } catch {
      return false;
    }
  };

  it("reads the catalog's isolated points, purpose-carrying declarations included", () => {
    const purpose = { zh: "提供触发事件", en: "Provides trigger events" };
    expect(admitted(sectionOf({ provides: [{ value: "trigger-source@1", purpose }] }))).toBe(true);
    expect(admitted(sectionOf({ provides: ["model-provider@2"] }))).toBe(false);
  });

  it("admits a client entry beside an isolated server only under a browser full-access grant", () => {
    expect(admitted(withClient)).toBe(false);
    expect(admitted(withClient, true)).toBe(true);
    const component = sectionOf(
      {
        permissions: { kv: true, client: true, ui: { components: ["hud"] } },
        ui: [
          {
            id: "hud",
            title: { zh: "面板", en: "HUD" },
            slot: "conversation.properties.section",
            kind: "component",
          },
        ],
      },
      { client: { entry: "./dist/client.mjs" } } as never,
    );
    expect(admitted(component, true)).toBe(true);
    // a browser grant never admits server-realm capabilities
    const secrets = sectionOf({ permissions: { secrets: true, client: true } }, {
      client: { entry: "./dist/client.mjs" },
    } as never);
    expect(admitted(secrets, true)).toBe(false);
  });

  it("derives the browser grant from the revision's live grant", () => {
    const d = install(withClient);
    expect(isolatedSectionGrant(d, undefined)).toEqual({});
    expect(isolatedSectionGrant(d, grant({ browser: ["permissions.client"] }))).toEqual({
      browserFullAccess: true,
    });
    expect(
      isolatedSectionGrant(d, grant({ browser: ["permissions.client"] }, { state: "revoked" })),
    ).toEqual({});
    expect(isolatedSectionGrant(d, grant({ server: [HOST_NO_ISOLATION_KEY] }))).toEqual({
      browserFullAccess: false,
    });
  });
});

describe("pin-only admission (#1368)", () => {
  const bytes = Buffer.from("package bytes");
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const sha512 = createHash("sha512").update(bytes).digest("hex");
  const official = {
    name: "pinned",
    version: "1.0.0",
    sha256: "b".repeat(64),
    source: "catalog",
    marketplaceId: OFFICIAL_MARKETPLACE_ID,
    required: false,
    migratedSha: null,
    section: kvOnly,
    catalogEvidence: {
      marketplaceId: OFFICIAL_MARKETPLACE_ID,
      npmName: "@capybara-hq/plugin-pinned",
      version: "1.0.0",
      source: "marketplace",
      integrity,
      proof: null,
    },
  } as DesiredExtension;
  const reviewed = (over: Partial<RevisionGrant> = {}) =>
    ({
      revision: { plugin: "pinned", version: "1.0.0", sha512 },
      keys: ["permissions.kv", fullAccessKey("server")],
      disabledKeys: [],
      retiredKeys: [],
      realms: { server: [HOST_NO_ISOLATION_KEY] },
      retiredForcing: {},
      state: "approved",
      generation: 1,
      source: "review",
      publisherEvidence: "pin_only",
      ...over,
    }) as RevisionGrant;
  const unavailable = async (): Promise<never> => {
    throw new Error("the bootstrap manifest is not read for a catalog install");
  };
  const tier = (pinOnly: PinOnlyAdmission | undefined, stored: Uint8Array = bytes, verify = true) =>
    installedExtensionTier(official, unavailable, { get: async () => stored }, verify, pinOnly);
  const admission = (
    mode: "require" | "pin-only",
    found: RevisionGrant | undefined,
  ): PinOnlyAdmission & { reviewedGrant: ReturnType<typeof vi.fn> } => ({
    mode: async () => mode,
    reviewedGrant: vi.fn(async () => found),
  });

  it("decodes the SRI integrity to the grant's hex digest", () => {
    expect(sha512HexOfIntegrity(integrity)).toBe(sha512);
    expect(sha512HexOfIntegrity("sha512-short")).toBeUndefined();
  });

  it("stays refused without the reviewed-grant lookup (today's behaviour)", async () => {
    await expect(tier(undefined)).resolves.toBe("refused");
  });

  it("admits a pin-only revision under its human-reviewed grant, placed by the grant", async () => {
    const lookup = admission("pin-only", reviewed());
    await expect(tier(lookup)).resolves.toBe("trusted");
    expect(lookup.reviewedGrant).toHaveBeenCalledWith({
      plugin: "pinned",
      version: "1.0.0",
      sha512,
    });
    // no server full access in the grant: the isolated tier, never in process by publisher
    await expect(tier(admission("pin-only", reviewed({ realms: {} })))).resolves.toBe("isolated");
    await expect(
      tier(
        admission(
          "pin-only",
          reviewed({
            retiredForcing: { server: [HOST_NO_ISOLATION_KEY] },
            retiredKeys: [fullAccessKey("server")],
          }),
        ),
      ),
    ).resolves.toBe("isolated");
  });

  it("refuses under require, without a grant, or with a grant of other evidence", async () => {
    await expect(tier(admission("require", reviewed()))).resolves.toBe("refused");
    await expect(tier(admission("pin-only", undefined))).resolves.toBe("refused");
    await expect(
      tier(admission("pin-only", reviewed({ publisherEvidence: "verified" }))),
    ).resolves.toBe("refused");
  });

  it("checks the lookup's grant instead of taking it on trust", async () => {
    for (const over of [
      { source: "continuity" as const },
      { source: "auto" as const },
      { state: "revoked" as const },
      { state: "retired" as const },
      { revision: { plugin: "pinned", version: "1.0.0", sha512: "0".repeat(128) } },
      { revision: { plugin: "other", version: "1.0.0", sha512 } },
      { revision: { plugin: "pinned", version: "2.0.0", sha512 } },
    ]) {
      await expect(tier(admission("pin-only", reviewed(over)))).resolves.toBe("refused");
    }
    for (const source of ["operator_cli", "operator_config"] as const) {
      await expect(tier(admission("pin-only", reviewed({ source })))).resolves.toBe("trusted");
    }
  });

  it("a failed read is a GrantReadError, never a refusal", async () => {
    const failing = (step: "mode" | "grant"): PinOnlyAdmission => ({
      mode: async () => {
        if (step === "mode") throw new Error("pg down");
        return "pin-only";
      },
      reviewedGrant: async () => {
        throw new Error("pg down");
      },
    });
    await expect(tier(failing("mode"))).rejects.toBeInstanceOf(GrantReadError);
    await expect(tier(failing("grant"))).rejects.toBeInstanceOf(GrantReadError);
  });

  it("an integrity mismatch always refuses", async () => {
    await expect(tier(admission("pin-only", reviewed()), Buffer.from("other bytes"))).resolves.toBe(
      "refused",
    );
  });
});

describe("serving revisions when the grant cannot be read", () => {
  it("only a revision this replica serves keeps its tier; nothing else is admitted", () => {
    // a read error is no refusal for what already serves here
    expect(keepsServingAdmission({ serving: "isolated" })).toBe(true);
    expect(keepsServingAdmission({ serving: "trusted" })).toBe(true);
    // a revision this replica does not serve (a new one, an upgrade) is not admitted: fail closed
    expect(keepsServingAdmission({ serving: undefined })).toBe(false);
    expect(keepsServingAdmission({ serving: "refused" })).toBe(false);
  });
});

describe("one placement check for the host and the install path (plan task 1.5a)", () => {
  /** Whether the check admits the revision, for a trust tier. */
  const fits = (
    section: PluginExtensionSection,
    tier: "trusted" | "isolated",
    host: "available" | "not_configured",
    g: GrantSurface | undefined,
  ) => {
    try {
      assertPlacementFits(install(section), tier, host, g);
      return true;
    } catch {
      return false;
    }
  };
  const policy = sectionOf({
    permissions: { kv: true, hooks: ["tool.preExecute"], policyHooks: ["tool.preExecute"] },
  });
  const cases: [
    string,
    PluginExtensionSection,
    "available" | "not_configured",
    GrantSurface | undefined,
    boolean,
  ][] = [
    ["an isolatable server under its grant", kvOnly, "available", grant({}), true],
    ["no live grant yet: nothing to check", withClient, "available", undefined, true],
    [
      "client code without its browser grant",
      withClient,
      "available",
      grant({ server: [HOST_NO_ISOLATION_KEY] }),
      false,
    ],
    [
      "client code under its browser grant",
      withClient,
      "available",
      grant({ browser: ["permissions.client"] }),
      true,
    ],
    [
      "a policy hook whose grant does not cover this host's forcing keys",
      policy,
      "not_configured",
      grant({ server: ["permissions.hooks.policy:tool.preExecute"] }),
      false,
    ],
    [
      "a policy hook in process under its server grant",
      policy,
      "not_configured",
      grant({ server: [HOST_NO_ISOLATION_KEY, "permissions.hooks.policy:tool.preExecute"] }),
      true,
    ],
  ];
  it.each(cases)("%s: the same answer whatever the trust tier", (_, section, host, g, expected) => {
    // the install path and the host's convergence call the same function, for every tier: the
    // trust tier refuses or admits a package, it never changes where it is placed
    expect(fits(section, "trusted", host, g)).toBe(expected);
    expect(fits(section, "isolated", host, g)).toBe(expected);
  });
});
