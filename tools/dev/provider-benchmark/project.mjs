import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import {
  checkPackage,
  checkSourceEvidence,
  expected,
  expectedLinks,
  factories,
  inputs as frozenInputs,
  hashFile,
  inventory,
  json,
  poolPath,
  sha,
} from "./identity.mjs";

const providers = Object.keys(factories);
const workspace = ["plugin-sdk", "kernel", "testing", "plugin-tools", "plugin-client"];
const tools = ["typescript", "@types/node", "vitest"];
const arms = ["A", "B", "C"];
const groups = ["dependencies", "optionalDependencies", "devDependencies"];
function digest(value) {
  assert.match(value, /^sha512-[A-Za-z0-9+/]{86}==$/);
  return Buffer.from(value.slice(7), "base64").toString("hex");
}

function resolveWorkspaceEdge(repo, arm, key, name, version, edges) {
  const part = name.split("/")[1];
  assert(workspace.includes(part) && key.startsWith("local/"));
  let substituted = 0;
  if (repo === "plugins") {
    const rc = (
      arm === "C" ? { "plugin-sdk": 134, testing: 97 } : { "plugin-sdk": 130, testing: 91 }
    )[part];
    assert(rc);
    assert.equal(version.split("(")[0], `0.1.0-rc.${rc}`);
    substituted = 1;
  } else {
    assert.equal(version, `link:../${part}`);
  }
  edges[name] = `local/packages/${part}`;
  return substituted;
}

// Keep the snapshot suffix (including transitive peers) and the repository in every key.
export function graph(locks, arm) {
  const nodes = {};
  const links = {};
  const omitted = {};
  let substitutions = 0;
  function visitEdge(repo, key, group, name, ref, edges) {
    if (key === "local/tools" && !tools.includes(name)) return;
    assert(!Object.hasOwn(edges, name));
    const version = typeof ref === "string" ? ref : ref.version;
    if (name.startsWith("@capybara-hq/")) {
      substitutions += resolveWorkspaceEdge(repo, arm, key, name, version, edges);
      return;
    }
    const lock = locks[repo];
    const snap = Object.hasOwn(lock.snapshots, `${name}@${version}`)
      ? `${name}@${version}`
      : version;
    const actual = snap.split("(")[0];
    const row = lock.packages[actual];
    assert(row && !snap.includes("patch_hash=") && !actual.startsWith("@capybara-hq/"));
    if (
      Object.entries({ os: "linux", cpu: "x64", libc: "glibc" }).some(
        ([k, v]) => row[k] && !row[k].includes(v),
      )
    ) {
      assert.equal(group, "optionalDependencies");
      omitted[`${key}/${name}`] = snap;
      return;
    }
    const sri = row.resolution.integrity;
    digest(sri);
    const id = `${repo}/${snap}`;
    edges[name] = id;
    if (!nodes[id]) {
      nodes[id] = { actual, sri };
      visit(repo, id, lock.snapshots[snap]);
    }
  }
  function visit(repo, key, entry) {
    assert(entry);
    const edges = {};
    links[key] = edges;
    for (const group of groups) {
      for (const [name, ref] of Object.entries(entry[group] ?? {})) {
        visitEdge(repo, key, group, name, ref, edges);
      }
    }
  }
  for (const item of workspace) {
    visit("core", `local/packages/${item}`, locks.core.importers[`packages/${item}`]);
  }
  visit("core", "local/tools", locks.core.importers["."]);
  assert.equal(Object.keys(links["local/tools"]).length, tools.length);
  for (const item of providers) {
    visit("plugins", `local/plugins/${item}`, locks.plugins.importers[`plugins/${item}`]);
  }
  assert.equal(substitutions, 6);
  return { nodes, links, omitted };
}

