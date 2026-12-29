import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { type MarketplaceEntry, parseMarketplaceManifest } from "@capybara-hq/plugin-sdk";
import { integrityOf } from "../integrity.js";
import { packPlugin } from "../pack/pack.js";
import {
  isFirstRelease,
  packedManifestIssues,
  planPublish,
  promotions,
  publishedVersionsOf,
  type WorkspacePackage,
} from "./publish-plan.js";

/**
 * The workspace groups a release looks at (one level deep, like `pnpm-workspace.yaml` `<group>/*`
 * entries): core's layout, which a plugin repository (`plugins/*`, `tools/*`) is a subset of.
 */
const WORKSPACE_DIRS = ["packages", "apps", "plugins", "tools"];

/** Workspace package directories (relative, POSIX) in the working tree. */
function workspaceDirs(root: string): string[] {
  const dirs: string[] = [];
  for (const group of WORKSPACE_DIRS) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const e of readdirSync(base, { withFileTypes: true })) {
      if (e.isDirectory() && existsSync(join(base, e.name, "package.json"))) {
        dirs.push(`${group}/${e.name}`);
      }
    }
  }
  return dirs.sort();
}

function toWorkspacePackage(dir: string, text: string): WorkspacePackage {
  const pkg = JSON.parse(text) as Record<string, unknown>;
  if (typeof pkg.name !== "string" || typeof pkg.version !== "string") {
    throw new Error(`${dir}/package.json needs a name and a version`);
  }
  return {
    name: pkg.name,
    version: pkg.version,
    dir,
    private: pkg.private === true,
    isPlugin: dir.startsWith("plugins/"),
  };
}

/** Reads every workspace package.json under `root`. Plugins are the packages under `plugins/`. */
export function discoverWorkspace(root: string): WorkspacePackage[] {
  return workspaceDirs(root).map((dir) =>
    toWorkspacePackage(dir, readFileSync(join(root, dir, "package.json"), "utf8")),
  );
}

