import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { leaves, resolveHashImport } from "./package-imports.js";
import {
  collectImports,
  type Finding,
  isParseError,
  listSourceFiles,
  parseFile,
} from "./source.js";

export type { Finding };

const SCOPE = "@capybara-hq/";
const SDK = "@capybara-hq/plugin-sdk";
/** The browser-side SDK of a plugin's client code (`src/client.tsx`): a plugin depends on it. */
const PLUGIN_CLIENT = "@capybara-hq/plugin-client";
const TESTING = "@capybara-hq/testing";
/** The scripted model provider that stays in core: plugin tests load it to drive agent runs. */
const MODEL_FAKE = "@capybara-hq/plugin-model-fake";
/** The plugin toolchain (`capybara-plugin`): a plugin repository's devDependency. */
const PLUGIN_TOOLS = "@capybara-hq/plugin-tools";
const DEP_FIELDS = [
  "dependencies",
  "peerDependencies",
  "devDependencies",
  "optionalDependencies",
] as const;
const SCOPED_RE = /@capybara-hq\/([A-Za-z0-9._-]+)/g;
const PATH_PROTOCOL_RE = /^(?:link|file|portal):/;

interface Rules {
  /** Rule for a reference to an `@capybara-hq/*` package that is not allowed. */
  pkgRule: string;
  /** Rule for a path that leaves the package directory. */
  outsideRule: string;
  pkgMessage: (what: string) => string;
  outsideMessage: (what: string) => string;
  /** Allowed `@capybara-hq/*` package names; `where` is where the reference is (devDependencies / source / test). */
  allowed: (pkg: string, where: string) => boolean;
}

const PLUGIN_RULES: Rules = {
  pkgRule: "plugin-imports-kernel",
  outsideRule: "plugin-imports-outside",
  pkgMessage: (what) =>
    `a plugin may depend only on ${SDK}, ${PLUGIN_CLIENT} and third-party npm packages, not on ${what}; what it needs comes through ctx (extend the plugin-sdk contract if it is missing)`,
  outsideMessage: (what) =>
    `${what} points outside the plugin directory, which bypasses the package check and depends on kernel sources directly; a plugin may reference only files inside its own directory`,
  // plugin-client is allowed everywhere, server code included, not only in src/client.tsx: it
  // depends on no @capybara-hq/* package (only React as a peer), and a plugin's shared files
  // (component ids, data types such as ComponentSlotId) may import it from both sides. The browser
  // side is guarded by the packer's client bundle rule (`client-import-forbidden`)
  allowed: (pkg, where) =>
    pkg === SDK ||
    pkg === PLUGIN_CLIENT ||
    ((pkg === TESTING || pkg === MODEL_FAKE || pkg === PLUGIN_TOOLS) &&
      (where === "devDependencies" || where === "test")),
};

const SDK_RULES: Rules = {
  pkgRule: "sdk-imports-internal",
  outsideRule: "sdk-imports-internal",
  pkgMessage: (what) =>
    `packages/plugin-sdk holds only types and pure functions and must not depend on any other @capybara-hq/* package (found ${what})`,
  outsideMessage: (what) =>
    `packages/plugin-sdk must not reference files outside its package directory (${what})`,
  allowed: () => false,
};

const DEVICE_RULES: Rules = {
  pkgRule: "device-imports-internal",
  outsideRule: "device-imports-internal",
  pkgMessage: (what) =>
    `packages/device runs on a person's machine and may depend only on ${SDK} and third-party npm packages, not on ${what}; the kernel is reached over HTTP and WebSocket only`,
  outsideMessage: (what) =>
    `packages/device must not reference files outside its package directory (${what})`,
  allowed: (pkg) => pkg === SDK,
};

