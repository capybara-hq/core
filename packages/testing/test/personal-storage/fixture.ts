import { createHash } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  bootstrapPinInputs,
  extractExtensionPackage,
  freshBootstrapReview,
  readExtensionPackage,
} from "@capybara-hq/kernel";
import { bootstrapFileName, SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { vi } from "vitest";
import * as manifests from "../../../kernel/src/extensions/bootstrap-manifest.js";
import { personalStorageTreeDigest } from "../../../kernel/src/extensions/isolated/personal-store/identity.js";
import { reviewedPackageFiles } from "../../../kernel/src/extensions/package-files.js";
import { fakeExtensionDir, packPluginArchive } from "../../src/fixtures.js";

export const store = "object-store-s3";
const npm = "@capybara-hq/plugin-object-store-s3";
export async function fixture(dir: string) {
  const from = fakeExtensionDir("isolation-object-store");
  const source = join(dir, "source");
  await mkdir(join(source, "src"), { recursive: true });
  await symlink(resolve("packages/testing/node_modules"), join(source, "node_modules"), "dir");
  const metadata = ".capybara-plugin/plugin.json";
  await mkdir(join(source, ".capybara-plugin"));
  await writeFile(
    join(source, metadata),
    (await readFile(join(from, metadata), "utf8")).replace("isolation-object-store", store),
  );
  const pkg = JSON.parse(await readFile(join(from, "package.json"), "utf8"));
  await writeFile(join(source, "package.json"), JSON.stringify({ ...pkg, name: npm }));
  // Request an invalid broker step for one sentinel key. The host must reject it.
  const code = (await readFile(join(from, "src/index.ts"), "utf8"))
    .replace('name: "isolation-object-store"', 'name: "object-store-s3"')
    .replace(
      'operation.key === "deployment/crash") process.exit(1);',
      'operation.key === "deployment/unsupported") await next("deletePage");',
    );
  await writeFile(join(source, "src/index.ts"), code);
  const { bytes, sha256 } = await packPluginArchive(source, dir);
  const digest = createHash("sha512").update(bytes).digest();
  const sha512 = digest.toString("hex");
  const integrity = `sha512-${digest.toString("base64")}`;
  const limits = { maxBytes: 10 * 1024 * 1024, hostSdkVersion: SDK_VERSION };
  const { section, packageJson } = await readExtensionPackage(bytes, limits);
  if (
    packageJson.name !== npm ||
    section.name !== store ||
    !code.includes("deployment/unsupported")
  )
    throw new Error("Unexpected synthetic store");
  const pin = {
    name: store,
    npm,
    version: section.version,
    source: "npm" as const,
    integrity,
    required: true,
  };
  // npm pins require marketplace provenance even for a fully offline directory.
  const file = join(dir, "bootstrap.json");
  await writeFile(
    file,
    JSON.stringify({
      schemaVersion: 1,
      marketplace: { url: "https://example.test/plugins.git", commit: "0".repeat(40) },
      plugins: [pin],
    }),
  );
  const manifest = await manifests.readBootstrapManifest(file);
  // Only the offline reviewer substitutes its built-in manifest. The real kernels
  // read the matching file from their own container filesystem.
  const read = vi.spyOn(manifests, "readBootstrapManifest").mockResolvedValue(manifest);
  const inputs = await bootstrapPinInputs(
    manifest,
    new Map([[store, bytes]]),
    limits.maxBytes,
  ).finally(() => read.mockRestore());
  const review = freshBootstrapReview(inputs, "personal_storage", { scope: "public" });
  if (!review.complete) throw new Error("Incomplete synthetic bootstrap review");
  const files = await reviewedPackageFiles(store, bytes, { sha256, sha512 }, limits);
  const identity = {
    npm,
    version: pin.version,
    integrity,
    sha256,
    entry: section.entry,
    treeDigest: personalStorageTreeDigest(files),
  };
  const app = join(dir, "app");
  await mkdir(app);
  await extractExtensionPackage(bytes, join(app, "extension"), limits);
  await writeFile(join(app, "treeDigest"), identity.treeDigest);
  await mkdir(join(dir, "bootstrap"));
  await writeFile(join(dir, "bootstrap", bootstrapFileName(pin)), bytes);
  return {
    review,
    identity,
    candidate: {
      name: store,
      version: pin.version,
      source: "bootstrap" as const,
      required: true,
      sha256,
      sha512,
      section,
      files,
    },
  };
}
