import { unwrap } from "../plugin-permissions.js";
import type { Node } from "../source.js";
import { stringValue } from "../source.js";

const VALUE_TS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSInstantiationExpression",
  "TSParameterProperty",
  "TSImportEqualsDeclaration",
  "TSExternalModuleReference",
  "TSExportAssignment",
]);

const NON_REFERENCE_PARENTS = new Set([
  "ImportSpecifier",
  "ImportDefaultSpecifier",
  "ImportNamespaceSpecifier",
  "TSImportEqualsDeclaration",
  "TSParameterProperty",
  "LabeledStatement",
  "BreakStatement",
  "ContinueStatement",
]);

const DECLARATION_ID_PARENTS = new Set([
  "FunctionDeclaration",
  "ClassDeclaration",
  "ClassExpression",
  "FunctionExpression",
  "VariableDeclarator",
]);

const MEMBER_KEY_PARENTS = new Set(["MethodDefinition", "PropertyDefinition"]);

const MODULE_SOURCE_NODES = new Set([
  "ImportDeclaration",
  "ExportNamedDeclaration",
  "ExportAllDeclaration",
  "ImportExpression",
]);

const isTypeOnly = (n: Node) => n.type.startsWith("TS") && !VALUE_TS.has(n.type);

export const isFunction = (n: Node) =>
  n.type === "FunctionDeclaration" ||
  n.type === "FunctionExpression" ||
  n.type === "ArrowFunctionExpression";

export function isFunctionLike(node: Node): boolean {
  return node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";
}

export const ident = (n: unknown): string | undefined => {
  const node = n as Node | null | undefined;
  return node?.type === "Identifier" ? String(node.name) : undefined;
};

export function importedName(spec: Node): string {
  if (spec.type === "ImportDefaultSpecifier") return "default";
  if (spec.type === "ImportNamespaceSpecifier") return "*";
  return ident(spec.imported) ?? stringValue(spec.imported) ?? "";
}

export interface Visit {
  node: Node;
  /** Ancestors, outermost first. */
  path: Node[];
  key: string;
}

function isTypeImportOrExport(node: Node): boolean {
  if (node.type === "ImportSpecifier" && node.importKind === "type") return true;
  return (
    (node.type === "ImportDeclaration" ||
      node.type === "ExportNamedDeclaration" ||
      node.type === "TSImportEqualsDeclaration") &&
    node.importKind === "type"
  );
}

/** Depth-first walk over value code (type annotations and type-only imports skipped). */
export function walkValues(root: Node, visit: (v: Visit) => void): void {
  const path: Node[] = [];
  const go = (value: unknown, key: string) => {
    if (Array.isArray(value)) {
      for (const item of value) go(item, key);
      return;
    }
    const node = value as Node | null;
    if (typeof node !== "object" || node === null || typeof node.type !== "string") return;
    if (isTypeOnly(node) || isTypeImportOrExport(node)) return;
    visit({ node, path, key });
    path.push(node);
    for (const [k, v] of Object.entries(node)) {
      if (k === "type" || k === "start" || k === "end" || k === "typeAnnotation") continue;
      if (typeof v === "object" && v !== null) go(v, k);
    }
    path.pop();
  };
  go(root, "");
}

function isParamDeclaration(v: Visit, parent: Node): boolean {
  if (isFunction(parent) && v.key === "params") return true;
  if (parent.type === "AssignmentPattern" && v.key === "left") {
    const owner = v.path.at(-2);
    return owner !== undefined && (isFunction(owner) || owner.type === "TSParameterProperty");
  }
  return false;
}

function isNonReferenceKey(v: Visit, parent: Node): boolean {
  if (parent.type === "MemberExpression" && v.key === "property" && !parent.computed) return true;
  if (parent.type === "Property" && v.key === "key" && !parent.computed && !parent.shorthand) {
    return true;
  }
  return MEMBER_KEY_PARENTS.has(parent.type) && v.key === "key" && !parent.computed;
}

