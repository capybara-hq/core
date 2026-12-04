import { createHash } from "node:crypto";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import type { MergedBootstrapManifest } from "../../src/extensions/bootstrap-extra.js";
import {
  type BootstrapReviewEntry,
  type BootstrapRevisionInput,
  bootstrapBatchHash,
  bootstrapRevisionDisplay,
  classifyBootstrapArchive,
  integrityHex,
} from "../../src/extensions/bootstrap-review.js";
import type { DesiredExtension } from "../../src/extensions/installs.js";
import {
  GrantReadError,
  installedExtensionTier,
  keepsServingAdmission,
} from "../../src/extensions/isolated/tier.js";
import { readExtensionPackage } from "../../src/extensions/package.js";
import type { RevisionGrant } from "../../src/extensions/revision-grants.js";
import { pluginTgz, tgz } from "../helpers/plugin-packages.js";

/**
 * The bootstrap batch review (plan task 1.3c), pure parts: the batch hash binds the ordered batch,
 * each revision's display and the host profile but not the grant state; the display of an
 * extra-manifest sign-in provider follows the common contract (#1371); and the tier admits that pin
 * in process only under a live server full-access grant of its exact revision.
 */

const entry = (over: Partial<BootstrapReviewEntry> = {}): BootstrapReviewEntry => ({
  name: "alpha",
  version: "1.0.0",
  sha512: "a".repeat(128),
  origin: "manifest",
  required: true,
  builtin: true,
  scope: "all",
  status: "approvable",
  reviewHash: `review:v1:${"1".repeat(64)}`,
  ...over,
});

describe("bootstrap batch hash", () => {
  const batch = [entry(), entry({ name: "beta", required: false, builtin: false })];
  const hash = bootstrapBatchHash("available", batch);

  it("is stable and shaped bootstrap:v1:<sha256>", () => {
    expect(hash).toMatch(/^bootstrap:v1:[0-9a-f]{64}$/);
    expect(
      bootstrapBatchHash(
        "available",
        batch.map((e) => ({ ...e })),
      ),
    ).toBe(hash);
  });

  it("does not change when a revision is granted", () => {
    const granted = batch.map((e) => ({ ...e, status: "granted" as const, generation: 1 }));
    expect(bootstrapBatchHash("available", granted)).toBe(hash);
  });

  it("changes when a revision's grant is revoked or retired", () => {
    const revoked = [
      { ...entry(), status: "revoked" as const, terminal: { generation: 1, state: "revoked" } },
      batch[1] as BootstrapReviewEntry,
    ];
    expect(bootstrapBatchHash("available", revoked)).not.toBe(hash);
  });

  it.each([
    ["the host profile", () => bootstrapBatchHash("not_configured", batch)],
    ["the order", () => bootstrapBatchHash("available", [...batch].reverse())],
    [
      "a revision's display",
      () =>
        bootstrapBatchHash("available", [
          entry({ reviewHash: `review:v1:${"2".repeat(64)}` }),
          batch[1] as BootstrapReviewEntry,
        ]),
    ],
    [
      "a revision's digest",
      () =>
        bootstrapBatchHash("available", [
          entry({ sha512: "b".repeat(128) }),
          batch[1] as BootstrapReviewEntry,
        ]),
    ],
    [
      "whether it is required",
      () =>
        bootstrapBatchHash("available", [
          entry({ required: false }),
          batch[1] as BootstrapReviewEntry,
        ]),
    ],
    [
      "an extra entry",
      () => bootstrapBatchHash("available", [...batch, entry({ name: "gamma", origin: "extra" })]),
    ],
    [
      "an archive that could not be read",
      () =>
        bootstrapBatchHash("available", [
          (({ reviewHash: _, ...rest }) => rest)(entry({ status: "unavailable" })),
          batch[1] as BootstrapReviewEntry,
        ]),
    ],
  ])("changes with %s", (_label, other) => {
    expect(other()).not.toBe(hash);
  });

  it("reads a pin's integrity as hex", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    expect(integrityHex(integrity)).toBe(createHash("sha512").update(bytes).digest("hex"));
  });
});

/** A sign-in provider like Google: identity-source@1, which the isolated tier cannot serve. */
async function signInTgz(): Promise<Uint8Array> {
  return pluginTgz({
    manifest: { name: "fake-signin", version: "1.0.0" },
    extension: {
      manifest: {
        provides: [
          { value: "identity-source@1", purpose: { zh: "提供登录", en: "Provides sign-in" } },
        ],
      },
    },
  });
}

async function inputOf(
  tgz: Uint8Array,
  origin: BootstrapRevisionInput["origin"],
): Promise<BootstrapRevisionInput & { artifact: { kind: "extension" } }> {
  const pkg = await readExtensionPackage(tgz, {
    maxBytes: 64 * 1024 * 1024,
    hostSdkVersion: SDK_VERSION,
  });
  return {
    name: "fake-signin",
    version: "1.0.0",
    origin,
    required: false,
    builtin: false,
    scope: "optional",
    sha512: createHash("sha512").update(tgz).digest("hex"),
    artifact: { kind: "extension", pkg },
  };
}

