import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

export function inventory(root, graph) {
  const vendor = new Map();
  if (graph)
    for (const [key, node] of Object.entries(graph.nodes)) {
      vendor.set(graph.paths[key], { node, entries: [] });
    }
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
        const hash = hashFile(file);
        files.push([key, stat.mode & 0o111, hash]);
        if (graph && key.startsWith("vendor/")) {
          const [, path, part] = key.match(
            /^(vendor\/\d+\/node_modules\/(?:@[^/]+\/)?[^/]+)\/(.+)$/,
          );
          vendor.get(path).entries.push([part, Boolean(stat.mode & 0o111), hash]);
        }
      }
    }
  }
  walk(root);
  for (const { node, entries } of vendor.values())
    assert.equal(node.filesSha256, sha(JSON.stringify(entries.sort())));
  return {
    files: files.length,
    links: links.length,
    filesSha256: sha(JSON.stringify(files)),
    linksSha256: sha(JSON.stringify(links.sort())),
  };
}

export const expected = {
  ark: "df44c9ff0c03721284ee9b34417db9263d7b6bf5af65c284fa341f10cea21c7b",
  bailian: "80435edb7240bf0e5f23e332c936926b8b380e49eabc353de24838ad39bd1236",
  deepseek: "8be17f5b60b25fe00c3b6a1f245833db26e8b1ab24977369074b225c2179852d",
  helper: "5edc549591033f83d7d739578c3fa82648bfba7372c121406ee668bcc0378a5c",
};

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
const resolutionsSeen = new Map();
const loaded = new Set();

function checkSlot(parent, specifier, file, links) {
  const name = specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
  let dir = dirname(parent);
  while (true) {
    const slot = join(dir, "node_modules", name);
    // Self-references use the package directory itself.
    const target = links[slot] ?? (parent.startsWith(`${slot}/`) ? slot : undefined);
    if (target) {
      assert(file.startsWith(`${target}/`), "wrong runtime slot");
      return;
    }
    if (dir === ".") break;
    dir = dirname(dir);
  }
  assert.fail("Unmapped dependency");
}
function guard(build) {
  const prefix = `${pathToFileURL(build).href}/`;
  if (rootURL) {
    assert.equal(rootURL, prefix);
    return;
  }
  rootURL = prefix;
  const links = json(canonical(build, "module-links.json"));
  const local = (url) => relative(build, fileURLToPath(url));
  const sdkURL = `${prefix}packages/plugin-sdk/dist/index.js`;
  registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url.startsWith(prefix)) loaded.add(local(url));
      return result;
    },
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (context.parentURL?.startsWith(prefix)) {
        assert(
          result.url.startsWith(prefix) || result.url.startsWith("node:"),
          "Module outside projection",
        );
        if (specifier === "@capybara-hq/plugin-sdk") assert.equal(result.url, sdkURL);
        if (
          result.url.startsWith(prefix) &&
          /^[a-zA-Z0-9_@-]/.test(specifier) &&
          !specifier.includes(":")
        ) {
          const parent = local(context.parentURL);
          const file = local(result.url);
          checkSlot(parent, specifier, file, links);
          const edge = { parent, specifier, file };
          resolutionsSeen.set(JSON.stringify(edge), edge);
        }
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

export const poolPath = "packages/kernel/src/net/pinned-client-pool.ts";
export const inputs = {
  pool: {
    revision: "121a7147eb2ed6ba47e7554a3707f7f8d3db96a9",
    baseSha256: "e80f7a40f2402f59096bd1c50d2cfd3a52f453aab72374008dcb240cefde7012",
    sourceSha256: "86ab230dc04b2ee552739826767278325e0c2242107bc0319d70108aedb63d3c",
  },
  core: {
    revision: "1e310cbeaff7990674bf15b445e624b96ddbdfe6",
    lockBlob: "34bcd2317f2afba405c46aa221e2bbefaa555813",
    lockSha256: "d0c5a21a908f46dc0e124492d35510f201d7d087a87ed0e76d80a8d789940801",
  },
  AB: {
    revision: "5c55866c3540f90051cd31e5366a2da493738779",
    lockBlob: "a712cffaf0660940358b69524a13660ef482f912",
    lockSha256: "07fb5617cdb3c9d1b4be45efb96420821ec5c7709e6b41f09462508b5f06c517",
  },
  C: {
    revision: "0b0eb7c94d73924f400e6e09df9131827b4c2e2f",
    lockBlob: "102931e1a5bf36c882e6d2f7ca810ca849a2f075",
    lockSha256: "3135c7a25a877a0365044a367bf239f2f9e7ac863d47e2e1692600a5c3992b63",
  },
  helper: {
    revision: "cd02665a6ef5dedfe1f914475a8978f43ef32358",
    sourceSha256: "3e8439e19f62e28b5bfca987168350d349289d6fbbed80c712ff1dd8064abc9e",
  },
};
const arms = ["A", "B", "C"];
const coreVersions = {
  kernel: 192,
  "plugin-sdk": 134,
  testing: 99,
  "plugin-client": 15,
  "plugin-tools": 47,
};

function frozenGraph(g) {
  const { nodes, links, omitted } = g;
  assert(nodes && links && omitted, "missing frozen graph");
  const lockNodes = Object.fromEntries(
    Object.entries(nodes).map(([key, { actual, sri }]) => [key, { actual, sri }]),
  );
  function sorted(value) {
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sorted(value[key])]),
    );
  }
  // Independent projection of both plugin locks. Exclude only materialization metadata.
  const hash = sha(JSON.stringify(sorted({ nodes: lockNodes, links, omitted })));
  assert.equal(
    hash,
    "7698ab134d81bb72643bea8d1d20282ded4ad2402f035b7573bfabc09e5b9121",
    "wrong frozen graph",
  );
  assert.deepEqual(
    g.aliases,
    Object.fromEntries(
      ["fastify", "@types/ws"].map((name) => [
        `vendor/node_modules/${name}`,
        links["local/packages/kernel"][name],
      ]),
    ),
  );
}