export function publish(root, key, data, mode = 0o600) {
  assert(!key.split("/").some((p) => ["", ".", ".."].includes(p)));
  const path = join(root, key);
  mkdirSync(dirname(path), { recursive: true });
  assert.equal(realpathSync(dirname(path)), dirname(path));
  writeFileSync(path, data, { flag: "wx", mode });
}

export function vendorFile(store, integrity, executable) {
  const hex = digest(integrity);
  const bytes = readFileSync(
    join(store, "files", hex.slice(0, 2), hex.slice(2) + (executable ? "-exec" : "")),
  );
  assert.equal(createHash("sha512").update(bytes).digest("hex"), hex);
  return bytes;
}

export function rewrite(source, count) {
  assert.match(source, /^import \{\s+configUrlFetch,\s+[^{}]*\} from "@capybara-hq\/plugin-sdk";/);
  assert.equal(source.split("configUrlFetch(").length, count + 1);
  return (
    'import { configUrlFetch } from "./historical-fetch.js";\n' +
    source.replace(/configUrlFetch,\s+/, "")
  );
}

// Copy checked files out of the private pnpm 10 stores so no workspace hoist can
// satisfy an undeclared edge. Each peer context gets its own module directory.
function materialize(build, g) {
  const paths = {},
    slots = {};
  for (const [i, key] of Object.keys(g.nodes).sort().entries()) {
    const { actual, sri } = g.nodes[key];
    const hex = digest(sri);
    const store = resolve(key.startsWith("core/") ? "core" : "C", "store/v10");
    const index = json(
      join(store, "index", hex.slice(0, 2), `${hex.slice(2, 64)}-${actual.replace("/", "+")}.json`),
    );
    assert.equal(`${index.name}@${index.version}`, actual);
    slots[key] = `vendor/${i}/node_modules`;
    const dir = `${slots[key]}/${index.name}`;
    paths[key] = dir;
    const files = [];
    for (const [file, info] of Object.entries(index.files)) {
      assert(file.split("/")[0] !== "node_modules");
      const exec = Boolean(info.mode & 0o111);
      const bytes = vendorFile(store, info.integrity, exec);
      assert.equal(bytes.length, info.size);
      files.push([file, exec, sha(bytes)]);
      publish(build, `${dir}/${file}`, bytes, exec ? 0o700 : 0o600);
    }
    g.nodes[key].filesSha256 = sha(JSON.stringify(files.sort()));
    checkPackage(join(build, dir), actual);
  }
  for (const key of Object.keys(g.links)) {
    if (!key.startsWith("local/")) continue;
    paths[key] = key === "local/tools" ? "" : key.slice(6);
    slots[key] = join(paths[key], "node_modules");
  }
  function link(file, key) {
    const path = join(build, file);
    const target = join(build, paths[key]);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(relative(dirname(path), target), path);
    assert.equal(realpathSync(path), target);
  }
  for (const [key, edges] of Object.entries(g.links)) {
    for (const arm of key.startsWith("local/plugins/") ? arms : [""]) {
      for (const [name, target] of Object.entries(edges)) link(join(arm, slots[key], name), target);
    }
  }
  // TypeScript resolves kernel module augmentations from the vendor tree.
  for (const name of ["fastify", "@types/ws"])
    link(`vendor/node_modules/${name}`, g.links["local/packages/kernel"][name]);
  for (const provider of providers) {
    const key = `local/plugins/${provider}`;
    paths[key] = arms.map((arm) => join(arm, paths[key]));
  }
  return paths;
}

export function replacePool(base, replacement, pins = frozenInputs.pool) {
  assert.equal(sha(base), pins.baseSha256, "wrong pool base");
  assert.equal(sha(replacement), pins.sourceSha256, "wrong pool replacement");
  return replacement;
}

export function sourceEvidence(original, projected, pins) {
  const evidence = {
    originalSha256: sha(JSON.stringify(original)),
    projectedSha256: sha(JSON.stringify(projected)),
  };
  checkSourceEvidence(evidence, pins);
  return evidence;
}

