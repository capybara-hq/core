import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkImageTag } from "./image-tag.js";
import type { Finding } from "./source.js";

/** The repository every published package points at (F4); npm provenance checks it against the build. */
export const REPOSITORY_URL = "git+https://github.com/capybara-hq/core.git";

/**
 * Workspace globs from `pnpm-workspace.yaml` (all one level deep), without `plugins/*`: the plugins'
 * half of this rule is `plugin-release-metadata` of `@capybara-hq/plugin-tools` (`capybara-plugin
 * check`), which core runs through `pluginChecks` and the plugins repository runs on its own.
 */
const WORKSPACE_DIRS = ["packages", "apps", "tools"];

/**
 * Packages that must stay off npm (F2): the design system and every app and tool (the example
 * plugins: `plugin-release-metadata`). `dir` is relative to the repo root.
 */
function mustBePrivate(dir: string): boolean {
  return dir === "packages/design" || dir.startsWith("apps/") || dir.startsWith("tools/");
}

function checkPublishedPackage(
  file: string,
  dir: string,
  pkgDir: string,
  pkg: Record<string, unknown>,
  rootNotice: string | undefined,
  out: Finding[],
): void {
  const finding = (rule: string, message: string) => out.push({ file, line: 1, rule, message });
  if (pkg.private === true) return;
  if (mustBePrivate(dir)) {
    finding("release-private", `${dir} must not be published: add "private": true`);
    return;
  }
  if (typeof pkg.description !== "string" || pkg.description.trim() === "") {
    finding("release-description", `${dir} is published and needs a "description"`);
  }
  if (typeof pkg.license !== "string") {
    finding("release-license", `${dir} is published and needs a "license"`);
  }
  if (typeof pkg.homepage !== "string" || !pkg.homepage.startsWith("https://")) {
    finding("release-homepage", `${dir} is published and needs an https "homepage"`);
  }
  // Libraries go through pnpm pack, which without an allowlist would ship the whole directory
  // (src, tests, configs).
  const files = Array.isArray(pkg.files) ? pkg.files.map(String) : [];
  if (files.length === 0) {
    finding("release-files", `${dir} is published and needs a "files" allowlist`);
  }
  if (!existsSync(join(pkgDir, "README.md"))) {
    finding("release-readme", `${dir} is published and needs a README.md (its npm page)`);
  }
  const notice = join(pkgDir, "NOTICE");
  if (rootNotice !== undefined && files.length > 0) {
    if (!existsSync(notice) || !files.includes("NOTICE")) {
      finding(
        "release-notice",
        `${dir} is published and needs a copy of the repository NOTICE, listed in "files" (Apache-2.0 4(d))`,
      );
    } else if (readFileSync(notice, "utf8") !== rootNotice) {
      finding("release-notice", `${dir}/NOTICE differs from the repository NOTICE: copy it again`);
    }
  }
  const repo = pkg.repository as Record<string, unknown> | undefined;
  const repoOk =
    typeof repo === "object" &&
    repo !== null &&
    repo.type === "git" &&
    repo.url === REPOSITORY_URL &&
    repo.directory === dir;
  if (!repoOk) {
    finding(
      "release-repository",
      `${dir} is published and needs "repository": { "type": "git", "url": "${REPOSITORY_URL}", "directory": "${dir}" } (npm provenance requires it)`,
    );
  }
}

/**
 * Release metadata of the workspace packages under `root` other than the plugins: a package that
 * would be published (not `"private": true`) needs a `description`, a `license`, an https `homepage`
 * and `repository` = `{ type: "git", url: REPOSITORY_URL, directory: <its dir> }` (npm provenance
 * rejects a publish whose repository does not match), a `files` allowlist, a `README.md` (the npm
 * page) and, when the repository has a `NOTICE`, an identical copy of it listed in `files`
 * (Apache-2.0 4(d); pnpm pack copies the root LICENSE but not NOTICE).
 * Packages that must stay off npm must be private. Also runs `checkImageVersions`, `checkImageTag`
 * (the compose default image tag) and `checkCopiedFiles`.
 */
export function checkReleaseMetadata(root: string): Finding[] {
  const out: Finding[] = [
    ...checkImageVersions(root),
    ...checkImageTag(root),
    ...checkCopiedFiles(root),
    ...checkKernelPins(root),
  ];
  const rootNotice = existsSync(join(root, "NOTICE"))
    ? readFileSync(join(root, "NOTICE"), "utf8")
    : undefined;
  for (const group of WORKSPACE_DIRS) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const e of readdirSync(base, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const pkgDir = join(base, e.name);
      const file = join(pkgDir, "package.json");
      if (!e.isDirectory() || !existsSync(file)) continue;
      const pkg = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      checkPublishedPackage(file, `${group}/${e.name}`, pkgDir, pkg, rootNotice, out);
    }
  }
  return out;
}

/**
 * Repository files a published package ships a copy of, because its consumers have no core
 * checkout: `@capybara-hq/testing/isolation` starts HAProxy with the Engine API policy.
 */
export const COPIED_FILES = [
  {
    source: "docker/extension-engine-proxy/haproxy.cfg",
    copy: "packages/testing/isolation/extension-engine-proxy.haproxy.cfg",
  },
] as const;