export function expectedLinks(g) {
  const links = {};
  const paths = {};
  for (const [i, key] of Object.keys(g.nodes).sort().entries()) {
    const name = g.nodes[key].actual;
    paths[key] = `vendor/${i}/node_modules/${name.slice(0, name.lastIndexOf("@"))}`;
  }
  for (const key of Object.keys(g.links)) {
    if (!key.startsWith("local/")) continue;
    const base = key.slice(6);
    if (key === "local/tools") paths[key] = "";
    else if (base.startsWith("plugins/")) paths[key] = arms.map((arm) => join(arm, base));
    else paths[key] = base;
  }
  assert.deepEqual(g.paths, paths);
  for (const [key, edges] of Object.entries(g.links)) {
    for (const path of [paths[key]].flat()) {
      const slot = g.nodes[key]
        ? `${path.split("/node_modules/")[0]}/node_modules`
        : join(path, "node_modules");
      for (const [name, target] of Object.entries(edges)) links[join(slot, name)] = paths[target];
    }
  }
  for (const [name, key] of Object.entries(g.aliases)) links[name] = paths[key];
  return links;
}

export function verifyLinks(build, g, actual) {
  const links = expectedLinks(g);
  const records = Object.entries(links).map(([name, target]) => [
    name,
    relative(dirname(name), target),
    target,
  ]);
  assert.equal(actual.linksSha256, sha(JSON.stringify(records.sort())), "wrong physical links");
  for (const [key, path] of Object.entries(g.paths)) {
    if (key === "local/tools") continue;
    if (g.nodes[key]) checkPackage(canonical(build, path), g.nodes[key].actual);
    else if (Array.isArray(path)) {
      const name = key.split("/").at(-1);
      for (const [i, dir] of path.entries()) {
        const version = { ark: 20, bailian: 21, deepseek: 18 }[name] + Number(i === 2);
        checkPackage(canonical(build, dir), `@capybara-hq/plugin-${name}@0.1.0-rc.${version}`);
      }
    } else {
      const name = key.split("/").at(-1);
      checkPackage(canonical(build, path), `@capybara-hq/${name}@0.1.0-rc.${coreVersions[name]}`);
    }
  }
  return links;
}

const sourcePins = {
  originalSha256: "f7e84cf9b4e510f8dfa5d97da85406e5ba9c0965c9471b2a6121022c5fc486e8",
  projectedSha256: "a5817fc8b6cd59ac8f3f88ea20e2f6bbb7c42173e4a4ef16029a1b6a1b850986",
};

