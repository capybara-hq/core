import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkBinding,
  checkPackage,
  checkPool,
  checkSourceEvidence,
  hashFile,
  inventory,
  loadClient,
  loadFixture,
  poolPath,
  resolutions,
  sha,
  verifyBuild,
  verifyLinks,
} from "./identity.mjs";
import { graph, publish, replacePool, rewrite, sourceEvidence, vendorFile } from "./project.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "projection-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return realpathSync(dir);
}

function locks(arm) {
  const sdk = arm === "C" ? 134 : 130;
  const importer = {
    dependencies: {
      "@capybara-hq/plugin-sdk": `0.1.0-rc.${sdk}`,
      "@capybara-hq/testing": `0.1.0-rc.${arm === "C" ? 97 : 91}`,
      lib: "1(peer@2)",
    },
  };
  const row = { resolution: { integrity: `sha512-${Buffer.alloc(64).toString("base64")}` } };
  return {
    core: {
      importers: {
        ".": { devDependencies: { typescript: "1", vitest: "1", "@types/node": "1" } },
        ...Object.fromEntries(
          ["plugin-sdk", "kernel", "testing", "plugin-tools", "plugin-client"].map((n) => [
            `packages/${n}`,
            {},
          ]),
        ),
      },
      packages: { "typescript@1": row, "vitest@1": row, "@types/node@1": row },
      snapshots: { "typescript@1": {}, "vitest@1": {}, "@types/node@1": {} },
    },
    plugins: {
      importers: Object.fromEntries(
        ["ark", "bailian", "deepseek"].map((n) => [`plugins/${n}`, importer]),
      ),
      packages: {
        "lib@1": row,
        "peer@2": row,
        "native@1": { ...row, os: ["linux"], cpu: ["x64"], libc: ["glibc"] },
        "other@1": { ...row, os: ["darwin"] },
      },
      snapshots: {
        "lib@1(peer@2)": {
          dependencies: { peer: "2" },
          optionalDependencies: { native: "1", other: "1" },
        },
        "peer@2": {},
        "native@1": {},
        "other@1": {},
      },
    },
  };
}

test("compare full peer keys, transitive links and Linux optional omissions after internal substitutions", () => {
  const c = graph(locks("C"), "C");
  assert.deepEqual(graph(locks("AB"), "AB"), c);
  assert.equal(Object.keys(c.nodes).length, 6);
  assert.equal(Object.keys(c.omitted).length, 1);
  const ab = locks("AB");
  ab.plugins.packages["native@1"].libc = ["musl"];
  assert.notDeepEqual(graph(ab, "AB"), c);
  const drift = locks("AB");
  drift.plugins.snapshots["lib@1(peer@3)"] = drift.plugins.snapshots["lib@1(peer@2)"];
  drift.plugins.importers["plugins/ark"].dependencies.lib = "1(peer@3)";
  assert.notDeepEqual(graph(drift, "AB"), c);
  delete drift.plugins.snapshots["peer@2"];
  assert.throws(() => graph(drift, "AB"));
  assert.throws(() => graph(locks("AB"), "C"));
});

test("only the named helper import can change", () => {
  const source =
    'import { configUrlFetch, other } from "@capybara-hq/plugin-sdk";\nconfigUrlFetch(net);';
  const a = rewrite(source, 1);
  checkBinding(a, "A");
  checkBinding(source, "B");
  assert.throws(() => checkBinding(a, "C"));
  assert.throws(() => rewrite(source, 2));
  assert.throws(() => rewrite(source.replace("plugin-sdk", "other"), 1));
  assert.throws(() => checkBinding(a.replace("historical-fetch", "other"), "A"));
});

test("duplicate outputs, missing or changed vendor files and wrong versions stop staging", (t) => {
  const root = fixture(t);
  publish(root, "dist/output.js", "test");
  assert.throws(() => publish(root, "dist/output.js", "test"));
  assert.throws(() => publish(root, "../outside", "test"));
  assert.throws(() => vendorFile(root, `sha512-${Buffer.alloc(64).toString("base64")}`, false));
  publish(root, `files/00/${"0".repeat(126)}`, "altered");
  assert.throws(
    () => vendorFile(root, `sha512-${Buffer.alloc(64).toString("base64")}`, false),
    /strictly equal/,
  );
  publish(root, "package.json", '{"name":"undici","version":"8.12.3"}');
  checkPackage(root, "undici@8.12.3");
  assert.throws(() => checkPackage(root, "undici@8.12.4"));
});

