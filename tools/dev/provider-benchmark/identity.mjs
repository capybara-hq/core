import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

export const factories = Object.freeze({
  ark: "createArkProvider",
  bailian: "createBailianProvider",
  deepseek: "createDeepSeekProvider",
});
export const sha = (data) => createHash("sha256").update(data).digest("hex");
export const hashFile = (path) => sha(readFileSync(path));
export const json = (path) => JSON.parse(readFileSync(path, "utf8"));

export function checkPackage(dir, expected) {
  const { name, version } = json(join(dir, "package.json"));
  assert.equal(`${name}@${version}`, expected);
}

export function inventory(root) {
  assert.equal(realpathSync(root), root);
  const files = [],
    links = [];
  function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name);
      const key = relative(root, file);
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(file);
        assert(!isAbsolute(target));
        const actual = relative(root, realpathSync(file));
        assert(actual && actual !== ".." && !actual.startsWith("../"));
        links.push([key, target, actual]);
      } else if (stat.isDirectory()) walk(file);
      else {
        assert(stat.isFile() && stat.nlink === 1);
        // Nested metadata in package assets need not be valid package manifests.
        if (
          name === "package.json" &&
          (!key.startsWith("vendor/") ||
            /^vendor\/\d+\/node_modules\/(?:@[^/]+\/)?[^/]+\/package.json$/.test(key))
        ) {
          if (json(file).name === "@capybara-hq/plugin-sdk")
            assert.equal(key, "packages/plugin-sdk/package.json");
        }
        files.push([key, stat.mode & 0o111, hashFile(file)]);
      }
    }
  }
  walk(root);
  return {
    files: files.length,
    links: links.length,
    filesSha256: sha(JSON.stringify(files)),
    linksSha256: sha(JSON.stringify(links)),
  };
}

export async function verifyBuild(build, identity) {
  assert.equal(identity.schema, "provider-build-v1");
  assert.equal(process.version, "v24.15.0");
  assert.equal(hashFile(process.execPath), identity.nodeSha256);
  assert.equal(sha(JSON.stringify(identity.graph)), identity.graphSha256);
  assert.deepEqual(inventory(build), identity.inventory);
  for (const provider of Object.keys(factories)) {
    for (const arm of ["A", "B", "C"]) await loadClient(build, arm, provider);
    await loadFixture(build, provider);
  }
}

export function checkBinding(source, arm) {
  const imports = [...source.matchAll(/import\s*\{([^{}]*)\}\s*from\s*"([^"]+)"/g)].filter(
    ([, list]) => list.split(",").some((name) => name.trim() === "configUrlFetch"),
  );
  assert.deepEqual(
    imports.map((match) => match[2]),
    [arm === "A" ? "./historical-fetch.js" : "@capybara-hq/plugin-sdk"],
  );
}

function canonical(root, name) {
  const file = join(root, name);
  assert.equal(realpathSync(file), file);
  return file;
}

// Hold the guard for late imports as well. Each measurement process owns one build.
let rootURL;
function guard(build) {
  const prefix = `${pathToFileURL(build).href}/`;
  if (rootURL) {
    assert.equal(rootURL, prefix);
    return;
  }
  rootURL = prefix;
  const sdkURL = `${prefix}packages/plugin-sdk/dist/index.js`;
  registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (context.parentURL?.startsWith(prefix)) {
        assert(
          result.url.startsWith(prefix) || result.url.startsWith("node:"),
          "Module outside projection",
        );
        if (specifier === "@capybara-hq/plugin-sdk") assert.equal(result.url, sdkURL);
      }
      return result;
    },
  });
}

const load = (file) => import(pathToFileURL(file).href);

export async function loadClient(build, arm, provider) {
  assert(["A", "B", "C"].includes(arm) && Object.hasOwn(factories, provider));
  guard(build);
  const before = globalThis.fetch;
  const base = `${arm}/plugins/${provider}/dist/`;
  const entry = canonical(build, `${base}index.js`);
  const binding = provider === "bailian" ? canonical(build, `${base}config.js`) : entry;
  const kernel = canonical(build, "packages/kernel/dist/ctx/net.js");
  const scopeFile = canonical(build, "packages/kernel/dist/infra/database/org-scope.js");
  const sdkFile = canonical(build, "packages/plugin-sdk/dist/index.js");
  const sdk = await load(sdkFile);
  for (const file of [entry, binding, kernel]) {
    const resolved = createRequire(file).resolve("@capybara-hq/plugin-sdk");
    assert.equal(resolved, sdkFile);
    assert.equal(await load(resolved), sdk);
  }
  checkBinding(readFileSync(binding, "utf8"), arm);
  const helper =
    arm === "A"
      ? (await load(canonical(build, `${base}historical-fetch.js`))).configUrlFetch
      : sdk.configUrlFetch;
  assert.equal(helper === sdk.configUrlFetch, arm !== "A");
  const net = await load(kernel);
  const scope = await load(scopeFile);
  const scopeImport = "../infra/database/org-scope.js";
  assert(readFileSync(kernel, "utf8").includes(`from "${scopeImport}"`));
  assert.equal(await load(createRequire(kernel).resolve(scopeImport)), scope);
  const factory = (await load(entry))[factories[provider]];
  for (const fn of [
    factory,
    helper,
    sdk.configUrlFetch,
    net.createExtensionNet,
    scope.withOrgScope,
    scope.currentScope,
  ])
    assert.equal(typeof fn, "function");
  assert.equal(globalThis.fetch, before);
  return { factory, sdk, net, scope, helper };
}

export async function loadFixture(build, provider) {
  assert(Object.hasOwn(factories, provider));
  guard(build);
  const file = canonical(build, `C/plugins/${provider}/fixture-dist/fixtures.js`);
  const text = readFileSync(file, "utf8");
  assert(!text.includes("@capybara-hq/testing"));
  if (provider !== "deepseek") {
    const spec = "../../../../packages/testing/dist/media-samples.js";
    assert(text.includes(`from "${spec}"`));
    assert.equal(
      createRequire(file).resolve(spec),
      canonical(build, "packages/testing/dist/media-samples.js"),
    );
  }
  const fixture = await load(file);
  assert.equal(typeof fixture[`${provider}Routes`], "function");
  return fixture;
}
