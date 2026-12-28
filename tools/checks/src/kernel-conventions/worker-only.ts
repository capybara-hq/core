import type { Node } from "../source.js";
import {
  classes,
  decoratorsOf,
  enclosingNames,
  isKernelSource,
  isValueRef,
  nameOf,
  plainDecorator,
  TRANSPARENT,
  unwrap,
  visit,
} from "./ast.js";
import { JOB_DECORATORS, SCHEDULED_DECORATORS, WORKER_MODULE } from "./config.js";
import type { Resolver } from "./resolver.js";
import type { FileInfo, FileNames, Hit, ModuleDef } from "./types.js";

type UnconfirmedReporter = (
  rel: string,
  line: number,
  what: string,
  within?: string[],
  hint?: string,
  unseen?: string,
) => void;

interface ValueRef {
  name: string;
  node: Node;
  parent: Node;
  at: { def: ModuleDef; key: string | undefined } | undefined;
  file: FileInfo;
  rel: string;
  line: number;
  /** Inside `configuredProcessor` itself, whose provider is checked at its calls (by `base`). */
  factory?: boolean;
}

/** The class names a call argument names (`X`, or `X.prototype` for a method decorator). */
function classArg(r: Resolver, f: FileInfo, arg: Node | undefined): string[] {
  const a = arg && unwrap(arg);
  if (a?.type === "Identifier") return r.canon(f, a.name as string);
  if (
    a?.type === "MemberExpression" &&
    !a.computed &&
    nameOf(a.property) === "prototype" &&
    unwrap(a.object as Node).type === "Identifier"
  ) {
    return r.canon(f, unwrap(a.object as Node).name as string);
  }
  return [];
}

function recordDecoratedJob(
  r: Resolver,
  f: FileInfo,
  at: Node,
  decs: string[],
  target: Node | undefined,
  jobs: Set<string>,
  unconfirmed: UnconfirmedReporter,
): void {
  if (!decs.some((n) => JOB_DECORATORS.has(n))) return;
  const named = classArg(r, f, target);
  if (named.length === 0) {
    unconfirmed(
      f.rel,
      f.parsed.lineOf(at.start),
      "a job decorator applied to a class that is not named",
      [],
      "decorate worker-only classes with @",
    );
  }
  for (const b of named) jobs.add(b);
}

function resolveReflectDecorateArrays(
  r: Resolver,
  f: FileInfo,
  arg: Node | undefined,
): { f: FileInfo; value: Node }[] {
  const list = arg && unwrap(arg);
  if (list?.type === "ArrayExpression") return [{ f, value: list }];
  if (list?.type === "Identifier") {
    return r.valuesOf(f, list.name as string).filter((v) => v.value.type === "ArrayExpression");
  }
  return [];
}

function handleReflectDecorateCall(
  r: Resolver,
  f: FileInfo,
  n: Node,
  args: Node[],
  jobs: Set<string>,
  unconfirmed: UnconfirmedReporter,
): void {
  const c = unwrap(n.callee as Node);
  if (
    c.type !== "MemberExpression" ||
    c.computed ||
    nameOf(c.property) !== "decorate" ||
    nameOf(unwrap(c.object as Node)) !== "Reflect"
  ) {
    return;
  }
  const arrays = resolveReflectDecorateArrays(r, f, args[0]);
  const elements = arrays.flatMap((a) =>
    (a.value.elements as (Node | null)[]).map((el) => ({ f: a.f, el })),
  );
  if (arrays.length === 0 || elements.some(({ el }) => !el || el.type === "SpreadElement")) {
    unconfirmed(
      f.rel,
      f.parsed.lineOf(n.start),
      "`Reflect.decorate` with a decorator list that is not visible",
      [],
      "decorate worker-only classes with @",
    );
    return;
  }
  const decs = elements.flatMap(({ f: ef, el }) => r.decorators(ef, el as Node, true));
  recordDecoratedJob(r, f, n, decs, args[1], jobs, unconfirmed);
}

