import type { Node } from "../source.js";
import {
  classes,
  constructorOf,
  decoratorName,
  decoratorsOf,
  FUNCTION_TYPES,
  isNode,
  lastNameOf,
  memberCall,
  memberNames,
  nameOf,
  paramBinding,
  typeName,
  unwrap,
  visit,
  within,
} from "./ast.js";
import {
  BULLMQ_CLASSES,
  CANONICAL_HEADER,
  DECORATOR_HOSTS,
  ENQUEUE_FACADE,
  HEALTH_PATH,
  INJECTED_CLASS_DECORATORS,
  LOCK_DECORATORS,
  MODULE_LOGGER_FACTORIES,
  PG_XACT,
  PROCESS_SOURCES,
  QUEUE_NAME,
  QUEUES_HOLDER,
  ROUTE_DECORATORS,
  ROUTE_METHODS,
} from "./config.js";
import { decoratorNames, type Resolver } from "./resolver.js";
import type { FileInfo, HitReporter, Known } from "./types.js";

function collectClassKnown(f: FileInfo, cls: Node, r: Resolver, known: Known): void {
  const name = nameOf(cls.id);
  if (!name) return;
  if (decoratorNames(r, f, cls).includes("Injectable")) known.providers.add(name);
  const sup = cls.superClass ? unwrap(cls.superClass as Node) : undefined;
  if (sup?.type === "CallExpression" && r.callee(f, sup).includes("createZodDto")) {
    known.dtos.add(name);
  }
  for (const m of (cls.body as Node).body as Node[]) {
    if (m.type !== "MethodDefinition") continue;
    if (!decoratorNames(r, f, m).some((d) => LOCK_DECORATORS.has(d))) continue;
    const mn = nameOf(m.key);
    if (!mn) continue;
    const set = known.locked.get(name) ?? new Set<string>();
    set.add(mn);
    known.locked.set(name, set);
  }
}

export function collectKnown(files: FileInfo[], r: Resolver): Known {
  const known: Known = { providers: new Set(), dtos: new Set(), locked: new Map() };
  for (const f of files) {
    for (const cls of classes(f.parsed.program)) {
      collectClassKnown(f, cls, r, known);
    }
  }
  return known;
}

function isFetchBinding(n: Node, parent: Node, grand: Node | undefined): boolean {
  if (parent.type === "VariableDeclarator" && parent.id === n) return true;
  if (
    /Function/.test(parent.type) &&
    (parent.id === n || (parent.params as Node[] | undefined)?.includes(n))
  ) {
    return true;
  }
  if (parent.type === "FormalParameter") return true;
  if (parent.type === "AssignmentPattern") return parent.left === n;
  if (parent.type === "Property" && parent.value === n && grand?.type === "ObjectPattern") {
    return true;
  }
  return (
    (parent.type === "ImportSpecifier" || parent.type === "ImportDefaultSpecifier") &&
    parent.local === n &&
    (grand?.source as Node | undefined)?.value !== "undici"
  );
}

/**
 * Whether the file binds the name `fetch` itself (a variable, parameter, function, destructured
 * name or an import other than undici's), so a bare `fetch(` there need not be the global one.
 */
export function bindsOwnFetch(program: Node): boolean {
  let found = false;
  visit(program, (n, anc) => {
    if (found || n.type !== "Identifier" || n.name !== "fetch") return;
    const parent = anc[anc.length - 1];
    if (!parent) return;
    if (isFetchBinding(n, parent, anc[anc.length - 2])) found = true;
  });
  return found;
}

function isMandatoryTransactionalDecorator(d: Node): boolean {
  if (decoratorName(d) !== "Transactional") return false;
  const call = d.expression as Node;
  if (call.type !== "CallExpression") return false;
  const arg = (call.arguments as Node[])[0];
  if (arg?.type !== "ObjectExpression") return false;
  return (arg.properties as Node[]).some(
    (p) =>
      p.type === "Property" &&
      nameOf(p.key) === "propagation" &&
      (p.value as Node).type === "Literal" &&
      (p.value as Node).value === "mandatory",
  );
}

/**
 * Decision R9 of the Nest kernel spec: `pg_advisory_xact_lock` (released at COMMIT / ROLLBACK,
 * transaction semantics like `FOR UPDATE`) is allowed in a `@Transactional({ propagation:
 * "mandatory" })` method of an `@Injectable` class whose name ends with `Lock`: the caller's
 * transaction holds it, and one provider per lock owns it. Session-level advisory locks never
 * qualify.
 */
