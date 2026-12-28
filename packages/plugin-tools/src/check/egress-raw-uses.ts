import { SourceMap } from "node:module";
import { type Loader, transform } from "esbuild";
import { parseSync } from "oxc-parser";
import { PURE_NODE_MEMBERS } from "./egress-routing.js";
import { propName } from "./plugin-permissions.js";
import { type Node, type ParsedFile, stringValue, walk } from "./source.js";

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

/** One raw use found in a file: its source line and what it is. */
export interface RawUse {
  line: number;
  what: string;
}

class FirstFound extends Error {}

type AddUse = (node: Node, what: string) => void;

export function identifier(node: unknown): string | undefined {
  const n = node as Node | undefined | null;
  return n?.type === "Identifier" ? String(n.name) : undefined;
}

function staticMember(node: Node): string | undefined {
  return node.computed ? stringValue(node.property) : identifier(node.property);
}

function globalBindingTarget(parent: Node, key: string | undefined): Node | undefined {
  if (parent.type === "VariableDeclarator" && key === "init") {
    return parent.id as Node;
  }
  if (parent.type === "AssignmentExpression" && key === "right" && parent.operator === "=") {
    return parent.left as Node;
  }
  return undefined;
}

function checkProcessUse(
  node: Node,
  parent: Node,
  member: boolean,
  strict: boolean,
  add: AddUse,
): void {
  if (!member) {
    if (strict) add(node, "process used as a value");
    return;
  }
  const prop = staticMember(parent);
  if (prop === undefined) {
    if (strict) add(node, "non-literal process member");
    return;
  }
  const disallowed = strict
    ? !PURE_NODE_MEMBERS["node:process"]?.has(prop)
    : PROCESS_LOADERS.has(prop);
  if (disallowed) add(node, `process.${prop}`);
}

function checkGlobalObjectUse(
  name: string,
  node: Node,
  parent: Node,
  key: string | undefined,
  member: boolean,
  strict: boolean,
  aliases: Set<string>,
  add: AddUse,
): void {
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
  const binding = globalBindingTarget(parent, key);
  if (binding?.type === "ObjectPattern") {
    for (const prop of binding.properties as Node[]) {
      const k = propName(prop);
      if (k && RAW_GLOBALS.includes(k)) {
        add(prop, `globalThis destructuring of ${k}`);
      } else if (strict && (k === undefined || LOADER_GLOBALS.includes(k))) {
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
}

function checkFreeNameUse(
  name: string,
  node: Node,
  parent: Node,
  key: string | undefined,
  strict: boolean,
  aliases: Set<string>,
  add: AddUse,
): void {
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
  if (typeOf) return;
  if (name === "process") {
    checkProcessUse(node, parent, member, strict, add);
    return;
  }
  checkGlobalObjectUse(name, node, parent, key, member, strict, aliases, add);
}

/**
 * Raw primitives in one file. `strict` (the plugin's own code) also refuses whatever could reach
 * them without naming them: the global object or `process` used as a value or through a
 * non-literal member, members that load code (`process.binding`, `globalThis.eval`, …), eval,
 * `Function` and `.constructor(…)`. Dependencies (`strict` false) are only searched for evidence of
 * raw transports. `first` stops at the first use.
 */
export async function rawUses(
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
  const add: AddUse = (node, what) => {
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
      const name = MARKERS.get(identifier(node) ?? "");
      if (name && parent) {
        checkFreeNameUse(name, node, parent, key, strict, aliases, add);
      }
    });
  } catch (error) {
    if (!(error instanceof FirstFound)) throw error;
  }
  return uses;
}