function collectFileJobClasses(
  r: Resolver,
  f: FileInfo,
  jobs: Set<string>,
  unconfirmed: UnconfirmedReporter,
): void {
  for (const cls of classes(f.parsed.program)) {
    const members = ((cls.body as Node).body as Node[]).filter(
      (m) => m.type === "MethodDefinition" || m.type === "PropertyDefinition",
    );
    for (const d of [...decoratorsOf(cls), ...members.flatMap(decoratorsOf)]) {
      if (plainDecorator(d.expression as Node)) continue;
      unconfirmed(
        f.rel,
        f.parsed.lineOf(d.start),
        "a decorator expression",
        [],
        "write decorators as @Name or @Name(…)",
      );
    }
    const name = nameOf(cls.id);
    if (!name) continue;
    const decs = decoratorsOf(cls).flatMap((d) => r.decorators(f, d.expression as Node, true));
    const scheduled = members.some((m) =>
      decoratorsOf(m).some((d) =>
        r.decorators(f, d.expression as Node, true).some((n) => SCHEDULED_DECORATORS.has(n)),
      ),
    );
    if (scheduled || decs.includes("Processor")) jobs.add(name);
  }
  visit(f.parsed.program, (n) => {
    if (n.type !== "CallExpression") return;
    const args = n.arguments as Node[];
    // configuredProcessor(Base, ...): Base gets @Processor on a subclass
    if (r.callee(f, n).includes("configuredProcessor")) {
      for (const b of classArg(r, f, args[0])) jobs.add(b);
    }
    // a decorator called by hand: Processor("q")(X), LockedCron(...)(X.prototype, "m", d), P(X)
    recordDecoratedJob(r, f, n, r.applied(f, n), args[0], jobs, unconfirmed);
    // Reflect.decorate([decorators], X[, key])
    handleReflectDecorateCall(r, f, n, args, jobs, unconfirmed);
  });
}

function resolveSuperBaseNames(r: Resolver, f: FileInfo, n: Node): string[] {
  const u = unwrap(n);
  if (u.type === "Identifier") return r.canon(f, u.name as string);
  if (u.type === "MemberExpression" && !u.computed) {
    const obj = unwrap(u.object as Node);
    const prop = nameOf(u.property);
    return (prop && obj.type === "Identifier" && r.nsMember(f, obj.name as string, prop)) || [];
  }
  return [];
}

/** A subclass of a job is a job (fixpoint over superclasses; a mixin that receives a job by name). */
function propagateJobSubclasses(r: Resolver, jobs: Set<string>): void {
  const supers = r.classList
    .filter((c) => c.f.k !== undefined && c.cls.superClass)
    .map((c) => {
      const sup = unwrap(c.cls.superClass as Node);
      const bases =
        sup.type === "CallExpression"
          ? (sup.arguments as Node[]).flatMap((a) => resolveSuperBaseNames(r, c.f, a))
          : resolveSuperBaseNames(r, c.f, sup);
      return { name: c.name, bases };
    });
  for (let changed = true; changed; ) {
    changed = false;
    for (const s of supers) {
      if (jobs.has(s.name) || !s.bases.some((b) => jobs.has(b))) continue;
      jobs.add(s.name);
      changed = true;
    }
  }
}

function resolveDefaultExportNames(
  r: Resolver,
  d: { f: FileInfo; local: string; source: unknown },
): string[] {
  if (d.source === undefined) return r.canon(d.f, d.local);
  const t = r.target(d.f, d.source);
  if (!t) return r.byName(d.local);
  return r.fromExport(t, d.local, new Set()).map((s) => s.name);
}

function checkWatchedExportsAndDestructuring(
  r: Resolver,
  watched: (n: string) => boolean,
  unconfirmed: UnconfirmedReporter,
): void {
  for (const d of r.defaultExports) {
    const hit = resolveDefaultExportNames(r, d).find(watched);
    if (hit) unconfirmed(d.f.rel, d.line, `the default export of ${hit}`);
  }
  // A watched name renamed while destructuring (`const { CycleA: C } = await import(...)`)
  for (const f of r.files) {
    visit(f.parsed.program, (n, anc) => {
      if (n.type !== "Property" || n.computed || anc[anc.length - 1]?.type !== "ObjectPattern") {
        return;
      }
      const key = nameOf(n.key);
      let v = n.value as Node;
      if (v.type === "AssignmentPattern") v = v.left as Node;
      const bound = nameOf(v);
      if (key && bound !== key && r.byName(key).some(watched)) {
        unconfirmed(f.rel, f.parsed.lineOf(n.start), `${key} destructured under another name`);
      }
    });
  }
}

