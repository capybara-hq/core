import { createHash } from "node:crypto";
import {
  configJsonSchema,
  defineExtension,
  type PluginExtensionSection,
  platformOnly,
  secret,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { OFFICIAL_MARKETPLACE_ID } from "../../src/catalog/publisher-policy.js";
import {
  DEVICE_ACCESS_SEAM_ENTRY,
  HOST_NO_ISOLATION_KEY,
  SECRET_UNBROKERED_KEY_PREFIX,
} from "../../src/extensions/execution-realm.js";
import type { DesiredExtension } from "../../src/extensions/installs.js";
import {
  assertIsolatedSection,
  type IsolatedSectionGrant,
} from "../../src/extensions/isolated/admission.js";
import {
  assertPlacementFits,
  GrantReadError,
  installedExtensionTier,
  isolatedSectionGrant,
  keepsServingAdmission,
  type PinOnlyAdmission,
  revisionPlacementOf,
  sha512HexOfIntegrity,
  unreviewedForcing,
  withTestAdmission,
} from "../../src/extensions/isolated/tier.js";
import { testAdmissionFor } from "../../src/extensions/isolation-test-seam.js";
import { retirableForcingKey } from "../../src/extensions/realm-retirement.js";
import {
  fullAccessKey,
  grantHostServices,
  missingGrantRealms,
  type RevisionGrant,
  type RevisionGrantState,
} from "../../src/extensions/revision-grants.js";
import type { GrantSurface } from "../../src/extensions/revocation-leases.js";
import type { KernelIsolationTestSeams } from "../../src/lifecycle/tokens.js";
import { KERNEL_ISOLATION_TEST_SEAMS } from "../../src/lifecycle/tokens.js";
import { unmarkedProviders } from "../helpers/unmarked-provider.js";

unmarkedProviders();

/**
 * Full-access realm placement for each execution decision in the specification,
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

describe("revision placements by execution decision", () => {
  it("every server declaration isolatable and the supervisor available: isolated", () => {
    const e = revisionPlacementOf(install(kvOnly), "available", undefined);
    expect(e).toMatchObject({ placement: "isolated", uncovered: {} });
  });

  it("host without isolation: in process only under a grant covering host.no-isolation", () => {
    const covered = revisionPlacementOf(
      install(kvOnly),
      "not_configured",
      grant({ server: [HOST_NO_ISOLATION_KEY] }),
    );
    expect(covered).toMatchObject({ placement: "in_process", uncovered: {} });
    expect(covered.decision.fullAccess).toEqual({ server: [HOST_NO_ISOLATION_KEY] });

    // computed and shown, never refused: the legacy tier still governs
    const missing = revisionPlacementOf(install(kvOnly), "not_configured", undefined);
    expect(missing).toMatchObject({
      placement: "pending_review",
      uncovered: { server: [HOST_NO_ISOLATION_KEY] },
    });
  });

  it("supervisor configured but failing: isolation unavailable, never an in-process fallback", () => {
    const e = revisionPlacementOf(install(kvOnly), "failing", undefined);
    expect(e).toMatchObject({ placement: "unavailable" });
    expect(e.decision.server).toEqual({ mode: "unavailable", reason: "isolation_unavailable" });
  });

  it("a secret no broker names surfaces once another forcing reason is retired: review, never isolation (#1880 L2)", () => {
    // a web-fetch provider whose key no placement names, reviewed on catalog 11
    const deployment = z.object({ apiKey: secret(z.string()) });
    const section = sectionOf(
      { provides: ["web-fetch@1"], config: { deployment } },
      { configSchemas: { deployment: configJsonSchema(deployment) } },
    );
    const provider = "execution.provider.unsupported:web-fetch@1";
    const reviewed = grant({ server: [provider] });
    // Catalog 12 removes the point reason. The previous grant never covered this secret.
    const marked = revisionPlacementOf(install(section), "available", reviewed);
    expect(marked).toMatchObject({
      placement: "pending_review",
      uncovered: { server: [`${SECRET_UNBROKERED_KEY_PREFIX}apiKey`] },
    });
    expect(marked.decision.server).toEqual({
      mode: "full-access",
      forcingKeys: [`${SECRET_UNBROKERED_KEY_PREFIX}apiKey`],
    });
    // and admission refuses to isolate it whatever placement a caller computed
    expect(() => assertIsolatedSection(section)).toThrow();
  });

  it("an unsupported contract runs in process under its reviewed full access", () => {
    const section = sectionOf({ provides: ["model-provider@999"] });
    const forcing = "execution.provider.unsupported:model-provider@999";
    expect(
      revisionPlacementOf(install(section), "available", grant({ server: [forcing] })),
    ).toMatchObject({ placement: "in_process" });
    expect(revisionPlacementOf(install(section), "available", undefined)).toMatchObject({
      placement: "pending_review",
      uncovered: { server: [forcing] },
    });
  });

  it("a client entry beside an isolated server needs a browser grant", () => {
    const covered = revisionPlacementOf(
      install(withClient),
      "available",
      grant({ browser: ["permissions.client"] }),
    );
    expect(covered).toMatchObject({ placement: "isolated", uncovered: {} });
    expect(revisionPlacementOf(install(withClient), "available", undefined)).toMatchObject({
      placement: "pending_review",
      uncovered: { browser: ["permissions.client"] },
    });
  });

  it("a revoked server realm no longer covers its forcing keys", () => {
    const g = grant(
      { server: [HOST_NO_ISOLATION_KEY] },
      { disabledKeys: [fullAccessKey("server")], state: "partially_revoked" },
    );
    expect(revisionPlacementOf(install(kvOnly), "not_configured", g)).toMatchObject({
      placement: "pending_review",
      uncovered: { server: [HOST_NO_ISOLATION_KEY] },
    });
  });

  it("the supervisor available with a host reason still granted: retirement is due", () => {
    const e = revisionPlacementOf(
      install(kvOnly),
      "available",
      grant({ server: [HOST_NO_ISOLATION_KEY] }),
    );
    expect(e).toMatchObject({ retireHostReason: true, placement: "isolated" });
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
      const e = revisionPlacementOf(install(kvOnly), host, retired);
      expect(e.retireHostReason).toBe(false);
      expect(e.hostReasonRetired).toBe(host === "not_configured");
      expect(e.placement).toBe(host === "not_configured" ? "pending_review" : "unavailable");
    }
    // with the supervisor back the revision runs isolated, nothing is due
    expect(revisionPlacementOf(install(kvOnly), "available", retired)).toMatchObject({
      placement: "isolated",
      retireHostReason: false,
      hostReasonRetired: false,
    });
  });

  it("another forcing key keeps the reviewed exception after the host reason retires", () => {
    const section = sectionOf({
      provides: ["model-provider@999"],
    });
    const g = grant(
      { server: ["execution.provider.unsupported:model-provider@999", HOST_NO_ISOLATION_KEY] },
      { retiredForcing: { server: [HOST_NO_ISOLATION_KEY] } },
    );
    expect(revisionPlacementOf(install(section), "available", g)).toMatchObject({
      placement: "in_process",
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
    expect(admitted(sectionOf({ provides: ["model-provider@2"] }))).toBe(true);
    expect(admitted(sectionOf({ provides: ["model-provider@999"] }))).toBe(false);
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
    const routes = sectionOf(
      {
        provides: ["model-provider@999"],
        permissions: { client: true },
      },
      {
        client: { entry: "./dist/client.mjs" },
      } as never,
    );
    expect(admitted(routes, true)).toBe(false);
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
  /** Whether the revision fits under the host profile and its live grant. */
  const fits = (
    section: PluginExtensionSection,
    host: "available" | "not_configured",
    g: GrantSurface | undefined,
  ) => {
    try {
      assertPlacementFits(install(section), host, g);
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
  it.each(cases)("%s", (_, section, host, g, expected) => {
    expect(fits(section, host, g)).toBe(expected);
  });
});

describe("device access under the isolation test seam: admission and placement agree (5.1e)", () => {
  const SERVICE = "permissions.deviceaccess:browser";
  const LOOPBACK = "permissions.deviceaccess.loopbackports";
  const SITE = "permissions.deviceaccess.siteaccess";
  const HOST = "permissions.deviceaccess.host:agents";
  const deviceAccess = { services: ["browser"], loopbackPorts: true, siteAccess: true };
  const browserLike = sectionOf({ permissions: { kv: true, deviceAccess } });
  const withHost = sectionOf({
    permissions: {
      kv: true,
      deviceAccess: { ...deviceAccess, services: ["browser", "agents"], hostServices: ["agents"] },
    },
  });
  const seam = [DEVICE_ACCESS_SEAM_ENTRY];
  const fits = (section: PluginExtensionSection, g: GrantSurface, points?: string[]) => {
    try {
      assertPlacementFits(install(section), "available", g, points);
      return true;
    } catch {
      return false;
    }
  };

  it("with the seam entry: placed isolated, and admission accepts it", () => {
    const placed = revisionPlacementOf(install(browserLike), "available", grant({}), seam);
    expect(placed).toMatchObject({ placement: "isolated", uncovered: {} });
    expect(placed.decision.fullAccess).toEqual({});
    expect(fits(browserLike, grant({}), seam)).toBe(true);
  });

  it("without it: the server keys force full access, in process under a covering grant", () => {
    const uncovered = revisionPlacementOf(install(browserLike), "available", grant({}));
    expect(uncovered).toMatchObject({
      placement: "pending_review",
      uncovered: { server: [LOOPBACK, SITE, SERVICE] },
    });
    expect(fits(browserLike, grant({}))).toBe(false);
    const covering = grant({ server: [LOOPBACK, SITE, SERVICE] });
    expect(revisionPlacementOf(install(browserLike), "available", covering).placement).toBe(
      "in_process",
    );
    expect(fits(browserLike, covering)).toBe(true);
  });

  it("host services stay in process without the seam; under it the server is isolated (5.1e PR 4)", () => {
    // production: the hostServices rule forces the server in process
    const plain = revisionPlacementOf(install(withHost), "available", grant({}));
    expect(plain.placement).toBe("pending_review");
    expect(plain.decision.server.mode).toBe("full-access");
    expect(plain.decision.device).toEqual({ mode: "full-access", forcingKeys: [HOST] });
    expect(fits(withHost, grant({}))).toBe(false);
    const covering = grant({
      server: [LOOPBACK, SITE, "permissions.deviceaccess:agents", SERVICE, HOST].filter(
        (key, i, all) => all.indexOf(key) === i,
      ),
      device: [HOST],
    });
    expect(revisionPlacementOf(install(withHost), "available", covering).placement).toBe(
      "in_process",
    );
    // the seam: the server is isolated and only the device realm needs the grant
    const pending = revisionPlacementOf(install(withHost), "available", grant({}), seam);
    expect(pending).toMatchObject({ placement: "pending_review", uncovered: { device: [HOST] } });
    expect(pending.decision.server).toEqual({ mode: "isolated" });
    expect(fits(withHost, grant({}), seam)).toBe(false);
    const device = grant({ device: [HOST] });
    expect(revisionPlacementOf(install(withHost), "available", device, seam)).toMatchObject({
      placement: "isolated",
      uncovered: {},
    });
    // admission and placement agree: the device realm comes from the live grant
    expect(fits(withHost, device, seam)).toBe(true);
    expect(isolatedSectionGrant(install(withHost), device)).toEqual({ deviceFullAccess: true });
    expect(isolatedSectionGrant(install(withHost), grant({}))).toEqual({
      deviceFullAccess: false,
    });
  });

  it("admission refuses host services without the device realm the live grant gives", () => {
    expect(() => assertIsolatedSection(withHost, { deviceAccessFixture: true })).toThrow(
      /requires trusted execution/,
    );
    expect(() =>
      assertIsolatedSection(withHost, { deviceAccessFixture: true, deviceFullAccess: false }),
    ).toThrow(/requires trusted execution/);
    // the device realm alone does not admit device access without the seam
    expect(() => assertIsolatedSection(withHost, { deviceFullAccess: true })).toThrow(
      /requires trusted execution/,
    );
    expect(() =>
      assertIsolatedSection(withHost, { deviceAccessFixture: true, deviceFullAccess: true }),
    ).not.toThrow();
    expect(() => assertIsolatedSection(browserLike, { deviceAccessFixture: true })).not.toThrow();
  });

  it("never takes the device realm from a test admission flag", () => {
    const forged = { deviceAccessFixture: true, deviceFullAccess: true } as IsolatedSectionGrant;
    expect(withTestAdmission({}, forged)).toEqual({ deviceAccessFixture: true });
    expect(withTestAdmission({ deviceFullAccess: false }, forged)).toEqual({
      deviceAccessFixture: true,
      deviceFullAccess: false,
    });
    expect(withTestAdmission({ deviceFullAccess: true }, { deviceAccessFixture: true })).toEqual({
      deviceAccessFixture: true,
      deviceFullAccess: true,
    });
  });

  it("drops a forged deviceFullAccess at the seam's source, so config-declared boot refuses it (#2278 M2)", () => {
    const forged = {
      [KERNEL_ISOLATION_TEST_SEAMS]: {
        admission: {
          realm: { deviceAccessFixture: true, deviceFullAccess: true },
        },
      },
      // a cast the typed seam would refuse: the kernel drops the flag all the same
    } as unknown as KernelIsolationTestSeams;
    expect(testAdmissionFor(forged, "realm")).toEqual({ deviceAccessFixture: true });
    expect(testAdmissionFor(forged, "other")).toBeUndefined();
    // what the migrate and config-declared boot checks admit with (host.ts)
    const declared = testAdmissionFor(forged, "realm");
    expect(declared).toEqual({ deviceAccessFixture: true });
    expect(() => assertIsolatedSection(withHost, declared)).toThrow(/requires trusted execution/);
    // and the merge with a live grant keeps only the grant's
    expect(withTestAdmission({}, testAdmissionFor(forged, "realm"))).toEqual({
      deviceAccessFixture: true,
    });
  });

  it("takes deviceFullAccess only from a live grant that still covers the device realm (#2278 L4)", () => {
    const device = grant({ device: [HOST] });
    const disabled = { ...device, disabledKeys: [fullAccessKey("device")] };
    expect(isolatedSectionGrant(install(withHost), disabled)).toEqual({ deviceFullAccess: false });
    expect(isolatedSectionGrant(install(withHost), { ...device, state: "revoked" })).toEqual({});
    expect(isolatedSectionGrant(install(withHost), { ...device, state: "retired" })).toEqual({});
    // placement agrees: the revoked device realm sends the revision back to review
    expect(() => assertPlacementFits(install(withHost), "available", disabled, seam)).toThrow();
    expect(revisionPlacementOf(install(withHost), "available", disabled, seam)).toMatchObject({
      placement: "pending_review",
      uncovered: { device: [HOST] },
    });
  });

  it("keeps host services under a device-only grant only for the seam's isolated server", () => {
    const g = {
      state: "approved" as const,
      keys: [HOST, fullAccessKey("device"), fullAccessKey("server")],
      disabledKeys: [],
      retiredKeys: [],
      realms: { device: [HOST] },
      retiredForcing: {},
    };
    expect(grantHostServices(g as never)).toEqual([]);
    expect(grantHostServices(g as never, { isolatedDeviceAccess: true })).toEqual(["agents"]);
    // the device realm stays required
    expect(
      grantHostServices({ ...g, realms: {} } as never, { isolatedDeviceAccess: true }),
    ).toEqual([]);
    expect(
      grantHostServices({ ...g, realms: { server: [HOST], device: [HOST] } } as never),
    ).toEqual(["agents"]);
    // revoking the device realm's key ends them, seam or not
    const deviceRevoked = { ...g, disabledKeys: [fullAccessKey("device")] };
    expect(grantHostServices(deviceRevoked as never, { isolatedDeviceAccess: true })).toEqual([]);
    // a server realm the review recorded, then revoked: the server may need it, so they stop
    // under the seam too (#2278 L2); once its forcing keys retired, the device realm alone keeps them
    const serverRevoked = {
      ...g,
      realms: { server: ["permissions.secrets"], device: [HOST] },
      disabledKeys: [fullAccessKey("server")],
    };
    expect(grantHostServices(serverRevoked as never, { isolatedDeviceAccess: true })).toEqual([]);
    expect(
      grantHostServices(
        { ...serverRevoked, retiredForcing: { server: ["permissions.secrets"] } } as never,
        { isolatedDeviceAccess: true },
      ),
    ).toEqual(["agents"]);
  });
});

describe("identity sources and the sign-in slice at catalog 11 (2.5a, #1823 H1)", () => {
  const IDENTITY = "execution.provider.unsupported:identity-source@1";
  const DIRECTORY = "execution.provider.unsupported:directory@1";
  const CHANNEL = "execution.provider.unsupported:channel@1";
  const SHAPE = "execution.identity.unsupported";
  const purpose = { en: "Fixture", zh: "测试" };
  const policy = {
    label: purpose,
    authorizeUrl: "https://identity.example/authorize",
    tokenUrl: "https://identity.example/token",
    body: "form",
    clientIdField: "clientId",
    clientSecretField: "clientSecret",
    publicFields: [],
    pkce: true,
    purpose,
    verification: {
      kind: "oidc",
      issuers: ["https://identity.example"],
      jwksUrl: "https://identity.example/jwks",
      algorithms: ["RS256"],
      requiredClaims: [],
    },
    mapping: { subject: "sub", tenant: { kind: "claim", field: "hd" } },
  };
  const point = (value: string) => ({ value, purpose });
  // Lark and Slack: a channel that also signs people in and syncs the directory
  const larkShaped = sectionOf({
    provides: [point("channel@1"), point("identity-source@1"), point("directory@1")],
    permissions: { identityPolicy: policy },
  });
  // only an identity source, outside the slice (it also declares kv)
  const identityPlusKv = sectionOf({
    provides: [point("identity-source@1")],
    permissions: { identityPolicy: policy, kv: true },
  });

  it.each([
    ["Slack", "botToken"],
    ["Lark", "appSecret"],
  ])("keeps unsupported config and raw egress as forcing keys for %s", (_plugin, field) => {
    // Both channels carry a pattern outside the isolated config subset and raw egress.
    const deployment = z.object({ [field]: secret(z.string()), id: z.string().regex(/^id-/) });
    const section = sectionOf(
      {
        provides: larkShaped.manifest.provides,
        config: { deployment },
        permissions: { identityPolicy: policy, fullAccess: { rawEgress: { purpose } } },
      },
      { configSchemas: { deployment: configJsonSchema(deployment) } },
    );
    const server = ["execution.config.unsupported", "permissions.fullaccess.rawegress"];
    const result = revisionPlacementOf(install(section), "available", grant({ server }));
    expect(result.decision.fullAccess).toEqual({ server });
    expect(result).toMatchObject({ placement: "in_process", uncovered: {} });
  });

  it("keeps Browser in process on the device keys before and after retiring every surface", () => {
    const routes = [
      ["public", "GET", "/ui/browser"],
      ["public", "GET", "/ui/panel.js"],
      ["embed", "POST", "/ui/stream-ticket"],
      ["embed", "POST", "/ui/network-hosts"],
      ["embed", "POST", "/ui/handoff-answer"],
      ["embed", "GET", "/ui/loopback-ports"],
      ["embed", "POST", "/ui/loopback-ports"],
      ["embed", "POST", "/ui/loopback-ports/revoke"],
      ["embed", "GET", "/ui/site-grants"],
      ["embed", "POST", "/ui/site-grants/revoke"],
    ] as const;
    const section = sectionOf({
      ui: [
        {
          id: "browser",
          title: purpose,
          slot: "conversation.panel",
          kind: "embed",
          path: "/ui/browser",
        },
      ],
      permissions: {
        ui: { embeds: [{ covers: ["browser"], purpose }] },
        http: routes.map(([access, method, path]) => ({
          access,
          method,
          path,
          purpose,
          ...(access === "embed" && { surfaces: ["browser"] }),
        })),
        deviceAccess: { services: ["browser"], siteAccess: true, loopbackPorts: true },
      },
    });
    const server = [
      "permissions.deviceaccess.loopbackports",
      "permissions.deviceaccess.siteaccess",
      "permissions.deviceaccess:browser",
    ];
    const surfaces = [
      "ui.embed:browser",
      ...routes.map(([access, method, path]) => `permissions.http.${access}:${method} ${path}`),
    ];
    for (const retired of [[], surfaces]) {
      const reviewed = grant(
        { server: [...server, ...surfaces] },
        { retiredForcing: { server: retired } },
      );
      const result = revisionPlacementOf(install(section), "available", reviewed);
      expect(result.decision.fullAccess).toEqual({ server });
      expect(result).toMatchObject({ placement: "in_process", uncovered: {} });
    }
  });

  it("isolates a mixed channel with matching Slack exchange policies", () => {
    const section = sectionOf({
      provides: larkShaped.manifest.provides,
      permissions: {
        identityPolicy: { ...policy, tokenUrl: "https://slack.com/api/openid.connect.token" },
        channelCredentials: [{ scheme: "slack-bot", operation: "channel.verify", purpose }],
      },
    });
    expect(revisionPlacementOf(install(section), "available", undefined).decision.server).toEqual({
      mode: "isolated",
    });
  });

  it("requires review for a mixed identity source without a matching channel policy", () => {
    const placement = revisionPlacementOf(install(larkShaped), "available", undefined);
    expect(placement.decision.fullAccess).toEqual({ server: [SHAPE] });
  });

  it("requires review of the unsupported identity shape before and after provider retirement", () => {
    // the grant a review on catalog 10 recorded: every provider key forced the server
    const old = grant({ server: [CHANNEL, DIRECTORY, IDENTITY] });
    const before = revisionPlacementOf(install(larkShaped), "available", old);
    expect(before).toMatchObject({ placement: "pending_review", uncovered: { server: [SHAPE] } });
    const retired = grant(
      { server: [CHANNEL, DIRECTORY, IDENTITY] },
      {
        retiredForcing: { server: [CHANNEL, DIRECTORY, IDENTITY] },
        retiredKeys: [fullAccessKey("server")],
      },
    );
    const after = revisionPlacementOf(install(larkShaped), "available", retired);
    expect(after).toMatchObject({ placement: "pending_review", uncovered: { server: [SHAPE] } });
  });

  it("sends an identity-only revision outside the slice back to review under its old grant", () => {
    const placement = revisionPlacementOf(
      install(identityPlusKv),
      "available",
      grant({ server: [IDENTITY] }),
    );
    expect(placement.decision.fullAccess).toEqual({ server: [SHAPE] });
    expect(placement).toMatchObject({
      placement: "pending_review",
      uncovered: { server: [SHAPE] },
    });
    // a review on catalog 11 grants the shape key: in process again
    expect(
      revisionPlacementOf(install(identityPlusKv), "available", grant({ server: [SHAPE] })),
    ).toMatchObject({ placement: "in_process", uncovered: {} });
  });
});

describe("device providers at catalog 19", () => {
  const dialInSection = sectionOf({
    provides: ["device-provider@2"],
    permissions: { dialIn: { protocol: "capybara-device/10" } },
  });
  const purpose = { zh: "运行容器", en: "Runs containers" };
  const engineSection = sectionOf({
    provides: ["device-provider@2"],
    permissions: { net: { deviceEngine: [{ name: "docker", purpose }] } },
  });
  const cloudSection = sectionOf({ provides: ["device-provider@2"] });
  const mixedSection = sectionOf({
    provides: ["device-provider@2"],
    permissions: {
      dialIn: { protocol: "capybara-device/10" },
      net: { deviceEngine: [{ name: "docker", purpose }] },
    },
  });
  const provider = "execution.provider.unsupported:device-provider@2";
  it("denies host services under an unqualified grant even with both realms", () => {
    const host = "permissions.deviceaccess.host:agents";
    const g = {
      state: "approved" as const,
      keys: [host, fullAccessKey("device"), fullAccessKey("server")],
      disabledKeys: [],
      retiredKeys: [],
      retiredForcing: {},
      realms: { device: [host], server: [provider] },
    };
    expect(grantHostServices(g)).toEqual([]);
    expect(grantHostServices({ ...g, realms: { device: [host], server: [host] } })).toEqual([
      "agents",
    ]);
  });
  for (const [name, overrides] of [
    ["optional", { optional: ["object-store@1"] }],
    ["required", { requires: ["object-store@1"] }],
    ["non-provider", { provides: [] }],
    ["multiple points", { provides: ["device-provider@2", "conversation-target@1"] }],
    ["unknown protocol", { permissions: { dialIn: { protocol: "another/1" } } }],
  ] as const) {
    it(`keeps unsupported dial-in in process after review (${name})`, () => {
      // The SDK rejects new non-provider declarations. Exercise the stored section directly.
      const section: PluginExtensionSection =
        name === "non-provider"
          ? { ...dialInSection, manifest: { ...dialInSection.manifest, provides: [] } }
          : sectionOf({
              provides: ["device-provider@2"],
              permissions: { dialIn: { protocol: "capybara-device/10" } },
              ...overrides,
            });
      const ext = install(section);
      const decision = revisionPlacementOf(ext, "available", grant({})).decision;
      expect(decision.fullAccess.server).toContain("execution.dialin.unsupported");
      expect(revisionPlacementOf(ext, "available", grant(decision.fullAccess)).placement).toBe(
        "in_process",
      );
      expect(() => assertIsolatedSection(section)).toThrow();
    });
  }
  it("blocks promotion of an unqualified grant despite its server acknowledgement", () => {
    const keys = [
      "provides:device-provider@2",
      "permissions.dialin:capybara-device/10",
      fullAccessKey("server"),
    ];
    expect(missingGrantRealms(keys, { server: [provider] })).toEqual(["server"]);
    expect(missingGrantRealms(keys, { server: ["host.no-isolation"] })).toEqual([]);
  });
  it("isolates dial-in without a forcing key and requires review of old grants", () => {
    const ext = install(dialInSection);
    expect(revisionPlacementOf(ext, "available", grant({}))).toMatchObject({
      placement: "isolated",
      decision: { server: { mode: "isolated" } },
    });
    expect(revisionPlacementOf(ext, "available", grant({})).decision.fullAccess).toEqual({});
    expect(() => assertIsolatedSection(dialInSection)).not.toThrow();
    expect(unreviewedForcing({ fullAccess: {} }, grant({ server: [provider] }))).toEqual({
      server: [provider],
    });
    expect(
      revisionPlacementOf(
        ext,
        "available",
        grant({ server: [provider, "permissions.dialin:capybara-device/10"] }),
      ).placement,
    ).toBe("pending_review");
  });
  const named = (s: PluginExtensionSection, name: string) => ({
    ...s,
    manifest: { ...s.manifest, name },
  });
  const fields = {
    apiKey: secret(z.string()),
    apiUrl: z.string(),
    domain: z.string(),
    template: z.string(),
    timeoutSeconds: z.number().int(),
    domainAllowlist: z.boolean(),
  };
  const e2b = (name: string, deployment: z.ZodType = platformOnly(z.strictObject(fields))) =>
    sectionOf(
      { name, provides: ["device-provider@2"], config: { deployment } },
      { configSchemas: { deployment: configJsonSchema(deployment) } },
    );
  it("admits only the reviewed E2B shape and requires isolation", () => {
    const section = e2b("device-e2b");
    const ext = { ...install(section), name: section.manifest.name };
    expect(() => assertIsolatedSection(section)).not.toThrow();
    expect(revisionPlacementOf(ext, "available", grant({})).placement).toBe("isolated");
    expect(() =>
      assertPlacementFits(ext, "not_configured", grant({ server: [HOST_NO_ISOLATION_KEY] })),
    ).toThrow();
  });
  it("keeps a reviewed third-party dial-in plus engine provider in process without a broker", async () => {
    const ext = install(mixedSection);
    const reason = `${provider}:engine`;
    expect(revisionPlacementOf(ext, "available", grant({}))).toMatchObject({
      placement: "pending_review",
      uncovered: { server: [reason] },
    });
    const approval = grant({ server: [reason] });
    expect(revisionPlacementOf(ext, "available", approval).placement).toBe("in_process");
    expect(() => assertPlacementFits(ext, "available", approval)).not.toThrow();
    expect(() => assertIsolatedSection(mixedSection)).toThrow();
    const { DeviceProviders } = await import("../../src/sandbox/providers.js");
    const docker = { facade: vi.fn() },
      e2b = { facade: vi.fn() };
    const entry = {
      plugin: ext.name,
      version: ext.version,
      capability: "device-provider@2",
      impl: { declarations: {}, dialIn: {} },
    };
    const providers = new DeviceProviders(
      { list: () => [entry] } as never,
      docker as never,
      e2b as never,
    );
    expect(providers.forDevice(ext.name)?.plugin).toBe(ext.name);
    expect(docker.facade).not.toHaveBeenCalled();
    expect(e2b.facade).not.toHaveBeenCalled();
  });
  it.each(["@other/plugin-device-docker", null, "@capybara-hq/plugin-device-docker"])(
    "requires the recorded Docker pin's exact npm name (%s)",
    async (npmName) => {
      const section = named(cloudSection, "device-docker");
      const { name } = section.manifest;
      const bytes = Buffer.from("recorded Docker archive");
      const sha512 = createHash("sha512").update(bytes).digest("hex");
      const integrity = `sha512-${Buffer.from(sha512, "hex").toString("base64")}`;
      const official = "@capybara-hq/plugin-device-docker";
      const builtin = async () =>
        ({
          plugins: [{ name, version: "2.0.0", source: "npm", npm: official, integrity }],
        }) as never;
      const recorded = { pin: async () => ({ npmName, integrity }) };
      const get = vi.fn(async () => bytes);
      const tier = await installedExtensionTier(
        { ...install(section), name, source: "bootstrap", sha512 },
        builtin,
        { get },
        true,
        undefined,
        undefined,
        recorded,
      );
      expect(tier).toBe(npmName === official ? "trusted" : "refused");
      expect(get).toHaveBeenCalledTimes(npmName === official ? 1 : 0);
    },
  );
  for (const [transport, section] of [
    ["cloud", cloudSection],
    ["engine", engineSection],
  ] as const) {
    it(`keeps third-party ${transport} in process only with reviewed server access`, () => {
      const ext = install(section);
      const reason = `${provider}:${transport}`;
      expect(revisionPlacementOf(ext, "available", grant({}))).toMatchObject({
        placement: "pending_review",
        uncovered: { server: [reason] },
      });
      expect(() => assertPlacementFits(ext, "available", grant({}))).toThrow(
        /Third-party device providers require server full access.*device-provider@2/,
      );
      expect(revisionPlacementOf(ext, "available", grant({ server: [reason] })).placement).toBe(
        "in_process",
      );
      expect(() =>
        assertPlacementFits(ext, "available", grant({ server: [reason] })),
      ).not.toThrow();
      expect(() => assertIsolatedSection(section)).toThrow();
    });
  }
  for (const section of [named(cloudSection, "device-docker"), e2b("device-e2b")]) {
    it(`checks the publisher, package and exact bytes for ${section.manifest.name}`, async () => {
      const { name, version } = section.manifest;
      const bytes = Buffer.from("reviewed archive");
      const sha512 = createHash("sha512").update(bytes).digest("hex");
      const integrity = `sha512-${Buffer.from(sha512, "hex").toString("base64")}`;
      const npmName = `@capybara-hq/plugin-${name}`;
      const proof = {
        checked: true,
        policyVersion: 1,
        repository: "https://github.com/capybara-hq/plugins",
        workflow: ".github/workflows/release.yml",
        commit: "a".repeat(40),
        evidenceDigest: "b".repeat(64),
        revision: { name: npmName, version, integrity },
      };
      const catalogEvidence = {
        marketplaceId: OFFICIAL_MARKETPLACE_ID,
        npmName,
        version,
        source: "marketplace",
        integrity,
        proof,
      };
      const ext = { ...install(section), name, version, sha512, catalogEvidence };
      const check = (d: DesiredExtension, body = bytes) =>
        installedExtensionTier(d, vi.fn(), { get: async () => body }, true);
      expect(await check(ext)).toBe("trusted");
      expect(await check(ext, Buffer.from("different archive"))).toBe("refused");
      expect(await check({ ...ext, sha512: "0".repeat(128) })).toBe("refused");
      for (const change of [
        { proof: null },
        { proof: { ...proof, repository: "https://github.com/other/plugins" } },
        {
          npmName: "@capybara-hq/plugin-other",
          proof: { ...proof, revision: { ...proof.revision, name: "@capybara-hq/plugin-other" } },
        },
      ]) {
        expect(await check({ ...ext, catalogEvidence: { ...catalogEvidence, ...change } })).toBe(
          "refused",
        );
      }
      const builtin = async () =>
        ({ plugins: [{ name, version, source: "npm", npm: npmName, integrity }] }) as never;
      expect(
        await installedExtensionTier(
          { ...ext, source: "bootstrap" },
          builtin,
          { get: async () => bytes },
          true,
        ),
      ).toBe(name === "device-docker" ? "trusted" : "refused");
    });
    it(`refuses an untrusted ${section.manifest.name} before activation`, async () => {
      const ext = { ...install(section), name: section.manifest.name, source: "npm" as const };
      const read = vi.fn();
      expect(await installedExtensionTier(ext, read, { get: read }, true)).toBe("refused");
      expect(read).not.toHaveBeenCalled();
    });
  }
  for (const section of [engineSection, cloudSection]) {
    it(`admits reviewed Docker without a fixture ${JSON.stringify(section.manifest.permissions)}`, () => {
      const docker = named(section, "device-docker");
      const ext = { ...install(docker), name: "device-docker" };
      expect(revisionPlacementOf(ext, "available", grant({})).placement).toBe("isolated");
      expect(() => assertIsolatedSection(docker)).not.toThrow();
      const hostGrant = grant({ server: [HOST_NO_ISOLATION_KEY] });
      expect(revisionPlacementOf(ext, "not_configured", hostGrant).placement).toBe("in_process");
      expect(revisionPlacementOf(ext, "failing", hostGrant).placement).toBe("unavailable");
      expect(
        revisionPlacementOf({ ...ext, name: "renamed" }, "available", grant({})).placement,
      ).toBe("unavailable");
      expect(revisionPlacementOf(ext, "available", grant({ server: [provider] })).placement).toBe(
        "pending_review",
      );
    });
  }
  for (const [name, section] of Object.entries({
    renamedE2b: e2b("renamed-e2b"),
    alteredSchema: e2b(
      "device-e2b",
      platformOnly(z.strictObject({ ...fields, domain: z.string().default("example.org") })),
    ),
    extraPoint: sectionOf({
      name: "device-docker",
      provides: ["device-provider@2", "conversation-target@1"],
    }),
    dependency: sectionOf({
      name: "device-docker",
      provides: ["device-provider@2"],
      requires: ["object-store@1"],
    }),

    mixed: named(mixedSection, "device-docker"),
    missingSchema: named(cloudSection, "device-e2b"),
    wrongClass: named(engineSection, "device-e2b"),
    spoofedLocal: named(cloudSection, "device-local"),
    reservedDial: named(dialInSection, "device-docker"),
    foreign: sectionOf({
      name: "device-docker",
      provides: ["device-provider@2"],
      permissions: { net: { deviceEngine: [{ name: "foreign", purpose }] } },
    }),
  }))
    it(`rejects an unbrokered registration even with all marks and a stale fixture flag ${name}`, () => {
      const ext = { ...install(section), name: section.manifest.name };
      expect(() =>
        assertPlacementFits(ext, "not_configured", grant({ server: [HOST_NO_ISOLATION_KEY] })),
      ).toThrow();
      for (const flags of [{}, { deviceProviderFixture: true }])
        expect(() =>
          assertIsolatedSection(section, flags as IsolatedSectionGrant, [
            "dial-in",
            "engine",
            "cloud",
          ]),
        ).toThrow();
      expect(
        revisionPlacementOf(
          { ...install(section), name: section.manifest.name },
          "available",
          grant({}),
        ).placement,
      ).toBe("unavailable");
    });
});
it("retires only marked device reasons at a replica floor of 17", () => {
  const key = "execution.provider.unsupported:device-provider@2";
  for (const k of [
    `${key}:dial-in`,
    "permissions.dialin:device",
    "execution.provider.unsupported:conversation-target@1",
  ]) {
    expect(retirableForcingKey(k, 16)).toBe(false);
    expect(retirableForcingKey(k, 17)).toBe(true);
  }
  for (const k of [
    "permissions.deviceaccess:browser",
    "permissions.deviceaccess.loopbackports",
    "permissions.deviceaccess.siteaccess",
    key,
    `${key}:engine`,
    `${key}:cloud`,
    "permissions.deviceaccess.host:agents",
  ])
    expect(retirableForcingKey(k, 17)).toBe(false);
});