export function xactLockAllowed(value: string, anc: readonly Node[]): boolean {
  if (!PG_XACT.test(value) || /pg_(?:try_)?advisory_(?:lock|unlock)\b/.test(value)) return false;
  const method = [...anc].reverse().find((a) => a.type === "MethodDefinition");
  const cls = [...anc]
    .reverse()
    .find((a) => a.type === "ClassDeclaration" || a.type === "ClassExpression");
  if (!method || !cls) return false;
  if (!(nameOf(cls.id) ?? "").endsWith("Lock")) return false;
  if (!decoratorsOf(cls).some((d) => decoratorName(d) === "Injectable")) return false;
  return decoratorsOf(method).some(isMandatoryTransactionalDecorator);
}

function isQueueAddReceiver(obj: Node, queueTyped: ReadonlySet<string>): boolean {
  if (obj.type === "MemberExpression" && obj.computed) {
    const holder = lastNameOf(unwrap(obj.object as Node));
    return holder !== undefined && QUEUES_HOLDER.test(holder);
  }
  if (obj.type === "CallExpression") {
    const callee = unwrap(obj.callee as Node);
    if (callee.type === "MemberExpression" && !callee.computed) {
      const picked = nameOf(callee.property);
      const holder = lastNameOf(unwrap(callee.object as Node));
      if (picked === "get" && holder !== undefined && QUEUES_HOLDER.test(holder)) return true;
    }
    const named = lastNameOf(callee);
    return named !== undefined && (QUEUE_NAME.test(named) || queueTyped.has(named));
  }
  const last = lastNameOf(obj);
  return last !== undefined && (QUEUE_NAME.test(last) || queueTyped.has(last));
}

/**
 * A job added to a BullMQ queue by hand: `.add(` / `.addBulk(` on a value named like a queue
 * (ending in "queue", or the result of a call so named) or declared as a BullMQ `Queue`, on a
 * queue picked from a holder of queues (`this.queues.get(name).add(`, `queues[name].add(`), or
 * `.enqueue(` on a jobs / queue facade ({@link ENQUEUE_FACADE}; `this.enqueue(` helpers are not:
 * the helper's own add is reported where it is).
 */
export function isEnqueue(
  mc: { object: Node; prop: string },
  queueTyped: ReadonlySet<string>,
): boolean {
  const obj = unwrap(mc.object);
  if (mc.prop === "add" || mc.prop === "addBulk") {
    return isQueueAddReceiver(obj, queueTyped);
  }
  if (mc.prop === "enqueue") {
    const last = lastNameOf(obj);
    return obj.type !== "ThisExpression" && last !== undefined && ENQUEUE_FACADE.test(last);
  }
  return false;
}

export function collectBullMqImports(program: Node): {
  bullmq: Set<string>;
  queueTyped: Set<string>;
  importsIoredis: boolean;
} {
  const bullmq = new Set<string>();
  const bullQueueTypes = new Set<string>();
  const queueTyped = new Set<string>();
  let importsIoredis = false;

  for (const s of program.body as Node[]) {
    if (s.type !== "ImportDeclaration") continue;
    const src = (s.source as Node).value;
    if (src === "ioredis") importsIoredis = true;
    if (src !== "bullmq") continue;
    for (const sp of (s.specifiers as Node[]) ?? []) {
      if (sp.type !== "ImportSpecifier") continue;
      const imported = nameOf(sp.imported) ?? "";
      const local = nameOf(sp.local) as string;
      if (BULLMQ_CLASSES.has(imported)) bullmq.add(local);
      if (imported === "Queue") bullQueueTypes.add(local);
    }
  }

  if (bullQueueTypes.size > 0) {
    collectQueueTypedNames(program, bullQueueTypes, queueTyped);
  }
  return { bullmq, queueTyped, importsIoredis };
}

function collectQueueTypedNames(
  program: Node,
  bullQueueTypes: ReadonlySet<string>,
  queueTyped: Set<string>,
): void {
  visit(program, (n) => {
    // `const q = new Queue(...)`
    if (n.type === "VariableDeclarator" && (n.init as Node | null)?.type === "NewExpression") {
      const made = nameOf((n.init as Node).callee);
      const id = nameOf(n.id);
      if (made && id && bullQueueTypes.has(made)) queueTyped.add(id);
    }
    const key = n.type === "PropertyDefinition" ? nameOf(n.key) : nameOf(n);
    let t = typeName(n.typeAnnotation);
    // `Pick<Queue, "add">`
    if (t === "Pick" || t === "Omit") {
      const ref = (n.typeAnnotation as Node).typeAnnotation as Node;
      const first = (((ref.typeArguments as Node | undefined)?.params as Node[]) ?? [])[0];
      t = first?.type === "TSTypeReference" ? nameOf(first.typeName) : undefined;
    }
    if (key && t && bullQueueTypes.has(t)) queueTyped.add(key);
  });
}

