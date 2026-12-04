import { existsSync } from "node:fs";
import { SourceMap } from "node:module";
import { extname, join, resolve } from "node:path";
import { validatePermissions } from "@capybara-hq/plugin-sdk";
import { build, type Loader, transform } from "esbuild";
import { parseSync } from "oxc-parser";
import { serverBuildOptions } from "../pack/pack.js";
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

function declaresRawEgress(manifest: Node | undefined): boolean {
  const permissions = inlineFields(inlineFields(manifest)?.get("permissions"));
  const fullAccess = inlineFields(permissions?.get("fullAccess"));
  const rawEgress = inlineFields(fullAccess?.get("rawEgress"));
  const purpose = inlineFields(rawEgress?.get("purpose"));
  if (fullAccess?.size !== 1 || rawEgress?.size !== 1 || purpose?.size !== 2) return false;
  const zh = stringValue(purpose.get("zh"));
  const en = stringValue(purpose.get("en"));
  return (
    validatePermissions("extension", { fullAccess: { rawEgress: { purpose: { zh, en } } } })
      .length === 0
  );
}

/** Resolve only the packed entry's direct SDK declaration, without executing extension code. */
function defaultManifest(program: Node): Node | undefined {
  const statements = program.body as Node[];
  const declaration = statements.find((node) => node.type === "ExportDefaultDeclaration");
  if (!declaration) return undefined;
  const call = unwrap(declaration.declaration as Node);
  if (call.type !== "CallExpression") return undefined;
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
        return (call.arguments as Node[])[0];
      }
    }
  }
  return undefined;
}

/** Read the packer's actual server inputs, including bundles of installed dependencies. */
async function scanServerBundle(dir: string): Promise<Finding[]> {
  const { metafile } = await build({ ...serverBuildOptions(dir), write: false });
  if (!metafile) throw new Error("esbuild returned no server input graph");
  const findings: Finding[] = [];
  const entry = join(dir, "src/index.ts");
  let rawEgressDeclared = false;
  for (const [input, meta] of Object.entries(metafile.inputs)) {
    const file = resolve(dir, input);
    const loader = LOADERS[extname(input)];
    if (!loader) continue;
    const parsed = parseFile(file);
    if (isParseError(parsed)) {
      findings.push(parsed);
      continue;
    }
    if (file === entry) {
      rawEgressDeclared = declaresRawEgress(defaultManifest(parsed.program));
    }
    const imports = collectImports(parsed.program);
    for (const dep of meta.imports) {
      const spec = dep.original ?? dep.path;
      const what = forbiddenModule(spec) ?? forbiddenModule(resolvedPackage(dep.path));
      if (!what) continue;
      const source = imports.find((ref) => ref.spec === spec);
      findings.push(finding(parsed.file, source ? parsed.lineOf(source.start) : 1, what));
    }
    findings.push(...(await globalFindings(parsed, loader)));
  }
  const unexempted = rawEgressDeclared
    ? findings.filter(({ rule }) => rule !== "extension-raw-egress")
    : findings;
  // Several runtime uses can share a source line (e.g. a bundled CommonJS dependency).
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
