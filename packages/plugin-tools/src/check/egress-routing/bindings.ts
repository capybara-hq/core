import { propName, unwrap } from "../plugin-permissions.js";
import type { Node } from "../source.js";
import { stringValue } from "../source.js";
import { ident, importedName, isFunction, memberChain, type Visit } from "./ast.js";
import { type OwnModule, packageOf } from "./sdks.js";

/** The index of a parameter named `name` of `fn` (plain or with a default), or -1. */
function paramIndex(fn: Node, name: string): number {
  return (fn.params as Node[]).findIndex((p) => {
    const param = p.type === "TSParameterProperty" ? (p.parameter as Node) : p;
    if (ident(param) === name) return true;
    return param.type === "AssignmentPattern" && ident(param.left) === name;
  });
}

/** Whether a destructuring pattern binds `name`. */
function patternBinds(pattern: Node | null | undefined, name: string): boolean {
  if (!pattern) return false;
  switch (pattern.type) {
    case "Identifier":
      return pattern.name === name;
    case "ObjectPattern":
      return (pattern.properties as Node[]).some((p) =>
        p.type === "RestElement"
          ? patternBinds(p.argument as Node, name)
          : patternBinds(p.value as Node, name),
      );
    case "ArrayPattern":
      return (pattern.elements as (Node | null)[]).some((e) => patternBinds(e, name));
    case "AssignmentPattern":
      return patternBinds(pattern.left as Node, name);
    case "RestElement":
      return patternBinds(pattern.argument as Node, name);
    case "TSParameterProperty":
      return patternBinds(pattern.parameter as Node, name);
    default:
      return false;
  }
}

export type Binding =
  | { kind: "param"; fn: Node; fnPath: Node[]; index: number }
  | { kind: "const"; init: Node; scope: Node; scopePath: Node[] }
  | { kind: "declaration"; node: Node }
  | { kind: "import"; source: string; imported: string }
  | { kind: "mutable"; why: string }
  | { kind: "global" };

function resolveInScopeHeader(
  node: Node,
  path: Node[],
  i: number,
  name: string,
): Binding | undefined {
  if (isFunction(node)) {
    const index = paramIndex(node, name);
    if (index >= 0) return { kind: "param", fn: node, fnPath: path.slice(0, i), index };
    if ((node.params as Node[]).some((p) => patternBinds(p, name))) {
      return { kind: "mutable", why: "it is destructured from a parameter" };
    }
    if (node.type === "FunctionExpression" && ident(node.id) === name) {
      return { kind: "declaration", node };
    }
  }
  if (node.type === "CatchClause" && patternBinds(node.param as Node, name)) {
    return { kind: "mutable", why: "it is a caught error" };
  }
  if (
    (node.type === "ForOfStatement" || node.type === "ForInStatement") &&
    patternBinds(((node.left as Node).declarations as Node[] | undefined)?.[0]?.id as Node, name)
  ) {
    return { kind: "mutable", why: "it is a loop variable" };
  }
  if (node.type === "ClassExpression" && ident(node.id) === name) {
    return { kind: "declaration", node };
  }
  return undefined;
}

function statementListOf(node: Node): Node[] | undefined {
  if (node.type === "Program" || node.type === "BlockStatement" || node.type === "StaticBlock") {
    return node.body as Node[];
  }
  if (node.type === "SwitchCase") return node.consequent as Node[];
  return undefined;
}

function resolveVariableDecl(
  decl: Node,
  scope: Node,
  scopePath: Node[],
  name: string,
): Binding | undefined {
  for (const d of decl.declarations as Node[]) {
    if (ident(d.id) === name) {
      const init = d.init as Node | null;
      if (decl.kind === "const" && init) {
        return { kind: "const", init, scope, scopePath };
      }
      return { kind: "mutable", why: `it is declared with \`${decl.kind}\`` };
    }
    if (patternBinds(d.id as Node, name)) {
      return { kind: "mutable", why: "it is destructured" };
    }
  }
  return undefined;
}

