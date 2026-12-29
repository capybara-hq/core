import { existsSync } from "node:fs";
import { builtinModules } from "node:module";
import { extname, join, relative, resolve } from "node:path";
import { validatePermissions } from "@capybara-hq/plugin-sdk";
import { build, type Loader, type Metafile } from "esbuild";
import { serverBuildOptions } from "../pack/pack.js";
import { identifier, rawUses } from "./egress-raw-uses.js";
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
  parseFile,
  stringValue,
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
    message: `\`${what}\` can bypass ctx.net. Route it through ctx.net, or declare permissions.fullAccess.rawEgress with a purpose.`,
  };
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

function findDefaultExportNode(statements: Node[]): Node | undefined {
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
  return exported;
}

function isSdkDefineExtensionCallee(statements: Node[], callee: string | undefined): boolean {
  if (callee === undefined) return false;
  for (const node of statements) {
    if (
      node.type !== "ImportDeclaration" ||
      stringValue(node.source) !== "@capybara-hq/plugin-sdk"
    ) {
      continue;
    }
    if (node.importKind === "type") continue;
    for (const spec of node.specifiers as Node[]) {
      if (
        spec.type === "ImportSpecifier" &&
        spec.importKind !== "type" &&
        identifier(spec.imported) === "defineExtension" &&
        identifier(spec.local) === callee
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * The packed entry's default `defineExtension(…)` argument, without executing extension code:
 * `export default defineExtension(…)`, or a top-level `const x = defineExtension(…)` exported as
 * `export default x` or `export { x as default }`.
 */
function defaultManifest(program: Node): { node: Node } | { unreadable: string } {
  const statements = program.body as Node[];
  const exported = findDefaultExportNode(statements);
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
  if (isSdkDefineExtensionCallee(statements, identifier(call.callee))) {
    const manifest = (call.arguments as Node[])[0];
    return manifest ? { node: manifest } : { unreadable: "defineExtension(…) has no argument" };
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

type BundleInputs = Metafile["inputs"];
type BundleImport = BundleInputs[string]["imports"][number];

async function ownDependencyEgress(
  dir: string,
  inputs: BundleInputs,
  input: string,
): Promise<DependencyEgress | undefined> {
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
}

function createClosureEgress(
  dir: string,
  inputs: BundleInputs,
): (start: string) => Promise<DependencyEgress | undefined> {
  const inputEgress = new Map<string, Promise<DependencyEgress | undefined>>();
  const closureMemo = new Map<string, Promise<DependencyEgress | undefined>>();

  const cachedOwnEgress = (input: string) => {
    let own = inputEgress.get(input);
    if (!own) {
      own = ownDependencyEgress(dir, inputs, input);
      inputEgress.set(input, own);
    }
    return own;
  };

  const enqueueDeps = (input: string, stack: string[]) => {
    for (const dep of inputs[input]?.imports ?? []) {
      if (!dep.external && inputs[dep.path] && (isDependency(dep.path) || isNamespaced(dep.path))) {
        stack.push(dep.path);
      }
    }
  };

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
        const found = await cachedOwnEgress(input);
        if (found) return found;
        enqueueDeps(input, stack);
      }
      return undefined;
    })();
    closureMemo.set(start, memo);
    return memo;
  };
  return closureEgress;
}

interface OwnModuleScanContext {
  dir: string;
  inputs: BundleInputs;
  closureEgress: (start: string) => Promise<DependencyEgress | undefined>;
  findings: Finding[];
  sdkImports: SdkImport[];
}

async function scanExternalOrDependencyImport(
  spec: string,
  target: string | undefined,
  module: OwnModule,
  lineOfSpec: (spec: string) => number,
  ctx: OwnModuleScanContext,
): Promise<void> {
  const { parsed } = module;
  // A vendor SDK only by its installed package: an npm alias or another package under the
  // name is an ordinary dependency.
  const specPkg = packageOf(spec);
  const installed = target === undefined ? specPkg : packageOf(resolvedPackage(target));
  const sdk = specPkg !== undefined && installed === specPkg ? routableSdk(installed) : undefined;
  if (sdk && installed) {
    ctx.sdkImports.push({
      module,
      spec,
      pkg: installed,
      sdk,
      bundlesEgress: target === undefined || (await ctx.closureEgress(target)) !== undefined,
    });
    return;
  }
  const what =
    forbiddenModule(spec) ?? (target ? forbiddenModule(resolvedPackage(target)) : undefined);
  if (what) {
    ctx.findings.push(finding(parsed.file, lineOfSpec(spec), what));
    return;
  }
  const reached = target === undefined ? undefined : await ctx.closureEgress(target);
  if (reached) {
    ctx.findings.push({
      file: parsed.file,
      line: lineOfSpec(spec),
      rule: "extension-raw-egress",
      message: `\`${installed ?? spec}\` bundles its own network code (\`${reached.what}\` in ${displayPath(ctx.dir, reached.file)}:${reached.line}), which bypasses ctx.net, and the lint knows no ctx.net route for it. Call the service through ctx.net.fetch instead, or declare permissions.fullAccess.rawEgress with a purpose.`,
    });
  }
}

async function scanOwnModuleImport(
  dep: BundleImport,
  module: OwnModule,
  targets: Map<string, string>,
  lineOfSpec: (spec: string) => number,
  ctx: OwnModuleScanContext,
): Promise<void> {
  const { parsed } = module;
  const spec = dep.original ?? dep.path;
  if (!dep.external) targets.set(spec, dep.path);
  const target = !dep.external && ctx.inputs[dep.path] ? dep.path : undefined;
  if (target !== undefined && isNamespaced(target)) {
    ctx.findings.push(
      finding(parsed.file, lineOfSpec(spec), `${spec.slice(0, 40)} (code the lint cannot analyse)`),
    );
    return;
  }
  if (target !== undefined && !isDependency(target)) {
    const ext = extname(target);
    if (!LOADERS[ext] && !DATA_EXTENSIONS.has(ext)) {
      ctx.findings.push(
        finding(parsed.file, lineOfSpec(spec), `${spec} (code the lint cannot analyse)`),
      );
    }
    return; // own code: scanned itself
  }
  const builtin = target === undefined ? builtinOf(spec) : undefined;
  if (builtin !== undefined) {
    if (SAFE_BUILTINS.has(builtin)) return;
    const pure = PURE_NODE_MEMBERS[`node:${builtin}`];
    if (!pure || !usesOnlyMembers(parsed.program, spec, pure)) {
      ctx.findings.push(finding(parsed.file, lineOfSpec(spec), `node:${builtin}`));
    }
    return;
  }
  await scanExternalOrDependencyImport(spec, target, module, lineOfSpec, ctx);
}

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
  const closureEgress = createClosureEgress(dir, inputs);
  const modules = new Map<string, OwnModule>();
  const sdkImports: SdkImport[] = [];
  const scanCtx: OwnModuleScanContext = { dir, inputs, closureEgress, findings, sdkImports };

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
      await scanOwnModuleImport(dep, module, targets, lineOfSpec, scanCtx);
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