test("inventory binds relocated links, extra patches, removed binaries and duplicate SDKs", (t) => {
  const root = fixture(t);
  for (const name of ["sdk", "other"]) mkdirSync(join(root, name));
  const link = join(root, "alias");
  symlinkSync("sdk", link);
  const first = inventory(root);
  symlinkTarget("other");
  assert.notDeepEqual(inventory(root), first);
  symlinkTarget("sdk");
  assert.deepEqual(inventory(root), first);
  publish(root, "sdk/package.json", '{"name":"@capybara-hq/plugin-sdk"}');
  assert.throws(() => inventory(root));
  unlinkSync(join(root, "sdk/package.json"));
  publish(root, "binary", "test");
  const built = inventory(root);
  unlinkSync(join(root, "binary"));
  assert.notDeepEqual(inventory(root), built);
  writeFileSync(join(root, "extra.patch"), "");
  assert.notDeepEqual(inventory(root), first);
  symlinkTarget("..");
  assert.throws(() => inventory(root));
  function symlinkTarget(target) {
    unlinkSync(link);
    symlinkSync(target, link);
  }
});

test("loader checks actual ESM namespaces in all arms and refuses checkout fallback", async (t) => {
  const parent = fixture(t);
  const build = join(parent, "build");
  const sdk = "@capybara-hq/plugin-sdk";
  publish(
    build,
    "module-links.json",
    JSON.stringify({
      "node_modules/@capybara-hq/plugin-sdk": "packages/plugin-sdk",
      "node_modules/undici": "expected",
      "node_modules/openai": "node_modules/openai",
      "node_modules/openai/node_modules/undici": "node_modules/openai/node_modules/undici",
      "packages/kernel/node_modules/undici": "packages/kernel/node_modules/undici",
    }),
  );
  for (const name of [
    "packages/kernel/node_modules/undici",
    "node_modules/openai",
    "node_modules/openai/node_modules/undici",
  ]) {
    publish(build, `${name}/package.json`, '{"type":"commonjs","main":"./index.js"}');
    publish(build, `${name}/index.js`, "module.exports={};");
  }
  for (const name of ["proxy", "safe-fetch"])
    publish(build, `packages/kernel/dist/net/${name}.js`, 'import "undici";');
  const declarations = "export function configUrlFetch() {}";
  publish(build, "package.json", '{"type":"module"}');
  publish(
    build,
    "packages/plugin-sdk/package.json",
    JSON.stringify({ name: sdk, type: "module", exports: "./dist/index.js" }),
  );
  publish(build, "packages/plugin-sdk/dist/index.js", declarations);
  publish(
    build,
    "packages/kernel/dist/infra/database/org-scope.js",
    "export function withOrgScope() {} export function currentScope() {}",
  );
  publish(
    build,
    "packages/kernel/dist/ctx/net.js",
    'import "../net/safe-fetch.js"; import "../net/proxy.js"; import { currentScope } from "../infra/database/org-scope.js"; export function createExtensionNet() {}',
  );
  mkdirSync(join(build, "node_modules/@capybara-hq"), { recursive: true });
  symlinkSync("../../packages/plugin-sdk", join(build, "node_modules", sdk));
  for (const [provider, name] of Object.entries({
    ark: "Ark",
    bailian: "Bailian",
    deepseek: "DeepSeek",
  })) {
    for (const arm of ["A", "B", "C"]) {
      const dir = `${arm}/plugins/${provider}/dist/`;
      if (arm === "A") publish(build, `${dir}historical-fetch.js`, declarations);
      if (provider !== "bailian") publish(build, `${dir}openai-client.js`, 'import "openai";');
      const source = `import "./openai-client.js"; import { configUrlFetch } from "${arm === "A" ? "./historical-fetch.js" : sdk}";`;
      if (provider === "bailian")
        publish(build, `${dir}config.js`, source.replace('import "./openai-client.js";', ""));
      publish(
        build,
        `${dir}index.js`,
        `${provider === "bailian" ? 'import "./config.js";' : source}export function create${name}Provider() {}`,
      );
    }
    publish(
      build,
      `C/plugins/${provider}/fixture-dist/fixtures.js`,
      `${provider === "deepseek" ? "" : 'import { sample } from "../../../../packages/testing/dist/media-samples.js";'}export function ${provider}Routes() {}`,
    );
  }
  publish(build, "packages/testing/dist/media-samples.js", "export const sample=0;");
  for (const p of ["ark", "bailian", "deepseek"]) {
    for (const arm of ["A", "B", "C"]) await loadClient(build, arm, p);
    await loadFixture(build, p);
  }
  const result = resolutions(build, {
    paths: {
      "core/undici@8.12.3": "packages/kernel/node_modules/undici",
      "plugins/undici@8.12.4": "node_modules/openai/node_modules/undici",
      client: "node_modules/openai",
    },
    nodes: {
      "core/undici@8.12.3": { actual: "undici@8.12.3" },
      "plugins/undici@8.12.4": { actual: "undici@8.12.4" },
      client: { actual: "openai@7.36.0" },
    },
    links: {
      "local/plugins/ark": { openai: "client" },
      "local/plugins/deepseek": { openai: "client" },
    },
  });
  assert.equal(result.resolved.length, 14);
  assert.equal(result.observed.filter((edge) => edge.specifier === "undici").length, 2);
  publish(parent, "outside.mjs", "export const old=true;");
  publish(build, "leak.mjs", 'import "../outside.mjs";');
  await assert.rejects(import(join(build, "leak.mjs")), /outside projection/);
  publish(build, "node_modules/undici/index.js", "export const version=0;");
  publish(build, "wrong.mjs", 'import "undici";');
  await assert.rejects(import(join(build, "wrong.mjs")), /wrong runtime slot/);
});