/** Whether an Identifier visit is a value use (not a declaration, key or specifier name). */
function isReference(v: Visit): boolean {
  const parent = v.path.at(-1);
  if (!parent) return false;
  if (NON_REFERENCE_PARENTS.has(parent.type)) return false;
  if (isNonReferenceKey(v, parent)) return false;
  if (parent.type === "ExportSpecifier" && v.key === "exported") return false;
  if (DECLARATION_ID_PARENTS.has(parent.type) && v.key === "id") return false;
  // Parameter declarations (also with a default or as a TS parameter property)
  if (isParamDeclaration(v, parent)) return false;
  return true;
}

/** Identifier value uses by name, built once per program. */
const referenceIndex = new WeakMap<Node, Map<string, Visit[]>>();
export function referencesOf(program: Node): Map<string, Visit[]> {
  let index = referenceIndex.get(program);
  if (index) return index;
  index = new Map();
  const built = index;
  walkValues(program, (v) => {
    if (v.node.type !== "Identifier" || !isReference(v)) return;
    const name = String(v.node.name);
    const list = built.get(name) ?? [];
    list.push({ node: v.node, path: [...v.path], key: v.key });
    built.set(name, list);
  });
  referenceIndex.set(program, index);
  return index;
}

export const references = (program: Node, name: string): Visit[] =>
  referencesOf(program).get(name) ?? [];

function moduleRefSource(node: Node): string | undefined {
  if (MODULE_SOURCE_NODES.has(node.type)) return stringValue(node.source);
  if (node.type === "CallExpression" && ident(node.callee) === "require") {
    return stringValue((node.arguments as Node[])[0]);
  }
  if (node.type === "TSImportEqualsDeclaration") {
    return stringValue((node.moduleReference as Node | undefined)?.expression);
  }
  return undefined;
}

/** Every module reference of a program (imports, re-exports, import(), require(), import =), built once. */
const moduleRefIndex = new WeakMap<Node, { node: Node; source: string }[]>();
export function moduleRefs(program: Node): { node: Node; source: string }[] {
  let refs = moduleRefIndex.get(program);
  if (refs) return refs;
  refs = [];
  const found = refs;
  walkValues(program, ({ node }) => {
    const source = moduleRefSource(node);
    if (source !== undefined) found.push({ node, source });
  });
  moduleRefIndex.set(program, refs);
  return refs;
}

export function keyOf(parent: Node, child: Node): string {
  for (const [k, v] of Object.entries(parent)) {
    if (v === child) return k;
    if (Array.isArray(v) && v.includes(child)) return k;
  }
  return "";
}

export function memberChain(node: Node): { root: Node; props: string[] } | undefined {
  const props: string[] = [];
  let cur = unwrap(node);
  while (cur.type === "MemberExpression") {
    const name = cur.computed ? stringValue(cur.property) : ident(cur.property);
    if (name === undefined) return undefined;
    props.unshift(name);
    cur = unwrap(cur.object as Node);
  }
  return { root: cur, props };
}

/**
 * The object literal a function returns: an arrow function's expression body, or the argument of
 * the only `return` among its body's top-level statements. Undefined for anything else.
 */
export function returnedObject(fn: Node): Node | undefined {
  if (!isFunction(fn)) return undefined;
  const body = fn.body as Node;
  if (body.type !== "BlockStatement") {
    const value = unwrap(body);
    return value.type === "ObjectExpression" ? value : undefined;
  }
  const returns = (body.body as Node[]).filter((s) => s.type === "ReturnStatement");
  if (returns.length !== 1) return undefined;
  const argument = (returns[0] as Node).argument as Node | null;
  const value = argument ? unwrap(argument) : undefined;
  return value?.type === "ObjectExpression" ? value : undefined;
}

export function hasMethod(cls: Node, name: string): boolean {
  return ((cls.body as Node).body as Node[]).some(
    (m) =>
      (m.type === "MethodDefinition" &&
        m.kind === "method" &&
        !m.computed &&
        ident(m.key) === name) ||
      (m.type === "PropertyDefinition" &&
        !m.computed &&
        ident(m.key) === name &&
        m.value != null &&
        isFunctionLike(unwrap(m.value as Node))),
  );
}

export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