/** `--plugins` patterns: `*` matches within one path segment, everything else literally. */
function pluginPattern(pattern: string): RegExp {
  const body = pattern
    .replace(/\/+$/, "")
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${body}$`);
}

/**
 * Keeps the libraries and the plugins whose directory matches one of `patterns` (see
 * {@link RunPublishOptions.plugins}); throws on a pattern that matches no plugin.
 */
export function selectPlugins(
  pkgs: readonly WorkspacePackage[],
  patterns: readonly string[] | undefined,
): WorkspacePackage[] {
  if (patterns === undefined) return [...pkgs];
  const res = patterns.map((p) => ({ p, re: pluginPattern(p) }));
  for (const { p, re } of res) {
    if (!pkgs.some((k) => k.isPlugin && re.test(k.dir))) {
      throw new Error(`--plugins ${p} matches no plugin under plugins/`);
    }
  }
  return pkgs.filter((k) => !k.isPlugin || res.some(({ re }) => re.test(k.dir)));
}

/** Registry to compare against; npm reads the same variable when publishing. */
export function registryUrl(): string {
  const r = process.env.NPM_CONFIG_REGISTRY ?? process.env.npm_config_registry;
  return (r === undefined || r === "" ? "https://registry.npmjs.org" : r).replace(/\/+$/, "");
}

/**
 * Versions of `name` already on the registry (an anonymous read: every published package is public).
 * 404 means never published. Any other failure stops the release rather than guessing.
 */
export async function fetchPublishedVersions(name: string): Promise<string[]> {
  const url = `${registryUrl()}/${name.replace("/", "%2f")}`;
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`registry lookup for ${name} failed: HTTP ${res.status}`);
  return publishedVersionsOf(await res.json());
}

export { integrityOf };

/** npm pack's file name: `@scope/name` + version -> `scope-name-<version>.tgz`. */
const tgzName = (name: string, version: string) =>
  `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;

/** Runs a command; the release passes `cwd` and expects a non-zero exit to throw. */
export type Exec = (cmd: string, args: string[], cwd: string) => Promise<void>;

/** Runs a command with inherited stdio (its output is the publish log; it never echoes tokens). */
const run: Exec = (cmd, args, cwd) =>
  new Promise((res, rej) => {
    const child = spawn(cmd, args, { cwd, stdio: "inherit", env: process.env });
    child.on("error", rej);
    child.on("exit", (code, signal) =>
      code === 0
        ? res()
        : rej(new Error(`${cmd} ${args.join(" ")} exited with ${signal ?? `code ${code}`}`)),
    );
  });

/** `package/package.json` of an npm tgz, via the system tar. */
function readTgzManifest(tgz: string): Record<string, unknown> {
  return JSON.parse(
    execFileSync("tar", ["-xzOf", tgz, "package/package.json"], { encoding: "utf8" }),
  ) as Record<string, unknown>;
}

/**
 * Guard for automatic (push) releases: the checkout must be exactly the pushed commit (`expectedHead`,
 * i.e. GITHUB_SHA) with no uncommitted changes to any workspace package.json. What gets published is
 * then always the committed main tree, whose versions only change when a reviewed PR (the Version
 * Packages PR) merges; output of a `changeset version` run can never be published (C1).
 */
export function assertCommittedTree(
  opts: { root?: string; expectedHead?: string | undefined } = {},
): void {
  const root = opts.root ?? process.cwd();
  if (opts.expectedHead !== undefined && opts.expectedHead !== "") {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    if (head !== opts.expectedHead) {
      throw new Error(
        `the release checkout is at ${head}, not the pushed commit ${opts.expectedHead}: refusing to publish`,
      );
    }
  }
  const dirty = execFileSync(
    "git",
    ["status", "--porcelain", "--", ...workspaceDirs(root).map((d) => `${d}/package.json`)],
    { cwd: root, encoding: "utf8" },
  ).trim();
  if (dirty !== "") {
    throw new Error(
      `uncommitted package.json changes in the release checkout (publish only committed versions):\n${dirty}`,
    );
  }
}

export interface RunPublishOptions {
  /** Pack everything and run `npm publish --dry-run`; nothing reaches the registry. */
  dryRun: boolean;
  /** Pass `--provenance` (needs GitHub Actions with `id-token: write`). */
  provenance: boolean;
  /** Output directory for the tgz files and the plugin checksums (emptied first). */
  out: string;
  /** Repository root (default: the current directory). */
  root?: string;
  /**
   * Refuse the first release (nothing public on the registry yet) and publish nothing: automatic
   * releases set it so the first publish stays a manual `workflow_dispatch` (P-16).
   */
  refuseFirstRelease?: boolean;
  /**
   * Refuse, and publish nothing, when any package would be promoted from a release candidate to its
   * stable version ({@link promotions}): automatic releases set it so the promotion stays manual.
   */
  refusePromotion?: boolean;
  /** Registry lookup (tests). */
  publishedVersions?: (name: string) => Promise<readonly string[]>;
  /** Command runner for `pnpm pack` / `npm publish` (tests). */
  exec?: Exec;
  /** Plugin packer (tests); returns the tgz path. */
  packPluginTgz?: (dir: string, outDir: string) => Promise<string>;
  /** Reads `package/package.json` out of a packed library tgz (tests). */
  readPackedManifest?: (tgz: string) => Record<string, unknown>;
  /** Called after each successful publish with the running count (the CLI writes $GITHUB_OUTPUT). */
  onPublished?: (count: number) => void;
  /**
   * Limits the plugins (packages under `plugins/`) the release looks at to those whose directory,
   * relative to `root`, matches one of these patterns (`*` matches within one path segment); the
   * other plugins are neither looked up nor published. Libraries are unaffected. A pattern that
   * matches no plugin is an error. Unset = every plugin.
   */
  plugins?: readonly string[];
  /**
   * The repository's `marketplace.json`: each plugin pack's sha512 must equal the integrity of that
   * version's npm entry there before it is published ({@link ReleaseIntegrityError} otherwise), so
   * what reaches npm is byte for byte what the reviewed marketplace lists.
   */
  marketplace?: string;
}

/**
 * A plugin pack that differs from its `marketplace.json` entry (or has none): every planned plugin
 * is packed and checked before the first publish, so the release stops (`code`
 * `release.integrity_mismatch`) with nothing published.
 */
export class ReleaseIntegrityError extends Error {
  readonly code = "release.integrity_mismatch";
  constructor(message: string) {
    super(`release.integrity_mismatch: ${message}`);
    this.name = "ReleaseIntegrityError";
  }
}

/** Reads and parses a marketplace manifest for the release; throws on an unreadable one. */
function readMarketplace(file: string): MarketplaceEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`cannot read the marketplace ${file}: ${e instanceof Error ? e.message : e}`);
  }
  const m = parseMarketplaceManifest(raw);
  if ("errors" in m) throw new Error(`the marketplace ${file} is invalid: ${m.errors.join("; ")}`);
  return m.plugins;
}

