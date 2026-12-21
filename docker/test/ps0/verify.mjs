import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import {
  extractExtensionPackage,
  readExtensionPackage,
} from "./scratch/source/packages/kernel/dist/extensions/package.js";

const json = (f) => JSON.parse(fs.readFileSync(f));
const buf = fs.readFileSync("scratch/pin.tgz");
const pin = json("scratch/source/packages/kernel/bootstrap.json").plugins.find(
  (p) => p.name === "object-store-s3",
);
assert.equal(pin.npm, "@capybara-hq/plugin-object-store-s3");
assert.equal(pin.version, "0.1.0-rc.18");
assert.equal(pin.required, true);
assert.equal(pin.source, "npm");
assert.equal(pin.integrity, `sha512-${createHash("sha512").update(buf).digest("base64")}`);
const expected = json("pin.json");
assert.equal(pin.integrity, expected.integrity);
const opts = {
  maxBytes: 10485760,
  hostSdkVersion: json("scratch/source/packages/plugin-sdk/package.json").version,
  hostZodVersion: json("scratch/source/packages/kernel/node_modules/zod/package.json").version,
};
const pkg = await readExtensionPackage(buf, opts);
assert.equal(pkg.packageJson.version, pin.version);
assert.equal(pkg.packageJson.name, pin.npm);
const dir = "scratch/reviewed";
await extractExtensionPackage(buf, dir, opts);
assert.equal(pkg.sha256, expected.sha256);
assert.deepEqual(pkg.files.map((x) => x.path).sort(), Object.keys(expected.hashes).sort());
assert.equal(json(`${dir}/.capybara-plugin/plugin.json`).extension.entry, "./dist/index.mjs");