function repoForArm(arm) {
  if (arm === "") return "core";
  if (arm === "C") return "C";
  return "AB";
}

function rewriteArmAFile(build, name, key, bytes, helper, projected) {
  for (const p of providers) {
    if (name !== `plugins/${p}/src/${p === "bailian" ? "config" : "index"}.ts`) continue;
    const rewritten = rewrite(bytes.toString(), { ark: 5, bailian: 1, deepseek: 2 }[p]);
    assert.equal(sha(rewritten), expected[p]);
    const file = `${dirname(key)}/historical-fetch.ts`;
    publish(build, file, helper);
    projected[file] = sha(helper);
    return rewritten;
  }
  return bytes;
}

function projectArmSources(build, arm, helper, original, projected) {
  const repo = repoForArm(arm);
  const dirs = arm ? providers.map((p) => `plugins/${p}`) : workspace.map((p) => `packages/${p}`);
  const selected = [
    "tsconfig.base.json",
    ...dirs.flatMap((dir) =>
      ["src", "tsconfig.json", "package.json"].map((file) => `${dir}/${file}`),
    ),
  ];
  if (arm === "C") selected.push(...dirs.map((dir) => `${dir}/test/fixtures.ts`));
  const rows = execFileSync("git", ["-C", repo, "ls-tree", "-rz", "HEAD", "--", ...selected], {
    encoding: "utf8",
  }).split("\0");
  for (const row of rows.filter(Boolean)) {
    const [, oid, name] = row.match(/^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/);
    const key = join(arm, name);
    let bytes = readFileSync(join(repo, name));
    assert.equal(
      createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
      oid,
    );
    original[key] = sha(bytes);
    if (key === poolPath) bytes = replacePool(bytes, readFileSync("pool.ts"));
    if (arm === "A") bytes = rewriteArmAFile(build, name, key, bytes, helper, projected);
    publish(build, key, bytes);
    projected[key] = sha(bytes);
  }
}

function sources(build) {
  const original = {};
  const projected = {};
  const helper = readFileSync("historical.ts", "utf8").replace(
    '"./net.js"',
    '"@capybara-hq/plugin-sdk"',
  );
  assert.equal(sha(helper), expected.helper);
  for (const arm of ["", ...arms]) {
    projectArmSources(build, arm, helper, original, projected);
  }
  assert.equal(Object.keys(projected).length, 2049);
  return { original, projected };
}

function compile(build, paths) {
  const binary = join(build, paths["core/@typescript/typescript-linux-x64@7.0.2"], "lib/tsc");
  assert(lstatSync(binary).mode & 0o111);
  const run = (...projects) =>
    execFileSync(binary, ["-b", "--pretty", "false", ...projects], {
      cwd: build,
      stdio: "inherit",
      env: { GOMAXPROCS: "2" },
    });
  run(...workspace.map((name) => `packages/${name}`));
  run(...arms.flatMap((arm) => providers.map((p) => `${arm}/plugins/${p}`)));
  const configs = providers.map((p) => {
    const file = `C/plugins/${p}/tsconfig.fixtures.json`;
    publish(
      build,
      file,
      JSON.stringify({
        extends: "../../tsconfig.base.json",
        compilerOptions: {
          rootDir: "test",
          outDir: "fixture-dist",
          types: ["node"],
          tsBuildInfoFile: "fixture.tsbuildinfo",
        },
        include: ["test/fixtures.ts"],
      }),
    );
    return file;
  });
  run(...configs);
  return hashFile(binary);
}

