import { existsSync } from "node:fs";
import { builtinModules, SourceMap } from "node:module";
import { extname, join, relative, resolve } from "node:path";
import { validatePermissions } from "@capybara-hq/plugin-sdk";
import { build, type Loader, transform } from "esbuild";
import { parseSync } from "oxc-parser";
import { serverBuildOptions } from "../pack/pack.js";
import {
  type OwnModule,
  PURE_NODE_MEMBERS,
  packageOf,
  routableSdk,
  type SdkImport,
  SdkRouting,
  usesOnlyMembers,
} from "./egress-routing.js";
import { propName, unwrap } from "./plugin-permissions.js";
import {
  collectImports,
  type Finding,
  isParseError,
  type Node,
  type ParsedFile,
  parseFile,
  stringValue,
  walk,
} from "./source.js";

/** Builtins that reach the network or load code in a dependency (bundled dependency evidence). */
const NODE_TRANSPORTS = new Set([
  "child_process",
  "cluster",
  "dgram",
  "dns",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "tls",
  "vm",
  "worker_threads",
]);
/**
 * Builtins the plugin's own code may import freely: none of them opens a connection or loads code.
 * Any other builtin fails closed, unless it has pure members ({@link PURE_NODE_MEMBERS}) and only
 * those are used.
 */
const SAFE_BUILTINS = new Set([
  "assert",
  "async_hooks",
  "buffer",
  "console",
  "constants",
  "crypto",
  "diagnostics_channel",
  "events",
  "fs",
  "os",
  "path",
  "perf_hooks",
  "punycode",
  "querystring",
  "readline",
  "stream",
  "string_decoder",
  "timers",
  "url",
  "util",
  "zlib",
]);
const PACKAGE_TRANSPORTS = new Set([
  "@anthropic-ai/sdk",
  "@google/genai",
  "@larksuiteoapi/node-sdk",
  "@slack/socket-mode",
  "@slack/web-api",
  "axios",
  "cross-fetch",
  "cross-spawn",
  "execa",
  "got",
  "googleapis",
  "isomorphic-ws",
  "ky",
  "node-fetch",
  "openai",
  "shelljs",
  "socket.io-client",
  "undici",
  "websocket",
  "ws",
]);

/** Network globals: any use but `typeof` is raw egress. */
const RAW_GLOBALS = ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"];
/** The global object under its names. */
const GLOBAL_OBJECTS = ["globalThis", "global", "self", "window"];
/** Members of the global object that reach code loading or the process (own code only). */
const LOADER_GLOBALS = [
  "process",
  "require",
  "eval",
  "Function",
  "Reflect",
  "module",
  "Bun",
  "Deno",
  ...GLOBAL_OBJECTS,
];
/** `process` members that load native code or modules (dependency evidence). */
const PROCESS_LOADERS = new Set([
  "binding",
  "_linkedBinding",
  "dlopen",
  "getBuiltinModule",
  "mainModule",
  "execve",
]);
/** Free names replaced by markers: esbuild substitutes only unbound references. */
const FREE_NAMES = [...RAW_GLOBALS, ...GLOBAL_OBJECTS, "process", "require", "eval", "Function"];
const MARKERS = new Map(FREE_NAMES.map((name) => [`__capybara_free_${name}__`, name]));
const DEFINES = Object.fromEntries([...MARKERS].map(([marker, name]) => [name, marker]));
const HAS_GLOBAL_NAME = new RegExp(
  `\\b(?:${[...FREE_NAMES, "constructor"].join("|")})\\b|\\bimport\\s*(?:\\(|\\/)`,
);
const LOADERS: Readonly<Record<string, Loader>> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
};
/** Inputs without code. */
const DATA_EXTENSIONS = new Set([".json", ".txt", ".md"]);

/** The builtin a specifier names (`node:fs/promises` → `fs`), or undefined. */
function builtinOf(spec: string): string | undefined {
  const bare = spec.replace(/^node:/, "");
  const first = bare.split("/")[0] ?? "";
  if (spec.startsWith("node:") || builtinModules.includes(first) || builtinModules.includes(bare)) {
    return first;
  }
  return undefined;
}