/** The violation a reference string (package name / relative path / file: URL / protocol dependency value) makes, if any. */
function judge(
  value: string,
  baseDir: string,
  rootDir: string,
  rules: Rules,
  where: string,
): "pkg" | "outside" | undefined {
  const pkgs = [...value.matchAll(SCOPED_RE)].map((m) => `${SCOPE}${m[1]}`);
  if (pkgs.some((p) => !rules.allowed(p, where))) return "pkg";
  let path: string | undefined;
  if (value.startsWith("file:///")) path = fileURLToPath(value);
  else if (PATH_PROTOCOL_RE.test(value))
    path = resolve(baseDir, value.replace(PATH_PROTOCOL_RE, ""));
  else if (value.startsWith(".") || isAbsolute(value)) path = resolve(baseDir, value);
  if (path !== undefined && relative(resolve(rootDir), path).startsWith("..")) return "outside";
  return undefined;
}

type Json = unknown;

/** Reads package.json; undefined when there is none. */
function readPackage(
  dir: string,
): { file: string; lines: string[]; pkg: Record<string, Json> } | undefined {
  const file = join(dir, "package.json");
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8");
  return { file, lines: text.split("\n"), pkg: JSON.parse(text) as Record<string, Json> };
}

type AddPackageFinding = (
  kind: "pkg" | "outside",
  where: string,
  name: string,
  what: string,
) => void;

function checkPackageDepFields(
  dir: string,
  pkg: Record<string, Json>,
  rules: Rules,
  add: AddPackageFinding,
): void {
  for (const field of DEP_FIELDS) {
    const deps = (pkg[field] ?? {}) as Record<string, string>;
    for (const [name, value] of Object.entries(deps)) {
      // Both the name and the value: an alias `"x": "npm:@capybara-hq/kernel@*"` has no scope in its name.
      const kind =
        judge(name, dir, dir, rules, field) ?? judge(String(value), dir, dir, rules, field);
      if (kind) add(kind, field, name, `${name}@${value}`);
    }
  }
}

function checkPackageBundledDeps(
  dir: string,
  pkg: Record<string, Json>,
  rules: Rules,
  add: AddPackageFinding,
): void {
  for (const field of ["bundleDependencies", "bundledDependencies"]) {
    const list = pkg[field];
    if (!Array.isArray(list)) continue;
    for (const name of list as string[]) {
      if (judge(name, dir, dir, rules, field) === "pkg") add("pkg", field, name, name);
    }
  }
}

function checkPackageMapFields(
  dir: string,
  pkg: Record<string, Json>,
  rules: Rules,
  add: AddPackageFinding,
): void {
  for (const field of ["imports", "exports"]) {
    const map = pkg[field];
    if (typeof map !== "object" || map === null) continue;
    for (const [key, v] of Object.entries(map)) {
      for (const target of leaves(v)) {
        const kind = judge(target, dir, dir, rules, field);
        if (kind) add(kind, field, key, target);
      }
    }
  }
}

function packageFindings(dir: string, rules: Rules): Finding[] {
  const loaded = readPackage(dir);
  if (!loaded) return [];
  const { file, lines, pkg } = loaded;
  const out: Finding[] = [];
  const lineOf = (needle: string) =>
    Math.max(lines.findIndex((l) => l.includes(`"${needle}"`)) + 1, 1);
  const add: AddPackageFinding = (kind, where, name, what) =>
    out.push({
      file,
      line: lineOf(name),
      rule: kind === "pkg" ? rules.pkgRule : rules.outsideRule,
      message: `${name} in ${where}: ${kind === "pkg" ? rules.pkgMessage(what) : rules.outsideMessage(what)}`,
    });

  checkPackageDepFields(dir, pkg, rules, add);
  checkPackageBundledDeps(dir, pkg, rules, add);
  checkPackageMapFields(dir, pkg, rules, add);
  return out;
}

function collectDepAliases(
  dir: string,
  pkg: Record<string, Json> | undefined,
  rules: Rules,
): string[] {
  // Dependency aliases: a dependency without a scope whose value is an @capybara-hq/* package; importing
  // the alias in the sources is importing that package.
  const aliases: string[] = [];
  for (const field of DEP_FIELDS) {
    for (const [name, value] of Object.entries((pkg?.[field] ?? {}) as Record<string, string>)) {
      if (!name.startsWith(SCOPE) && judge(String(value), dir, dir, rules, field) === "pkg") {
        aliases.push(name);
      }
    }
  }
  return aliases;
}

