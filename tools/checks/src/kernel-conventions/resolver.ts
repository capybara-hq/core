import type { Node } from "../source.js";
import { decoratorsOf, isValueRef, nameOf, paramOf, unwrap, visit } from "./ast.js";
import { buildSymbolResolver, type SymbolResolver } from "./resolver-symbols.js";
import type { FileInfo, ModuleDef, ProviderEntry } from "./types.js";

export interface OpaqueModuleRecord {
  f: FileInfo;
  node: Node;
  name: string;
  anc: Node[];
}

export interface ClassRecord {
  f: FileInfo;
  cls: Node;
  name: string;
  anc: Node[];
}

interface ModuleCollection {
  modules: Set<string>;
  defs: ModuleDef[];
  defByObject: Map<Node, ModuleDef>;
  opaque: OpaqueModuleRecord[];
  classList: ClassRecord[];
}

function recordClassModuleDecorators(
  sr: SymbolResolver,
  f: FileInfo,
  n: Node,
  anc: readonly Node[],
  name: string,
  col: ModuleCollection,
  addDef: (d: ModuleDef) => void,
): void {
  for (const d of decoratorsOf(n)) {
    if (!sr.decorators(f, d.expression as Node).includes("Module")) continue;
    if (f.k !== undefined) col.modules.add(name);
    const e = unwrap(d.expression as Node);
    const arg = e.type === "CallExpression" ? (e.arguments as Node[])[0] : undefined;
    if (e.type === "CallExpression" && arg === undefined) continue;
    const u = arg && unwrap(arg);
    if (u?.type === "ObjectExpression") {
      addDef({ object: u, name, f, anc: [...anc, n, d, e] });
      continue;
    }
    const literal =
      u?.type === "Identifier"
        ? sr.valuesOf(f, u.name as string).filter((v) => v.value.type === "ObjectExpression")
        : [];
    if (literal.length === 1) {
      const h = literal[0] as { f: FileInfo; value: Node };
      addDef({ object: h.value, name, f: h.f, anc: [...anc, n, d, e] });
    } else {
      col.opaque.push({ f, node: d, name, anc: [...anc, n] });
    }
  }
}

function resolveDynamicModuleName(sr: SymbolResolver, f: FileInfo, v: Node): string | undefined {
  if (v.type === "Identifier") return sr.canon(f, v.name as string)[0];
  if (v.type === "MemberExpression" && !v.computed) {
    const obj = unwrap(v.object as Node);
    const prop = nameOf(v.property);
    return (
      (prop && obj.type === "Identifier" && sr.nsMember(f, obj.name as string, prop)?.[0]) || prop
    );
  }
  return undefined;
}

function recordDynamicModuleObject(
  sr: SymbolResolver,
  f: FileInfo,
  n: Node,
  anc: readonly Node[],
  addDef: (d: ModuleDef) => void,
): void {
  const mod = (n.properties as Node[]).find(
    (p) => p.type === "Property" && !p.computed && nameOf(p.key) === "module",
  );
  if (!mod) return;
  const name = resolveDynamicModuleName(sr, f, unwrap(mod.value as Node));
  if (name) addDef({ object: n, name, f, anc: [...anc] });
}

function collectModules(sr: SymbolResolver, files: FileInfo[]): ModuleCollection {
  const col: ModuleCollection = {
    modules: new Set(),
    defs: [],
    defByObject: new Map(),
    opaque: [],
    classList: [],
  };
  const addDef = (d: ModuleDef) => {
    col.defs.push(d);
    col.defByObject.set(d.object, d);
  };
  for (const f of files) {
    visit(f.parsed.program, (n, anc) => {
      if (n.type === "ClassDeclaration" || n.type === "ClassExpression") {
        const name = nameOf(n.id);
        if (!name) return;
        col.classList.push({ f, cls: n, name, anc: [...anc] });
        recordClassModuleDecorators(sr, f, n, anc, name, col, addDef);
        return;
      }
      if (n.type === "ObjectExpression") recordDynamicModuleObject(sr, f, n, anc, addDef);
    });
  }
  return col;
}

function snippet(f: FileInfo, n: Node): string {
  const text = f.parsed.source.slice(n.start, n.end).replace(/\s+/g, " ");
  return `\`${text.length > 48 ? `${text.slice(0, 45)}…` : text}\``;
}

function unknownEntry(f: FileInfo, node: Node, what?: string): ProviderEntry {
  return {
    kind: "unknown",
    f,
    node,
    what: what ?? `the provider ${snippet(f, node)}`,
  };
}