/** The npm source a marketplace lists for `<pkg>@<version>`, if any. */
function marketplaceNpm(entries: MarketplaceEntry[], pkg: string, version: string) {
  for (const e of entries) {
    if ("npm" in e.source && e.source.npm.package === pkg && e.source.npm.version === version) {
      return e.source.npm;
    }
  }
  return undefined;
}

/**
 * Publishes every workspace package whose version is not on npm yet, in plan order. After each plugin
 * publish it rewrites `<out>/plugins/SHA512SUMS` (hex, `sha512sum -c` format) and
 * `<out>/plugins/integrity.json` (SRI), so a release that fails half-way still leaves the checksums of
 * what it did publish.
 */
type PublishStep = ReturnType<typeof planPublish>[number];
type PluginIntegrityEntry = { name: string; version: string; file: string; integrity: string };

async function packAndVerifyPlugins(
  steps: PublishStep[],
  root: string,
  pluginsOut: string,
  packTgz: (dir: string, outDir: string) => Promise<string>,
  listed: MarketplaceEntry[] | undefined,
  marketplace: string | undefined,
): Promise<Map<string, string>> {
  // Every plugin is packed and checked against the marketplace before anything is published, so a
  // mismatch stops the run with nothing new on the registry (dry runs check the same way).
  const pluginFiles = new Map<string, string>();
  for (const step of steps.filter((s) => s.kind === "plugin-tgz")) {
    const file = await packTgz(join(root, step.dir), pluginsOut);
    if (listed !== undefined) {
      const actual = integrityOf(new Uint8Array(await readFile(file)));
      const entry = marketplaceNpm(listed, step.name, step.version);
      if (entry === undefined) {
        throw new ReleaseIntegrityError(
          `${step.name}@${step.version} (${step.dir}) has no npm entry in ${marketplace}; its pack is ${actual} (capybara-plugin marketplace --write); nothing was published`,
        );
      }
      if (entry.integrity !== actual) {
        throw new ReleaseIntegrityError(
          `${step.name}@${step.version} (${step.dir}) packs ${actual} but ${marketplace} lists ${entry.integrity}; nothing was published`,
        );
      }
    }
    pluginFiles.set(step.dir, file);
  }
  return pluginFiles;
}

async function packLibraryStep(
  step: PublishStep,
  root: string,
  packagesOut: string,
  exec: Exec,
  readManifest: (tgz: string) => Record<string, unknown>,
): Promise<string> {
  const dir = join(root, step.dir);
  if (!existsSync(join(dir, "dist"))) {
    throw new Error(`${step.dir}/dist is missing: run \`pnpm build\` before releasing`);
  }
  // pnpm pack rewrites `workspace:` ranges and applies publishConfig; npm publish adds provenance.
  await exec("pnpm", ["pack", "--pack-destination", packagesOut], dir);
  const file = join(packagesOut, tgzName(step.name, step.version));
  if (!existsSync(file)) throw new Error(`pnpm pack did not produce ${file}`);
  const issues = packedManifestIssues(readManifest(file));
  if (issues.length > 0) throw new Error(`${basename(file)}: ${issues.join("; ")}`);
  return file;
}

async function recordPluginChecksums(
  step: PublishStep,
  file: string,
  pluginsOut: string,
  sums: string[],
  integrity: PluginIntegrityEntry[],
): Promise<void> {
  const bytes = await readFile(file);
  sums.push(`${createHash("sha512").update(bytes).digest("hex")}  ${basename(file)}`);
  integrity.push({
    name: step.name,
    version: step.version,
    file: basename(file),
    integrity: integrityOf(bytes),
  });
  await writeFile(join(pluginsOut, "SHA512SUMS"), sums.map((l) => `${l}\n`).join(""));
  await writeFile(join(pluginsOut, "integrity.json"), `${JSON.stringify(integrity, null, 2)}\n`);
}

function shouldRefuseRelease(
  opts: RunPublishOptions,
  pkgs: readonly WorkspacePackage[],
  published: Map<string, readonly string[]>,
): boolean {
  if (opts.refuseFirstRelease === true && isFirstRelease(pkgs, published)) {
    console.log(
      "nothing is on the registry yet: the first release is published only by running the " +
        "release workflow manually (workflow_dispatch)",
    );
    return true;
  }
  const promoting = opts.refusePromotion === true ? promotions(pkgs, published) : [];
  if (promoting.length > 0) {
    console.log(
      `refusing to promote release candidates on push (${promoting.join(", ")}): the stable ` +
        "release after an rc is published only by running the release workflow manually " +
        "(workflow_dispatch)",
    );
    return true;
  }
  return false;
}