function forbiddenModule(spec: string): string | undefined {
  const ref = spec.replace(/^node:/, "").split("/");
  const first = ref[0];
  if (!first) return undefined;
  if (NODE_TRANSPORTS.has(first) && builtinOf(spec) !== undefined) return `node:${first}`;
  const pkg = first.startsWith("@") && ref[1] ? `${first}/${ref[1]}` : first;
  if (PACKAGE_TRANSPORTS.has(pkg) || pkg.startsWith("@aws-sdk/client-")) return pkg;
  return undefined;
}

/** A real dependency path also identifies packages installed under an npm alias. */
function resolvedPackage(path: string): string {
  const normalized = `/${path.replaceAll("\\", "/")}`;
  const boundary = normalized.lastIndexOf("/node_modules/");
  if (boundary < 0) return path;
  return normalized.slice(boundary + "/node_modules/".length);
}

function finding(file: string, line: number, what: string): Finding {
  return {
    file,
    line,
    rule: "extension-raw-egress",
    message: `\`${what}\` can bypass ctx.net. Declare permissions.fullAccess.rawEgress (accepted once full access ships, plan 1.3b), or route through ctx.net.`,
  };
}

function identifier(node: unknown): string | undefined {
  const n = node as Node | undefined | null;
  return n?.type === "Identifier" ? String(n.name) : undefined;
}

/** One raw use found in a file: its source line and what it is. */
interface RawUse {
  line: number;
  what: string;
}

class FirstFound extends Error {}

/**
 * Raw primitives in one file. `strict` (the plugin's own code) also refuses whatever could reach
 * them without naming them: the global object or `process` used as a value or through a
 * non-literal member, members that load code (`process.binding`, `globalThis.eval`, …), eval,
 * `Function` and `.constructor(…)`. Dependencies (`strict` false) are only searched for evidence of
 * raw transports. `first` stops at the first use.
 */
