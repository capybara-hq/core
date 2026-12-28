import { sep } from "node:path";
import type { Node } from "../source.js";

/** Wrappers that do not change what an expression is: parentheses and type assertions. */
export const TRANSPARENT = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);

export const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

/** Parents under which an identifier is not a reference to a value (a type, a name, a key). */
export const NON_VALUE_PARENTS = new Set([
  "ImportSpecifier",
  "ImportDefaultSpecifier",
  "ImportNamespaceSpecifier",
  "ExportSpecifier",
  "ExportAllDeclaration",
  "TSTypeReference",
  "TSQualifiedName",
  "TSTypeQuery",
  "TSInterfaceHeritage",
  "TSClassImplements",
]);

export const isNode = (v: unknown): v is Node =>
  typeof v === "object" && v !== null && typeof (v as Node).type === "string";

export function unwrap(n: Node): Node {
  let e = n;
  while (TRANSPARENT.has(e.type)) e = e.expression as Node;
  return e;
}

/** Depth-first walk that hands each node its ancestors (outermost first). */
export function visit(
  node: unknown,
  fn: (n: Node, anc: readonly Node[]) => void,
  anc: Node[] = [],
): void {
  if (Array.isArray(node)) {
    for (const item of node) visit(item, fn, anc);
    return;
  }
  if (!isNode(node)) return;
  fn(node, anc);
  anc.push(node);
  for (const [k, v] of Object.entries(node)) {
    if (k === "type" || k === "start" || k === "end") continue;
    if (typeof v === "object" && v !== null) visit(v, fn, anc);
  }
  anc.pop();
}

export const nameOf = (n: unknown): string | undefined =>
  isNode(n) && (n.type === "Identifier" || n.type === "PrivateIdentifier")
    ? (n.name as string)
    : undefined;

/** The last name of `a.b.c` (`c`) or of a plain identifier. */
export const lastNameOf = (n: Node): string | undefined =>
  n.type === "MemberExpression" && !n.computed ? nameOf(n.property) : nameOf(n);

/** The name a decorator is called by: `@X`, `@X(...)`, `@ns.X(...)`. */
export function decoratorName(d: Node): string | undefined {
  let e = d.expression as Node;
  if (e.type === "CallExpression") e = e.callee as Node;
  if (e.type === "MemberExpression") return nameOf(e.property);
  return nameOf(e);
}

export const decoratorsOf = (n: Node): Node[] => (n.decorators as Node[] | undefined) ?? [];

/** Non-computed member property name of a call's callee, and its object. */
export function memberCall(call: Node): { object: Node; prop: string } | undefined {
  const callee = call.callee as Node;
  if (callee.type !== "MemberExpression" || callee.computed) return undefined;
  const prop = nameOf(callee.property);
  return prop === undefined ? undefined : { object: callee.object as Node, prop };
}

/** Names of the classes, functions and methods enclosing a node, outermost first. */
export function enclosingNames(anc: readonly Node[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < anc.length; i++) {
    const a = anc[i] as Node;
    const next = anc[i + 1];
    const name = enclosingNameOf(a, next);
    if (name) out.push(name);
  }
  return out;
}

function enclosingNameOf(a: Node, next: Node | undefined): string | undefined {
  if (
    a.type === "FunctionDeclaration" ||
    a.type === "ClassDeclaration" ||
    a.type === "ClassExpression"
  ) {
    return nameOf(a.id);
  }
  if (
    (a.type === "MethodDefinition" || a.type === "PropertyDefinition" || a.type === "Property") &&
    next !== undefined &&
    next === a.value
  ) {
    return nameOf(a.key);
  }
  if (a.type === "VariableDeclarator" && next !== undefined && next === a.init) {
    return nameOf(a.id);
  }
  return undefined;
}

/** Base type name of a parameter or property type annotation (`Foo<Bar> | null` -> `Foo`). */
export function typeName(annotation: unknown): string | undefined {
  if (!isNode(annotation)) return undefined;
  let t = annotation.typeAnnotation as Node | undefined;
  if (t?.type === "TSUnionType") t = (t.types as Node[])[0];
  if (t?.type !== "TSTypeReference") return undefined;
  return nameOf(t.typeName);
}

/** The identifier of a parameter (unwrapping parameter properties and defaults). */
export function paramBinding(p: Node): Node {
  let b = p.type === "TSParameterProperty" ? (p.parameter as Node) : p;
  if (b.type === "AssignmentPattern") b = b.left as Node;
  return b;
}