function judgeImportSpec(
  spec: string,
  file: string,
  dir: string,
  imports: Record<string, Json>,
  aliases: string[],
  rules: Rules,
  where: string,
): { kind: "pkg" | "outside"; shown: string } | undefined {
  let kind = judge(spec, join(file, ".."), dir, rules, where);
  if (!kind && aliases.some((a) => spec === a || spec.startsWith(`${a}/`))) kind = "pkg";
  if (kind) return { kind, shown: spec };
  if (!spec.startsWith("#")) return undefined;
  for (const target of resolveHashImport(spec, imports)) {
    const targetKind = judge(target, dir, dir, rules, where);
    if (targetKind) return { kind: targetKind, shown: `${spec} -> ${target}` };
  }
  return undefined;
}

function sourceFindings(dir: string, rules: Rules, srcDir: string): Finding[] {
  const out: Finding[] = [];
  const loaded = readPackage(dir);
  const imports = (loaded?.pkg.imports ?? {}) as Record<string, Json>;
  const aliases = collectDepAliases(dir, loaded?.pkg, rules);

  for (const { file, isTest } of listSourceFiles(srcDir)) {
    const parsed = parseFile(file);
    if (isParseError(parsed)) {
      out.push(parsed);
      continue;
    }
    const where = isTest ? "test" : "source";
    for (const { spec, start } of collectImports(parsed.program)) {
      const hit = judgeImportSpec(spec, file, dir, imports, aliases, rules, where);
      if (!hit) continue;
      const line = parsed.lineOf(start);
      if (hit.kind === "pkg") {
        out.push({ file, line, rule: rules.pkgRule, message: rules.pkgMessage(hit.shown) });
      } else {
        out.push({ file, line, rule: rules.outsideRule, message: rules.outsideMessage(hit.shown) });
      }
    }
  }
  return out;
}

/**
 * The dependency boundary check.
 * - pluginDirs: each plugin directory (source imports and package.json); a violation is
 *   plugin-imports-kernel (a path leaving the plugin directory: plugin-imports-outside);
 * - sdkDirs: the packages/plugin-sdk directory; any @capybara-hq/* package or path leaving the
 *   package directory is sdk-imports-internal;
 * - deviceDirs: the packages/device directory (source, tests and package.json); any @capybara-hq/*
 *   package other than plugin-sdk or path leaving the package directory is device-imports-internal.
 *
 * Covers: import / export from / export * / import type / dynamic import("literal or concatenated
 * literals") / require("…") / import x = require() / import("x") types; package.json dependencies /
 * peerDependencies / devDependencies / optionalDependencies (name and value, so npm: / workspace:
 * aliases too) / bundleDependencies / link:|file:|portal: leaving the directory / imports and exports
 * map values; `#xxx` imports in the sources after expanding the imports map, and dependency aliases;
 * file: URLs and absolute paths count as leaving the directory.
 * Allowed in devDependencies and test files: @capybara-hq/testing and @capybara-hq/plugin-tools.
 * Also allowed there: `@capybara-hq/plugin-model-fake` (plugin tests drive agent runs with it).
 *
 * Known gaps: non-literal dynamic specifiers (`import(x)`); indirect require through a variable,
 * `module.require` or `createRequire(...)`; `import.meta.resolve`; paths built at run time to read
 * files; nested package.json files and TS `paths` mappings.
 */
export function checkDeps(
  pluginDirs: string[],
  sdkDirs: string[] = [],
  deviceDirs: string[] = [],
): Finding[] {
  const findings: Finding[] = [];
  for (const dir of pluginDirs) {
    findings.push(...packageFindings(dir, PLUGIN_RULES), ...sourceFindings(dir, PLUGIN_RULES, dir));
  }
  for (const dir of sdkDirs) {
    findings.push(
      ...packageFindings(dir, SDK_RULES),
      ...sourceFindings(dir, SDK_RULES, join(dir, "src")),
    );
  }
  for (const dir of deviceDirs) {
    findings.push(...packageFindings(dir, DEVICE_RULES), ...sourceFindings(dir, DEVICE_RULES, dir));
  }
  return findings;
}
