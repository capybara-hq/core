import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PACKAGES_MAX_BYTES_DEFAULT } from "../../src/config/schema.js";
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import { permissionSetOfPackage, readExtensionPackage } from "../../src/extensions/package.js";
import { revisionPlacement } from "../../src/extensions/revision-review.js";
import { packageRootOf, syncPackage } from "../../src/extensions/sync.js";
import { packagePath } from "../../src/packages/tgz.js";
import pins from "../fixtures/isolated-official-plugins.json" with { type: "json" };

/**
 * Setup smoke of every pinned official plugin whose server code is placed in isolated lanes: each
 * one's published package runs its setup in the isolated child runtime, in a registration lane and
 * in an org lane. Setup in process is no proof: rc.181 moved collab and todo into isolated lanes
 * where their setup failed, because the child refused `ctx.db` until a call had started.
 *
 * The packages are the published npm tarballs, checked against their pinned integrity (like
 * bootstrap.json), not the plugins' source: core tests load no official plugin source.
 */

const CACHE = join(tmpdir(), "cap-isolated-official-packages");
let staging: string;

async function tarball(pin: (typeof pins.plugins)[number]): Promise<Uint8Array> {
  const digest = pin.integrity.replace(/^sha512-/, "");
  const cached = join(CACHE, `${Buffer.from(digest, "base64").toString("hex")}.tgz`);
  const bytes = await readFile(cached).catch(async () => {
    const base = pin.npm.split("/").at(-1);
    const response = await fetch(
      `https://registry.npmjs.org/${pin.npm}/-/${base}-${pin.version}.tgz`,
    );
    if (!response.ok) throw new Error(`${pin.npm}@${pin.version}: HTTP ${response.status}`);
    const fetched = Buffer.from(await response.arrayBuffer());
    await mkdir(CACHE, { recursive: true });
    await writeFile(cached, fetched);
    return fetched;
  });
  expect(createHash("sha512").update(bytes).digest("base64")).toBe(digest);
  return new Uint8Array(bytes);
}

beforeAll(async () => {
  staging = await mkdtemp(join(tmpdir(), "cap-isolated-official-setup-"));
});

afterAll(async () => {
  await rm(staging, { recursive: true, force: true });
});

const signal = new AbortController().signal;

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
        expect(ready).toMatchObject({
          nonce: `smoke-${lane.mode}`,
          manifest: { name: pin.name },
        });
      } finally {
        await session.close();
      }
    }
  });
});