async function rawUses(
  parsed: ParsedFile,
  loader: Loader,
  strict: boolean,
  first = false,
): Promise<RawUse[]> {
  if (!HAS_GLOBAL_NAME.test(parsed.source)) return [];
  const result = await transform(parsed.source, {
    loader,
    sourcefile: parsed.file,
    sourcemap: "external",
    define: DEFINES,
    treeShaking: false,
    logLevel: "silent",
  });
  const sourceMap = new SourceMap(JSON.parse(result.map));
  const { program, errors } = parseSync("egress.js", result.code);
  if (errors[0]) throw new Error(`Cannot parse transformed ${parsed.file}: ${errors[0].message}`);
  const starts = [0];
  for (let i = 0; i < result.code.length; i++) if (result.code[i] === "\n") starts.push(i + 1);
  const uses: RawUse[] = [];
  const add = (node: Node, what: string) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] as number) <= node.start) lo = mid;
      else hi = mid - 1;
    }
    const entry = sourceMap.findEntry(lo, node.start - (starts[lo] as number));
    uses.push({ line: "originalLine" in entry ? entry.originalLine + 1 : 1, what });
    if (first) throw new FirstFound();
  };
  const aliases = new Set<string>();
  const freeName = (node: unknown) => MARKERS.get(identifier(node) ?? "");
  const staticMember = (node: Node) =>
    node.computed ? stringValue(node.property) : identifier(node.property);
  try {
    walk(program, (node, parent, key) => {
      if (node.type === "ImportExpression" && stringValue(node.source) === undefined) {
        add(node, "non-literal import()");
      }
      if (
        strict &&
        (node.type === "CallExpression" || node.type === "NewExpression") &&
        (node.callee as Node).type === "MemberExpression" &&
        staticMember(node.callee as Node) === "constructor"
      ) {
        add(node, "code built through .constructor(…)");
      }
      if (
        !strict &&
        node.type === "MemberExpression" &&
        aliases.has(identifier(node.object) ?? "")
      ) {
        const name = staticMember(node);
        if (name && RAW_GLOBALS.includes(name)) add(node, `alias of globalThis accessing ${name}`);
      }
      const name = freeName(node);
      if (!name || !parent) return;
      const typeOf = parent.type === "UnaryExpression" && parent.operator === "typeof";
      const member = parent.type === "MemberExpression" && key === "object";
      const called = parent.type === "CallExpression" && key === "callee";
      if (RAW_GLOBALS.includes(name)) {
        if (!typeOf) add(node, name);
        return;
      }
      if (name === "require") {
        if (called && stringValue((parent.arguments as Node[])[0]) === undefined) {
          add(node, "non-literal require()");
        } else if (strict && !called && !typeOf) {
          add(node, "require used other than with a literal module");
        }
        return;
      }
      if (name === "eval" || name === "Function") {
        if (strict && !typeOf && !(member && staticMember(parent) === "prototype")) {
          add(node, name === "eval" ? "eval" : "Function");
        }
        return;
      }
      if (name === "process") {
        if (typeOf) return;
        if (member) {
          const prop = staticMember(parent);
          if (prop === undefined) {
            if (strict) add(node, "non-literal process member");
          } else if (
            strict ? !PURE_NODE_MEMBERS["node:process"]?.has(prop) : PROCESS_LOADERS.has(prop)
          ) {
            add(node, `process.${prop}`);
          }
        } else if (strict) {
          add(node, "process used as a value");
        }
        return;
      }
      // The global object
      if (typeOf) return;
      if (member) {
        const prop = staticMember(parent);
        if (prop === undefined) {
          add(node, `non-literal ${name} member`);
        } else if (RAW_GLOBALS.includes(prop)) {
          add(node, `${name === "global" ? "global" : "globalThis"}.${prop}`);
        } else if (strict && LOADER_GLOBALS.includes(prop)) {
          add(node, `${name}.${prop}`);
        }
        return;
      }
      const binding =
        parent.type === "VariableDeclarator" && key === "init"
          ? (parent.id as Node)
          : parent.type === "AssignmentExpression" && key === "right" && parent.operator === "="
            ? (parent.left as Node)
            : undefined;
      if (binding?.type === "ObjectPattern") {
        for (const prop of binding.properties as Node[]) {
          const k = propName(prop);
          if (k && RAW_GLOBALS.includes(k)) add(prop, `globalThis destructuring of ${k}`);
          else if (strict && (k === undefined || LOADER_GLOBALS.includes(k))) {
            add(prop, `globalThis destructuring of ${k ?? "a computed or rest member"}`);
          }
        }
        return;
      }
      const alias = identifier(binding);
      if (alias) {
        if (strict) add(node, "alias of globalThis");
        else aliases.add(alias);
        return;
      }
      if (strict) add(node, `${name} used as a value`);
    });
  } catch (error) {
    if (!(error instanceof FirstFound)) throw error;
  }
  return uses;
}

function inlineFields(node: Node | undefined): Map<string, Node> | undefined {
  const object = node && unwrap(node);
  if (object?.type !== "ObjectExpression") return undefined;
  const fields = new Map<string, Node>();
  for (const property of object.properties as Node[]) {
    const name = propName(property);
    if (name === undefined || fields.has(name) || property.kind !== "init") return undefined;
    fields.set(name, property.value as Node);
  }
  return fields;
}

/** The initializer of a top-level `const name = …` of the module. */
function topLevelConst(program: Node, name: string): Node | undefined {
  for (const statement of program.body as Node[]) {
    const decl =
      statement.type === "ExportNamedDeclaration"
        ? (statement.declaration as Node | null)
        : statement;
    if (decl?.type !== "VariableDeclaration" || decl.kind !== "const") continue;
    for (const d of decl.declarations as Node[]) {
      if (identifier(d.id) === name) return (d.init as Node | null) ?? undefined;
    }
  }
  return undefined;
}

/** An object literal's fields, also through one top-level const; undefined when not readable. */
function objectFields(program: Node, node: Node): Map<string, Node> | undefined {
  const value = unwrap(node);
  const name = identifier(value);
  const init = name === undefined ? undefined : topLevelConst(program, name);
  return inlineFields(init ?? value);
}

/** What the default extension's manifest says about raw egress, or why it cannot be read. */
type RawEgressDeclaration = "declared" | "absent" | { unreadable: string };

