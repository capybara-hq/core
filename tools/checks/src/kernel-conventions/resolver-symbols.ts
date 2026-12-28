import { posix } from "node:path";
import type { Node } from "../source.js";
import { FUNCTION_TYPES, isKernelSource, isNode, nameOf, paramOf, unwrap, visit } from "./ast.js";
import type { FileInfo, FileNames, Sym } from "./types.js";

export interface DefaultExportRecord {
  f: FileInfo;
  line: number;
  local: string;
  source: unknown;
}

export interface StarAsRecord {
  f: FileInfo;
  line: number;
  name: string;
}

interface IndexState {
  names: Map<FileInfo, FileNames>;
  aliasTargets: Map<string, Set<string>>;
  defaultExports: DefaultExportRecord[];
  starAs: StarAsRecord[];
}

function recordImport(fn: FileNames, s: Node): void {
  const source = (s.source as Node).value;
  for (const sp of (s.specifiers as Node[]) ?? []) {
    const local = nameOf(sp.local);
    if (!local) continue;
    if (sp.type === "ImportSpecifier") {
      const imported = nameOf(sp.imported) ?? ((sp.imported as Node).value as string);
      fn.imports.set(local, { imported, source });
    } else if (sp.type === "ImportDefaultSpecifier") {
      fn.imports.set(local, { imported: "default", source });
    } else if (sp.type === "ImportNamespaceSpecifier") {
      fn.namespaces.set(local, source);
    }
  }
}

function recordExportAll(f: FileInfo, fn: FileNames, s: Node, state: IndexState): void {
  if (!s.exported) {
    fn.stars.push((s.source as Node).value);
    return;
  }
  if (isKernelSource((s.source as Node).value)) {
    state.starAs.push({ f, line: f.parsed.lineOf(s.start), name: nameOf(s.exported) ?? "…" });
  }
}

function recordExportDefault(f: FileInfo, fn: FileNames, s: Node, state: IndexState): void {
  const d = s.declaration as Node;
  const local = d.type === "Identifier" ? (d.name as string) : nameOf(d.id);
  if (!local) return;
  fn.exports.set("default", { local });
  if (d.type !== "Identifier") fn.declared.add(local);
  state.defaultExports.push({ f, line: f.parsed.lineOf(s.start), local, source: undefined });
}

function recordDeclaredIds(fn: FileNames, decl: Node | null): void {
  if (!decl) return;
  const id = nameOf(decl.id);
  if (id) fn.declared.add(id);
  for (const d of (decl.declarations as Node[] | undefined) ?? []) {
    const v = nameOf(d.id);
    if (v) fn.declared.add(v);
  }
}

function recordExportNamed(f: FileInfo, fn: FileNames, s: Node, state: IndexState): void {
  const source = s.source ? (s.source as Node).value : undefined;
  for (const sp of (s.specifiers as Node[]) ?? []) {
    const local = nameOf(sp.local);
    const as = nameOf(sp.exported) ?? ((sp.exported as Node).value as string);
    if (!local || !as) continue;
    fn.exports.set(as, { local, source });
    if (as === "default") {
      state.defaultExports.push({ f, line: f.parsed.lineOf(sp.start), local, source });
    } else if (as !== local) {
      const set = state.aliasTargets.get(as) ?? new Set<string>();
      set.add(local);
      state.aliasTargets.set(as, set);
    }
  }
}

