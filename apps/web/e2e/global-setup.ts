/**
 * e2e global setup: Testcontainers start PostgreSQL and Valkey. A fixture-only runner migrates
 * and starts the kernel from source with `model-fake`, the core fakes of
 * `@capybara-hq/testing` (`fake-connector` as connector kind `mcp`, so the web install wizard
 * drives it as an MCP connector; `fake-openapi`, connector kind `openapi`, for the wizard's OpenAPI
 * flow; `fake-tools-ui`, a tool with a `conversation.panel` view and views for `agent.detail.section`, `org.settings.section` and `platform.page`; `fake-embed`, an `org.page` and a
 * `conversation.panel` embed; `fake-web` and `fake-web-2`, two scripted web search and web fetch
 * providers for the web tools case; all allowing local http), `fake-config-form` (a hinted
 * deployment config form) and the fake IM test plugin `fake-im`; no official plugin except
 * `model-fake` and the bootstrap plugins; server.mjs then starts the web layer pointing at it,
 * from a production build by default (see {@link WEB_MODE}; the build runs while the stack starts). A fake MCP server (stateful sessions; the destructive tool `delete_item`,
 * `signup` which starts an elicitation, the prompt `summarize` and the resource
 * `docs://handbook`) serves the tool / approval / slash command / resource reference cases; a
 * small pets API (an operations document for `fake-openapi` and the operations behind an API key
 * request header) serves the OpenAPI install wizard case. A SeaweedFS (S3-compatible) container
 * is the object store through the test fixture `fake-object-store` (in process: this kernel has no
 * isolated host, and the official `object-store-s3` runs only isolated; the compose smoke test
 * covers it), for the attachment upload cases (the browser posts the presigned form cross-origin).
 * The bootstrap plugins are those packages/kernel/bootstrap.json pins less `object-store-s3`
 * (written to a manifest of this run, {@link E2E_BOOTSTRAP_EXCLUDED}): downloaded from the npm
 * registry into an offline bootstrap directory (checked against their sha512; the only network
 * access of this setup, `CAPYBARA_PACKAGES__NPM_REGISTRY` names a mirror, and a matching tgz in
 * the repository's `./bootstrap` is used instead). `capybara bootstrap --manifest` installs them
 * (as the compose init does); the CLI has no object store, so the builtin entries (skills-core,
 * file-preview) are left to the fixture kernel's own bootstrap pass, which imports them from that
 * directory through its store.
 * `model-fake`'s fake-1 declares image and document support. The device provider is the kernel
 * test fixture `device-fake` (a real /bin/sh, instance directories under a temp dir, for tests
 * only; the device providers among the bootstrap plugins, `device-docker` and `device-local`, are
 * checked at bootstrap but serve no default device), the platform's default device provider
 * (`devices.defaultProvider`); like every provider it serves only the orgs that switch it on,
 * which `signIn` does. The dial-in provider is the kernel test fixture `fake-dial-in` (protocol
 * `fake-dial-in/1`), which device-connect.spec.ts switches on in the org for its sign-in; the
 * same spec checks that the pinned `device-local` (scope `all`) is refused on @1 and available for sign-in on @2.
 * The web URL goes into `CAPYBARA_E2E_BASE_URL` (inherited by the worker processes as Playwright's
 * baseURL), the fake MCP endpoint into `CAPYBARA_E2E_MCP_URL`, the pets API's document URL and
 * API key into `CAPYBARA_E2E_OPENAPI_SPEC_URL` / `CAPYBARA_E2E_OPENAPI_KEY`. An extension package
 * `greeter` (the kernel test kit's `greeterPkg`: a tool plus deployment config) is written to
 * `CAPYBARA_E2E_GREETER_TGZ` for the admin extension page case, which uploads it in the browser. A
 * fake git server holds a git marketplace repository (two versions of the skills plugin `notes`);
 * its URL goes into `CAPYBARA_E2E_GIT_MARKETPLACE_URL` for the catalog case that adds it and
 * upgrades the plugin. The declarative fixture plugin `fake-theme` (themes `neon-grid`, `paper`
 * and `brand-kit`) is packed to `CAPYBARA_E2E_THEME_TGZ` for themes.spec.ts, which imports it. The
 * client extension fixtures `fake-client` and `fake-client-broken` are packed (client entry, styles,
 * integrity) to `CAPYBARA_E2E_CLIENT_TGZ` / `CAPYBARA_E2E_CLIENT_BROKEN_TGZ` for
 * client-extensions.spec.ts.
 * The returned function is the global cleanup: stop web, the kernel, the fakes and the containers,
 * and remove the temp dir.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer, Wait } from "testcontainers";
import { webExtensionFixtures } from "./fixture-extensions.js";

// The kernel test helpers loaded by path (plugin-packages.ts and others) import workspace packages
// (@capybara-hq/plugin-sdk): add the `@capybara-hq/source` export condition, as the CLI entry
// (apps/capybara/bin/capybara.mjs) does, so they resolve to src, not dist (CI's e2e installs but
// does not build). It affects later imports only, so it comes before any dynamic import. In-thread
// `registerHooks` (Node >= 22.15): the off-thread `register` loader failed next to Playwright's
// own loader on Node 24.11 (ERR_INVALID_RETURN_PROPERTY_VALUE).
registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier, { ...context, conditions: [...context.conditions, "@capybara-hq/source"] }),
});

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const webDir = fileURLToPath(new URL("../", import.meta.url));
const cli = join(repoRoot, "apps/capybara/bin/capybara.mjs");
const fixtureKernel = join(webDir, "e2e/fixture-kernel.mjs");
/** Where the bootstrap plugins are downloaded from (the kernel's default). */
const BOOTSTRAP_REGISTRY =
  process.env.CAPYBARA_PACKAGES__NPM_REGISTRY || "https://registry.npmjs.org/";