function rawEgressDeclaration(program: Node): RawEgressDeclaration {
  const manifest = defaultManifest(program);
  if ("unreadable" in manifest) return manifest;
  const fields = objectFields(program, manifest.node);
  if (!fields) return { unreadable: "its manifest is not an object literal the lint can read" };
  let current = fields;
  for (const key of ["permissions", "fullAccess"]) {
    const value = current.get(key);
    if (value === undefined) return "absent";
    const next = objectFields(program, value);
    if (!next) return { unreadable: `its \`${key}\` is not an inline object` };
    current = next;
  }
  const rawEgress = current.get("rawEgress");
  if (rawEgress === undefined) return "absent";
  const literal = unwrap(rawEgress);
  if (literal.type !== "ObjectExpression" && literal.type !== "Literal") {
    return { unreadable: "its `rawEgress` is not an inline object" };
  }
  const declaration = inlineFields(literal);
  const purpose = inlineFields(declaration?.get("purpose"));
  // A malformed declaration is not one; the permission review reports its shape.
  if (declaration?.size !== 1 || purpose?.size !== 2) return "absent";
  const zh = stringValue(purpose.get("zh"));
  const en = stringValue(purpose.get("en"));
  return validatePermissions("extension", { fullAccess: { rawEgress: { purpose: { zh, en } } } })
    .length === 0
    ? "declared"
    : "absent";
}

/**
 * The packed entry's default `defineExtension(…)` argument, without executing extension code:
 * `export default defineExtension(…)`, or a top-level `const x = defineExtension(…)` exported as
 * `export default x` or `export { x as default }`.
 */
function defaultManifest(program: Node): { node: Node } | { unreadable: string } {
  const statements = program.body as Node[];
  let exported: Node | undefined;
  for (const node of statements) {
    if (node.type === "ExportDefaultDeclaration") exported = node.declaration as Node;
    if (node.type === "ExportNamedDeclaration" && !node.source) {
      for (const spec of node.specifiers as Node[]) {
        const as = identifier(spec.exported) ?? stringValue(spec.exported);
        if (as === "default") exported = spec.local as Node;
      }
    }
  }
  if (!exported) return { unreadable: "src/index.ts has no default export" };
  let call = unwrap(exported);
  const name = identifier(call);
  if (name !== undefined) {
    const init = topLevelConst(program, name);
    if (!init) return { unreadable: `the default export \`${name}\` is not a top-level const` };
    call = unwrap(init);
  }
  if (call.type !== "CallExpression") {
    return { unreadable: "the default export is not a defineExtension(…) call" };
  }
  const callee = identifier(call.callee);
  for (const node of statements) {
    if (node.type !== "ImportDeclaration" || stringValue(node.source) !== "@capybara-hq/plugin-sdk")
      continue;
    for (const spec of node.specifiers as Node[]) {
      if (
        spec.type === "ImportSpecifier" &&
        spec.importKind !== "type" &&
        node.importKind !== "type" &&
        identifier(spec.imported) === "defineExtension" &&
        identifier(spec.local) === callee
      ) {
        const manifest = (call.arguments as Node[])[0];
        return manifest ? { node: manifest } : { unreadable: "defineExtension(…) has no argument" };
      }
    }
  }
  return {
    unreadable:
      "the default export is not a call of defineExtension imported from @capybara-hq/plugin-sdk",
  };
}

/** A dependency path stays a dependency even when a workspace link resolves it elsewhere. */
const isDependency = (input: string) =>
  `/${input.replaceAll("\\", "/")}`.includes("/node_modules/");

/** A dependency file as `node_modules/<package>/<path>`, wherever the package store keeps it. */
function displayPath(dir: string, file: string): string {
  return isDependency(file) ? `node_modules/${resolvedPackage(file)}` : relative(dir, file);
}

/** The first raw egress a bundled dependency input reaches, for the finding at its import. */
interface DependencyEgress {
  file: string;
  line: number;
  what: string;
}

/** A metafile input that is not a file (`dataurl:`, a plugin's virtual module). */
const isNamespaced = (input: string) => /^[a-z-]{2,}:/i.test(input);

/**
 * Read the packer's actual server inputs. The plugin's own code (every input outside
 * `node_modules`) is scanned strictly for raw primitives. A bundled dependency is judged where the
 * plugin imports it: a vendor SDK with a supported route by how the plugin calls it
 * ({@link SdkRouting}), any other dependency whose bundled code reaches a raw transport as one
 * finding at the import, naming where. Code the lint cannot analyse is a finding too.
 */