function indexFile(f: FileInfo, state: IndexState): void {
  const fn: FileNames = {
    imports: new Map(),
    namespaces: new Map(),
    exports: new Map(),
    stars: [],
    declared: new Set(),
    inits: new Map(),
    functions: new Map(),
  };
  state.names.set(f, fn);
  const give = (name: string | undefined, value: unknown) => {
    if (!name || !isNode(value)) return;
    fn.inits.set(name, [...(fn.inits.get(name) ?? []), unwrap(value)]);
  };
  visit(f.parsed.program, (n) => {
    if (n.type === "VariableDeclarator") give(nameOf(n.id), n.init);
    else if (n.type === "AssignmentExpression" && n.operator === "=") give(nameOf(n.left), n.right);
    else if (n.type === "FunctionDeclaration") {
      const id = nameOf(n.id);
      if (id) fn.functions.set(id, n);
    }
  });
  for (const s of f.parsed.program.body as Node[]) {
    if (s.type === "ImportDeclaration") {
      recordImport(fn, s);
      continue;
    }
    if (s.type === "ExportAllDeclaration") {
      recordExportAll(f, fn, s, state);
      continue;
    }
    if (s.type === "ExportDefaultDeclaration") {
      recordExportDefault(f, fn, s, state);
      continue;
    }
    const decl = s.type === "ExportNamedDeclaration" ? (s.declaration as Node | null) : s;
    recordDeclaredIds(fn, decl);
    if (s.type === "ExportNamedDeclaration") recordExportNamed(f, fn, s, state);
  }
}

function indexFiles(files: FileInfo[]): IndexState {
  const state: IndexState = {
    names: new Map(),
    aliasTargets: new Map(),
    defaultExports: [],
    starAs: [],
  };
  for (const f of files) indexFile(f, state);
  return state;
}

export type SymbolResolver = ReturnType<typeof buildSymbolResolver>;

/**
 * Resolves names, decorators, and static strings across the scanned files.
 */