/**
 * The pins this kernel leaves out: `object-store-s3` runs only on the isolated tier, which the
 * browser-test kernel has not; `fake-object-store` is its object store.
 */
const E2E_BOOTSTRAP_EXCLUDED = new Set(["object-store-s3"]);
/** packages/kernel/bootstrap.json less {@link E2E_BOOTSTRAP_EXCLUDED}, written into `dir`. */
async function e2eBootstrapManifest(dir: string): Promise<string> {
  const manifest = JSON.parse(
    await readFile(join(repoRoot, "packages/kernel/bootstrap.json"), "utf8"),
  ) as { plugins: { name: string }[] };
  const file = join(dir, "bootstrap.json");
  await writeFile(
    file,
    JSON.stringify({
      ...manifest,
      plugins: manifest.plugins.filter((entry) => !E2E_BOOTSTRAP_EXCLUDED.has(entry.name)),
    }),
  );
  return file;
}
/**
 * The bootstrap pins of packages/kernel/bootstrap.json in an offline directory the CLI and the
 * fixture kernel both read (`bootstrap.dir`): a matching tgz in the repository's `./bootstrap`,
 * else the package from {@link BOOTSTRAP_REGISTRY}, each checked against its pinned sha512.
 */
async function offlineBootstrapDir(dir: string, manifestFile: string): Promise<string> {
  const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as {
    plugins: { name: string; source: string; npm?: string; version: string; integrity?: string }[];
  };
  const out = join(dir, "bootstrap");
  await mkdir(out, { recursive: true });
  const sha512 = (bytes: Uint8Array) =>
    `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  await Promise.all(
    manifest.plugins.map(async (entry) => {
      if (entry.source !== "npm" || !entry.npm || !entry.integrity) return;
      const file = `${entry.name}-${entry.version}.tgz`;
      const local = join(repoRoot, "bootstrap", file);
      let bytes: Uint8Array | undefined;
      if (existsSync(local)) {
        const candidate = new Uint8Array(await readFile(local));
        if (sha512(candidate) === entry.integrity) bytes = candidate;
      }
      if (bytes === undefined) {
        const registry = BOOTSTRAP_REGISTRY.endsWith("/")
          ? BOOTSTRAP_REGISTRY
          : `${BOOTSTRAP_REGISTRY}/`;
        const meta = await fetch(`${registry}${entry.npm.replace("/", "%2f")}`);
        if (!meta.ok)
          throw new Error(`bootstrap pin ${entry.npm}: registry answered ${meta.status}`);
        const doc = (await meta.json()) as {
          versions?: Record<string, { dist?: { tarball?: string } }>;
        };
        const tarball = doc.versions?.[entry.version]?.dist?.tarball;
        if (!tarball)
          throw new Error(`bootstrap pin ${entry.npm}@${entry.version} is not published`);
        const res = await fetch(tarball);
        if (!res.ok) throw new Error(`bootstrap pin ${entry.npm}: tarball answered ${res.status}`);
        bytes = new Uint8Array(await res.arrayBuffer());
      }
      if (sha512(bytes) !== entry.integrity) {
        throw new Error(`bootstrap pin ${entry.npm}@${entry.version} does not match its integrity`);
      }
      await writeFile(join(out, file), bytes);
    }),
  );
  return out;
}

/** Fake MCP server, loaded by source path to keep the web package independent of the kernel. */
const fakeMcpModule = join(repoRoot, "packages/testing/src/fake-mcp-server.ts");
const containersModule = join(repoRoot, "packages/testing/src/containers.ts");
/** 内核测试工具包里的插件包构造（按路径加载，不作为 apps/web 的依赖）。 */
const pluginPackagesModule = join(repoRoot, "packages/kernel/test/helpers/plugin-packages.ts");
/** Plugin builders of the kernel catalog tests (skills, connector templates, dependencies). */
const catalogPackagesModule = join(repoRoot, "packages/kernel/test/catalog/packages.ts");
const fakeMarketplaceModule = join(repoRoot, "packages/testing/src/fake-marketplace.ts");
const fakeNpmModule = join(repoRoot, "packages/testing/src/fake-npm-registry.ts");
const fakeGitModule = join(repoRoot, "packages/testing/src/fake-git-server.ts");
/** The fixture packer of the test kit (`packFixture`), for the declarative fixture plugins. */
const testingFixturesModule = join(repoRoot, "packages/testing/src/fixtures.ts");
/** The API key the pets API asks for (the e2e case enters it in the install wizard). */
const OPENAPI_KEY = "e2e-openapi-key-7f3a";

/** The password of the three split database logins in the throwaway e2e database. */
const DB_ROLE_PASSWORD = "e2e-db-login";

/**
 * Creates the split database logins in the e2e PostgreSQL: docker/db-roles.sql in one transaction
 * as the container's superuser (which created the database, so it is the legacy role whose
 * objects move to capybara_owner). Split roles refuse a cluster with a database open to PUBLIC,
 * so the `postgres` database is closed first, as compose does for its bundled server.
 */
async function prepareDbRoles(pg: StartedPostgreSqlContainer): Promise<void> {
  const roles = await readFile(join(repoRoot, "docker/db-roles.sql"), "utf8");
  const settings = [
    ["capybara.bootstrap_owner_password", DB_ROLE_PASSWORD],
    ["capybara.bootstrap_runtime_password", DB_ROLE_PASSWORD],
    ["capybara.bootstrap_provisioner_password", DB_ROLE_PASSWORD],
    ["capybara.bootstrap_legacy_role", pg.getUsername()],
  ]
    .map(([key, value]) => `SELECT pg_catalog.set_config('${key}', '${value}', true);`)
    .join("\n");
  const script = `REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;\nBEGIN;\n${settings}\n${roles}\nCOMMIT;\n`;
  await pg.copyContentToContainer([{ content: script, target: "/tmp/db-roles.sql" }]);
  const result = await pg.exec([
    "psql",
    "-X",
    "-q",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    pg.getUsername(),
    "-d",
    pg.getDatabase(),
    "-f",
    "/tmp/db-roles.sql",
  ]);
  if (result.exitCode !== 0) throw new Error(`db-roles.sql failed:\n${result.output}`);
}

/**
 * The pets API behind `fake-openapi`: `GET /doc.json` is its operations document (security scheme
 * `X-API-Key`, operations listPets / createPet / deletePet); the operations ask for the key.
 */
async function startPetsApi(apiKey: string): Promise<{ specUrl: string; stop(): Promise<void> }> {
  const doc = {
    securitySchemes: { apiKey: { type: "api_key", in: "header", name: "X-API-Key" } },
    operations: [
      {
        name: "listPets",
        method: "GET",
        path: "/pets",
        summary: "List pets",
        annotations: { readOnlyHint: true },
      },
      {
        name: "createPet",
        method: "POST",
        path: "/pets",
        summary: "Create a pet",
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      {
        name: "deletePet",
        method: "DELETE",
        path: "/pets/1",
        summary: "Delete a pet",
        annotations: { destructiveHint: true },
      },
    ],
  };
  const json = (res: ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const server = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.url === "/doc.json") return json(res, 200, doc);
    if (req.headers["x-api-key"] !== apiKey) return json(res, 401, { error: "unauthorized" });
    if (req.method === "GET" && req.url === "/pets") return json(res, 200, []);
    if (req.method === "POST" && req.url === "/pets") {
      return json(res, 201, { id: 1, ...JSON.parse(Buffer.concat(chunks).toString() || "{}") });
    }
    return json(res, 404, { error: "not found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    specUrl: `http://127.0.0.1:${port}/doc.json`,
    stop: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** 用到的 `startTestS3` 子集。 */
type StartTestS3 = () => Promise<{
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  region: string;
  stop(): Promise<void>;
}>;

/**
 * The web tier the specs run against, from `CAPYBARA_E2E_WEB`:
 * - `production` (default, and what CI runs): server.mjs with NODE_ENV=production serving a
 *   `next build` output in `apps/web/.next`, as the web image does (docker/web.Dockerfile). The
 *   build runs while the containers and the kernel start; `CAPYBARA_E2E_WEB_BUILD=reuse` keeps an
 *   existing build instead (quick local reruns: it does not check that the build is current), and
 *   builds only when `.next/BUILD_ID` is missing.
 * - `dev`: server.mjs on `next dev` (local debugging: readable stacks, React's dev warnings; each
 *   route compiles on its first visit, seconds each).
 * Either way the server gets `CAPYBARA_DEV_UI=1`, so the design catalog under `/dev/ui` (the page
 * css-layers.spec.ts styles without signing in) answers in production too, as in the visual job.
 */
const WEB_MODE = process.env.CAPYBARA_E2E_WEB === "dev" ? "dev" : "production";
if (![undefined, "", "dev", "production"].includes(process.env.CAPYBARA_E2E_WEB)) {
  throw new Error(
    `CAPYBARA_E2E_WEB must be "production" or "dev", not ${process.env.CAPYBARA_E2E_WEB}`,
  );
}
const REUSE_BUILD = process.env.CAPYBARA_E2E_WEB_BUILD === "reuse";

/** 子进程日志（gitignore；每次运行覆盖，失败后可查看）。 */
const logDir = join(webDir, "e2e-logs");

type Cleanup = () => Promise<void>;

/** 用到的 `startFakeMcpServer` 子集（类型在这里声明，不 import 测试工具包）。 */
type StartFakeMcp = (opts: {
  sessions?: boolean;
  tools: {
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
    annotations?: Record<string, unknown>;
    handler?: (
      info: { args: Record<string, unknown> },
      ctx: {
        elicit(
          params:
            | { message: string; requestedSchema: Record<string, unknown> }
            | { mode: "url"; message: string; url: string; elicitationId: string },
        ): Promise<{ action: string; content?: Record<string, unknown> }>;
      },
    ) =>
      | { content: { type: "text"; text: string }[] }
      | Promise<{ content: { type: "text"; text: string }[] }>;
  }[];
  prompts?: {
    name: string;
    description?: string;
    arguments?: { name: string; description?: string; required?: boolean }[];
    render?: (
      args: Record<string, string>,
    ) => { role: "user"; content: { type: "text"; text: string } }[];
  }[];
  resources?: { uri: string; name: string; mimeType?: string; text?: string }[];
}) => Promise<{ url: string; stop(): Promise<void> }>;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** 子进程的 stdout / stderr 写入日志文件（失败时打印尾部便于排查）。 */
function run(
  cmd: string,
  args: string[],
  env: Record<string, string>,
  log: string,
  cwd = repoRoot,
): ChildProcess {
  const out = createWriteStream(log);
  const child = spawn(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.pipe(out);
  child.stderr?.pipe(out);
  return child;
}

function exited(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve(child.exitCode);
    else child.once("exit", (code) => resolve(code));
  });
}