export function constructorOf(cls: Node): Node | undefined {
  return ((cls.body as Node).body as Node[]).find(
    (m) => m.type === "MethodDefinition" && m.kind === "constructor",
  );
}

/** Property names a class instance has: parameter properties, class fields and accessors. */
export function memberNames(cls: Node): Set<string> {
  const names = new Set<string>();
  for (const m of (cls.body as Node).body as Node[]) {
    if (m.type === "PropertyDefinition" || m.type === "MethodDefinition") {
      const n = nameOf(m.key);
      if (n) names.add(n);
    }
  }
  const ctor = constructorOf(cls);
  for (const p of ((ctor?.value as Node | undefined)?.params as Node[] | undefined) ?? []) {
    if (p.type === "TSParameterProperty") {
      const n = nameOf(paramBinding(p));
      if (n) names.add(n);
    }
  }
  return names;
}

export function classes(program: Node): Node[] {
  const out: Node[] = [];
  visit(program, (n) => {
    if (n.type === "ClassDeclaration" || n.type === "ClassExpression") out.push(n);
  });
  return out;
}

/** Whether an identifier, under `parent`, is a value reference (not a key, a member name or a type). */
export function isValueRef(n: Node, parent: Node | undefined): boolean {
  if (!parent || NON_VALUE_PARENTS.has(parent.type)) return false;
  if (
    (parent.type === "ClassDeclaration" || parent.type === "ClassExpression") &&
    parent.id === n
  ) {
    return false;
  }
  if (parent.type === "MemberExpression" && parent.property === n && !parent.computed) return false;
  if (parent.type === "Property" && parent.key === n && !parent.computed) return false;
  return parent.type !== "MethodDefinition" && parent.type !== "PropertyDefinition";
}

/** Whether a decorator expression has a shape the resolver reads: `@X`, `@ns.X`, `@X(...)`. */
export function plainDecorator(expr: Node): boolean {
  const e = unwrap(expr);
  if (e.type === "Identifier") return true;
  if (e.type === "MemberExpression") return !e.computed;
  return e.type === "CallExpression" && plainDecorator(e.callee as Node);
}

/** The kernel's own code: a relative path or the kernel package (not a third-party namespace). */
export const isKernelSource = (src: unknown): boolean =>
  typeof src === "string" && (src.startsWith(".") || src.startsWith("@capybara-hq/kernel"));

/** A constant cache value (`"1"`, `DONE`): a marker or a dedupe key, not cached data. */
export const isConstant = (n: Node | undefined): boolean =>
  n === undefined ||
  n.type === "Literal" ||
  (n.type === "Identifier" && /^[A-Z][A-Z0-9_]*$/.test(n.name as string));

export const isAfterCommitCall = (a: Node): boolean =>
  a.type === "CallExpression" &&
  (nameOf(a.callee) === "afterCommit" || memberCall(a)?.prop === "afterCommit");

/** The innermost function around a node with a parameter `name`, and its position. */
export function paramOf(
  anc: readonly Node[],
  name: string,
): { fn: Node; index: number; fnAnc: Node[] } | undefined {
  for (let i = anc.length - 1; i >= 0; i--) {
    const a = anc[i] as Node;
    if (!FUNCTION_TYPES.has(a.type)) continue;
    const index = (a.params as Node[]).findIndex((p) => nameOf(paramBinding(p)) === name);
    if (index >= 0) return { fn: a, index, fnAnc: anc.slice(0, i) };
  }
  return undefined;
}

/** String value of a `Literal` or `TemplateElement`, or undefined if non-string / uncooked. */
export function literalStringValue(n: Node): string | undefined {
  if (n.type === "Literal") {
    return typeof n.value === "string" ? n.value : undefined;
  }
  return (n.value as { cooked: string | null }).cooked ?? undefined;
}

/** Static property key of a `MemberExpression` (identifier or computed literal). */
export function memberPropName(n: Node): unknown {
  if (!n.computed) return nameOf(n.property);
  const prop = n.property as Node;
  return prop.type === "Literal" ? prop.value : undefined;
}

export const within = (rel: string, dir: string): boolean =>
  rel === dir || rel.startsWith(`${dir}/`);

export const toPosix = (p: string): string => p.split(sep).join("/");