export function buildSymbolResolver(files: FileInfo[]) {
  const byRel = new Map(files.map((f) => [f.rel, f]));
  const { names, aliasTargets, defaultExports, starAs } = indexFiles(files);
  const namesOf = (f: FileInfo) => names.get(f) as FileNames;

  /** The scanned file a relative import names (`./x.js` -> `x.ts` or `x/index.ts`). */
  const target = (from: FileInfo, source: unknown): FileInfo | undefined => {
    if (typeof source !== "string" || !source.startsWith(".")) return undefined;
    const base = posix
      .normalize(posix.join(posix.dirname(from.rel), source))
      .replace(/\.(?:js|ts)$/, "");
    return byRel.get(`${base}.ts`) ?? byRel.get(`${base}/index.ts`);
  };

  /** A name from outside the scanned files: itself, and every declared name an alias of it may be. */
  const byName = (name: string): string[] => {
    const out = new Set([name]);
    for (const n of out) for (const t of aliasTargets.get(n) ?? []) out.add(t);
    return [...out];
  };

  const outside = (name: string, source: unknown): Sym[] =>
    byName(name).map((n) => ({ name: n, source }));

  /** The declared names `name`, as `f` exports it, refers to (through re-exports and barrels). */
  const fromExport = (f: FileInfo, name: string, seen: Set<string>): Sym[] => {
    const key = `${f.rel}#${name}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const fn = namesOf(f);
    const e = fn.exports.get(name);
    if (e) {
      if (e.source === undefined) return fromLocal(f, e.local, seen);
      const t = target(f, e.source);
      return t ? fromExport(t, e.local, seen) : outside(e.local, e.source);
    }
    if (fn.declared.has(name) || fn.imports.has(name)) return fromLocal(f, name, seen);
    const viaStars = fn.stars.flatMap((src) => {
      const t = target(f, src);
      return t ? fromExport(t, name, seen) : [];
    });
    return viaStars.length > 0 ? viaStars : [{ name }];
  };

  /** The declared names a file's own identifier refers to: its import, or its same-file aliases. */
  const fromLocal = (f: FileInfo, name: string, seen: Set<string>): Sym[] => {
    const key = `local ${f.rel}#${name}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const fn = namesOf(f);
    const imp = fn.imports.get(name);
    if (imp) {
      const t = target(f, imp.source);
      if (t) return fromExport(t, imp.imported, seen);
      return imp.imported === "default"
        ? [{ name, source: imp.source, isDefault: true }]
        : outside(imp.imported, imp.source);
    }
    const out: Sym[] = [{ name, f }];
    for (const v of fn.inits.get(name) ?? []) {
      if (v.type === "Identifier" && v.name !== name)
        out.push(...fromLocal(f, v.name as string, seen));
    }
    return out;
  };

  const symCache = new Map<string, Sym[]>();
  /** The declared names an identifier of `f` refers to; more than one through aliases or the fallback. */
  const syms = (f: FileInfo, name: string): Sym[] => {
    if (!names.has(f)) return [{ name, f }];
    const key = `${f.rel}#${name}`;
    let r = symCache.get(key);
    if (!r) {
      r = fromLocal(f, name, new Set());
      symCache.set(key, r);
    }
    return r;
  };

  const canon = (f: FileInfo, name: string): string[] => [
    ...new Set(syms(f, name).map((s) => s.name)),
  ];

  /** `ns.X` of a namespace import `ns` of `f`: the names X refers to; undefined when `ns` is not one. */
  const nsMember = (f: FileInfo, ns: string, prop: string): string[] | undefined => {
    if (!names.has(f)) return undefined;
    const fn = namesOf(f);
    if (!fn.namespaces.has(ns)) return undefined;
    const src = fn.namespaces.get(ns);
    const t = target(f, src);
    return [
      ...new Set((t ? fromExport(t, prop, new Set()) : outside(prop, src)).map((s) => s.name)),
    ];
  };

  /** The values the names an identifier refers to are given in their own files. */
  const valuesOf = (f: FileInfo, name: string): { f: FileInfo; value: Node }[] =>
    syms(f, name).flatMap((s) =>
      s.f && names.has(s.f)
        ? (namesOf(s.f).inits.get(s.name) ?? []).map((value) => ({ f: s.f as FileInfo, value }))
        : [],
    );

  /** The names a call's callee resolves to (`ns.X(...)`: the member name). */
  const callee = (f: FileInfo, call: Node): string[] => {
    const c = unwrap(call.callee as Node);
    if (c.type === "Identifier") return canon(f, c.name as string);
    if (c.type === "MemberExpression" && !c.computed) {
      const n = nameOf(c.property);
      return n ? [n] : [];
    }
    return [];
  };

  /**
   * The names of the decorators an expression applies: `@X`, `@X(...)`, `@ns.X(...)`, a decorator
   * held in a variable (`const P = Processor("q"); @P`) and decorator calls among the arguments
   * (`applyDecorators(Processor("q"))`). With `bodies`, also what a function of the scanned code
   * returns (`const Job = () => Processor("q"); @Job()`).
   */
  const decorators = (f: FileInfo, expr: Node, bodies = false, depth = 0): string[] => {
    const e = unwrap(expr);
    if (depth > 6) return [];
    if (e.type === "Identifier") {
      return [...canon(f, e.name as string), ...held(f, e, bodies, depth + 1)];
    }
    if (e.type === "CallExpression") {
      return [
        ...decorators(f, e.callee as Node, bodies, depth + 1),
        ...(e.arguments as Node[]).flatMap((a) => {
          const u = unwrap(a);
          if (u.type === "CallExpression") return decorators(f, u, bodies, depth + 1);
          return u.type === "Identifier" ? held(f, u, bodies, depth + 1) : [];
        }),
      ];
    }
    if (e.type === "MemberExpression" && !e.computed) {
      const prop = nameOf(e.property);
      if (!prop) return [];
      const obj = unwrap(e.object as Node);
      return (obj.type === "Identifier" && nsMember(f, obj.name as string, prop)) || [prop];
    }
    return [];
  };

  /** What a name holding a decorator applies (and, with `bodies`, what a function of ours returns). */
  const held = (f: FileInfo, id: Node, bodies: boolean, depth: number): string[] => {
    if (depth > 6) return [];
    const out: string[] = [];
    for (const s of syms(f, id.name as string)) {
      if (!s.f || !names.has(s.f)) continue;
      const sf = s.f;
      for (const v of namesOf(sf).inits.get(s.name) ?? []) {
        if (v.type === "CallExpression") out.push(...decorators(sf, v, bodies, depth + 1));
        else if (bodies && FUNCTION_TYPES.has(v.type)) out.push(...returned(sf, v, depth + 1));
      }
      const decl = namesOf(sf).functions.get(s.name);
      if (bodies && decl) out.push(...returned(sf, decl, depth + 1));
    }
    return out;
  };

  const returned = (f: FileInfo, fn: Node, depth: number): string[] => {
    const body = fn.body as Node;
    if (body.type !== "BlockStatement" && body.type !== "FunctionBody") {
      return decorators(f, body, true, depth);
    }
    const out: string[] = [];
    visit(body, (n) => {
      if (n.type === "ReturnStatement" && n.argument) {
        out.push(...decorators(f, n.argument as Node, true, depth));
      }
    });
    return out;
  };

  /** The decorators a call applies to its arguments: `Processor("q")(X)`, `P(X)` with P held. */
  const applied = (f: FileInfo, call: Node): string[] => {
    const c = unwrap(call.callee as Node);
    if (c.type === "CallExpression") return decorators(f, c, true);
    return c.type === "Identifier" ? held(f, c, false, 0) : [];
  };

  const resolveTemplateStrings = (e: Node): string[] | undefined => {
    const quasis = e.quasis as Node[];
    const cooked = (quasis[0]?.value as { cooked: string | null } | undefined)?.cooked;
    return quasis.length === 1 && typeof cooked === "string" ? [cooked] : undefined;
  };

  const resolveIdentifierStrings = (
    f: FileInfo,
    name: string,
    anc: readonly Node[],
    depth: number,
  ): string[] | undefined => {
    if (paramOf(anc, name)) return undefined;
    const vs = valuesOf(f, name).filter((v) => v.value.type !== "Identifier");
    const all = vs.map((v) => strings(v.f, v.value, [], depth + 1));
    return all.length > 0 && all.every((s) => s !== undefined) ? all.flat() : undefined;
  };

  const resolveMemberStrings = (f: FileInfo, e: Node, depth: number): string[] | undefined => {
    const obj = unwrap(e.object as Node);
    const prop = nameOf(e.property);
    if (obj.type !== "Identifier" || !prop) return undefined;
    const all = valuesOf(f, obj.name as string)
      .filter((v) => v.value.type === "ObjectExpression")
      .map((v) => {
        const p = (v.value.properties as Node[]).find(
          (q) => q.type === "Property" && !q.computed && nameOf(q.key) === prop,
        );
        return p ? strings(v.f, p.value as Node, [], depth + 1) : undefined;
      });
    return all.length > 0 && all.every((s) => s !== undefined) ? all.flat() : undefined;
  };

  /** The string values an expression can have, or undefined when that is not visible statically. */
  const strings = (
    f: FileInfo,
    node: Node,
    anc: readonly Node[],
    depth = 0,
  ): string[] | undefined => {
    const e = unwrap(node);
    if (depth > 6) return undefined;
    if (e.type === "Literal") return typeof e.value === "string" ? [e.value] : undefined;
    if (e.type === "TemplateLiteral") return resolveTemplateStrings(e);
    if (e.type === "BinaryExpression" && e.operator === "+") {
      const l = strings(f, e.left as Node, anc, depth + 1);
      const r = strings(f, e.right as Node, anc, depth + 1);
      return l && r ? l.flatMap((a) => r.map((b) => a + b)) : undefined;
    }
    if (e.type === "ArrayExpression") {
      const parts = (e.elements as (Node | null)[]).map((el) =>
        el && el.type !== "SpreadElement" ? strings(f, el, anc, depth + 1) : undefined,
      );
      return parts.every((p) => p !== undefined) ? parts.flat() : undefined;
    }
    if (e.type === "Identifier") return resolveIdentifierStrings(f, e.name as string, anc, depth);
    if (e.type === "MemberExpression" && !e.computed) return resolveMemberStrings(f, e, depth);
    return undefined;
  };

  return {
    files,
    names,
    namesOf,
    target,
    byName,
    fromExport,
    syms,
    canon,
    nsMember,
    valuesOf,
    callee,
    decorators,
    applied,
    strings,
    paramOf,
    defaultExports,
    starAs,
  };
}