type EntryWalker = (
  f: FileInfo,
  node: Node,
  anc: readonly Node[],
  depth: number,
) => ProviderEntry[];

function resolveLocalFunctionId(p: { fn: Node; fnAnc: Node[] }): Node | undefined {
  if (p.fn.type === "FunctionDeclaration") return p.fn.id as Node | undefined;
  const parent = p.fnAnc[p.fnAnc.length - 1];
  if (parent?.type === "VariableDeclarator" && unwrap(parent.init as Node) === p.fn) {
    return parent.id as Node;
  }
  return undefined;
}

function isFunctionExported(
  sr: SymbolResolver,
  f: FileInfo,
  fnAnc: Node[],
  fnName: string | undefined,
): boolean {
  if (
    fnAnc.some((a) => a.type === "ExportNamedDeclaration" || a.type === "ExportDefaultDeclaration")
  ) {
    return true;
  }
  return [...sr.namesOf(f).exports.values()].some(
    (e) => e.source === undefined && e.local === fnName,
  );
}

/**
 * A parameter followed to the arguments of its function's calls, when the function is a
 * same-file, unexported function that is only ever called.
 */
function passedParameterEntries(
  sr: SymbolResolver,
  f: FileInfo,
  at: Node,
  p: { fn: Node; index: number; fnAnc: Node[] },
  depth: number,
  each: EntryWalker,
): ProviderEntry[] {
  const id = resolveLocalFunctionId(p);
  const fnName = nameOf(id);
  const what = `${snippet(f, at)}, a parameter of ${fnName ?? "a function"} whose callers are not all visible here`;
  if (!fnName || isFunctionExported(sr, f, p.fnAnc, fnName)) return [unknownEntry(f, at, what)];
  const calls: { call: Node; anc: Node[] }[] = [];
  let escapes = false;
  visit(f.parsed.program, (n, anc) => {
    if (n.type !== "Identifier" || n.name !== fnName || n === id) return;
    const par = anc[anc.length - 1];
    if (!isValueRef(n, par)) return;
    if (par?.type === "CallExpression" && unwrap(par.callee as Node) === n) {
      calls.push({ call: par, anc: anc.slice(0, -1) });
    } else if (par?.type !== "ParenthesizedExpression") {
      escapes = true;
    }
  });
  if (escapes) return [unknownEntry(f, at, what)];
  return calls.flatMap(({ call, anc }) => {
    const args = call.arguments as Node[];
    if (args.slice(0, p.index + 1).some((a) => a.type === "SpreadElement")) {
      return [unknownEntry(f, call, what)];
    }
    const arg = args[p.index];
    return arg ? each(f, arg, [...anc, call], depth + 1) : [];
  });
}