/** The innermost module definition around a node and the property of it the node is under. */
function enclosingModuleDef(
  r: Resolver,
  anc: readonly Node[],
): { def: ModuleDef; key: string | undefined } | undefined {
  for (let i = anc.length - 1; i >= 0; i--) {
    const def = r.defByObject.get(anc[i] as Node);
    if (!def) continue;
    const prop = anc[i + 1];
    return { def, key: prop?.type === "Property" ? nameOf(prop.key) : undefined };
  }
  return undefined;
}

/**
 * A reference placed past the wrappers that do not change what it is (`X as Provider`,
 * `<Provider>X`, `X!`, `(X)`): the outermost wrapper and the node it sits in.
 */
function placedPastWrappers(n: Node, anc: readonly Node[]): { node: Node; parent: Node } {
  let node = n;
  let i = anc.length - 1;
  while (i > 0 && TRANSPARENT.has((anc[i] as Node).type)) node = anc[i--] as Node;
  return { node, parent: anc[i] as Node };
}

function collectValueRefs(r: Resolver, unconfirmed: UnconfirmedReporter): ValueRef[] {
  const refs: ValueRef[] = [];
  for (const f of r.files) {
    const fn = r.names.get(f) as FileNames;
    visit(f.parsed.program, (n, anc) => {
      const parent = anc[anc.length - 1];
      if (n.type !== "Identifier" || !isValueRef(n, parent)) return;
      const line = f.parsed.lineOf(n.start);
      const idName = n.name as string;
      if (fn.namespaces.has(idName)) {
        const ns = fn.namespaces.get(idName);
        const p = parent as Node;
        // `ns.X`: a reference to X, placed where the member expression is
        if (p.type === "MemberExpression" && p.object === n && !p.computed) {
          const outer = anc.slice(0, -1);
          const at = enclosingModuleDef(r, outer);
          for (const name of r.nsMember(f, idName, nameOf(p.property) as string) ?? []) {
            refs.push({ name, ...placedPastWrappers(p, outer), at, file: f, rel: f.rel, line });
          }
        } else if (isKernelSource(ns)) {
          unconfirmed(f.rel, line, `the namespace import ${idName} used as a value`);
        }
        return;
      }
      const at = enclosingModuleDef(r, anc);
      const factory = anc.some(
        (a) => a.type === "FunctionDeclaration" && nameOf(a.id) === "configuredProcessor",
      );
      for (const name of r.canon(f, idName)) {
        refs.push({ name, ...placedPastWrappers(n, anc), at, file: f, rel: f.rel, line, factory });
      }
    });
  }
  return refs;
}

function computeWorkerOnlyModules(
  modules: ReadonlySet<string>,
  refs: readonly ValueRef[],
): { importers: Map<string, Set<string>>; workerOnly: Set<string> } {
  // Importers of each module: module names, or "?" for a reference outside a module's imports.
  const importers = new Map<string, Set<string>>();
  for (const ref of refs) {
    if (!modules.has(ref.name)) continue;
    const at = ref.at;
    if (at && at.def.name === ref.name && at.key === "module") continue; // its own definition
    if (at?.key === "exports") continue;
    const set = importers.get(ref.name) ?? new Set<string>();
    set.add(at?.key === "imports" ? at.def.name : "?");
    importers.set(ref.name, set);
  }
  const workerOnly = new Set(
    [...modules].filter((m) => m === WORKER_MODULE || (importers.get(m)?.size ?? 0) > 0),
  );
  for (let changed = true; changed; ) {
    changed = false;
    for (const m of workerOnly) {
      if (m === WORKER_MODULE) continue;
      if ([...(importers.get(m) ?? [])].every((i) => workerOnly.has(i))) continue;
      workerOnly.delete(m);
      changed = true;
    }
  }
  return { importers, workerOnly };
}

