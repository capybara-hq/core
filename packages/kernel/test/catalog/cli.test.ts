import { createHash } from "node:crypto";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { CLI_OBJECT_STORE_REFUSAL, loadCliObjectStore } from "../../src/catalog/cli.js";
import { storageCandidates, storagePrerequisites } from "../../src/extensions/host.js";
import type { DesiredExtension } from "../../src/extensions/installs.js";
import { readExtensionPackage } from "../../src/extensions/package.js";
import { fixturePublisherProof, pluginTgz } from "../helpers/plugin-packages.js";

/** An install record of a plugin whose extension provides object-store@1. */
async function installedStore(name: string): Promise<DesiredExtension> {
  const npmName = `@capybara-hq/plugin-${name}`;
  const bytes = await pluginTgz({
    packageName: npmName,
    manifest: { name, version: "1.0.0" },
    extension: {
      manifest: { provides: ["object-store@1"] },
      entry: [
        'import { defineExtension } from "@capybara-hq/plugin-sdk";',
        `export default defineExtension({ name: ${JSON.stringify(name)}, version: "1.0.0", sdk: "^0.1.0-rc.0", provides: ["object-store@1"], permissions: {}, setup(ctx) { ctx.provide("object-store@1", {}); } });`,
      ].join("\n"),
    },
  });
  const pkg = await readExtensionPackage(bytes, {
    maxBytes: 16 * 1024 * 1024,
    hostSdkVersion: SDK_VERSION,
  });
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  return {
    name,
    sha256: pkg.sha256,
    version: "1.0.0",
    sha512: createHash("sha512").update(bytes).digest("hex"),
    catalogItemId: null,
    source: "catalog",
    catalogEvidence: {
      marketplaceId: "official",
      npmName,
      version: "1.0.0",
      source: "marketplace",
      integrity,
      proof: fixturePublisherProof({ name: npmName, version: "1.0.0", integrity }),
    },
    required: false,
    migratedSha: null,
    blobStore: "pg",
    section: pkg.section,
  };
}

describe("loadCliObjectStore", () => {
  it("never sets up a store in the CLI process: object storage runs only isolated (P5.2)", () => {
    expect(loadCliObjectStore()).toEqual({ store: undefined, reason: CLI_OBJECT_STORE_REFUSAL });
    expect(CLI_OBJECT_STORE_REFUSAL).toBe(
      "object storage runs only in the isolated extension tier and the CLI has no isolated host; import plugins from /admin/plugins in the admin console",
    );
  });
});

describe("storage election at startup", () => {
  it("keeps invalid optional installs out of storage election and fails closed for required ones", async () => {
    const store = await installedStore("store-pg");
    const broken = await installedStore("other-store");
    Object.assign(broken, { section: {}, required: false });
    expect(storageCandidates([broken, store])).toEqual([store]);
    expect(() => storageCandidates([{ ...broken, required: true }, store])).toThrow(
      "required plugin manifest",
    );
  });

  it("loads only the provider closure from PG and rejects recursive or object-backed startup", async () => {
    const store = await installedStore("store-pg");
    const unrelated = await installedStore("other-store");
    const inventory = [unrelated, store];
    expect(storagePrerequisites(store, inventory, []).map((d) => d.name)).toEqual(["store-pg"]);
    expect(() => storagePrerequisites({ ...store, blobStore: "object" }, inventory, [])).toThrow(
      "cycle",
    );
    Object.assign(store.section.manifest, { permissions: { storage: true } });
    expect(() => storagePrerequisites(store, inventory, [])).toThrow("cycle");
  });
});