function resolveImportDecl(decl: Node, name: string): Binding | undefined {
  if (decl.importKind === "type") return undefined;
  for (const spec of decl.specifiers as Node[]) {
    if (ident(spec.local) === name && spec.importKind !== "type") {
      return {
        kind: "import",
        source: stringValue(decl.source) ?? "",
        imported: importedName(spec),
      };
    }
  }
  return undefined;
}

function resolveInStatement(
  statement: Node,
  scope: Node,
  scopePath: Node[],
  name: string,
): Binding | undefined {
  const decl =
    statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
      ? (statement.declaration as Node | null)
      : statement;
  if (!decl) return undefined;
  if (decl.type === "VariableDeclaration") {
    return resolveVariableDecl(decl, scope, scopePath, name);
  }
  if (
    (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") &&
    ident(decl.id) === name
  ) {
    return { kind: "declaration", node: decl };
  }
  if (decl.type === "ImportDeclaration") return resolveImportDecl(decl, name);
  if (decl.type === "TSImportEqualsDeclaration" && ident(decl.id) === name) {
    return { kind: "mutable", why: "it is an `import = require()` binding" };
  }
  return undefined;
}

/** The binding `name` refers to at `path`, by lexical scope. */
export function resolveBinding(path: Node[], name: string): Binding {
  for (let i = path.length - 1; i >= 0; i--) {
    const node = path[i] as Node;
    const header = resolveInScopeHeader(node, path, i, name);
    if (header) return header;
    const body = statementListOf(node);
    if (!body) continue;
    const scopePath = path.slice(0, i + 1);
    for (const statement of body) {
      const resolved = resolveInStatement(statement, node, scopePath, name);
      if (resolved) return resolved;
    }
  }
  return { kind: "global" };
}

/** Whether `fn` is an extension's `setup`, or takes an `ExtensionContext`, as its parameter `index`. */
export function isContextParam(fn: Node, fnPath: Node[], index: number): boolean {
  const param = (fn.params as Node[])[index];
  const annotation = (param?.typeAnnotation as Node | undefined)?.typeAnnotation as
    | Node
    | undefined;
  if (annotation?.type === "TSTypeReference") {
    const type = annotation.typeName as Node;
    const name = ident(type) ?? (type.type === "TSQualifiedName" ? ident(type.right) : undefined);
    if (name === "ExtensionContext") return true;
  }
  if (index !== 0) return false;
  const parent = fnPath.at(-1);
  if ((parent?.type === "Property" || parent?.type === "MethodDefinition") && !parent.computed) {
    return propName({ ...parent, type: "Property" } as Node) === "setup";
  }
  return false;
}

/** What a function or class is called by: its name, when the plugin can call it by name. */
export function calleeName(
  fn: Node,
  fnPath: Node[],
): { name: string; construct: boolean } | undefined {
  const parent = fnPath.at(-1);
  if (fn.type === "FunctionDeclaration") {
    const name = ident(fn.id);
    return name ? { name, construct: false } : undefined;
  }
  if (parent?.type === "VariableDeclarator" && fnPath.at(-2)?.kind === "const") {
    const name = ident(parent.id);
    return name ? { name, construct: false } : undefined;
  }
  if (parent?.type === "MethodDefinition" && parent.kind === "constructor") {
    const cls = fnPath.at(-3);
    const name =
      ident(cls?.id) ??
      (cls?.type === "ClassExpression" && fnPath.at(-4)?.type === "VariableDeclarator"
        ? ident(fnPath.at(-4)?.id)
        : undefined);
    return name ? { name, construct: true } : undefined;
  }
  return undefined;
}

/** The top-level binding of `name` in a module (for names imported from another own file). */
export function topLevel(program: Node, name: string): Binding {
  return resolveBinding([program], name);
}

/** Whether property `p` sets `key`: its static name, or `[symbol]` for a symbol the SDK exports. */
export function optionKey(path: Node[], p: Node, key: string, pkg: string): boolean {
  if (!key.startsWith("[")) return p.type === "Property" && !p.computed && propName(p) === key;
  if (p.type !== "Property" || !p.computed) return false;
  const symbol = key.slice(1, -1);
  const k = unwrap(p.key as Node);
  const name = ident(k);
  if (name !== undefined) {
    const b = resolveBinding(path, name);
    return b.kind === "import" && packageOf(b.source) === pkg && b.imported === symbol;
  }
  const chain = k.type === "MemberExpression" ? memberChain(k) : undefined;
  const root = chain && ident(chain.root);
  if (!chain || !root || chain.props.length !== 1 || chain.props[0] !== symbol) return false;
  const b = resolveBinding(path, root);
  return b.kind === "import" && packageOf(b.source) === pkg && b.imported === "*";
}

/**
 * A spread that cannot set `key`: an object literal without it (also behind `cond && …`,
 * `a ? … : …`), or a falsy literal. Spreading those keeps whatever was set before.
 */
export function literalWithout(spread: Node, key: string): boolean {
  const node = unwrap(spread);
  switch (node.type) {
    case "ObjectExpression":
      return (node.properties as Node[]).every((p) =>
        p.type === "SpreadElement"
          ? literalWithout(p.argument as Node, key)
          : p.type === "Property" && !p.computed && propName(p) !== key,
      );
    case "LogicalExpression":
      return node.operator === "&&"
        ? literalWithout(node.right as Node, key)
        : literalWithout(node.left as Node, key) && literalWithout(node.right as Node, key);
    case "ConditionalExpression":
      return (
        literalWithout(node.consequent as Node, key) && literalWithout(node.alternate as Node, key)
      );
    case "Literal":
      return true;
    case "Identifier":
      return node.name === "undefined";
    default:
      return false;
  }
}

/** How a use of a binding treats it: reading, copying, or something that may change or leak it. */
export function useKind(v: Visit): "read" | "changed" | "escapes" {
  const parent = v.path.at(-1);
  const grand = v.path.at(-2);
  if (!parent) return "escapes";
  if (parent.type === "AssignmentExpression" && v.key === "left") return "changed";
  if (parent.type === "UpdateExpression") return "changed";
  if (parent.type === "MemberExpression" && v.key === "object") {
    if (grand?.type === "AssignmentExpression" && grand.left === parent) return "changed";
    if (grand?.type === "UpdateExpression") return "changed";
    if (grand?.type === "UnaryExpression" && grand.operator === "delete") return "changed";
    if (grand?.type === "CallExpression" && grand.callee === parent) return "escapes";
    return "read";
  }
  if (parent.type === "SpreadElement") {
    return grand?.type === "ObjectExpression" ? "read" : "escapes";
  }
  if (parent.type === "UnaryExpression" && parent.operator === "typeof") return "read";
  if (parent.type === "BinaryExpression") return "read";
  return "escapes";
}

/** Local names `importer` binds from `target` (`[local, imported]`, `*` for a namespace). */
export function importsOf(importer: OwnModule, target: OwnModule): [string, string][] {
  const out: [string, string][] = [];
  for (const statement of importer.parsed.program.body as Node[]) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const source = stringValue(statement.source);
    if (source === undefined || importer.resolve(source) !== target.parsed.file) continue;
    for (const s of statement.specifiers as Node[]) {
      const local = ident(s.local);
      if (!local || s.importKind === "type") continue;
      out.push([local, importedName(s)]);
    }
  }
  return out;
}

/** Names under which `module` re-exports `name` of `target` (`export { name as x } from`). */
export function reexportsOf(module: OwnModule, target: OwnModule, name: string): string[] {
  const out: string[] = [];
  for (const statement of module.parsed.program.body as Node[]) {
    if (statement.type !== "ExportNamedDeclaration" || !statement.source) continue;
    const source = stringValue(statement.source);
    if (source === undefined || module.resolve(source) !== target.parsed.file) continue;
    for (const s of statement.specifiers as Node[]) {
      if ((ident(s.local) ?? stringValue(s.local)) === name) {
        const exported = ident(s.exported) ?? stringValue(s.exported);
        if (exported) out.push(exported);
      }
    }
  }
  return out;
}

export function exportsDefault(program: Node, name: string): boolean {
  for (const statement of program.body as Node[]) {
    if (statement.type !== "ExportDefaultDeclaration") continue;
    const decl = statement.declaration as Node;
    if (ident(decl) === name || ident(decl.id) === name) return true;
  }
  return false;
}