function reportMisplacedJobs(
  r: Resolver,
  jobs: ReadonlySet<string>,
  refs: readonly ValueRef[],
  importers: ReadonlyMap<string, Set<string>>,
  workerOnly: ReadonlySet<string>,
  hits: Hit[],
): void {
  for (const ref of refs) {
    if (!jobs.has(ref.name) || ref.factory) continue;
    const p = ref.parent;
    const provided =
      p.type === "ArrayExpression" ||
      (p.type === "Property" && nameOf(p.key) === "useClass") ||
      (p.type === "CallExpression" &&
        (p.arguments as Node[])[0] === ref.node &&
        r.callee(ref.file, p).includes("configuredProcessor"));
    if (!provided) continue;
    const at = ref.at;
    if (at && workerOnly.has(at.def.name)) continue;
    const outside = at
      ? [...(importers.get(at.def.name) ?? [])]
          .map((i) => (i === "?" ? "a reference outside a module's imports" : i))
          .join(", ") || "nothing"
      : undefined;
    hits.push({
      rule: "kc-worker-only",
      rel: ref.rel,
      line: ref.line,
      message: at
        ? `${ref.name} runs on the worker role only (a cron, interval or queue consumer), but ${at.def.name} is imported outside WorkerModule (by ${outside}): provide it in a module only WorkerModule imports`
        : `${ref.name} runs on the worker role only (a cron, interval or queue consumer), but this list is in no module definition, so its module cannot be confirmed statically: list it in the providers of a module only WorkerModule imports`,
      within: [],
    });
  }
}

function reportOpaqueNonWorkerModules(
  r: Resolver,
  workerOnly: ReadonlySet<string>,
  unconfirmed: UnconfirmedReporter,
): void {
  // A module that is not worker-only: every provider must be visible, or it may hide a job.
  const providesHint = "list provider classes by name (or in a const array)";
  for (const def of r.defs) {
    if (workerOnly.has(def.name)) continue;
    const within = enclosingNames(def.anc);
    for (const e of r.providerEntries(def)) {
      if (e.kind !== "unknown") continue;
      unconfirmed(
        e.f.rel,
        e.f.parsed.lineOf(e.node.start),
        `${e.what} in ${def.name}`,
        within,
        providesHint,
        "which classes it provides",
      );
    }
  }
  for (const o of r.opaque) {
    if (workerOnly.has(o.name)) continue;
    unconfirmed(
      o.f.rel,
      o.f.parsed.lineOf(o.node.start),
      `the @Module metadata of ${o.name}`,
      enclosingNames(o.anc),
      providesHint,
      "which classes it provides",
    );
  }
}

/**
 * kc-worker-only (spec §2: crons and queue consumers run on the worker role only).
 * See `tools/checks/src/kernel-conventions.ts` for the complete rule specification.
 */
export function checkWorkerOnly(r: Resolver, hits: Hit[]): void {
  const unconfirmed: UnconfirmedReporter = (
    rel,
    line,
    what,
    within = [],
    hint = "import worker-only modules and classes by their own names",
    unseen = "which modules it reaches",
  ) =>
    hits.push({
      rule: "kc-worker-only",
      rel,
      line,
      message: `${what}: ${unseen} cannot be confirmed statically, so kc-worker-only cannot check it; ${hint}`,
      within,
    });

  for (const s of r.starAs) unconfirmed(s.f.rel, s.line, `\`export * as ${s.name}\``);

  const jobs = new Set<string>();
  for (const f of r.files) {
    if (f.k === undefined) continue;
    collectFileJobClasses(r, f, jobs, unconfirmed);
  }
  propagateJobSubclasses(r, jobs);

  const watched = (n: string) => jobs.has(n) || r.modules.has(n);
  checkWatchedExportsAndDestructuring(r, watched, unconfirmed);
  if (jobs.size === 0) return;

  const refs = collectValueRefs(r, unconfirmed);
  const { importers, workerOnly } = computeWorkerOnlyModules(r.modules, refs);
  reportMisplacedJobs(r, jobs, refs, importers, workerOnly, hits);
  reportOpaqueNonWorkerModules(r, workerOnly, unconfirmed);
}