describe("#1371: an extra-manifest sign-in pin under the common review", () => {
  it("needs explicit server full access, forced by the provider contract, from either manifest", async () => {
    const tgz = await signInTgz();
    for (const origin of ["extra", "manifest"] as const) {
      const display = bootstrapRevisionDisplay(await inputOf(tgz, origin), {
        host: "available",
        authority: "operator",
        previous: undefined,
      });
      expect(display.execution.server).toBe("full-access");
      expect(display.execution.realms).toEqual({
        server: ["execution.provider.unsupported:identity-source@1"],
      });
      expect(display.rows.map((r) => r.key)).toEqual(
        expect.arrayContaining(["execution.full-access:server", "provides:identity-source@1"]),
      );
      expect(display.missingPurposes).toEqual([]);
      expect(display.publisher).toEqual({ evidence: "pin_only" });
    }
  });

  it("is admitted in process only under a live server full-access grant of its exact revision", async () => {
    const tgz = await signInTgz();
    const sha512 = createHash("sha512").update(tgz).digest("hex");
    const sha256 = createHash("sha256").update(tgz).digest("hex");
    const manifest: MergedBootstrapManifest = {
      schemaVersion: 1,
      plugins: [
        {
          name: "fake-signin",
          version: "1.0.0",
          source: "npm",
          npm: "@test/plugin-fake-signin",
          integrity: `sha512-${createHash("sha512").update(tgz).digest("base64")}`,
          required: false,
        },
      ],
      extra: { marketplaces: [], plugins: ["fake-signin"] },
    };
    const desired = {
      name: "fake-signin",
      version: "1.0.0",
      sha256,
      source: "bootstrap",
    } as DesiredExtension;
    const blobs = { get: async () => tgz };
    const grant = (realms: RevisionGrant["realms"], over: Partial<RevisionGrant> = {}) =>
      ({
        revision: { plugin: "fake-signin", version: "1.0.0", sha512 },
        keys: ["execution.full-access:server", "provides:identity-source@1"],
        realms,
        disabledKeys: [],
        retiredKeys: [],
        retiredForcing: {},
        state: "approved",
        source: "operator_cli",
        ...over,
      }) as unknown as RevisionGrant;
    const tier = (g: RevisionGrant | undefined, bytes = blobs) =>
      installedExtensionTier(desired, async () => manifest, bytes, true, undefined, {
        reviewedGrant: async (rev) => {
          expect(rev).toEqual({ plugin: "fake-signin", version: "1.0.0", sha512 });
          return g;
        },
      });

    expect(await tier(undefined)).toBe("isolated");
    expect(await tier(grant({}))).toBe("isolated");
    expect(
      await tier(
        grant(
          { server: ["execution.provider.unsupported:identity-source@1"] },
          { disabledKeys: ["execution.full-access:server"] },
        ),
      ),
    ).toBe("isolated");
    expect(
      await tier(grant({ server: ["execution.provider.unsupported:identity-source@1"] })),
    ).toBe("trusted");
    // bytes that differ from the pin are refused even under a grant
    expect(
      await tier(grant({ server: ["execution.provider.unsupported:identity-source@1"] }), {
        get: async () => new Uint8Array([1]),
      }),
    ).toBe("refused");
    // full access forced only by a missing supervisor: trusted on such a host, but no longer
    // once a supervisor is configured
    const forced = { server: ["execution.provider.unsupported:identity-source@1"] };
    // only a grant a human made places it in process: never an automatic or continuity one
    expect(await tier(grant(forced, { source: "auto" }))).toBe("isolated");
    expect(await tier(grant(forced, { source: "continuity" }))).toBe("isolated");
    expect(await tier(grant(forced, { state: "revoked" }))).toBe("isolated");
    // a host reason retired by 1.3b's retirement no longer covers the server realm
    const hostOnly = grant({ server: ["host.no-isolation"] });
    expect(await tier(hostOnly)).toBe("trusted");
    expect(
      await tier(
        grant(
          { server: ["host.no-isolation"] },
          {
            retiredForcing: { server: ["host.no-isolation"] },
            retiredKeys: ["execution.full-access:server"],
          },
        ),
      ),
    ).toBe("isolated");
    // a failed read is no refusal: the host keeps a serving pin
    await expect(
      installedExtensionTier(desired, async () => manifest, blobs, true, undefined, {
        reviewedGrant: async () => {
          throw new Error("pg down");
        },
      }),
    ).rejects.toBeInstanceOf(GrantReadError);
    // in shadow mode a serving extra pin keeps its tier when its grant changes; enforcing moves it
    expect(
      keepsServingAdmission({ serving: "trusted", enforced: false, cause: "extra_pin_grant" }),
    ).toBe(true);
    expect(
      keepsServingAdmission({ serving: "trusted", enforced: true, cause: "extra_pin_grant" }),
    ).toBe(false);
    // without the grant lookup (another caller) nothing changes: isolated
    expect(await installedExtensionTier(desired, async () => manifest, blobs, true)).toBe(
      "isolated",
    );
  });
});

describe("classifying a git pin's tree", () => {
  const git = { source: "git" as const };
  it("is declarative only without a plugin.json (a Claude Code plugin)", async () => {
    const skills = await tgz([
      { name: "package/.claude-plugin/plugin.json", data: JSON.stringify({ name: "skills" }) },
      { name: "package/skills/a/SKILL.md", data: "---\nname: a\ndescription: A\n---\nbody" },
    ]);
    expect(await classifyBootstrapArchive(git, skills, 1 << 24)).toEqual({ kind: "declarative" });
  });

  it("is unavailable, never declarative, with a malformed plugin.json", async () => {
    const broken = await tgz([
      { name: "package/package.json", data: JSON.stringify({ name: "@t/x", version: "1.0.0" }) },
      { name: "package/.capybara-plugin/plugin.json", data: "{ not json" },
    ]);
    expect(await classifyBootstrapArchive(git, broken, 1 << 24)).toMatchObject({
      kind: "unavailable",
    });
  });
});