export function collectModuleRefs(program: Node): Set<string> {
  const moduleRefs = new Set<string>();
  visit(program, (n) => {
    if (n.type === "Identifier" && typeName(n.typeAnnotation) === "ModuleRef") {
      moduleRefs.add(n.name as string);
    }
  });
  return moduleRefs;
}

export function checkUndiciUsage(program: Node, hit: HitReporter): void {
  // undici (an import, a re-export, require or a dynamic import) builds requests outside net/
  const isUndici = (src: unknown) => isNode(src) && src.value === "undici";
  visit(program, (n, anc) => {
    if (
      (n.type === "ImportDeclaration" && n.importKind !== "type") ||
      ((n.type === "ExportNamedDeclaration" || n.type === "ExportAllDeclaration") &&
        n.exportKind !== "type")
    ) {
      if (isUndici(n.source)) hit("kc-global-fetch", n, anc);
    } else if (n.type === "ImportExpression") {
      if (isUndici(n.source)) hit("kc-global-fetch", n, anc);
    } else if (
      n.type === "CallExpression" &&
      nameOf(n.callee) === "require" &&
      isUndici((n.arguments as Node[])[0])
    ) {
      hit("kc-global-fetch", n, anc);
    }
  });
}

/** Whether an expression is the process object: `process`, an alias of it, `node:process`. */
export function isProcessExpr(r: Resolver, f: FileInfo, node: Node): boolean {
  const e = unwrap(node);
  if (e.type === "MemberExpression" && !e.computed) {
    const obj = nameOf(unwrap(e.object as Node));
    return (obj === "globalThis" || obj === "global") && nameOf(e.property) === "process";
  }
  if (e.type !== "Identifier") return false;
  const ns = r.names.get(f)?.namespaces.get(e.name as string);
  if (ns !== undefined) return PROCESS_SOURCES.has(ns as string);
  return r
    .syms(f, e.name as string)
    .some((s) =>
      s.source === undefined
        ? s.name === "process" && s.f !== undefined
        : PROCESS_SOURCES.has(s.source as string) && (s.isDefault || s.name === "process"),
    );
}

function extractRoutePath(
  n: Node,
  resolved: string[],
): { path: Node | undefined; strict: boolean } {
  const args = n.arguments as Node[];
  const decorator = resolved.find((c) => ROUTE_DECORATORS.has(c));
  if (decorator) {
    let path = args[0];
    if (decorator === "Controller" && path && unwrap(path).type === "ObjectExpression") {
      const p = (unwrap(path).properties as Node[]).find(
        (q) => q.type === "Property" && !q.computed && nameOf(q.key) === "path",
      );
      path = p?.value as Node | undefined;
    }
    return { path, strict: true };
  }
  const mc = memberCall(n);
  if (mc && ROUTE_METHODS.has(mc.prop)) {
    const first = args[0] && unwrap(args[0]);
    if (mc.prop === "route" && first?.type === "ObjectExpression") {
      const p = (first.properties as Node[]).find(
        (q) =>
          q.type === "Property" && !q.computed && ["url", "path"].includes(nameOf(q.key) ?? ""),
      );
      return { path: p?.value as Node | undefined, strict: true };
    }
    const last = args[args.length - 1];
    const strict = args.length >= 2 && FUNCTION_TYPES.has(unwrap(last as Node).type);
    return { path: args[0], strict };
  }
  return { path: undefined, strict: false };
}

/**
 * kc-health: a route whose path is a health path, also through a const (in any scanned file) or
 * a concatenation of them. A path that is not visible statically is reported as unconfirmable for
 * route decorators and `@Controller`, and for `x.get(path, handler)`-style registrations.
 */
export function checkRoute(
  r: Resolver,
  f: FileInfo,
  n: Node,
  anc: readonly Node[],
  resolved: string[],
  hit: HitReporter,
): void {
  const { path, strict } = extractRoutePath(n, resolved);
  if (!path || path.type === "SpreadElement") return;
  const values = r.strings(f, path, anc);
  if (values === undefined) {
    if (strict) {
      hit(
        "kc-health",
        n,
        anc,
        "route path not visible statically, so kc-health cannot rule out /healthz or /readyz: write it as a literal or a const string",
      );
    }
    return;
  }
  if (values.some((v) => HEALTH_PATH.test(v))) hit("kc-health", n, anc);
}

