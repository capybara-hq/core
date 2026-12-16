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
import { checkBinding, checkPackage, hashFile, inventory, sha, verifyBuild } from "./identity.mjs";
import { graph, publish, rewrite, vendorFile } from "./project.mjs";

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

test("inventory binds relocated links, extra patches, removed binaries and duplicate SDKs", async (t) => {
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
  const identity = {
    schema: "provider-build-v1",
    nodeSha256: hashFile(process.execPath),
    graph: {},
    graphSha256: sha("{}"),
    inventory: first,
  };
  await assert.rejects(verifyBuild(root, identity), /deep-equal/);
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

test("preflight checks actual ESM namespaces in all arms and refuses checkout fallback", async (t) => {
  const parent = fixture(t);
  const build = join(parent, "build");
  const sdk = "@capybara-hq/plugin-sdk";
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
    'import { currentScope } from "../infra/database/org-scope.js"; export function createExtensionNet() {}',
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
      const source = `import { configUrlFetch } from "${arm === "A" ? "./historical-fetch.js" : sdk}";`;
      if (provider === "bailian") publish(build, `${dir}config.js`, source);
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
  const identity = {
    schema: "provider-build-v1",
    nodeSha256: hashFile(process.execPath),
    graph: {},
    graphSha256: sha("{}"),
    inventory: inventory(build),
  };
  await verifyBuild(build, identity);
  publish(parent, "outside.mjs", "export const old=true;");
  publish(build, "leak.mjs", 'import "../outside.mjs";');
  await assert.rejects(import(join(build, "leak.mjs")), /outside projection/);
});