function rebind(build) {
  const fixtures = {};
  const barrel = readFileSync(join(build, "packages/testing/dist/index.js"), "utf8");
  const [, exports] = barrel.match(/export\s*\{([^{}]+)\}\s*from "\.\/media-samples\.js"/);
  for (const name of ["pdfSampleWord", "redPngBase64", "isPngBase64"])
    assert(
      exports
        .split(",")
        .map((s) => s.trim())
        .includes(name),
    );
  for (const provider of providers) {
    const file = join(build, "C/plugins", provider, "fixture-dist/fixtures.js");
    const before = readFileSync(file, "utf8");
    const after = before.replace(
      'from "@capybara-hq/testing"',
      'from "../../../../packages/testing/dist/media-samples.js"',
    );
    assert.equal(before === after, provider === "deepseek");
    assert(!after.includes("@capybara-hq/testing"));
    if (before !== after) writeFileSync(file, after);
    fixtures[provider] = { before: sha(before), after: sha(after) };
  }
  return fixtures;
}

function stage() {
  const build = resolve("build");
  mkdirSync(build);
  const kernelRequire = createRequire(resolve("core/packages/kernel/package.json"));
  assert(kernelRequire.resolve("yaml").startsWith(`${resolve("core/node_modules/.pnpm")}/`));
  const { parse } = kernelRequire("yaml");
  const locks = {},
    inputs = {};
  for (const name of ["core", "AB", "C"]) {
    const data = readFileSync(`${name}/pnpm-lock.yaml`, "utf8");
    locks[name] = parse(data);
    inputs[name] = {
      lockBlob: execFileSync("git", ["-C", name, "rev-parse", "HEAD:pnpm-lock.yaml"], {
        encoding: "utf8",
      }).trim(),
      revision: execFileSync("git", ["-C", name, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      lockSha256: sha(data),
    };
  }
  inputs.helper = {
    revision: "cd02665a6ef5dedfe1f914475a8978f43ef32358",
    sourceSha256: hashFile("historical.ts"),
  };
  const g = graph({ core: locks.core, plugins: locks.C }, "C");
  assert.deepEqual(graph({ core: locks.core, plugins: locks.AB }, "AB"), g);
  assert.equal(Object.keys(g.nodes).length, 712);
  assert.equal(Object.keys(g.omitted).length, 116);
  assert.equal(
    Object.values(g.links).reduce((n, v) => n + Object.keys(v).length, 0),
    1555,
  );
  const { original, projected } = sources(build);
  const evidence = sourceEvidence(original, projected);
  inputs.pool = {
    revision: process.argv[2],
    baseSha256: original[poolPath],
    sourceSha256: projected[poolPath],
  };
  assert.deepEqual(inputs, frozenInputs);
  const paths = materialize(build, g);

  for (const [name, rc] of Object.entries({ kernel: 192, "plugin-sdk": 134, testing: 99 })) {
    checkPackage(join(build, "packages", name), `@capybara-hq/${name}@0.1.0-rc.${rc}`);
  }
  assert.equal(g.links["local/packages/kernel"].undici, "core/undici@8.12.3");
  for (const p of ["ark", "deepseek"]) {
    const openai = g.links[`local/plugins/${p}`].openai;
    assert.equal(g.links[openai].undici, "plugins/undici@8.12.4");
  }
  const compilerSha256 = compile(build, paths);
  for (const [path, hash] of Object.entries(projected))
    assert.equal(hashFile(join(build, path)), hash);
  const fixtures = rebind(build);
  const runtime = {
    ...g,
    paths,
    aliases: Object.fromEntries(
      ["fastify", "@types/ws"].map((name) => [
        `vendor/node_modules/${name}`,
        g.links["local/packages/kernel"][name],
      ]),
    ),
  };
  publish(build, "module-links.json", JSON.stringify(expectedLinks(runtime)));
  const identity = {
    schema: "provider-build-v1",
    node: process.version,
    pnpm: "10.34.3",
    inputs,
    compilerSha256,
    nodeSha256: hashFile(process.execPath),
    ...evidence,
    projections: expected,
    fixtures,
    graph: runtime,
    graphSha256: sha(JSON.stringify(runtime)),
    inventory: inventory(build),
  };
  publish(process.cwd(), "identity.json", `${JSON.stringify(identity)}\n`);
}

if (import.meta.main) stage();