async function scanServerBundle(dir: string): Promise<Finding[]> {
  const { metafile } = await build({ ...serverBuildOptions(dir), write: false });
  if (!metafile) throw new Error("esbuild returned no server input graph");
  const findings: Finding[] = [];
  const entry = join(dir, "src/index.ts");
  let declaration: RawEgressDeclaration = {
    unreadable: "src/index.ts is not in the server bundle",
  };
  const inputs = metafile.inputs;

  /** The raw egress in one dependency input itself (its imports and globals). */
  const ownEgressOf = async (input: string): Promise<DependencyEgress | undefined> => {
    const file = isNamespaced(input) ? input : resolve(dir, input);
    if (isNamespaced(input)) return { file, line: 1, what: "code the lint cannot analyse" };
    const ext = extname(input);
    const loader = LOADERS[ext];
    if (!loader) {
      return DATA_EXTENSIONS.has(ext)
        ? undefined
        : { file, line: 1, what: "code the lint cannot analyse" };
    }
    const parsed = parseFile(file);
    if (isParseError(parsed)) return { file, line: parsed.line, what: "unparsable code" };
    const imports = collectImports(parsed.program);
    for (const dep of inputs[input]?.imports ?? []) {
      const spec = dep.original ?? dep.path;
      const what = forbiddenModule(spec) ?? forbiddenModule(resolvedPackage(dep.path));
      if (what) {
        const source = imports.find((ref) => ref.spec === spec);
        return { file, line: source ? parsed.lineOf(source.start) : 1, what };
      }
    }
    const [use] = await rawUses(parsed, loader, false, true);
    return use && { file, line: use.line, what: use.what };
  };
  const inputEgress = new Map<string, Promise<DependencyEgress | undefined>>();
  const closureMemo = new Map<string, Promise<DependencyEgress | undefined>>();
  /** The first raw egress reachable from a dependency input through bundled dependency code. */
  const closureEgress = (start: string): Promise<DependencyEgress | undefined> => {
    let memo = closureMemo.get(start);
    if (memo) return memo;
    memo = (async () => {
      const seen = new Set<string>();
      const stack = [start];
      while (stack.length > 0) {
        const input = stack.pop() as string;
        if (seen.has(input)) continue;
        seen.add(input);
        if (input !== start) {
          const done = closureMemo.get(input);
          // A finished closure of a reached input answers for everything below it.
          if (done && !(await isPending(done))) {
            const found = await done;
            if (found) return found;
            continue;
          }
        }
        let own = inputEgress.get(input);
        if (!own) {
          own = ownEgressOf(input);
          inputEgress.set(input, own);
        }
        const found = await own;
        if (found) return found;
        for (const dep of inputs[input]?.imports ?? []) {
          if (
            !dep.external &&
            inputs[dep.path] &&
            (isDependency(dep.path) || isNamespaced(dep.path))
          ) {
            stack.push(dep.path);
          }
        }
      }
      return undefined;
    })();
    closureMemo.set(start, memo);
    return memo;
  };

  const modules = new Map<string, OwnModule>();
  const sdkImports: SdkImport[] = [];
  for (const [input, meta] of Object.entries(inputs)) {
    if (isDependency(input) || isNamespaced(input)) continue;
    const file = resolve(dir, input);
    const loader = LOADERS[extname(input)];
    if (!loader) continue; // data files; a code file without a loader is reported at its import
    const parsed = parseFile(file);
    if (isParseError(parsed)) {
      findings.push(parsed);
      continue;
    }
    if (file === entry) {
      declaration = rawEgressDeclaration(parsed.program);
    }
    const targets = new Map<string, string>();
    const module: OwnModule = {
      parsed,
      resolve: (spec) => {
        const target = targets.get(spec);
        return target === undefined ? undefined : resolve(dir, target);
      },
    };
    modules.set(file, module);
    const imports = collectImports(parsed.program);
    const lineOfSpec = (spec: string) => {
      const source = imports.find((ref) => ref.spec === spec);
      return source ? parsed.lineOf(source.start) : 1;
    };
    for (const dep of meta.imports) {
      const spec = dep.original ?? dep.path;
      if (!dep.external) targets.set(spec, dep.path);
      const target = !dep.external && inputs[dep.path] ? dep.path : undefined;
      if (target !== undefined && isNamespaced(target)) {
        findings.push(
          finding(
            parsed.file,
            lineOfSpec(spec),
            `${spec.slice(0, 40)} (code the lint cannot analyse)`,
          ),
        );
        continue;
      }
      if (target !== undefined && !isDependency(target)) {
        const ext = extname(target);
        if (!LOADERS[ext] && !DATA_EXTENSIONS.has(ext)) {
          findings.push(
            finding(parsed.file, lineOfSpec(spec), `${spec} (code the lint cannot analyse)`),
          );
        }
        continue; // own code: scanned itself
      }
      const builtin = target === undefined ? builtinOf(spec) : undefined;
      if (builtin !== undefined) {
        if (SAFE_BUILTINS.has(builtin)) continue;
        const pure = PURE_NODE_MEMBERS[`node:${builtin}`];
        if (!pure || !usesOnlyMembers(parsed.program, spec, pure)) {
          findings.push(finding(parsed.file, lineOfSpec(spec), `node:${builtin}`));
        }
        continue;
      }
      // A vendor SDK only by its installed package: an npm alias or another package under the
      // name is an ordinary dependency.
      const specPkg = packageOf(spec);
      const installed = target === undefined ? specPkg : packageOf(resolvedPackage(target));
      const sdk =
        specPkg !== undefined && installed === specPkg ? routableSdk(installed) : undefined;
      if (sdk && installed) {
        sdkImports.push({
          module,
          spec,
          pkg: installed,
          sdk,
          bundlesEgress: target === undefined || (await closureEgress(target)) !== undefined,
        });
        continue;
      }
      const what =
        forbiddenModule(spec) ?? (target ? forbiddenModule(resolvedPackage(target)) : undefined);
      if (what) {
        findings.push(finding(parsed.file, lineOfSpec(spec), what));
        continue;
      }
      const reached = target === undefined ? undefined : await closureEgress(target);
      if (reached) {
        findings.push({
          file: parsed.file,
          line: lineOfSpec(spec),
          rule: "extension-raw-egress",
          message: `\`${installed ?? spec}\` bundles its own network code (\`${reached.what}\` in ${displayPath(dir, reached.file)}:${reached.line}), which bypasses ctx.net, and the lint knows no ctx.net route for it. Call the service through ctx.net.fetch instead, or declare permissions.fullAccess.rawEgress with a purpose.`,
        });
      }
    }
    for (const use of await rawUses(parsed, loader, true)) {
      findings.push(finding(parsed.file, use.line, use.what));
    }
  }
  findings.push(...new SdkRouting(modules.values()).check(sdkImports));
  const unexempted =
    declaration === "declared"
      ? findings.filter(({ rule }) => rule !== "extension-raw-egress")
      : findings;
  if (
    typeof declaration === "object" &&
    unexempted.some(({ rule }) => rule === "extension-raw-egress")
  ) {
    unexempted.push({
      file: entry,
      line: 1,
      rule: "extension-egress-manifest",
      message: `Cannot read whether the default extension declares permissions.fullAccess.rawEgress (${declaration.unreadable}), so its raw egress findings count as undeclared. Export \`defineExtension({ … })\` as the default, directly or through a top-level const, with \`permissions\`, \`fullAccess\` and \`rawEgress\` written inline.`,
    });
  }
  // Several runtime uses can share a source line.
  return [...new Map(unexempted.map((f) => [JSON.stringify(f), f])).values()];
}

/** Whether a promise is still unsettled (without waiting for it). */
async function isPending(promise: Promise<unknown>): Promise<boolean> {
  const pending = Symbol("pending");
  return (await Promise.race([promise, Promise.resolve(pending)])) === pending;
}

export async function checkPluginEgress(pluginDirs: readonly string[]): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const pluginDir of pluginDirs) {
    const dir = resolve(pluginDir);
    const entry = join(dir, "src/index.ts");
    if (!existsSync(entry)) continue;
    try {
      findings.push(...(await scanServerBundle(dir)));
    } catch (error) {
      findings.push({
        file: entry,
        line: 1,
        rule: "extension-egress-bundle",
        message: `Cannot inspect server egress: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return findings;
}