test("production preflight rejects empty and relabeled graphs even when rehashed", async (t) => {
  const root = fixture(t);
  const identity = {
    schema: "provider-build-v1",
    inventory: inventory(root),
    nodeSha256: hashFile(process.execPath),
  };
  for (const graph of [{}, graphFixture()]) {
    Object.assign(identity, { graph, graphSha256: sha(JSON.stringify(graph)) });
    await assert.rejects(
      verifyBuild(root, identity, sha(`${JSON.stringify(identity)}\n`)),
      /frozen graph/,
    );
    await assert.rejects(verifyBuild(root, identity, sha("wrong handoff")), /handoff/);
  }
  function graphFixture() {
    const result = graph(locks("C"), "C");
    result.links["local/plugins/ark"].lib = "plugins/native@1";
    return result;
  }
});

test("wrong in-build Undici cannot be certified by refreshing inventory", (t) => {
  const build = fixture(t);
  const versions = ["8.12.3", "8.12.4"];
  const g = {
    nodes: {},
    links: { "local/packages/kernel": { undici: "core/undici@8.12.3" } },
    paths: { "local/packages/kernel": "packages/kernel" },
    aliases: {},
  };
  for (const [i, version] of versions.entries()) {
    const key = `${i ? "plugins" : "core"}/undici@${version}`;
    const dir = `vendor/${i}/node_modules/undici`;
    g.nodes[key] = { actual: `undici@${version}` };
    g.links[key] = {};
    g.paths[key] = dir;
    publish(build, `${dir}/package.json`, JSON.stringify({ name: "undici", version }));
  }
  publish(
    build,
    "packages/kernel/package.json",
    '{"name":"@capybara-hq/kernel","version":"0.1.0-rc.192"}',
  );
  const path = join(build, "packages/kernel/node_modules");
  mkdirSync(path);
  const link = join(path, "undici");
  symlinkSync("../../../vendor/0/node_modules/undici", link);
  verifyLinks(build, g, inventory(build));
  unlinkSync(link);
  symlinkSync("../../../vendor/1/node_modules/undici", link);
  assert.throws(() => verifyLinks(build, g, inventory(build)), /physical links/);
});

test("the common pool replacement checks both inputs before publication", () => {
  const pins = { baseSha256: sha("base"), sourceSha256: sha("corrected") };
  assert.equal(replacePool("base", "corrected", pins), "corrected");
  assert.throws(() => replacePool("other", "corrected", pins), /pool base/);
  assert.throws(() => replacePool("base", "other", pins), /pool replacement/);
  assert.throws(() => replacePool("base", "corrected"), /pool base/);
});

test("the source inventory binds every projected file and rejects stale evidence", (t) => {
  const build = fixture(t);
  const original = { [poolPath]: sha("base"), other: sha("unchanged") };
  const projected = { ...original, [poolPath]: sha("corrected") };
  const pins = {
    originalSha256: sha(JSON.stringify(original)),
    projectedSha256: sha(JSON.stringify(projected)),
  };
  assert.deepEqual(sourceEvidence(original, projected, pins), pins);
  assert.throws(
    () => sourceEvidence(original, { ...projected, other: sha("extra") }, pins),
    /projected/,
  );
  assert.throws(() => sourceEvidence(projected, projected, pins), /original/);
  assert.throws(
    () =>
      checkSourceEvidence({
        originalSha256: "f7e84cf9b4e510f8dfa5d97da85406e5ba9c0965c9471b2a6121022c5fc486e8",
        projectedSha256: "e88f5b04e357c96eb3db6deb3b1ed850753455b5ec84265296d620b8b72d75b9",
      }),
    /projected/,
  );
  publish(build, poolPath, "corrected", 0o400);
  checkPool(build, projected[poolPath]);
  assert.throws(() => checkPool(build), /pool source/);
});