/**
 * Values a published package repeats from a repository file: the first capture of `re` in
 * `source` must appear verbatim in `copy`. The isolation harness runs compose's HAProxy image,
 * pinned by digest.
 */
export const COPIED_VALUES = [
  {
    source: "docker/compose.extension-isolation.yaml",
    re: /^\s*image:\s*(haproxy:\S+@sha256:[a-f0-9]{64})\s*$/m,
    copy: "packages/testing/src/isolation/stack.ts",
  },
] as const;

/**
 * Each {@link COPIED_FILES} copy is byte-identical to its source and each {@link COPIED_VALUES}
 * value appears in its copy (rule `release-copied-file`). A missing source or copy is a finding (a
 * move would otherwise drop out of the check); a root without apps/capybara (a check fixture that
 * is not about this rule) is skipped.
 */
export function checkCopiedFiles(root: string): Finding[] {
  const out: Finding[] = [];
  if (!existsSync(join(root, "apps/capybara/package.json"))) return out;
  const finding = (rel: string, message: string) =>
    out.push({ file: join(root, rel), line: 1, rule: "release-copied-file", message });
  for (const { source, copy } of COPIED_FILES) {
    const from = join(root, source);
    const to = join(root, copy);
    if (!existsSync(from)) {
      finding(source, `${source} is missing: update COPIED_FILES if it moved (copy: ${copy})`);
    } else if (!existsSync(to) || !readFileSync(to).equals(readFileSync(from))) {
      finding(copy, `${copy} must be a byte-identical copy of ${source}: cp ${source} ${copy}`);
    }
  }
  for (const { source, re, copy } of COPIED_VALUES) {
    const from = join(root, source);
    const to = join(root, copy);
    const value = existsSync(from) ? re.exec(readFileSync(from, "utf8"))?.[1] : undefined;
    if (value === undefined) {
      finding(source, `${source} has no value matching ${re}: update COPIED_VALUES if it moved`);
    } else if (!existsSync(to) || !readFileSync(to, "utf8").includes(value)) {
      finding(copy, `${copy} must name ${value} as ${source} does`);
    }
  }
  return out;
}

/**
 * The packages whose kernel dependency must be the exact workspace version (`workspace:*`): the
 * runtime image is tagged with `apps/capybara`'s version, and `@capybara-hq/testing/isolation`
 * runs that image beside the kernel it depends on, so both must resolve to the kernel of the same
 * release (a range would let an install pair a newer kernel with an older image).
 */
const EXACT_KERNEL_DEPENDENTS = ["apps/capybara", "packages/testing"];

/** Each of {@link EXACT_KERNEL_DEPENDENTS} that exists depends on `@capybara-hq/kernel` at `workspace:*`. */
export function checkKernelPins(root: string): Finding[] {
  const out: Finding[] = [];
  for (const dir of EXACT_KERNEL_DEPENDENTS) {
    const file = join(root, dir, "package.json");
    if (!existsSync(file)) continue;
    const pkg = JSON.parse(readFileSync(file, "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const spec = pkg.dependencies?.["@capybara-hq/kernel"];
    if (spec !== "workspace:*") {
      out.push({
        file,
        line: 1,
        rule: "release-kernel-pin",
        message: `${dir} must depend on @capybara-hq/kernel at workspace:* (found ${spec ?? "none"}): the runtime image and the kernel ship from the same release`,
      });
    }
  }
  return out;
}

/** The image tag source (release.yml tags all four images with its version) and the web app. */
const IMAGE_VERSION_GROUP = ["@capybara-hq/capybara", "@capybara-hq/web"];

/**
 * The images are tagged with the version of `apps/capybara`, but `capybara-web` is built from
 * `apps/web`: a web-only fix must still produce a new image tag. So the two apps share one version
 * (changesets `fixed` group in `.changeset/config.json`) and must never drift apart. Skipped when
 * neither app exists (check fixtures).
 */
export function checkImageVersions(root: string): Finding[] {
  const out: Finding[] = [];
  const cliFile = join(root, "apps/capybara/package.json");
  const webFile = join(root, "apps/web/package.json");
  if (!existsSync(cliFile) && !existsSync(webFile)) return out;
  const version = (f: string) =>
    existsSync(f)
      ? String((JSON.parse(readFileSync(f, "utf8")) as { version?: unknown }).version)
      : "";
  const cli = version(cliFile);
  const web = version(webFile);
  if (cli !== web) {
    out.push({
      file: webFile,
      line: 1,
      rule: "release-image-version",
      message: `apps/web is ${web || "missing"} but apps/capybara (the image tag) is ${cli || "missing"}: they must share one version`,
    });
  }
  const configFile = join(root, ".changeset/config.json");
  const config = existsSync(configFile)
    ? (JSON.parse(readFileSync(configFile, "utf8")) as { fixed?: unknown })
    : {};
  const grouped =
    Array.isArray(config.fixed) &&
    config.fixed.some(
      (g) => Array.isArray(g) && IMAGE_VERSION_GROUP.every((name) => g.includes(name)),
    );
  if (!grouped) {
    out.push({
      file: configFile,
      line: 1,
      rule: "release-image-version",
      message: `.changeset/config.json needs "fixed": [${JSON.stringify(IMAGE_VERSION_GROUP)}] so a web-only change bumps the image tag`,
    });
  }
  return out;
}