function createProviderResolver(sr: SymbolResolver) {
  /** The entries of a provider list (an array, a spread, a const or parameter holding one). */
  const listEntries: EntryWalker = (f, node, anc, depth) => {
    const n = unwrap(node);
    if (depth > 8) return [unknownEntry(f, n)];
    switch (n.type) {
      case "ArrayExpression":
        return (n.elements as (Node | null)[]).flatMap((el) => {
          if (!el) return [];
          return el.type === "SpreadElement"
            ? listEntries(f, el.argument as Node, anc, depth + 1)
            : elementEntries(f, el, anc, depth);
        });
      case "ConditionalExpression":
        return [
          ...listEntries(f, n.consequent as Node, anc, depth + 1),
          ...listEntries(f, n.alternate as Node, anc, depth + 1),
        ];
      case "LogicalExpression":
        return n.operator === "&&"
          ? listEntries(f, n.right as Node, anc, depth + 1)
          : [
              ...listEntries(f, n.left as Node, anc, depth + 1),
              ...listEntries(f, n.right as Node, anc, depth + 1),
            ];
      case "Identifier": {
        const p = paramOf(anc, n.name as string);
        if (p) return passedParameterEntries(sr, f, n, p, depth, listEntries);
        const vs = sr.valuesOf(f, n.name as string).filter((v) => v.value.type !== "Identifier");
        if (vs.length === 0) return [unknownEntry(f, n)];
        return vs.flatMap((v) => listEntries(v.f, v.value, [], depth + 1));
      }
      default:
        return [unknownEntry(f, n)];
    }
  };

  /** One class reference inside a provider element. */
  const classEntry = (
    f: FileInfo,
    n: Node,
    anc: readonly Node[],
    depth: number,
  ): ProviderEntry[] => {
    const u = unwrap(n);
    if (u.type === "Identifier") {
      const p = paramOf(anc, u.name as string);
      if (p) {
        return passedParameterEntries(sr, f, u, p, depth, (pf, pn, pa, pd) =>
          elementEntries(pf, pn, pa, pd),
        );
      }
      return [{ kind: "class", names: sr.canon(f, u.name as string), f, node: u }];
    }
    if (u.type === "MemberExpression" && !u.computed) {
      const obj = unwrap(u.object as Node);
      const prop = nameOf(u.property);
      const nsNames = prop && obj.type === "Identifier" && sr.nsMember(f, obj.name as string, prop);
      if (nsNames) return [{ kind: "class", names: nsNames, f, node: u }];
    }
    return [unknownEntry(f, u)];
  };

  /** One element of a provider list. */
  const elementEntries: EntryWalker = (f, node, anc, depth) => {
    const e = unwrap(node);
    switch (e.type) {
      case "Identifier": {
        // a provider object held in a const: `const P = { provide: X, useClass: Y }`
        const objects = sr
          .valuesOf(f, e.name as string)
          .filter((v) => v.value.type === "ObjectExpression");
        if (objects.length > 0 && !paramOf(anc, e.name as string)) {
          return objects.flatMap((v) => elementEntries(v.f, v.value, [], depth + 1));
        }
        return classEntry(f, e, anc, depth);
      }
      case "MemberExpression":
        return classEntry(f, e, anc, depth);
      case "ObjectExpression": {
        const props = e.properties as Node[];
        if (props.some((p) => p.type === "SpreadElement")) return [unknownEntry(f, e)];
        const useClass = props.find(
          (p) => p.type === "Property" && !p.computed && nameOf(p.key) === "useClass",
        );
        return useClass ? classEntry(f, useClass.value as Node, anc, depth) : [];
      }
      case "CallExpression": {
        if (!sr.callee(f, e).includes("configuredProcessor")) return [unknownEntry(f, e)];
        const base = (e.arguments as Node[])[0];
        return base && base.type !== "SpreadElement"
          ? classEntry(f, base, anc, depth)
          : [unknownEntry(f, e)];
      }
      default:
        return [unknownEntry(f, e)];
    }
  };

  /** What a module definition provides. */
  return (def: ModuleDef): ProviderEntry[] => {
    const props = def.object.properties as Node[];
    const spread = props.find((p) => p.type === "SpreadElement");
    if (spread)
      return [unknownEntry(def.f, spread, `the module definition of ${def.name} (a spread)`)];
    const prop = props.find(
      (p) => p.type === "Property" && !p.computed && nameOf(p.key) === "providers",
    );
    if (!prop) return [];
    return listEntries(def.f, prop.value as Node, [...def.anc, def.object, prop], 0);
  };
}

export type Resolver = ReturnType<typeof buildResolver>;

/** The resolved names of the decorators on a class, method or parameter. */
export const decoratorNames = (r: Resolver, f: FileInfo, n: Node): string[] =>
  decoratorsOf(n).flatMap((d) => r.decorators(f, d.expression as Node));

/**
 * Resolves names across the scanned files (the kernel source, the CLI and `@capybara-hq/testing`,
 * not tests). An identifier is followed through its file's import to the scanned file the relative
 * path names, through that file's re-exports (`export { X as Y } from`, `export *`) to the declared
 * name, and through same-file aliases (`const p = process`, `x = Y`). An import from outside the
 * scanned files (a package name) falls back to every declared name an alias of it may be, and keeps
 * its source.
 */
export function buildResolver(files: FileInfo[]) {
  const sr = buildSymbolResolver(files);
  const { modules, defs, defByObject, opaque, classList } = collectModules(sr, files);
  const providerEntries = createProviderResolver(sr);

  return {
    files: sr.files,
    names: sr.names,
    target: sr.target,
    byName: sr.byName,
    fromExport: sr.fromExport,
    syms: sr.syms,
    canon: sr.canon,
    nsMember: sr.nsMember,
    valuesOf: sr.valuesOf,
    callee: sr.callee,
    decorators: sr.decorators,
    applied: sr.applied,
    strings: sr.strings,
    paramOf: sr.paramOf,
    defaultExports: sr.defaultExports,
    starAs: sr.starAs,
    modules,
    defs,
    defByObject,
    opaque,
    classList,
    providerEntries,
  };
}
