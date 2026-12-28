import type { Node } from "../source.js";
import { stringValue } from "../source.js";
import { ident, moduleRefs, references } from "./ast.js";

/**
 * Pure members of node's network modules and of `node:process`: helpers that open no connection
 * and load no code. Anything else of these modules, or a use the lint cannot follow, counts as raw
 * egress.
 */
export const PURE_NODE_MEMBERS: Readonly<Record<string, ReadonlySet<string>>> = {
  "node:net": new Set(["isIP", "isIPv4", "isIPv6", "BlockList", "SocketAddress"]),
  "node:http": new Set(["STATUS_CODES", "METHODS", "validateHeaderName", "validateHeaderValue"]),
  "node:https": new Set([]),
  "node:tls": new Set(["checkServerIdentity", "rootCertificates", "getCiphers"]),
  "node:http2": new Set(["constants"]),
  "node:dgram": new Set([]),
  "node:process": new Set([
    "env",
    "platform",
    "arch",
    "version",
    "versions",
    "release",
    "pid",
    "ppid",
    "cwd",
    "nextTick",
    "hrtime",
    "memoryUsage",
    "cpuUsage",
    "resourceUsage",
    "uptime",
    "argv",
    "execArgv",
    "exitCode",
    "emitWarning",
    "on",
    "off",
    "once",
    "stdout",
    "stderr",
    "title",
    "features",
  ]),
};

function staticMemberName(parent: Node | undefined, key: string): string | undefined {
  if (parent?.type !== "MemberExpression" || key !== "object") return undefined;
  return parent.computed ? stringValue(parent.property) : ident(parent.property);
}

function bindingUsesOnlyAllowed(
  program: Node,
  local: string,
  allowed: ReadonlySet<string>,
): boolean {
  for (const ref of references(program, local)) {
    const member = staticMemberName(ref.path.at(-1), ref.key);
    if (member === undefined || !allowed.has(member)) return false;
  }
  return true;
}

function importUsesOnlyAllowed(program: Node, node: Node, allowed: ReadonlySet<string>): boolean {
  for (const s of node.specifiers as Node[]) {
    if (s.importKind === "type") continue;
    if (s.type === "ImportSpecifier") {
      const name = ident(s.imported) ?? stringValue(s.imported);
      if (name === undefined || !allowed.has(name)) return false;
      continue;
    }
    const local = ident(s.local);
    if (!local || !bindingUsesOnlyAllowed(program, local, allowed)) return false;
  }
  return true;
}

/**
 * Whether every reference to `spec` in the module uses only `allowed` members: named imports of
 * them, or a default / namespace binding read only as `x.member` with a static name. Any other form
 * (a dynamic member, the binding as a value, `require()`, `import()`, `import = require()`, a
 * re-export) is not, nor is an import the lint cannot find in the source.
 */
export function usesOnlyMembers(
  program: Node,
  spec: string,
  allowed: ReadonlySet<string>,
): boolean {
  const bare = (m: string) => m.replace(/^node:/, "");
  let pure = true;
  let found = false;
  for (const { node, source } of moduleRefs(program)) {
    if (bare(source) !== bare(spec)) continue;
    found = true;
    if (node.type !== "ImportDeclaration") {
      pure = false;
      break;
    }
    if (!importUsesOnlyAllowed(program, node, allowed)) pure = false;
  }
  // An import the lint cannot locate in the source is not known to be pure.
  return pure && found;
}
