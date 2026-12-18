import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import {
  type BootstrapEntry,
  type BootstrapManifest,
  bootstrapFileName,
  configJsonSchema,
  defineExtension,
  type ExtensionManifest,
  PLUGIN_MANIFEST_FILE,
  type PluginManifest,
  SDK_VERSION,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
// Type only: the web e2e loads this module by path, and importing @capybara-hq/testing's index
// would pull the kernel source into that loader (see packFake)
import type { FakeExtensionName } from "@capybara-hq/testing";
// Subpaths without kernel or container imports, so unit tests and the web e2e loader stay fast
// and never pull the full `@capybara-hq/testing` barrel inside test bodies.
import { registerTestExtensionNames } from "@capybara-hq/testing/fixture-names";
import {
  FIXTURE_PURPOSES_SOURCE,
  withFixturePurposes,
} from "@capybara-hq/testing/fixture-purposes";
import { pack as tarPack } from "tar-stream";
import { readPluginPackage } from "../../src/catalog/plugin-package.js";
import type { OfficialPublisherProof } from "../../src/packages/official-publisher.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** A stand-in for the proof already persisted by the import verifier in a disposable test DB. */
export function fixturePublisherProof(revision: {
  name: string;
  version: string;
  integrity: string;
}): OfficialPublisherProof {
  return {
    checked: true,
    policyVersion: 1,
    repository: "https://github.com/capybara-hq/plugins",
    workflow: ".github/workflows/release.yml",
    buildType: "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
    commit: "1".repeat(40),
    evidenceDigest: "2".repeat(64),
    revision,
  };
}

/** Packs an inert artifact so CLI review must use metadata without evaluating the server entry. */
export async function writeStaticReviewFixture(entry: string, root: string): Promise<string> {
  const { default: manifest } = (await import(pathToFileURL(entry).href)) as {
    default: ExtensionManifest;
  };
  const files: Record<string, Uint8Array> = {};
  if (manifest.migrations) {
    const dir = resolve(dirname(entry), manifest.migrations);
    for (const file of await readdir(dir, { withFileTypes: true })) {
      if (file.isFile() && file.name.endsWith(".sql")) {
        files[`migrations/${file.name}`] = await readFile(join(dir, file.name));
      }
    }
  }
  const schema = manifest.config?.deployment;
  const clientEntry = "./dist/client/client.mjs";
  const clientBytes = Buffer.from("export default {};");
  const client = manifest.permissions?.client
    ? {
        entry: clientEntry,
        realm: "inPage",
        apiVersion: 1,
        integrity: {
          [clientEntry]: `sha384-${createHash("sha384").update(clientBytes).digest("base64")}`,
        },
      }
    : undefined;
  if (client) files[clientEntry.slice(2)] = clientBytes;
  const bytes = await pluginTgz({
    manifest: {
      name: manifest.name,
      version: manifest.version,
      publisher: "Test fixtures",
      description: "A repository test fixture",
    },
    files,
    extension: {
      manifest: { ...staticManifestOf(manifest) },
      section: {
        ...(client && { client }),
        ...(manifest.migrations && { migrations: "./migrations" }),
        ...(schema && { configSchemas: { deployment: configJsonSchema(schema) } }),
      },
      entry: 'throw new Error("CLI review evaluated a plugin entry");\n',
    },
  });
  await mkdir(root, { recursive: true });
  const path = join(root, `${manifest.name}.tgz`);
  await writeFile(path, bytes);
  return path;
}

/** 用 tar-stream 拼一个 gzip 后的 tar（文件条目都在 `package/` 下由调用方写明）。 */
export async function tgz(entries: { name: string; data: string | Buffer }[]): Promise<Uint8Array> {
  const p = tarPack();
  const chunks: Buffer[] = [];
  const done = (async () => {
    for await (const c of p) chunks.push(c as Buffer);
  })();
  for (const e of entries) {
    const data = Buffer.from(e.data);
    await new Promise<void>((res, rej) =>
      p.entry({ name: e.name, type: "file", mode: 0o644, size: data.length }, data, (err) =>
        err ? rej(err) : res(),
      ),
    );
  }
  p.finalize();
  await done;
  return new Uint8Array(gzipSync(Buffer.concat(chunks)));
}

/** The extension part of {@link pluginTgz}. */
export interface ExtensionTgzOpts {
  /** Overrides of the static extension manifest (default: that of the default entry). */
  manifest?: Record<string, unknown>;
  /** Additions to / overrides of the extension section (e.g. `{ migrations: "./migrations" }`). */
  section?: Record<string, unknown>;
  /** The entry module's code (replaces the default entry, which exports a no-op defineExtension). */
  entry?: string;
  /**
   * `false` keeps the declarations as written: no generated fixture purposes (for the tests of
   * how a revision without purposes is reviewed, blocked or skipped). See {@link pluginTgz}.
   */
  purposes?: boolean;
}

/** A call of `defineExtension(` in entry code (not a member call, not a longer identifier). */
const DEFINE_CALL = /(?<![\w$.])defineExtension\(/g;

/**
 * The entry code with every `defineExtension(input)` call taking its input through
 * `withFixturePurposes` (embedded from {@link FIXTURE_PURPOSES_SOURCE}); `undefined` when the code
 * calls no `defineExtension` (an entry that is never loaded as an extension).
 */
/** An import of `withFixturePurposes` from the testing package, as a checked-in fixture writes it. */
const FIXTURE_PURPOSES_IMPORT =
  /^import\s*\{\s*withFixturePurposes\s*\}\s*from\s*["']@capybara-hq\/testing(?:\/fixture-purposes)?["'];?[^\n]*\n/m;

function entryWithFixturePurposes(code: string): string | undefined {
  if (!new RegExp(DEFINE_CALL.source).test(code)) return undefined;
  if (/\bwithFixturePurposes\b/.test(code)) {
    // the source already applies it (a checked-in fixture's code): its import of the testing
    // package does not resolve inside the packed plugin, so the same function is embedded instead,
    // once (a second declaration of it would not parse)
    const stripped = code.replace(FIXTURE_PURPOSES_IMPORT, "");
    return [FIXTURE_PURPOSES_SOURCE, stripped].join("\n");
  }
  return [
    FIXTURE_PURPOSES_SOURCE,
    "const defineFixtureExtension = (def) => defineExtension(withFixturePurposes(def));",
    code.replace(DEFINE_CALL, "defineFixtureExtension("),
  ].join("\n");
}

/**
 * Provisions a packed extension's database login in the vitest process's prepared test databases.
 * Browser tests (Playwright's global setup) prepare none.
 */
async function registerFixtureName(name: string): Promise<void> {
  if (process.env.VITEST === undefined) return;
  await registerTestExtensionNames([name]);
}
/**
 * A valid minimal plugin tgz in the 0.1.0 layout: `.capybara-plugin/plugin.json` (from `manifest`,
 * with `schemaVersion`, `version` 1.0.0, `publisher` and `description` filled in when missing),
 * `package.json` (npm name `packageName`, default `@test/plugin-<name>`) and `files` (paths
 * relative to the package root). With `extension` the plugin has an extension: `dist/index.mjs`
 * (`extension.entry`) exports `defineExtension` with the plugin's name and version, and the static
 * manifest in plugin.json matches it; without it the plugin is declarative (no peerDependencies).
 *
 * Fixture purposes: unless `extension.purposes` is `false`, every declaration without a purpose
 * gets a generated one (`withFixturePurposes` of `@capybara-hq/testing`), so the revision is
 * grantable under `extensionPermissions.autoApprove`. It is applied to both sides the kernel
 * compares at load (`manifest_mismatch`): the static manifest in plugin.json and each
 * `defineExtension(…)` call of the entry. An entry that calls no `defineExtension` is left as it
 * is, and so is its static manifest.
 */
export async function pluginTgz(opts: {
  manifest: Partial<PluginManifest> & { name: string };
  packageName?: string;
  files?: Record<string, string | Uint8Array>;
  extension?: ExtensionTgzOpts;
}): Promise<Uint8Array> {
  const name = opts.manifest.name;
  const version = opts.manifest.version ?? "1.0.0";
  const ext = opts.extension;
  const entries: { name: string; data: string | Buffer }[] = [];
  let extension: Record<string, unknown> | undefined;
  if (ext !== undefined) {
    await registerFixtureName(name);
    const real: ExtensionManifest = defineExtension({
      name,
      version,
      sdk: "^0.1.0-rc.0",
      provides: [],
      permissions: {},
      setup() {},
    });
    const code =
      ext.entry ??
      [
        'import { defineExtension } from "@capybara-hq/plugin-sdk";',
        `export default defineExtension({ name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)}, sdk: "^0.1.0-rc.0", provides: [], permissions: {}, setup() {} });`,
      ].join("\n");
    const withPurposes = ext.purposes === false ? undefined : entryWithFixturePurposes(code);
    const statics = { ...staticManifestOf(real), ...ext.manifest };
    extension = {
      entry: "./dist/index.mjs",
      manifest: withPurposes === undefined ? statics : withFixturePurposes(statics),
      ...ext.section,
    };
    entries.push({ name: "package/dist/index.mjs", data: withPurposes ?? code });
  }
  const manifest = {
    schemaVersion: 1,
    publisher: "Test",
    description: `Test plugin ${name}`,
    ...opts.manifest,
    version,
    ...(extension !== undefined && { extension }),
  };
  const pkg = {
    name: opts.packageName ?? `@test/plugin-${name}`,
    version,
    type: "module",
    ...(ext !== undefined && {
      peerDependencies: { "@capybara-hq/plugin-sdk": "^0.1.0-rc.0", zod: "^4.0.0" },
    }),
  };
  return tgz([
    { name: "package/package.json", data: JSON.stringify(pkg) },
    { name: `package/${PLUGIN_MANIFEST_FILE}`, data: JSON.stringify(manifest) },
    ...entries,
    ...Object.entries(opts.files ?? {}).map(([path, data]) => ({
      name: `package/${path}`,
      data: typeof data === "string" ? data : Buffer.from(data),
    })),
  ]);
}

/**
 * A tgz in the pre-0.1.0 format (for the rejection tests): an extension package with a `capybara`
 * section in package.json, or with `appYaml` a plugin bundle (`app.yaml`, no `capybara` section).
 * Neither has `.capybara-plugin/plugin.json`.
 */
export async function legacyTgz(
  opts: { name?: string; version?: string; packageName?: string; appYaml?: boolean } = {},
): Promise<Uint8Array> {
  const name = opts.name ?? "legacy-pkg";
  const version = opts.version ?? "1.0.0";
  const packageName = opts.packageName ?? `@test/plugin-${name}`;
  if (opts.appYaml) {
    return tgz([
      { name: "package/package.json", data: JSON.stringify({ name: packageName, version }) },
      {
        name: "package/app.yaml",
        data: `schemaVersion: 1\nname: ${name}\nversion: ${version}\nplugins: []\n`,
      },
    ]);
  }
  const real: ExtensionManifest = defineExtension({
    name,
    version,
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions: {},
    setup() {},
  });
  const pkg = {
    name: packageName,
    version,
    type: "module",
    peerDependencies: { "@capybara-hq/plugin-sdk": "^0.1.0-rc.0", zod: "^4.0.0" },
    capybara: {
      kind: "plugin",
      entry: "dist/index.mjs",
      sdk: "^0.1.0-rc.0",
      manifest: staticManifestOf(real),
    },
  };
  return tgz([
    { name: "package/package.json", data: JSON.stringify(pkg) },
    {
      name: "package/dist/index.mjs",
      data: [
        'import { defineExtension } from "@capybara-hq/plugin-sdk";',
        `export default defineExtension({ name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)}, sdk: "^0.1.0-rc.0", provides: [], permissions: {}, setup() {} });`,
      ].join("\n"),
    },
  ]);
}

/** {@link lifePkg} 的选项。 */
export interface LifePkgOptions {
  name?: string;
  version: string;
  provides?: string[];
  requires?: string[];
  optional?: string[];
  /** package.json 的 npm 包名（默认 `@test/plugin-<name>`）。 */
  packageName?: string;
  /**
   * SQL under `migrations/` in the package (declares `extension.migrations` when present). The
   * tables its `CREATE TABLE` statements create are declared too (`migrations.tables`, where
   * their fixture purposes go), as a packed plugin declares them.
   */
  migrations?: { file: string; sql: string }[];
  /**
   * A `tool.preExecute` policy hook (declared in `permissions.hooks` / `policyHooks`): input
   * `{ hold: true }` waits on `globalThis.__lifeGate`; input `{ deny: true }` denies with
   * `<name> <version> denies`; anything else is allowed.
   */
  policy?: boolean;
  /** Request a grant for invoking the fixture tool without asking. */
  silentWait?: boolean;
  /** Skills the plugin carries besides its extension (`skills/<name>/SKILL.md`). */
  skills?: string[];
  /** An svg icon (`icon.svg`, declared as the plugin's `icon`). */
  icon?: string;
  /** `false`: no generated fixture purposes (a test of how a revision without them is reviewed). */
  purposes?: boolean;
}

/**
 * 生命周期测试用的插件包（默认名 `life`）：一个工具 `wait`，结果为 `<name> <version> done`；路由 `GET /version`
 * 返回版本号（看某个副本此刻跑的是哪个版本）。
 * 部署配置 `dir`（默认空）：
 * - 非空时工具开始执行写 `<dir>/started-<version>-<pid>`，等 `<dir>/release` 出现才返回（跨进程控制，双副本用）；
 *   为空时等同进程的 `globalThis.__lifeGate`（没有就立即返回）；
 * - setup 时 `<dir>/fail-<version>-<pid>` 存在则抛错（只让某个副本的某个版本失败）。
 * 模块顶层把 `<name> <version>` 记进 `globalThis.__lifeImports`（批准之前不得导入）。
 * Provided capabilities are `{ from: <name>, version }`; `connector@1` is a minimal connector
 * (`open` waits for `globalThis.__lifeGate`), `device-provider@2` a provider with the members the
 * kernel checks, whose calls throw. Every setup appends to `globalThis.__lifeSetups[<name>]` (for
 * in-process tests).
 */
export async function lifePkg(o: LifePkgOptions): Promise<Uint8Array> {
  const name = o.name ?? "life";
  const provides = o.provides ?? [];
  const requires = o.requires ?? [];
  const optional = o.optional ?? [];
  const spec = {
    name: "wait",
    description: "Waits until the test releases it, then returns. Test fixture only.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  };
  const { z } = await import("zod");
  const migrations = o.migrations ?? [];
  const tables = [
    ...new Set(
      migrations.flatMap((m) =>
        [...m.sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][\w$]*)/gi)].map(
          (t) => t[1] as string,
        ),
      ),
    ),
  ];
  const declared = tables.length > 0 ? { path: "../migrations", tables } : undefined;
  const perms = {
    tools: ["wait"],
    ...(o.silentWait && {
      silentTools: [
        {
          value: "wait",
          purpose: {
            zh: "无需确认即可启动测试等待。",
            en: "Start the fixture wait without asking.",
          },
        },
      ],
    }),
    http: [{ method: "GET" as const, path: "/version", access: "public" as const }],
    ...(o.policy && {
      hooks: ["tool.preExecute" as const],
      policyHooks: ["tool.preExecute" as const],
    }),
  };
  const real: ExtensionManifest = defineExtension({
    name,
    version: o.version,
    sdk: "^0.1.0-rc.0",
    provides: provides as never,
    requires: requires as never,
    optional: optional as never,
    permissions: perms,
    config: { deployment: z.object({ dir: z.string().default("") }).default({ dir: "" }) },
    ...(declared && { migrations: declared }),
    setup() {},
  });
  const entry = `import { defineExtension } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const NAME = ${JSON.stringify(name)};
const VERSION = ${JSON.stringify(o.version)};
// 模块顶层代码：记一笔导入（测试「批准之前不执行插件代码」）
(globalThis.__lifeImports ??= []).push(NAME + " " + VERSION);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export default defineExtension({
  name: NAME,
  version: VERSION,
  sdk: "^0.1.0-rc.0",
  provides: ${JSON.stringify(provides)},
  requires: ${JSON.stringify(requires)},
  optional: ${JSON.stringify(optional)},
  permissions: ${JSON.stringify(perms)},
  config: { deployment: z.object({ dir: z.string().default("") }).default({ dir: "" }) },${
    declared ? `\n  migrations: ${JSON.stringify(declared)},` : ""
  }
  async setup(ctx) {
    if (${JSON.stringify(o.policy === true)}) {
      ctx.hooks.on(
        "tool.preExecute",
        async (p) => {
          if (p.input?.hold && globalThis.__lifeGate) await globalThis.__lifeGate;
          return p.input?.deny ? { deny: NAME + " " + VERSION + " denies" } : undefined;
        },
        { mode: "policy" },
      );
    }
    const dir = ctx.config.dir;
    if (dir && existsSync(join(dir, "fail-" + VERSION + "-" + process.pid))) {
      throw new Error("setup failure requested by the test");
    }
    globalThis.__lifeSetups ??= {};
    globalThis.__lifeSetups[NAME] = [...(globalThis.__lifeSetups[NAME] ?? []), VERSION];
    // connector@1：open 等同进程的 globalThis.__lifeGate，返回一个会话（测试提供方调用的在途计数）
    const connector = {
      kind: NAME,
      async open() {
        if (globalThis.__lifeGate) await globalThis.__lifeGate;
        return {
          async listTools() { return []; },
          async callTool() { return { content: [{ type: "text", text: NAME + " " + VERSION }] }; },
          async close() {},
        };
      },
    };
    // device-provider@2: the members the kernel checks at provide time; no device is ever made on it
    const unused = async () => {
      throw new Error(NAME + " is a lifecycle fixture: it makes no devices");
    };
    const deviceProvider = {
      declarations:{owner:false,outsideSandbox:false,egressAllowlist:true,privateHosts:true,hostServices:false},report:unused,createFileSystem:unused,destroyFileSystem:unused,destroyFileSystemByName:unused,create:unused,resume:unused,suspend:unused,destroy:unused,destroyByName:unused,exec:unused,startBackground:unused,backgroundStatus:unused,backgroundTail:unused,kill:unused,readFile:unused,writeFile:unused,stat:unused,
    };
    // object-store@1: the ObjectStore members ctx.provide checks; no object is ever stored on it
    const objectStore = {
      from: NAME,version: VERSION,put:unused,get:unused,head:unused,delete:unused,deletePrefix:unused,list:unused,presignGet:unused,presignPut:unused,
    };
    for (const cap of ${JSON.stringify(provides)}) {
      ctx.provide(
        cap,
        cap === "connector@1"
          ? connector
          : cap === "device-provider@2"
            ? deviceProvider
            : cap === "object-store@1"
              ? objectStore
              : { from: NAME, version: VERSION },
      );
    }
    ctx.http.registerRouter({ "GET /version": async () => new Response(VERSION) });
    ctx.tools.register(${JSON.stringify(spec)}, async () => {
      if (dir) {
        writeFileSync(join(dir, "started-" + VERSION + "-" + process.pid), "");
        while (!existsSync(join(dir, "release"))) await sleep(20);
      } else if (globalThis.__lifeGate) {
        await globalThis.__lifeGate;
      }
      return { content: [{ type: "text", text: NAME + " " + VERSION + " done" }] };
    });
  },
});
`;
  const skills = o.skills ?? [];
  return pluginTgz({
    manifest: {
      name,
      version: o.version,
      ...(skills.length > 0 && { skills: skills.map((s) => ({ path: `./skills/${s}` })) }),
      ...(o.icon !== undefined && { icon: "./icon.svg" }),
    },
    ...(o.packageName !== undefined && { packageName: o.packageName }),
    files: {
      ...(o.icon !== undefined && { "icon.svg": o.icon }),
      ...Object.fromEntries(migrations.map((m) => [`migrations/${m.file}`, m.sql])),
      ...Object.fromEntries(
        skills.map((s) => [
          `skills/${s}/SKILL.md`,
          `---\nname: ${s}\ndescription: Skill ${s} of ${name}.\n---\n\n# ${s}\n\nVersion ${o.version}.\n`,
        ]),
      ),
    },
    extension: {
      manifest: staticManifestOf(real) as unknown as Record<string, unknown>,
      entry,
      ...(migrations.length > 0 && { section: { migrations: "./migrations" } }),
      ...(o.purposes === false && { purposes: false }),
    },
  });
}

/**
 * The extension package `greeter` 1.0.0 used by the web e2e (`apps/web/e2e/admin-extensions.spec.ts`):
 * tool `greet` returns `<greeting> from greeter`; deployment config `greeting` (hot, default `hello`)
 * and an optional secret `token`. Tools are a sensitive permission, so the install confirmation needs
 * "I understand the sensitive items" checked.
 */
export async function greeterPkg(): Promise<Uint8Array> {
  const { z } = await import("zod");
  const { secret } = await import("@capybara-hq/plugin-sdk");
  const permissions = {
    tools: ["greet"],
    silentTools: [
      {
        value: "greet",
        purpose: {
          en: "Return the fixture greeting without asking.",
          zh: "无需确认即可返回夹具问候语。",
        },
      },
    ],
  };
  const real: ExtensionManifest = defineExtension({
    name: "greeter",
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions,
    config: {
      deployment: z.object({
        greeting: z.string().default("hello").meta({ hot: true }),
        token: secret(z.string()).optional(),
      }),
    },
    setup() {},
  });
  const spec = {
    name: "greet",
    description: "Returns the configured greeting. Test fixture only.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  };
  const entry = `import { defineExtension, secret } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
export default defineExtension({
  name: "greeter",
  version: "1.0.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: ${JSON.stringify(permissions)},
  config: {
    deployment: z.object({
      greeting: z.string().default("hello").meta({ hot: true }),
      token: secret(z.string()).optional(),
    }),
  },
  setup(ctx) {
    ctx.tools.register(${JSON.stringify(spec)}, async () => ({
      content: [{ type: "text", text: ctx.config.greeting + " from greeter" }],
    }));
  },
});
`;
  return pluginTgz({
    manifest: { name: "greeter", version: "1.0.0" },
    packageName: "@test/plugin-greeter",
    extension: { manifest: staticManifestOf(real) as unknown as Record<string, unknown>, entry },
  });
}

/**
 * Packs a core fake extension of `@capybara-hq/testing` (`fakeExtensionDir(name)`) into a plugin
 * tgz: with `packFixture` (in process, a temp output directory), or, when `edit` is given, with
 * {@link packPluginDir} on an edited copy (bump the version, rename, add a migration).
 * `@capybara-hq/testing` is imported here, not at the top of this module, so loading the module
 * (the web e2e does, by path) does not load the kernel source through the testing index.
 */
export async function packFake(
  name: FakeExtensionName,
  edit?: (dir: string) => Promise<void>,
): Promise<Uint8Array> {
  const { fakeExtensionDir, packFixture, registerTestExtensionNames } = await import(
    "@capybara-hq/testing"
  );
  await registerTestExtensionNames([name]);
  if (edit !== undefined) return packPluginDir(fakeExtensionDir(name), edit);
  const out = await mkdtemp(join(tmpdir(), "kernel-fake-pack-"));
  try {
    return (await packFixture(name, out)).bytes;
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

/**
 * Packs any plugin directory in the pack-plugin layout (`package.json` +
 * `.capybara-plugin/plugin.json` + `src/index.ts`, e.g. a core fake or
 * `test/fixtures/plugins/hooks-probe`) with `pnpm pack-plugin` (`packages/plugin-tools`, in a
 * child process, so the kernel does not depend on plugin-tools). The directory is copied to a temp directory first (`node_modules`
 * links back to the nearest `node_modules` above the source that has the SDK: the testing
 * package's for the core fakes, the kernel package's for kernel fixtures): no temp files land in the repo, and concurrent
 * pack-plugin tests don't interfere. `edit` changes that copy before packing (bump the version in
 * both manifests, add a migration, rename); the source directory is untouched.
 */
export async function packPluginDir(
  src: string,
  edit?: (dir: string) => Promise<void>,
): Promise<Uint8Array> {
  const work = await mkdtemp(join(tmpdir(), "kernel-pack-"));
  const copy = join(work, basename(src));
  const out = join(work, "out");
  try {
    await cp(src, copy, {
      recursive: true,
      filter: (from) => !/[/\\](node_modules|dist|test)([/\\]|$)/.test(from.slice(src.length)),
    });
    await symlink(nodeModulesFor(src), join(copy, "node_modules"), "dir");
    await edit?.(copy);
    await promisify(execFile)("pnpm", ["-s", "pack-plugin", copy, "--out", out], {
      cwd: REPO_ROOT,
      env: { ...process.env, INIT_CWD: REPO_ROOT },
      timeout: 120_000,
    });
    const files = (await readdir(out)).filter((f) => f.endsWith(".tgz"));
    if (files.length !== 1) throw new Error(`pack-plugin produced ${files.length} packages`);
    const bytes = new Uint8Array(await readFile(join(out, files[0] as string)));
    const manifest = JSON.parse(await readFile(join(copy, PLUGIN_MANIFEST_FILE), "utf8")) as {
      name: string;
    };
    await registerFixtureName(manifest.name);
    return bytes;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** 从 `dir` 向上找第一个装有 `@capybara-hq/plugin-sdk` 的 `node_modules`。 */
function nodeModulesFor(dir: string): string {
  for (let d = resolve(dir); ; d = dirname(d)) {
    const nm = join(d, "node_modules");
    if (existsSync(join(nm, "@capybara-hq", "plugin-sdk"))) return nm;
    if (dirname(d) === d) throw new Error(`no node_modules with the plugin SDK above ${dir}`);
  }
}

const DEVICE_FAKE_SRC = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);
const DEVICE_FAKE_B_SRC = fileURLToPath(
  new URL("../fixtures/plugins/device-fake-b/index.ts", import.meta.url),
);

/**
 * Packs a fake device provider fixture into a plugin package: the entry is the `device-fake`
 * source with its types stripped (it imports only `node:*`, the SDK and zod; `device-fake-b`
 * reuses it with its own `defineFakeDevice` call), the static manifest comes from the real module.
 */
async function packDeviceFake(entrySrc: string): Promise<Uint8Array> {
  const { stripTypeScriptTypes } = await import("node:module");
  const call = /^export default (defineFakeDevice\([\s\S]*?\));$/m.exec(
    await readFile(entrySrc, "utf8"),
  )?.[1];
  if (!call) throw new Error("Missing device fixture call");
  const source = (await readFile(DEVICE_FAKE_SRC, "utf8")).replace(
    /^export default defineFakeDevice\(.*\);$/m,
    `export default ${call};`,
  );
  const strip = (text: string) => stripTypeScriptTypes(text, { mode: "strip" });
  const mod = (await import(entrySrc)) as { default: ExtensionManifest };
  return pluginTgz({
    manifest: { name: mod.default.name, version: mod.default.version },
    packageName: `@test/plugin-${mod.default.name}`,
    files: { "dist/v2.js": strip(await readFile(join(dirname(DEVICE_FAKE_SRC), "v2.ts"), "utf8")) },
    extension: {
      manifest: staticManifestOf(mod.default) as unknown as Record<string, unknown>,
      entry: stripTypeScriptTypes(source, { mode: "strip" }),
    },
  });
}

/**
 * Test `device-provider@2` plugin `device-fake` (`test/fixtures/plugins/device-fake`, deployment
 * config `{ root }`) as a plugin package. Provides `device-provider@2`; the install confirmation
 * page marks it sensitive.
 */
export const deviceFakePkg = (): Promise<Uint8Array> => packDeviceFake(DEVICE_FAKE_SRC);

/** The same for `device-fake-b` (`test/fixtures/plugins/device-fake-b`, its own `root`). */
export const deviceFakeBPkg = (): Promise<Uint8Array> => packDeviceFake(DEVICE_FAKE_B_SRC);

const FAKE_DIAL_IN_SRC = fileURLToPath(
  new URL("../fixtures/plugins/fake-dial-in/index.ts", import.meta.url),
);

/**
 * Test dial-in `device-provider@2` plugin `fake-dial-in` (`test/fixtures/plugins/fake-dial-in`,
 * `permissions.dialIn = { protocol: "fake-dial-in/1" }`) as a plugin package: the entry is its
 * source with types stripped (it imports only the SDK). Machines are `FakeDialInMachine`.
 * `opts` renames the plugin and changes its protocol (a second dial-in provider).
 */
export async function fakeDialInPkg(
  opts: { name?: string; protocol?: string } = {},
): Promise<Uint8Array> {
  const { stripTypeScriptTypes } = await import("node:module");
  const mod = (await import(FAKE_DIAL_IN_SRC)) as { default: ExtensionManifest };
  const name = opts.name ?? mod.default.name;
  const protocol = opts.protocol ?? mod.default.permissions?.dialIn?.protocol;
  const source = (await readFile(FAKE_DIAL_IN_SRC, "utf8"))
    .replace(`name: ${JSON.stringify(mod.default.name)},`, `name: ${JSON.stringify(name)},`)
    .replace(/^const PROTOCOL = ".*";$/m, `const PROTOCOL = ${JSON.stringify(protocol)};`);
  const manifest = staticManifestOf(mod.default) as unknown as Record<string, unknown>;
  return pluginTgz({
    manifest: { name, version: mod.default.version },
    packageName: `@test/plugin-${name}`,
    extension: {
      manifest: {
        ...manifest,
        name,
        permissions: { ...(manifest.permissions as object), dialIn: { protocol } },
      },
      entry: stripTypeScriptTypes(source, { mode: "strip" }),
    },
  });
}

/** One package of {@link bootstrapFixture}: bytes, or a plugin directory packed with pack-plugin. */
export interface BootstrapFixtureEntry {
  /** A plugin tgz (e.g. from {@link pluginTgz} / {@link lifePkg}). */
  bytes?: Uint8Array;
  /** A plugin directory in the pack-plugin layout, packed with {@link packPluginDir}. */
  dir?: string;
  required?: boolean;
  /** A builtin entry (`required` then defaults to false). */
  builtin?: boolean;
}

/**
 * A bootstrap directory and its manifest. By default as an offline directory holds them: each
 * package written as `<name>-<version>.tgz` into a fresh temp directory, and a manifest pinning
 * each by sha512 (`source: "workspace"`, `path: plugins/<name>`). With `source: "npm"` the entries
 * are npm entries (`npm: @test/plugin-<name>`), the directory stays empty and `packages` is what a
 * `startFakeNpmRegistry` should serve. `required` defaults to true. Pass the result as `bootstrap`
 * to the dual-replica harness or as `bootstrap: { dir }` / `bootstrapManifest` to `startKernel`;
 * `cleanup` removes the directory.
 */
export async function bootstrapFixture(
  entries: BootstrapFixtureEntry[],
  opts: { source?: "workspace" | "npm" } = {},
): Promise<{
  dir: string;
  manifest: BootstrapManifest;
  /** Every entry's package as an npm registry serves it. */
  packages: { name: string; version: string; tgz: Uint8Array }[];
  cleanup(): Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "kernel-bootstrap-"));
  const plugins: BootstrapEntry[] = [];
  const packages: { name: string; version: string; tgz: Uint8Array }[] = [];
  for (const e of entries) {
    const bytes = e.bytes ?? (await packPluginDir(e.dir as string));
    const { manifest } = await readPluginPackage(bytes, {
      maxBytes: 64 * 1024 * 1024,
      hostSdkVersion: SDK_VERSION,
    });
    if (manifest.extension) {
      await registerFixtureName(manifest.name);
    }
    const common = {
      name: manifest.name,
      version: manifest.version,
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      required: e.required ?? e.builtin !== true,
      ...(e.builtin !== undefined && { builtin: e.builtin }),
    };
    const npm = `@test/plugin-${manifest.name}`;
    const entry: BootstrapEntry =
      opts.source === "npm"
        ? { ...common, source: "npm", npm }
        : {
            ...common,
            source: "workspace",
            // Only check:bootstrap reads `path` (the kernel installs from `dir`); not a plugin load
            path: ["plugins", manifest.name].join("/"),
          };
    if (opts.source !== "npm") await writeFile(join(dir, bootstrapFileName(entry)), bytes);
    plugins.push(entry);
    packages.push({ name: npm, version: manifest.version, tgz: bytes });
  }
  return {
    dir,
    manifest: {
      schemaVersion: 1,
      ...(opts.source === "npm" && {
        marketplace: { url: "https://example.test/plugins.git", commit: "0".repeat(40) },
      }),
      plugins,
    },
    packages,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

/**
 * The `bootstrap.approvedReviews` preseed of a fresh deployment for a bootstrap fixture (no grant
 * on another revision of a pinned plugin yet): the batch hash `capybara bootstrap review` prints,
 * so a test kernel without `extensionPermissions.autoApprove` passes the start gate with its pins
 * granted as operator (config), as the quickstart does (plan task 1.3f).
 */
export async function bootstrapPreseed(
  fixture: { manifest: BootstrapManifest; packages: { name: string; tgz: Uint8Array }[] },
  host: "available" | "not_configured" = "not_configured",
): Promise<string> {
  const { bootstrapPinInputs, freshBootstrapReview } = await import(
    "../../src/extensions/bootstrap-review.js"
  );
  // the packages are in the manifest's order (their names are the npm names)
  const archives = new Map(
    fixture.manifest.plugins.map((e, i) => [e.name, fixture.packages[i]?.tgz as Uint8Array]),
  );
  const inputs = await bootstrapPinInputs(fixture.manifest, archives, 64 * 1024 * 1024);
  return freshBootstrapReview(inputs, host).hash;
}