export function checkSourceEvidence(id, pins = sourcePins) {
  assert.equal(id.originalSha256, pins.originalSha256, "wrong original inventory");
  assert.equal(id.projectedSha256, pins.projectedSha256, "wrong projected inventory");
}

export function checkPool(build, digest = inputs.pool.sourceSha256) {
  assert.equal(hashFile(canonical(build, poolPath)), digest, "wrong pool source");
}

function verifyProjection(build, id) {
  assert.deepEqual(id.inputs, inputs);
  assert.deepEqual(id.projections, expected);
  assert.equal(id.node, process.version);
  assert.equal(id.pnpm, "10.34.3");
  checkSourceEvidence(id);
  checkPool(build);
  const compiler = id.graph.paths["core/@typescript/typescript-linux-x64@7.0.2"];
  assert.equal(id.compilerSha256, hashFile(canonical(build, `${compiler}/lib/tsc`)));
  for (const p of Object.keys(factories)) {
    const base = `A/plugins/${p}/src/`;
    assert.equal(
      hashFile(canonical(build, `${base + (p === "bailian" ? "config" : "index")}.ts`)),
      expected[p],
    );
    assert.equal(hashFile(canonical(build, `${base}historical-fetch.ts`)), expected.helper);
    const after = readFileSync(canonical(build, `C/plugins/${p}/fixture-dist/fixtures.js`), "utf8");
    const before = after.replace(
      'from "../../../../packages/testing/dist/media-samples.js"',
      'from "@capybara-hq/testing"',
    );
    assert.deepEqual(id.fixtures[p], { before: sha(before), after: sha(after) });
  }
}

export async function verifyBuild(build, identity, expectedSha256) {
  assert.equal(sha(`${JSON.stringify(identity)}\n`), expectedSha256, "wrong identity handoff");
  assert.equal(identity.schema, "provider-build-v1");
  assert.equal(process.version, "v24.15.0");
  assert.equal(sha(JSON.stringify(identity.graph)), identity.graphSha256);
  frozenGraph(identity.graph);
  assert.equal(hashFile(process.execPath), identity.nodeSha256);
  const actual = inventory(build, identity.graph);
  assert.deepEqual(actual, identity.inventory);
  const links = verifyLinks(build, identity.graph, actual);
  assert.deepEqual(json(join(build, "module-links.json")), links);
  verifyProjection(build, identity);
  for (const provider of Object.keys(factories)) {
    for (const arm of arms) await loadClient(build, arm, provider);
    await loadFixture(build, provider);
  }
  return resolutions(build, identity.graph);
}

// Loader observations precede probes. An optional peer may resolve but never be loaded.
export function resolutions(build, g) {
  const observed = [...resolutionsSeen.values()]
    .filter((edge) => loaded.has(edge.file))
    .map((edge) => ({ ...edge, sha256: hashFile(canonical(build, edge.file)) }));
  const resolved = [];
  function probe(parent, specifier, key) {
    const path = g.paths[key];
    const file = relative(build, createRequire(canonical(build, parent)).resolve(specifier));
    assert(file.startsWith(`${path}/`));
    const entry = {
      parent,
      specifier,
      file,
      version: g.nodes[key].actual,
      sha256: hashFile(canonical(build, file)),
    };
    resolved.push(entry);
    return entry;
  }
  function requireObserved(parent, specifier, key) {
    const edge = observed.find((row) => row.parent === parent && row.specifier === specifier);
    assert(edge?.file.startsWith(`${g.paths[key]}/`), "missing module observation");
    return edge.file;
  }
  for (const module of ["safe-fetch", "proxy"]) {
    const file = `packages/kernel/dist/net/${module}.js`;
    const key = "core/undici@8.12.3";
    probe(file, "undici", key);
    requireObserved(file, "undici", key);
  }
  for (const p of ["ark", "deepseek"]) {
    const key = g.links[`local/plugins/${p}`].openai;
    assert.equal(g.nodes[key].actual, "openai@7.36.0");
    for (const arm of arms) {
      const parent = `${arm}/plugins/${p}/dist/openai-client.js`;
      const file = requireObserved(parent, "openai", key);
      probe(parent, "openai", key);
      probe(file, "undici", "plugins/undici@8.12.4");
    }
  }
  return { resolved, observed };
}