function checkClassDecoratorHosts(
  r: Resolver,
  f: FileInfo,
  cls: Node,
  classAnc: readonly Node[],
  hit: HitReporter,
): void {
  const members = memberNames(cls);
  for (const m of (cls.body as Node).body as Node[]) {
    if (m.type !== "MethodDefinition") continue;
    for (const d of decoratorsOf(m)) {
      const dn = r.decorators(f, d.expression as Node).find((n) => DECORATOR_HOSTS[n]) ?? "";
      const missing = (DECORATOR_HOSTS[dn] ?? []).filter((p) => !members.has(p));
      if (missing.length > 0) {
        hit(
          "kc-decorator-host",
          d,
          classAnc,
          `@${dn} reads ${missing.map((p) => `this.${p}`).join(" and ")}: inject it under that name`,
        );
      }
    }
  }
}

function checkClassZodPipes(
  r: Resolver,
  f: FileInfo,
  known: Known,
  cls: Node,
  classAnc: readonly Node[],
  hit: HitReporter,
): void {
  for (const m of (cls.body as Node).body as Node[]) {
    if (m.type !== "MethodDefinition") continue;
    for (const p of ((m.value as Node).params as Node[]) ?? []) {
      const binding = paramBinding(p);
      const t = typeName(binding.typeAnnotation);
      if (!t || !known.dtos.has(t)) continue;
      if (decoratorNames(r, f, p).some((d) => ["Body", "Query", "Param"].includes(d))) {
        hit("kc-zod-pipe", p, classAnc);
      }
    }
  }
}

export function checkClass(
  r: Resolver,
  f: FileInfo,
  k: string,
  known: Known,
  cls: Node,
  anc: readonly Node[],
  hit: HitReporter,
): void {
  const name = nameOf(cls.id);
  const decorators = decoratorNames(r, f, cls);
  const implementsGuard = ((cls.implements as Node[] | undefined) ?? []).some(
    (i) => nameOf(i.expression) === "CanActivate",
  );
  const injected = implementsGuard || decorators.some((d) => INJECTED_CLASS_DECORATORS.has(d));
  const classAnc = [...anc, cls];

  if (injected) {
    const ctor = constructorOf(cls);
    for (const p of ((ctor?.value as Node | undefined)?.params as Node[] | undefined) ?? []) {
      if (decoratorNames(r, f, p).some((d) => d.startsWith("Inject"))) continue;
      hit("kc-inject", p, classAnc);
    }
  }

  if (name?.endsWith("Cache") && !within(k, "infra/cache")) hit("kc-cache", cls, anc);
  if (!within(k, "infra")) checkClassDecoratorHosts(r, f, cls, classAnc, hit);
  checkClassZodPipes(r, f, known, cls, classAnc, hit);
}

/** kc-logger: module-scope declarations and assignments, and static class fields. */
export function checkModuleLoggers(r: Resolver, f: FileInfo, hit: HitReporter): void {
  const isLogger = (value: unknown): boolean => {
    if (!isNode(value)) return false;
    const v = unwrap(value);
    if (v.type !== "CallExpression" && v.type !== "NewExpression") return false;
    const names = r.callee(f, v);
    return v.type === "CallExpression"
      ? names.some((c) => MODULE_LOGGER_FACTORIES.has(c))
      : names.includes("Logger");
  };
  for (const top of f.parsed.program.body as Node[]) {
    const decl =
      top.type === "ExportNamedDeclaration" || top.type === "ExportDefaultDeclaration"
        ? (top.declaration as Node | null)
        : top;
    if (decl?.type === "VariableDeclaration") {
      for (const d of decl.declarations as Node[]) if (isLogger(d.init)) hit("kc-logger", d, []);
    } else if (decl?.type === "ExpressionStatement") {
      const e = unwrap(decl.expression as Node);
      if (e.type === "AssignmentExpression" && isLogger(e.right)) hit("kc-logger", e, []);
    }
  }
  for (const cls of classes(f.parsed.program)) {
    for (const m of (cls.body as Node).body as Node[]) {
      if (m.type === "PropertyDefinition" && m.static && isLogger(m.value)) {
        hit("kc-logger", m, []);
      }
    }
  }
}

export function checkPortedHeader(f: FileInfo, hit: HitReporter): void {
  const { parsed } = f;
  if (!parsed.comments.some((c) => c.value.includes("octok-platform"))) return;
  const firstStatement = (parsed.program.body as Node[])[0]?.start ?? parsed.source.length;
  const header: string[] = [];
  for (const c of parsed.comments) {
    if (c.start >= firstStatement || c.type !== "Line") break;
    header.push(c.value.trim());
  }
  if (!CANONICAL_HEADER.test(header.join(" "))) hit("kc-ported-header", 1, []);
}
