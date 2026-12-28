import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  PACKAGES_MAX_BYTES_DEFAULT,
  packPackageTgz,
  readBootstrapGitPlugin,
  readExtensionPackage,
  unpackPackageTgz,
} from "@capybara-hq/kernel";
import {
  type BootstrapExtraManifest,
  type BootstrapGitEntry,
  PLUGIN_MANIFEST_FILE,
  parseBootstrapExtraManifest,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";
import { permissionReviewFindings } from "../check/permission-review.js";
import type { Finding } from "../check/source.js";
import { integrityOf } from "../integrity.js";
import { fetchNpmTarball } from "../pack/npm.js";
import { registryUrl } from "../release/publish.js";

const exec = promisify(execFile);

/** `bootstrap-extra-invalid`, `bootstrap-extra-integrity` and `bootstrap-extra-path` findings. */
export const BOOTSTRAP_EXTRA_FILE = "bootstrap.extra.json";

export interface BootstrapExtraOptions {
  /** The local clone `git` entries are read from. */
  root: string;
  /** The extra manifest (absolute). */
  file: string;
  write: boolean;
  /** `--write`: where `<name>-<version>.tgz` is written (the offline directory). */
  out?: string;
  /** Also compare `npm` entries with the registry. */
  network?: boolean;
  /**
   * Only the `git` entries of this marketplace (`root` is its repository); the others are left
   * as they are. Without it every `git` entry is read from `root`.
   */
  marketplace?: string;
}

export interface BootstrapExtraResult {
  findings: Finding[];
  /** `--write`: the packs written, as `<name>-<version>.tgz`. */
  packs: string[];
  /** `--write`: the entries whose pin changed. */
  updated: string[];
}

const git = async (root: string, args: string[]) =>
  (await exec("git", ["-C", root, ...args], { encoding: "buffer", maxBuffer: 1 << 30 })).stdout;

/**
 * The files under `path` at `commit` in the local repository, relative to `path` (git plumbing,
 * not the kernel's HTTP reader whose URL rules refuse `file://`). The mapping is the kernel's git
 * import: every blob under the directory, paths re-rooted at it; symlinks and submodules refused.
 */
export async function readTree(
  root: string,
  commit: string,
  path: string,
): Promise<Map<string, Uint8Array>> {
  const dir = path.replace(/^\.\//, "").replace(/\/+$/, "");
  // `.` and `./` are the repository root, as in the kernel: no pathspec, nothing to strip
  const atRoot = dir === "" || dir === ".";
  const listing = (
    await git(root, ["ls-tree", "-r", "-z", "--full-tree", commit, ...(atRoot ? [] : ["--", dir])])
  ).toString("utf8");
  const files = new Map<string, Uint8Array>();
  for (const rec of listing.split("\0")) {
    if (rec === "") continue;
    const tab = rec.indexOf("\t");
    const [mode, type, oid] = rec.slice(0, tab).split(" ") as [string, string, string];
    const p = rec.slice(tab + 1);
    if (mode === "120000") throw new Error(`${p} is a symlink`);
    if (type !== "blob") throw new Error(`${p} is a ${type}`);
    files.set(
      atRoot ? p : p.slice(dir.length + 1),
      new Uint8Array(await git(root, ["cat-file", "blob", oid])),
    );
  }
  if (files.size === 0) throw new Error(`no files under ${path}`);
  return new Map(
    [...files.entries()].sort(([a], [b]) => {
      if (a < b) return -1;
      if (a > b) return 1;
      return 0;
    }),
  );
}

/**
 * The manifest lint of a pinned package's extension (`check/permission-review.ts`), each finding
 * prefixed with the entry: a pin is reviewed on the same catalog as `capybara-plugin check`.
 * A package without an extension (skills only, a Claude Code plugin) has nothing to lint; an
 * extension the kernel cannot read is a `perm-review` error.
 */
export async function pinReviewFindings(
  file: string,
  name: string,
  bytes: Uint8Array,
): Promise<Finding[]> {
  // the archive size limit is the deployment's (`packages.maxBytes`), not a permission question:
  // a pin the deployment admits is linted whatever its size. The unpacked size and entry limits
  // stay the kernel's defaults, so a decompression bomb is refused, never unpacked
  const opts = {
    maxBytes: Math.max(PACKAGES_MAX_BYTES_DEFAULT, bytes.byteLength),
    hostSdkVersion: SDK_VERSION,
  };
  const failed = (what: string, err: unknown): Finding[] => [
    {
      file,
      line: 1,
      rule: "perm-review",
      message: `${name}: ${what}: ${err instanceof Error ? err.message : String(err)}`,
    },
  ];
  let extension: boolean;
  try {
    const files = await unpackPackageTgz(bytes, opts);
    const tree = new Map(files.map((f) => [f.path, f.data]));
    // a Claude Code plugin or a skills-only tree carries no Capybara manifest: nothing to lint
    if (!tree.has(PLUGIN_MANIFEST_FILE)) return [];
    // the kernel's own manifest reading (a git tree carries no package.json)
    extension = readBootstrapGitPlugin(tree, { name, version: "0.0.0" }).extension;
  } catch (err) {
    // a Capybara package the kernel cannot read is reported, never skipped as non-Capybara
    return failed("the kernel cannot read the plugin package", err);
  }
  if (!extension) return [];
  let findings: Finding[];
  try {
    findings = permissionReviewFindings(file, await readExtensionPackage(bytes, opts));
  } catch (err) {
    return failed("the kernel cannot read the extension", err);
  }
  return findings.map((f) => ({ ...f, message: `${name}: ${f.message}` }));
}

const message = (e: unknown) => {
  const m = e instanceof Error ? e.message : String(e);
  return m.split("\n")[0] ?? m;
};

type AddFinding = (rule: string, msg: string) => void;

function readBootstrapManifest(file: string, add: AddFinding): BootstrapExtraManifest | undefined {
  try {
    const parsed = parseBootstrapExtraManifest(JSON.parse(readFileSync(file, "utf8")));
    if ("errors" in parsed) {
      for (const e of parsed.errors) add("bootstrap-extra-invalid", e);
      return undefined;
    }
    return parsed.manifest;
  } catch (e) {
    add("bootstrap-extra-invalid", message(e));
    return undefined;
  }
}

async function processGitEntry(
  e: BootstrapGitEntry,
  head: string | undefined,
  opts: BootstrapExtraOptions,
  result: BootstrapExtraResult,
  add: AddFinding,
): Promise<void> {
  const commit = head ?? e.commit;
  let files: Map<string, Uint8Array>;
  try {
    files = await readTree(opts.root, commit, e.path);
  } catch (err) {
    add("bootstrap-extra-path", `${e.name}: cannot read ${e.path} at ${commit}: ${message(err)}`);
    return;
  }
  const pack = await packPackageTgz(files);
  const integrity = integrityOf(pack);
  result.findings.push(...(await pinReviewFindings(opts.file, e.name, pack)));
  if (!opts.write) {
    if (integrity !== e.integrity) {
      add(
        "bootstrap-extra-integrity",
        `${e.name}: ${e.path} at ${e.commit} packs to ${integrity}, not the pinned ${e.integrity}`,
      );
    }
    return;
  }
  // The kernel's own reading of the tree (capybara, Claude Code or skills-only plugin), so the
  // version pinned is the one its import checks: a Claude Code plugin's manifest version, else
  // (and for a skills-only tree) the entry's own
  let version: string;
  try {
    const plugin = readBootstrapGitPlugin(files, e);
    if (plugin.name !== e.name) {
      throw new Error(`the tree is plugin ${plugin.name}, not ${e.name}`);
    }
    version = plugin.version;
  } catch (err) {
    add("bootstrap-extra-path", `${e.name}: ${e.path}: ${message(err)}`);
    return;
  }
  if (e.commit !== commit || e.version !== version || e.integrity !== integrity) {
    result.updated.push(e.name);
  }
  e.commit = commit;
  e.version = version;
  e.integrity = integrity;
  if (opts.out !== undefined) {
    mkdirSync(opts.out, { recursive: true });
    const name = `${e.name}-${version}.tgz`;
    writeFileSync(join(opts.out, name), pack);
    result.packs.push(name);
  }
}

async function checkNpmEntries(
  plugins: BootstrapExtraManifest["plugins"],
  file: string,
  findings: Finding[],
  add: AddFinding,
): Promise<void> {
  const token = process.env.CAPYBARA_PACKAGES__NPM_TOKEN;
  for (const e of plugins) {
    if (e.source !== "npm") continue;
    try {
      const r = await fetchNpmTarball(e.npm, e.version, registryUrl(), {
        ...(token !== undefined && token !== "" && { token }),
      });
      const actual = integrityOf(r.bytes);
      if (r.distIntegrity !== e.integrity || actual !== e.integrity) {
        add(
          "bootstrap-extra-integrity",
          `${e.name}: ${e.npm}@${e.version} on the registry is ${actual} (dist ${r.distIntegrity ?? "none"}), not the pinned ${e.integrity}`,
        );
        // bytes that are not the pin are never unpacked
        continue;
      }
      findings.push(...(await pinReviewFindings(file, e.name, r.bytes)));
    } catch (err) {
      add("bootstrap-extra-integrity", `${e.name}: ${message(err)}`);
    }
  }
}

/**
 * Checks (or, with `write`, pins) the extra bootstrap manifest: it parses; each `git` entry's tree
 * at `commit` packs with the kernel's `packPackageTgz` to `integrity`; with `network`, `npm`
 * entries match the registry. `write` sets each `git` entry's `commit` to HEAD, its `version` as
 * the kernel's import reads the tree (`readBootstrapGitPlugin`: `.capybara-plugin/plugin.json`,
 * else `.claude-plugin/plugin.json`, else the entry's own for a Claude Code plugin without one or
 * a skills-only tree) and its `integrity`, and writes the packs into `out`. Every `git` entry is read
 * from `root`, so a manifest whose entries come from several marketplaces (repositories) is
 * checked once per repository with `marketplace`.
 */
export async function syncBootstrapExtra(
  opts: BootstrapExtraOptions,
): Promise<BootstrapExtraResult> {
  const findings: Finding[] = [];
  const result: BootstrapExtraResult = { findings, packs: [], updated: [] };
  const add: AddFinding = (rule, msg) =>
    findings.push({ file: opts.file, line: 1, rule, message: msg });
  const manifest = readBootstrapManifest(opts.file, add);
  if (manifest === undefined) return result;

  let head: string | undefined;
  if (opts.write) {
    try {
      head = (await git(opts.root, ["rev-parse", "HEAD"])).toString("utf8").trim();
    } catch (e) {
      add("bootstrap-extra-path", `cannot read HEAD of ${opts.root}: ${message(e)}`);
      return result;
    }
  }
  if (
    opts.marketplace !== undefined &&
    !manifest.marketplaces.some((m) => m.name === opts.marketplace)
  ) {
    add("bootstrap-extra-invalid", `no marketplace ${opts.marketplace} in the manifest`);
    return result;
  }
  const gitEntries = manifest.plugins.filter(
    (e): e is BootstrapGitEntry =>
      e.source === "git" && (opts.marketplace === undefined || e.marketplace === opts.marketplace),
  );
  for (const e of gitEntries) {
    await processGitEntry(e, head, opts, result, add);
  }
  if (opts.network) {
    await checkNpmEntries(manifest.plugins, opts.file, findings, add);
  }
  if (opts.write && findings.every((f) => f.severity === "warning")) {
    writeFileSync(opts.file, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return result;
}
