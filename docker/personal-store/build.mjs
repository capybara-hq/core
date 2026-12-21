// Run from the repository root after the frozen offline kernel build.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { personalStorageTreeDigest } from "../../packages/kernel/dist/extensions/isolated/personal-store/identity.js";
import {
  extractExtensionPackage,
  readExtensionPackage,
} from "../../packages/kernel/dist/extensions/package.js";
import { reviewedPackageFiles } from "../../packages/kernel/dist/extensions/package-files.js";

const require = createRequire(new URL("../../packages/kernel/package.json", import.meta.url));
const { build } = require("esbuild");
const npm = "@capybara-hq/plugin-object-store-s3";
const pins = require("./bootstrap.json").plugins.filter((p) => p.name === "object-store-s3");
assert.equal(pins.length, 1);
const [pin] = pins;
assert.equal(pin.required, true);
assert.equal(pin.source, "npm");
assert.equal(pin.npm, npm);
assert.match(pin.version, /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/);
const limits = {
  maxBytes: 10 * 1024 * 1024,
  hostSdkVersion: require("@capybara-hq/plugin-sdk/package.json").version,
  hostZodVersion: require("zod/package.json").version,
};

async function download() {
  const response = await fetch(
    `https://registry.npmjs.org/${npm}/-/plugin-object-store-s3-${pin.version}.tgz`,
    { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(30000) },
  );
  assert.equal(response.status, 200);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    assert(size <= limits.maxBytes);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function stage(bytes, outdir) {
  assert(bytes.length <= limits.maxBytes);
  const digest = createHash("sha512").update(bytes).digest();
  assert.equal(pin.integrity, `sha512-${digest.toString("base64")}`);
  const pkg = await readExtensionPackage(bytes, limits);
  assert.equal(pkg.packageJson.name, npm);
  assert.equal(pkg.packageJson.version, pin.version);
  assert.equal(pkg.section.name, pin.name);
  assert.equal(pkg.section.version, pin.version);
  const files = await reviewedPackageFiles(
    pin.name,
    bytes,
    { sha256: pkg.sha256, sha512: digest.toString("hex") },
    limits,
  );
  const treeDigest = personalStorageTreeDigest(files);
  const identity = {
    npm,
    version: pin.version,
    integrity: pin.integrity,
    sha256: pkg.sha256,
    entry: pkg.section.entry,
    sdkVersion: limits.hostSdkVersion,
    treeDigest,
  };
  await extractExtensionPackage(bytes, resolve(outdir, "extension"), limits);
  writeFileSync(resolve(outdir, "treeDigest"), treeDigest);
  writeFileSync(resolve(outdir, "identity.json"), JSON.stringify(identity));
  await bundle(outdir, identity);
}

export async function bundle(outdir, identity) {
  // Share one copy of the SDK and zod with the dynamically imported extension.
  const entryPoints = {
    worker: "packages/kernel/dist/extensions/isolated/personal-store/worker.js",
  };
  for (const [name, path] of [
    ["@capybara-hq/plugin-sdk", "packages/plugin-sdk/dist/index.js"],
    ["zod", "packages/kernel/node_modules/zod/index.js"],
  ]) {
    const dir = resolve(outdir, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      resolve(dir, "package.json"),
      JSON.stringify({ type: "module", exports: "./index.mjs" }),
    );
    entryPoints[`node_modules/${name}/index`] = path;
  }
  await build({
    entryPoints,
    outdir,
    platform: "node",
    target: "node24",
    format: "esm",
    bundle: true,
    splitting: true,
    outExtension: { ".js": ".mjs" },
    banner: {
      js: 'import {createRequire as nodeRequire} from "node:module"; const require=nodeRequire(import.meta.url);',
    },
    define: { REVIEWED_STORAGE: JSON.stringify(identity) },
  });
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url))
  await stage(await download(), "/personal-out");
