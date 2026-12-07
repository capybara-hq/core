import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SDK_VERSION, staticPermissionDeclarations } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PACKAGES_MAX_BYTES_DEFAULT } from "../../src/config/schema.js";
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import { registeredCallbacks } from "../../src/extensions/isolated/revision.js";
import { permissionSetOfPackage, readExtensionPackage } from "../../src/extensions/package.js";
import { revisionPlacement } from "../../src/extensions/revision-review.js";
import { packageRootOf, syncPackage } from "../../src/extensions/sync.js";
import { packagePath } from "../../src/packages/tgz.js";
import { canonicalJson } from "../../src/tools/canonical-json.js";
import pins from "../fixtures/isolated-official-plugins.json" with { type: "json" };

/**
 * Setup smoke of every pinned official plugin whose server code is placed in isolated lanes: each
 * one's published package runs its setup in the isolated child runtime, in a registration lane and
 * in an org lane, and the kernel accepts what the registration lane returned, as the lanes and the
 * revision adapter check it. Setup in process is no proof: rc.181 moved collab and todo into
 * isolated lanes, where the child refused `ctx.db` during setup and the kernel then refused their
 * tools that asked to run without approval (rc.182).
 *
 * The packages are the published npm tarballs, committed under fixtures/isolated-official and
 * checked against their pinned npm integrity (like bootstrap.json), so the test needs no network.
 * They are release artifacts, not the plugins' source: core tests load no official plugin source.
 */

let staging: string;

/** The committed tarball of a pin, refused unless its bytes match the pinned npm integrity. */
async function tarball(pin: (typeof pins.plugins)[number]): Promise<Uint8Array> {
  const bytes = await readFile(
    new URL(`../fixtures/isolated-official/${pin.name}-${pin.version}.tgz`, import.meta.url),
  );
  expect(`sha512-${createHash("sha512").update(bytes).digest("base64")}`).toBe(pin.integrity);
  return new Uint8Array(bytes);
}

beforeAll(async () => {
  staging = await mkdtemp(join(tmpdir(), "cap-isolated-official-setup-"));
});

afterAll(async () => {
  await rm(staging, { recursive: true, force: true });
});

const signal = new AbortController().signal;

/** The tools each pinned package asks to run silently: registered with ask instead (rc.182). */
const SILENT: Record<string, string[]> = {
  collab: [
    "project_list",
    "watch_item",
    "item_search",
    "item_get",
    "item_create",
    "item_update",
    "item_transition",
    "item_assign",
    "item_comment",
    "item_link",
    "artifact_attach",
    "decision_ask",
    "decision_list",
  ],
  "theme-cyberpunk": [],
  todo: ["write"],
};

describe.each(pins.plugins)("$name $version in the isolated runtime", (pin) => {
  it("is placed in isolated lanes and completes setup in registration and org lanes", async () => {
    const bytes = await tarball(pin);
    const pkg = await readExtensionPackage(bytes, {
      maxBytes: PACKAGES_MAX_BYTES_DEFAULT,
      hostSdkVersion: SDK_VERSION,
    });
    expect(pkg.section.name).toBe(pin.name);
    expect(revisionPlacement(pkg, permissionSetOfPackage(pkg), "available").server).toBe(
      "isolated",
    );
    const entry = packagePath(pkg.section.entry);
    const entryUrl = await syncPackage(staging, pkg.section.name, pkg.sha256, {
      get: async () => bytes,
    });
    const root = packageRootOf(entryUrl, entry);
    const lanes = [
      { mode: "registration" },
      {
        mode: "org",
        orgId: "org-smoke",
        // the endpoint only: setup opens no connection, the gate is never reached
        db: {
          login: `ext_${pin.name.replaceAll("-", "_")}`,
          url: `postgresql://ext_${pin.name.replaceAll("-", "_")}@localhost/capybara?host=%2Fgate`,
        },
      },
    ];
    for (const lane of lanes) {
      const reports: string[] = [];
      const session = createChildSession(
        root,
        async () => {
          throw new Error("setup made a broker call");
        },
        { postgresDir: "/gate", report: (line) => reports.push(line) },
      );
      try {
        const ready = await session
          .handle("initialize", { entry, nonce: `smoke-${lane.mode}`, ...lane }, signal)
          .catch((error: unknown) => {
            throw new Error(
              `${pin.name} setup failed in a ${lane.mode} lane: ${reports.join("")}`,
              {
                cause: error,
              },
            );
          });
        expect(ready).toMatchObject({ nonce: `smoke-${lane.mode}` });
        if (lane.mode !== "registration") continue;
        // what the lanes compare (lanes.ts) and the revision adapter accepts (revision.ts)
        const { manifest, configSchemas, callbacks } = ready as Record<string, unknown>;
        expect(canonicalJson(manifest)).toBe(canonicalJson(pkg.section.manifest));
        expect(canonicalJson(configSchemas)).toBe(canonicalJson(pkg.section.configSchemas));
        const refused: string[] = [];
        const silent: string[] = [];
        const register = () =>
          registeredCallbacks(
            callbacks,
            staticPermissionDeclarations(pkg.section.manifest).permissions?.tools ?? [],
            {
              downgraded: (tool) => silent.push(tool),
              refused: (descriptor, rule) => refused.push(`${descriptor}: ${rule}`),
            },
          );
        const descriptors = (() => {
          try {
            return register();
          } catch (error) {
            throw new Error(`${pin.name} registration refused: ${refused.join("; ")}`, {
              cause: error,
            });
          }
        })();
        expect(refused).toEqual([]);
        expect(silent).toEqual(SILENT[pin.name]);
        expect(descriptors.length).toBeGreaterThan(0);
      } finally {
        await session.close();
      }
    }
  });
});
