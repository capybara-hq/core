import { existsSync } from "node:fs";
import { SourceMap } from "node:module";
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

const NODE_TRANSPORTS = new Set([
  "child_process",
  "cluster",
  "dgram",
  "dns",
  "http",
  "http2",
  "https",
  "module",
  "net",
  "tls",
  "worker_threads",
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

const GLOBALS = ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"];
const EXPRESSIONS = [
  ...GLOBALS.flatMap((name) => [name, `globalThis.${name}`, `global.${name}`]),
  "process.getBuiltinModule",
  "process.binding",
];
const GLOBAL_MARKERS = new Map(
  EXPRESSIONS.map((expr, i) => [`__capybara_raw_egress_${i}__`, expr]),
);
const GLOBAL_THIS = "__capybara_egress_global_this__";
const REQUIRE = "__capybara_egress_require__";
const DEFINES = {
  ...Object.fromEntries([...GLOBAL_MARKERS].map(([marker, expr]) => [expr, marker])),
  globalThis: GLOBAL_THIS,
  require: REQUIRE,
};
const HAS_GLOBAL_NAME =
  /\b(?:fetch|WebSocket|EventSource|XMLHttpRequest|require|getBuiltinModule|binding)\b|\bimport\s*(?:\(|\/)/;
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

function forbiddenModule(spec: string): string | undefined {
  const ref = spec.replace(/^node:/, "").split("/");
  const first = ref[0];
  if (!first) return undefined;
  if (NODE_TRANSPORTS.has(first)) return `node:${first}`;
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

/** esbuild substitutes only unbound references, including bare references passed as callbacks. */
async function globalFindings(parsed: ParsedFile, loader: Loader): Promise<Finding[]> {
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
  const findings: Finding[] = [];
  const add = (node: Node, expression: string) => {
    const lines = result.code.slice(0, node.start).split("\n");
    const entry = sourceMap.findEntry(lines.length - 1, lines.at(-1)?.length ?? 0);
    findings.push(
      finding(parsed.file, "originalLine" in entry ? entry.originalLine + 1 : 1, expression),
    );
  };
  const blocks = new WeakMap<Node, Node>();
  const aliases = new Map<Node, Set<string>>();
  walk(program, (node, parent) => {
    // Track simple aliases within a statement block. esbuild already resolved globalThis itself.
    const block = node.type === "BlockStatement" || !parent ? node : (blocks.get(parent) ?? parent);
    blocks.set(node, block);
    const marker = GLOBAL_MARKERS.get(identifier(node) ?? "");
    if (marker) add(node, marker);
    if (node.type === "ImportExpression" && stringValue(node.source) === undefined) {
      add(node, "non-literal import()");
    }
    if (
      node.type === "CallExpression" &&
      identifier(node.callee) === REQUIRE &&
      stringValue((node.arguments as Node[])[0]) === undefined
    ) {
      add(node, "non-literal require()");
    }
    const binding =
      node.type === "VariableDeclarator" && identifier(node.init) === GLOBAL_THIS
        ? (node.id as Node)
        : node.type === "AssignmentExpression" &&
            node.operator === "=" &&
            identifier(node.right) === GLOBAL_THIS
          ? (node.left as Node)
          : undefined;
    if (binding?.type === "ObjectPattern") {
      for (const prop of binding.properties as Node[]) {
        const key = propName(prop);
        if (key && GLOBALS.includes(key)) add(prop, `globalThis destructuring of ${key}`);
      }
    }
    const alias = identifier(binding);
    if (alias) {
      const names = aliases.get(block) ?? new Set<string>();
      names.add(alias);
      aliases.set(block, names);
    }
    if (
      node.type === "MemberExpression" &&
      aliases.get(block)?.has(identifier(node.object) ?? "")
    ) {
      const name = node.computed ? stringValue(node.property) : identifier(node.property);
      if (name && GLOBALS.includes(name)) add(node, `alias of globalThis accessing ${name}`);
    }
  });
  return findings;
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
  const declaration = inlineFields(rawEgress);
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

/**
 * Read the packer's actual server inputs. The plugin's own code (every input outside
 * `node_modules`) is scanned for raw primitives. A bundled dependency is judged where the plugin
 * imports it: a vendor SDK with a supported route by how the plugin constructs it
 * ({@link SdkRouting}), any other dependency whose bundled code reaches a raw transport as one
 * finding at the import, naming where.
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

  const dependencyEgress = new Map<string, Promise<DependencyEgress | undefined>>();
  /** The raw egress in one dependency input itself (its imports and globals). */
  const ownEgressOf = async (input: string): Promise<DependencyEgress | undefined> => {
    const meta = inputs[input];
    const loader = LOADERS[extname(input)];
    if (!meta || !loader) return undefined;
    const file = resolve(dir, input);
    for (const dep of meta.imports) {
      const spec = dep.original ?? dep.path;
      const what = forbiddenModule(spec) ?? forbiddenModule(resolvedPackage(dep.path));
      if (what) return { file, line: 1, what };
    }
    const parsed = parseFile(file);
    if (isParseError(parsed)) return { file, line: parsed.line, what: "unparsable code" };
    const [first] = await globalFindings(parsed, loader);
    return (
      first && {
        file,
        line: first.line,
        what: first.message.slice(1, first.message.indexOf("`", 1)),
      }
    );
  };
  /** The first raw egress reachable from a dependency input through bundled dependency code. */
  const closureEgress = async (start: string): Promise<DependencyEgress | undefined> => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length > 0) {
      const input = stack.pop() as string;
      if (seen.has(input)) continue;
      seen.add(input);
      let own = dependencyEgress.get(input);
      if (!own) {
        own = ownEgressOf(input);
        dependencyEgress.set(input, own);
      }
      const found = await own;
      if (found) return found;
      for (const dep of inputs[input]?.imports ?? []) {
        if (!dep.external && inputs[dep.path] && isDependency(dep.path)) stack.push(dep.path);
      }
    }
    return undefined;
  };

  const modules = new Map<string, OwnModule>();
  const sdkImports: SdkImport[] = [];
  for (const [input, meta] of Object.entries(inputs)) {
    if (isDependency(input) || /^[a-z-]+:/i.test(input)) continue;
    const file = resolve(dir, input);
    const loader = LOADERS[extname(input)];
    if (!loader) continue;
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
      if (target !== undefined && !isDependency(target)) continue; // own code: scanned itself
      const pkg = packageOf(spec) ?? packageOf(resolvedPackage(dep.path));
      const sdk = routableSdk(pkg);
      if (sdk && pkg) {
        sdkImports.push({
          module,
          spec,
          pkg,
          sdk,
          bundlesEgress: target === undefined || (await closureEgress(target)) !== undefined,
        });
        continue;
      }
      const what = forbiddenModule(spec) ?? forbiddenModule(resolvedPackage(dep.path));
      if (what) {
        const pure = PURE_NODE_MEMBERS[what];
        if (!pure || !usesOnlyMembers(parsed.program, spec, pure)) {
          findings.push(finding(parsed.file, lineOfSpec(spec), what));
        }
        continue;
      }
      const reached = target === undefined ? undefined : await closureEgress(target);
      if (reached) {
        findings.push({
          file: parsed.file,
          line: lineOfSpec(spec),
          rule: "extension-raw-egress",
          message: `\`${pkg ?? spec}\` bundles its own network code (\`${reached.what}\` in ${displayPath(dir, reached.file)}:${reached.line}), which bypasses ctx.net, and the lint knows no ctx.net route for it. Call the service through ctx.net.fetch instead, or declare permissions.fullAccess.rawEgress with a purpose.`,
        });
      }
    }
    findings.push(...(await globalFindings(parsed, loader)));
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
      message: `Cannot read whether the default extension declares permissions.fullAccess.rawEgress (${declaration.unreadable}), so its raw egress findings count as undeclared. Export \`defineExtension({ … })\` as the default, directly or through a top-level const, with \`permissions\` and \`fullAccess\` written inline.`,
    });
  }
  // Several runtime uses can share a source line.
  return [...new Map(unexempted.map((f) => [JSON.stringify(f), f])).values()];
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