async function stopChild(child: ChildProcess, timeoutMs = 30_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const done = await Promise.race([
    exited(child).then(() => true),
    new Promise<false>((r) => setTimeout(() => r(false), timeoutMs)),
  ]);
  if (!done) child.kill("SIGKILL");
}

async function waitFor(url: string, child: ChildProcess, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (child.exitCode !== null)
      throw new Error(`process exited (${child.exitCode}) before ${url}`);
    try {
      const res = await fetch(url, { redirect: "manual" });
      if (res.status < 500) return;
    } catch {
      // 尚未监听
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${url}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function tail(file: string): Promise<string> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text.split("\n").slice(-40).join("\n");
}

/**
 * Builds the web app for {@link WEB_MODE} `production` (`next build`, what the `build` script runs
 * after gen-client-host, which the caller has run), unless a reused build is there. Resolves when
 * the build is done; rejects with the log's tail when it fails.
 */
function buildWeb(log: string, cleanups: Cleanup[]): Promise<void> {
  if (WEB_MODE === "dev") return Promise.resolve();
  if (REUSE_BUILD && existsSync(join(webDir, ".next", "BUILD_ID"))) return Promise.resolve();
  const nextBin = createRequire(join(webDir, "package.json")).resolve("next/dist/bin/next");
  const build = run(
    process.execPath,
    [nextBin, "build"],
    { NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" },
    log,
    webDir,
  );
  cleanups.push(() => stopChild(build, 5_000));
  return exited(build).then(async (code) => {
    if (code !== 0) throw new Error(`next build failed (${code}):\n${await tail(log)}`);
  });
}

/** The subset of `startFakeNpmRegistry` / `startFakeMarketplace` used here. */
type StartFakeNpm = (opts: {
  packages: { name: string; version: string; tgz: Uint8Array }[];
}) => Promise<{ url: string; stop(): Promise<void> }>;
type StartFakeMarketplace = (opts: {
  manifest: unknown;
}) => Promise<{ url: string; stop(): Promise<void> }>;

/**
 * Fixtures of the catalog cases: the plugin `crm-core` (`@test/plugin-crm-core`, an extension only)
 * and the plugin `crm` (`@acme/plugin-crm`: the connector template `docs` (fake-connector, endpoint
 * at the fake MCP, editable URL, org bearer auth), the skill `crm-notes`, an icon, and a dependency on
 * `crm-core ^1.0.0`) go into a fake npm registry; the fake marketplace's `marketplace.json` lists
 * both by their packages' sha512, plus a git entry `crm-next` on github.com (listed, not importable:
 * `marketplaces.allowedHosts` only has 127.0.0.1). The catalog cases refresh the official
 * marketplace in the admin console and import both plugins from it.
 */
async function startCatalogFixtures(mcpUrl: string): Promise<{
  registryUrl: string;
  marketplaceUrl: string;
  extensionDigest: string;
  stop(): Promise<void>;
}> {
  const { pluginTgz } = (await import(pluginPackagesModule)) as {
    pluginTgz: (o: {
      manifest: Record<string, unknown> & { name: string };
      packageName?: string;
      extension?: Record<string, unknown>;
    }) => Promise<Uint8Array>;
  };
  const { bundlePlugin, SVG_ICON } = (await import(catalogPackagesModule)) as {
    bundlePlugin: (o: {
      name: string;
      packageName?: string;
      manifest?: Record<string, unknown>;
      files?: Record<string, string>;
      dependencies?: { name: string; version: string }[];
      skills?: string[];
      templates?: Record<string, unknown>;
    }) => Promise<Uint8Array>;
    SVG_ICON: string;
  };
  const { startFakeNpmRegistry } = (await import(fakeNpmModule)) as {
    startFakeNpmRegistry: StartFakeNpm;
  };
  const { startFakeMarketplace } = (await import(fakeMarketplaceModule)) as {
    startFakeMarketplace: StartFakeMarketplace;
  };
  const sri = (b: Uint8Array) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
  const core = await pluginTgz({
    manifest: {
      name: "crm-core",
      version: "1.0.0",
      publisher: "Acme",
      description: "CRM core extension for e2e",
    },
    packageName: "@test/plugin-crm-core",
    extension: {},
  });
  const crm = await bundlePlugin({
    name: "crm",
    packageName: "@acme/plugin-crm",
    manifest: {
      version: "1.0.0",
      description: "CRM plugin for e2e",
      displayName: { zh: "CRM 套件", en: "CRM Suite" },
      icon: "./icon.svg",
    },
    files: { "icon.svg": SVG_ICON },
    dependencies: [{ name: "crm-core", version: "^1.0.0" }],
    skills: ["crm-notes"],
    templates: {
      docs: {
        plugin: "fake-connector",
        connector: "mcp",
        endpoint: { url: mcpUrl },
        editableEndpoint: ["url"],
        auth: { type: "bearer", ownership: "org" },
      },
    },
  });
  const registry = await startFakeNpmRegistry({
    packages: [
      { name: "@test/plugin-crm-core", version: "1.0.0", tgz: core },
      { name: "@acme/plugin-crm", version: "1.0.0", tgz: crm },
    ],
  });
  const npm = (pkg: string, tgz: Uint8Array) => ({
    npm: { package: pkg, version: "1.0.0", integrity: sri(tgz) },
  });
  const marketplace = await startFakeMarketplace({
    manifest: {
      schemaVersion: 1,
      name: "Official (e2e)",
      plugins: [
        {
          name: "crm-core",
          summary: { en: "CRM core", zh: "CRM 核心" },
          source: npm("@test/plugin-crm-core", core),
        },
        {
          name: "crm",
          summary: { en: "CRM suite", zh: "CRM 套件" },
          minKernel: "0.0.1",
          source: npm("@acme/plugin-crm", crm),
        },
        {
          name: "crm-next",
          summary: { en: "CRM from git" },
          version: "0.1.0",
          source: { git: { url: "https://github.com/acme/crm-next.git" } },
        },
      ],
    },
  });
  return {
    registryUrl: registry.url,
    marketplaceUrl: marketplace.url,
    extensionDigest: createHash("sha256").update(core).digest("hex"),
    async stop() {
      await Promise.all([registry.stop(), marketplace.stop()]);
    },
  };
}

/** The subset of `startFakeGitServer` used here. */
type StartFakeGit = () => Promise<{
  url(repo: string): string;
  commit(repo: string, files: Record<string, string>): Promise<string>;
  stop(): Promise<void>;
}>;

/** One version of the skills plugin `notes` (1.1.0 changes `notes` and adds `notes-extra`). */
function notesPlugin(version: string): Record<string, string> {
  const skill = (name: string, body: string) =>
    `---\nname: ${name}\ndescription: ${name} skill for e2e\n---\n# ${name}\n\n${body}\n`;
  return {
    ".capybara-plugin/plugin.json": JSON.stringify({
      schemaVersion: 1,
      name: "notes",
      displayName: { zh: "笔记", en: "Notes" },
      version,
      publisher: "Acme",
      description: "Notes skills for e2e",
    }),
    "skills/notes/SKILL.md": skill("notes", `Take notes (${version}).`),
    ...(version !== "1.0.0" && {
      "skills/notes-extra/SKILL.md": skill("notes-extra", "More notes."),
    }),
  };
}

/**
 * A fake git server with two repositories: `notes` (two commits, `notes` 1.0.0 then 1.1.0) and the
 * git marketplace `marketplace`, whose `.capybara-plugin/marketplace.json` lists both versions as
 * git entries pinned to those commits (one source, so 1.1.0 adds a version to the same item).
 */
async function startGitMarketplace(): Promise<{ url: string; stop(): Promise<void> }> {
  const { startFakeGitServer } = (await import(fakeGitModule)) as {
    startFakeGitServer: StartFakeGit;
  };
  const git = await startFakeGitServer();
  const commits: Record<string, string> = {};
  for (const version of ["1.0.0", "1.1.0"]) {
    commits[version] = await git.commit("notes", notesPlugin(version));
  }
  await git.commit("marketplace", {
    ".capybara-plugin/marketplace.json": JSON.stringify({
      schemaVersion: 1,
      name: "Team git (e2e)",
      owner: { name: "Acme" },
      plugins: Object.entries(commits).map(([version, commit]) => ({
        name: "notes",
        version,
        summary: { en: `Notes ${version}`, zh: `笔记 ${version}` },
        source: { git: { url: git.url("notes"), commit } },
      })),
    }),
  });
  return { url: git.url("marketplace"), stop: () => git.stop() };
}

export default async function globalSetup(): Promise<Cleanup> {
  const cleanups: Cleanup[] = [];
  const cleanup: Cleanup = async () => {
    for (const fn of cleanups.reverse()) {
      await fn().catch((e: unknown) => console.error("[e2e] cleanup failed", e));
    }
  };
  const dir = await mkdtemp(join(tmpdir(), "capybara-e2e-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(logDir, { recursive: true });
  const logs = {
    migrate: join(logDir, "migrate.log"),
    bootstrap: join(logDir, "bootstrap.log"),
    reconcile: join(logDir, "reconcile.log"),
    kernel: join(logDir, "kernel.log"),
    web: join(logDir, "web.log"),
    webBuild: join(logDir, "web-build.log"),
  };
  try {
    // The client host shims the import map points at (`pnpm dev` / `build` run it too); the build
    // reads them, so first.
    execFileSync(process.execPath, [join(webDir, "scripts", "gen-client-host.mjs")], {
      stdio: "ignore",
    });
    // Started now, awaited before the web tier starts: it overlaps the stack's startup.
    const webBuilt = buildWeb(logs.webBuild, cleanups);
    // Settled here so a failure while the stack starts is not an unhandled rejection; awaited below.
    webBuilt.catch(() => {});
    const { startTestS3, TEST_VALKEY_IMAGE } = (await import(containersModule)) as {
      startTestS3: StartTestS3;
      TEST_VALKEY_IMAGE: string;
    };
    const [pg, valkey, s3] = await Promise.all([
      new PostgreSqlContainer("postgres:17").start(),
      new GenericContainer(TEST_VALKEY_IMAGE)
        .withExposedPorts(6379)
        .withWaitStrategy(Wait.forLogMessage("Ready to accept connections"))
        .start(),
      startTestS3(),
    ]);
    cleanups.push(async () => {
      await Promise.all([pg.stop(), valkey.stop(), s3.stop()]);
    });

    const { startFakeMcpServer } = (await import(fakeMcpModule)) as {
      startFakeMcpServer: StartFakeMcp;
    };
    const mcp = await startFakeMcpServer({
      // 有状态会话：elicitation 的答复要送回发起它的调用
      sessions: true,
      tools: [
        {
          name: "delete_item",
          description: "Delete an item by id. This cannot be undone.",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string", description: "Item id" } },
            required: ["id"],
          },
          annotations: { destructiveHint: true },
          handler: ({ args }) => ({
            content: [{ type: "text", text: `deleted ${String(args.id)}` }],
          }),
        },
        {
          name: "signup",
          description: "Sign the user up; asks for their name.",
          annotations: { readOnlyHint: true },
          handler: async (_info, ctx) => {
            const r = await ctx.elicit({
              message: "Sign up",
              requestedSchema: {
                type: "object",
                properties: { name: { type: "string", title: "Name" } },
                required: ["name"],
              },
            });
            return {
              content: [
                {
                  type: "text",
                  text:
                    r.action === "accept"
                      ? `welcome ${String(r.content?.name)}`
                      : `signup ${r.action}`,
                },
              ],
            };
          },
        },
        {
          name: "verify",
          description: "Ask the user to verify their email on a web page.",
          annotations: { readOnlyHint: true },
          handler: async (_info, ctx) => {
            const r = await ctx.elicit({
              mode: "url",
              message: "Verify your email",
              url: "https://example.com/verify?token=e2e",
              elicitationId: "verify-1",
            });
            return { content: [{ type: "text", text: `verify ${r.action}` }] };
          },
        },
      ],
      prompts: [
        {
          name: "summarize",
          description: "Summarize a topic",
          arguments: [{ name: "topic", description: "What to summarize", required: true }],
          render: (args) => [
            { role: "user", content: { type: "text", text: `Summarize ${args.topic}` } },
          ],
        },
      ],
      resources: [
        { uri: "docs://handbook", name: "Handbook", mimeType: "text/markdown", text: "# Handbook" },
      ],
    });
    cleanups.push(() => mcp.stop());

    const openapi = await startPetsApi(OPENAPI_KEY);
    cleanups.push(() => openapi.stop());

    // Catalog: a fake npm registry (plugins crm-core and crm) + a fake official marketplace
    // (marketplace.json with both, plus a git entry)
    const catalogFixtures = await startCatalogFixtures(mcp.url);
    cleanups.push(() => catalogFixtures.stop());
    // A git marketplace (added in the admin console by the upgrade case)
    const gitMarketplace = await startGitMarketplace();
    cleanups.push(() => gitMarketplace.stop());

    // The split database logins, as compose's db-roles step makes them: docker/db-roles.sql run
    // once as the container's superuser. The kernel serves as capybara_runtime, migrates as
    // capybara_owner and reconciles extension logins as capybara_provisioner.
    const dbLogin = (role: string) => {
      const url = new URL(pg.getConnectionUri());
      url.username = role;
      url.password = DB_ROLE_PASSWORD;
      return url.toString();
    };
    await prepareDbRoles(pg);

    const [kernelPort, webPort] = [await freePort(), await freePort()];
    const configFile = join(dir, "capybara.yaml");
    const bootstrapManifest = await e2eBootstrapManifest(dir);
    const config = {
      db: { url: dbLogin("capybara_runtime"), provisionerUrl: dbLogin("capybara_provisioner") },
      redis: { url: `redis://${valkey.getHost()}:${valkey.getMappedPort(6379)}` },
      masterKey: randomBytes(32).toString("base64"),
      extensions: webExtensionFixtures,
      extensionConfig: {
        // fake-1 声明支持图片与文档：上传附件用例核对模型收到的是 image 块（不是文字占位）
        // fake-2: the model the conversation page switches to (conversation-capabilities.spec.ts)
        "model-fake": {
          models: [{ id: "fake-1", vision: true, documents: true }, { id: "fake-2" }],
        },
        "fake-object-store": {
          endpoint: s3.endpoint,
          region: s3.region,
          bucket: s3.bucket,
          accessKeyId: s3.accessKey,
          secretAccessKey: s3.secretKey,
          forcePathStyle: true,
        },
        "device-fake": { root: join(dir, "sandboxes") },
        "fake-connector": { kind: "mcp" },
        "fake-im": {
          platformUrl: "http://127.0.0.1:9",
          clientId: "e2e-login",
          clientSecret: "e2e-login-secret",
        },
      },
      // The platform's default device provider: a person's default device (and a new device that
      // names no provider) is made on device-fake once an org switches it on (signIn does)
      devices: { defaultProvider: "device-fake" },
      // Extensions' ctx.net.fetch may reach the fake servers on loopback http
      net: { allowInsecureLoopback: true },
      // The bootstrap pins, offline: the fixture kernel's own bootstrap pass imports the builtin
      // entries the CLI cannot (it has no object store) from here, not from the fake registry
      bootstrap: { dir: await offlineBootstrapDir(dir, bootstrapManifest) },
      // The official marketplace points at the fake one; extension packages and plugins download
      // from the fake npm registry (all local http)
      packages: { npmRegistry: catalogFixtures.registryUrl },
      marketplaces: {
        official: { enabled: true, url: catalogFixtures.marketplaceUrl },
        allowInsecureLoopback: true,
        // git and archive entries only from the local fakes (crm-next on github.com is listed as
        // not importable)
        allowedHosts: ["127.0.0.1"],
      },
      // Tools default-on: every agent has every connector and extension tool of the one e2e org,
      // and the specs leave connectors behind, so agents soon pass the ToolSearch thresholds
      // (30 tools / 8000 tokens). Then a model-fake script that calls a connector tool by name
      // gets "not loaded" instead of the approval or result the spec checks. ToolSearch has its own
      // kernel tests; here it never kicks in.
      tools: { searchThresholdTools: 10_000, searchThresholdTokens: 10_000_000 },
      // e2e approves extension permissions automatically (off by default in production)
      extensionPermissions: { autoApprove: true },
      // Extension packages installed from the admin console unpack into a temp dir (the default
      // /var/lib/capybara/plugins is not writable on a dev machine)
      extensionHost: { dir: join(dir, "plugins") },
      // publicUrl：机器人发的绑定链接指向 Web 层（`<publicUrl>/bind/<token>`）
      http: {
        port: kernelPort,
        trustProxy: 1,
        publicUrl: `http://localhost:${webPort}`,
        // Browser specs reuse accounts and a proxy while prefetching pages at test speed.
        principalRequestsPerMinute: 10_000,
        anonymousRequestsPerMinute: 10_000,
      },
      auth: { cookieSecure: false },
      // 渠道长连接的扫描加快，建连接后很快连上
      channels: { leaseTtlMs: 3000, scanIntervalMs: 500 },
      log: { level: "warn" },
    };
    // YAML 是 JSON 的超集
    await writeFile(configFile, JSON.stringify(config, null, 2));
    const kernelEnv = {
      CAPYBARA_CONFIG_SOURCE: "file",
      CAPYBARA_CONFIG_FILE: configFile,
      // read by fixture-kernel.mjs: the bootstrap manifest of this run
      E2E_BOOTSTRAP_MANIFEST: bootstrapManifest,
    };

    // The owner login only for the migration (serving processes refuse db.migrationUrl); the
    // migrate action also desires the fixture extensions' logins active
    const migrate = run(
      process.execPath,
      ["--conditions=@capybara-hq/source", fixtureKernel, "migrate"],
      { ...kernelEnv, CAPYBARA_DB__MIGRATION_URL: dbLogin("capybara_owner") },
      logs.migrate,
    );
    if ((await exited(migrate)) !== 0) {
      throw new Error(`fixture kernel migration failed:\n${await tail(logs.migrate)}`);
    }

    // fake-im on the login page (the `loginSources` deployment setting); an unlinked sign-in
    // creates an account, as before the setting existed. Plain SQL through psql in the container:
    // importing the kernel's source here would hit Playwright's transform, which has no
    // parameter decorators.
    {
      const value = JSON.stringify([
        { plugin: "fake-im", enabled: true, signUp: "create", trustedTenants: [] },
      ]);
      const seeded = await pg.exec([
        "psql",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        pg.getUsername(),
        "-d",
        pg.getDatabase(),
        "-c",
        `INSERT INTO capybara.deployment_settings (key, value) VALUES ('loginSources', '${value}'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      ]);
      if (seeded.exitCode !== 0) {
        throw new Error(`seeding loginSources failed:\n${seeded.output}`);
      }
    }

    // The bootstrap plugins, from the offline directory above (never the fake catalog registry
    // the config names)
    const bootstrap = run(
      process.execPath,
      [cli, "--no-env-file", "bootstrap", "--manifest", bootstrapManifest],
      {
        ...kernelEnv,
        CAPYBARA_EXTENSIONS: "[]",
        CAPYBARA_PACKAGES__NPM_REGISTRY: BOOTSTRAP_REGISTRY,
      },
      logs.bootstrap,
    );
    if ((await exited(bootstrap)) !== 0) {
      throw new Error(`capybara bootstrap failed:\n${await tail(logs.bootstrap)}`);
    }
    // Exit 0 with the builtin entries left as warnings: the CLI has no object store, so the fixture
    // kernel's own pass imports them from the offline directory.
    // Every extension login desired active is made ready before the kernel starts, as compose's
    // init does (the start gate keeps an extension off until its login is ready)
    const reconcile = run(
      process.execPath,
      [cli, "--no-env-file", "extensions", "db-login", "reconcile"],
      { ...kernelEnv, CAPYBARA_EXTENSIONS: "[]" },
      logs.reconcile,
    );
    if ((await exited(reconcile)) !== 0) {
      throw new Error(`extension login reconcile failed:\n${await tail(logs.reconcile)}`);
    }

    const { greeterPkg } = (await import(pluginPackagesModule)) as {
      greeterPkg: () => Promise<Uint8Array>;
    };
    const { packFixture } = (await import(testingFixturesModule)) as {
      packFixture: (name: string, outDir: string) => Promise<{ file: string }>;
    };
    const greeterTgz = join(dir, "greeter-1.0.0.tgz");
    await writeFile(greeterTgz, await greeterPkg());
    const [theme, client, brokenClient] = await Promise.all([
      packFixture("fake-theme", dir),
      packFixture("fake-client", dir),
      packFixture("fake-client-broken", dir),
    ]);
    process.env.CAPYBARA_E2E_GREETER_TGZ = greeterTgz;
    process.env.CAPYBARA_E2E_THEME_TGZ = theme.file;
    process.env.CAPYBARA_E2E_CLIENT_TGZ = client.file;
    process.env.CAPYBARA_E2E_CLIENT_BROKEN_TGZ = brokenClient.file;
    const fixtureDigests = join(dir, "fixture-digests.json");
    const digests = await Promise.all(
      [greeterTgz, client.file, brokenClient.file].map(async (file) =>
        createHash("sha256")
          .update(await readFile(file))
          .digest("hex"),
      ),
    );
    await writeFile(fixtureDigests, JSON.stringify([catalogFixtures.extensionDigest, ...digests]));

    const kernel = run(
      process.execPath,
      ["--conditions=@capybara-hq/source", fixtureKernel, "start", fixtureDigests],
      kernelEnv,
      logs.kernel,
    );
    cleanups.push(() => stopChild(kernel));
    await waitFor(`http://127.0.0.1:${kernelPort}/readyz`, kernel, 60_000).catch(async (e) => {
      throw new Error(`${(e as Error).message}\n${await tail(logs.kernel)}`);
    });
    // The kernel's own bootstrap pass imported what the CLI left (skills-core) and recorded the
    // step done; the start waits for it, so a failure here is the real cause
    {
      const done = await pg.exec([
        "psql",
        "-tA",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        pg.getUsername(),
        "-d",
        pg.getDatabase(),
        "-c",
        "SELECT (SELECT count(*) FROM capybara.bootstrap_runs) || ',' || (SELECT count(*) FROM capybara.catalog_items WHERE name = 'skills-core' AND builtin AND deleted_at IS NULL)",
      ]);
      if (done.exitCode !== 0 || done.output.trim() !== "1,1") {
        throw new Error(
          `the fixture kernel did not complete the bootstrap step (runs, skills-core: ${done.output.trim()}):\n${await tail(logs.kernel)}`,
        );
      }
    }

    await webBuilt;
    const web = run(
      process.execPath,
      [join(webDir, "server.mjs")],
      {
        PORT: String(webPort),
        CAPYBARA_KERNEL_URL: `http://127.0.0.1:${kernelPort}`,
        NEXT_TELEMETRY_DISABLED: "1",
        NODE_ENV: WEB_MODE === "dev" ? "development" : "production",
        CAPYBARA_DEV_UI: "1",
        // the browser posts attachments to the store on its own port
        CAPYBARA_WEB_OBJECT_STORE_DIRECT_ORIGIN: new URL(s3.endpoint).origin,
      },
      logs.web,
      // next-intl 插件按 cwd 解析 ./src/i18n/request.ts
      webDir,
    );
    cleanups.push(() => stopChild(web, 10_000));
    const baseUrl = `http://localhost:${webPort}`;
    // Dev: the first request compiles the login page (and warms up the setup page)
    await waitFor(`${baseUrl}/login`, web, 180_000).catch(async (e) => {
      throw new Error(`${(e as Error).message}\n${await tail(logs.web)}`);
    });
    process.env.CAPYBARA_E2E_BASE_URL = baseUrl;
    process.env.CAPYBARA_E2E_MCP_URL = mcp.url;
    // The kernel itself (extension routes such as /plugins/hooks-probe/config are not proxied)
    process.env.CAPYBARA_E2E_KERNEL_URL = `http://127.0.0.1:${kernelPort}`;
    process.env.CAPYBARA_E2E_OPENAPI_SPEC_URL = openapi.specUrl;
    // the API base: the credential origin a connection with an API key must set
    process.env.CAPYBARA_E2E_OPENAPI_BASE_URL = new URL(openapi.specUrl).origin;
    process.env.CAPYBARA_E2E_OPENAPI_KEY = OPENAPI_KEY;
    process.env.CAPYBARA_E2E_GIT_MARKETPLACE_URL = gitMarketplace.url;
    console.log(`[e2e] kernel :${kernelPort}, web ${baseUrl} (${WEB_MODE}), logs in ${logDir}`);
  } catch (e) {
    await cleanup();
    throw e;
  }
  return cleanup;
}