interface PublishStepContext {
  root: string;
  opts: RunPublishOptions;
  exec: Exec;
  readManifest: (tgz: string) => Record<string, unknown>;
  packagesOut: string;
  pluginsOut: string;
  pluginFiles: Map<string, string>;
  published: Map<string, readonly string[]>;
  done: string[];
  failures: string[];
  sums: string[];
  integrity: PluginIntegrityEntry[];
}

async function publishSingleStep(step: PublishStep, ctx: PublishStepContext): Promise<void> {
  const file =
    step.kind === "plugin-tgz"
      ? (ctx.pluginFiles.get(step.dir) as string)
      : await packLibraryStep(step, ctx.root, ctx.packagesOut, ctx.exec, ctx.readManifest);
  const args = ["publish", file, "--access", "public", "--tag", step.tag];
  if (ctx.opts.provenance) args.push("--provenance");
  if (ctx.opts.dryRun) args.push("--dry-run");
  const release = `${step.name}@${step.version}`;
  try {
    await ctx.exec("npm", args, ctx.root);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const firstPublish =
      ctx.opts.provenance && !ctx.opts.dryRun && ctx.published.get(step.name)?.length === 0;
    const hint = firstPublish ? "first publish must be bootstrapped manually (see docs). " : "";
    ctx.failures.push(`${release}: ${hint}${reason}`);
    return;
  }
  ctx.done.push(release);
  ctx.opts.onPublished?.(ctx.done.length);
  if (step.kind === "plugin-tgz") {
    await recordPluginChecksums(step, file, ctx.pluginsOut, ctx.sums, ctx.integrity);
  }
}

export async function runPublish(
  opts: RunPublishOptions,
): Promise<{ published: string[]; skipped: string[] }> {
  const root = opts.root ?? process.cwd();
  const out = resolve(opts.out);
  const lookup = opts.publishedVersions ?? fetchPublishedVersions;
  const exec = opts.exec ?? run;
  const packTgz =
    opts.packPluginTgz ?? (async (dir: string, o: string) => (await packPlugin(dir, o)).file);
  const readManifest = opts.readPackedManifest ?? readTgzManifest;
  const pkgs = selectPlugins(discoverWorkspace(root), opts.plugins);
  const listed = opts.marketplace === undefined ? undefined : readMarketplace(opts.marketplace);
  if (pkgs.length === 0) {
    throw new Error(
      `no workspace package found under ${root}: the release publishes the packages in ` +
        `${WORKSPACE_DIRS.map((d) => `${d}/*`).join(", ")} (each a directory with a package.json; ` +
        "plugins are the ones under plugins/); pass --root <repository root>",
    );
  }
  const published = new Map<string, readonly string[]>();
  for (const p of pkgs) if (!p.private) published.set(p.name, await lookup(p.name));

  if (shouldRefuseRelease(opts, pkgs, published)) {
    return { published: [], skipped: [] };
  }

  const steps = planPublish(pkgs, published);
  const planned = new Set(steps.map((s) => s.name));
  const skipped = pkgs
    .filter((p) => !p.private && !planned.has(p.name))
    .map((p) => `${p.name}@${p.version}`)
    .sort();
  for (const s of skipped) console.log(`skip    ${s} (already on the registry)`);
  for (const s of steps) {
    console.log(`publish ${s.name}@${s.version} (${s.kind}, ${s.dir}, tag ${s.tag})`);
  }
  if (steps.length === 0) {
    console.log("nothing to publish");
    return { published: [], skipped };
  }

  await rm(out, { recursive: true, force: true });
  const pluginsOut = join(out, "plugins");
  const packagesOut = join(out, "packages");
  await mkdir(pluginsOut, { recursive: true });
  await mkdir(packagesOut, { recursive: true });
  const pluginFiles = await packAndVerifyPlugins(
    steps,
    root,
    pluginsOut,
    packTgz,
    listed,
    opts.marketplace,
  );
  const ctx: PublishStepContext = {
    root,
    opts,
    exec,
    readManifest,
    packagesOut,
    pluginsOut,
    pluginFiles,
    published,
    done: [],
    failures: [],
    sums: [],
    integrity: [],
  };
  for (const step of steps) {
    await publishSingleStep(step, ctx);
  }
  if (ctx.failures.length > 0) {
    const verb = opts.dryRun ? "would publish" : "published";
    throw new Error(
      `${verb} ${ctx.done.length}, failed ${ctx.failures.length}, skipped ${skipped.length} (already published)\n` +
        ctx.failures.map((failure) => `- ${failure}`).join("\n"),
    );
  }
  return { published: ctx.done, skipped };
}
