import type { Node } from "../source.js";
import {
  classes,
  constructorOf,
  decoratorsOf,
  isAfterCommitCall,
  memberCall,
  nameOf,
  paramBinding,
  typeName,
  visit,
} from "./ast.js";
import { LOCK_DECORATORS } from "./config.js";
import { decoratorNames, type Resolver } from "./resolver.js";
import type { FileInfo, Hit, KcRule, Known } from "./types.js";

// Ported from octok-platform scripts/check-lock-tx.ts (owner-approved, 2026-10-28).
// Adapted: oxc-parser instead of ts-morph, findings instead of a report file, exceptions in
// KC_EXCEPTIONS instead of ignore comments, and a second rule for side effects inside the
// transaction (octok's scripts/check-transactional.ts left those to "v1"; spec §2.2).

type PushTxHit = (rule: KcRule, at: Node, message: string) => void;

function collectFieldTypes(cls: Node): Map<string, string> {
  const fieldTypes = new Map<string, string>();
  for (const p of ((constructorOf(cls)?.value as Node | undefined)?.params as Node[]) ?? []) {
    if (p.type !== "TSParameterProperty") continue;
    const b = paramBinding(p);
    const field = nameOf(b);
    const type = typeName(b.typeAnnotation);
    if (field && type) fieldTypes.set(field, type);
  }
  return fieldTypes;
}

function checkCallbackTransaction(
  m: Node,
  className: string,
  methodName: string,
  push: PushTxHit,
): void {
  const params = new Set(
    (((m.value as Node).params as Node[]) ?? [])
      .map((p) => nameOf(paramBinding(p)))
      .filter((n): n is string => n !== undefined),
  );
  const stmts = (((m.value as Node).body as Node | undefined)?.body as Node[]) ?? [];
  if (stmts.length !== 1) return;
  const only = stmts[0] as Node;
  let call = (only.type === "ReturnStatement" ? only.argument : only.expression) as
    | Node
    | undefined;
  if (call?.type === "AwaitExpression") call = call.argument as Node;
  const callee = call?.type === "CallExpression" ? nameOf(call.callee) : undefined;
  if (call && callee && (call.callee as Node).type === "Identifier" && params.has(callee)) {
    push(
      "kc-transaction",
      call,
      `@Transactional ${className}.${methodName} only calls its parameter ${callee}: a callback transaction (db.transaction().execute(fn) under another name); write a named @Transactional method with the work in its body`,
    );
  }
}

function resolveCallTarget(
  obj: Node,
  className: string,
  fieldTypes: ReadonlyMap<string, string>,
): string | undefined {
  if (obj.type === "ThisExpression") return className;
  if (obj.type === "MemberExpression" && (obj.object as Node).type === "ThisExpression") {
    const field = nameOf(obj.property);
    return field ? fieldTypes.get(field) : undefined;
  }
  return undefined;
}

function checkTransactionalCalls(
  f: FileInfo,
  known: Known,
  m: Node,
  className: string,
  methodName: string,
  fieldTypes: ReadonlyMap<string, string>,
  push: PushTxHit,
): void {
  const textOf = (n: Node) => f.parsed.source.slice(n.start, n.end);
  visit((m.value as Node).body, (n, anc) => {
    if (n.type !== "CallExpression") return;
    const mc = memberCall(n);
    if (!mc) return;
    const obj = mc.object;
    // (B) this.m() / this.field.m()
    const target = resolveCallTarget(obj, className, fieldTypes);
    if (target && known.locked.get(target)?.has(mc.prop)) {
      push(
        "kc-lock-in-tx",
        n,
        `@Transactional ${className}.${methodName} calls the locked ${target}.${mc.prop}: the lock is released before COMMIT; take the lock outside the transaction`,
      );
      return;
    }
    const objText = textOf(obj);
    // (C) a lock taken directly
    if (/lockService$/i.test(objText) && (mc.prop === "acquire" || mc.prop === "run")) {
      push(
        "kc-lock-in-tx",
        n,
        `@Transactional ${className}.${methodName} takes a lock inside the transaction: the lock is released before COMMIT; take it outside`,
      );
      return;
    }
    const effect =
      ((mc.prop === "add" || mc.prop === "addBulk") && /queue/i.test(objText)) ||
      (mc.prop === "publish" && /bus/i.test(objText)) ||
      /redis/i.test(objText);
    if (!effect || anc.some(isAfterCommitCall)) return;
    push(
      "kc-side-effect-in-tx",
      n,
      `@Transactional ${className}.${methodName} calls ${objText}.${mc.prop}() inside the transaction: wrap it in afterCommit(() => …)`,
    );
  });
}

function checkTransactionalMethod(
  f: FileInfo,
  known: Known,
  r: Resolver,
  m: Node,
  className: string,
  fieldTypes: ReadonlyMap<string, string>,
  hits: Hit[],
): void {
  const names = (n: Node) => r.decorators(f, n.expression as Node);
  const decs = decoratorsOf(m);
  const txIdx = decs.findIndex((d) => names(d).includes("Transactional"));
  if (txIdx < 0) return;
  const methodName = nameOf(m.key) ?? "<computed>";
  const push: PushTxHit = (rule, at, message) =>
    hits.push({
      rule,
      rel: f.rel,
      line: f.parsed.lineOf(at.start),
      message,
      within: [className, methodName],
    });

  // A callback transaction: the body is one call of a function parameter
  checkCallbackTransaction(m, className, methodName, push);

  const lockIdx = decs.findIndex((d) => names(d).some((n) => LOCK_DECORATORS.has(n)));
  if (lockIdx > txIdx) {
    push(
      "kc-lock-in-tx",
      decs[txIdx] as Node,
      `@Transactional is above @${names(decs[lockIdx] as Node).find((n) => LOCK_DECORATORS.has(n))} on ${className}.${methodName}: the transaction opens first and the lock is released before COMMIT; put the lock decorator above`,
    );
  }
  checkTransactionalCalls(f, known, m, className, methodName, fieldTypes, push);
}

/**
 * Two rules on methods decorated `@Transactional` (controllers skipped, as in octok):
 *
 * - kc-lock-in-tx: the lock's critical section must contain the transaction's, or the lock is
 *   released before COMMIT and the uniqueness / idempotency it guards is silently bypassed:
 *   (A) `@Transactional` written above `@WithLock` on the same method (the transaction opens
 *   first); (B) the method calls a `@WithLock` / `@LockedCron` method of its own class
 *   (`this.m()`) or of an injected one (`this.field.m()`, the field's class read from its
 *   constructor parameter type); (C) it takes a lock directly (`this.lockService.acquire / run`).
 *   Like octok v0, calls are followed one level only.
 * - kc-transaction (callback wrapper): the method's body is one call of a function parameter
 *   (`return fn()` / `await fn()`): `db.transaction().execute(fn)` under another name; write a
 *   named `@Transactional` method with the work in its body instead;
 * - kc-side-effect-in-tx: the method enqueues (`<...queue...>.add / addBulk`), publishes on the
 *   bus (`<...bus...>.publish`) or calls Redis (`<...redis...>.*`) outside an `afterCommit(() => ...)`
 *   callback: a rollback cannot take those back, and a consumer may run before COMMIT.
 */
export function checkTransactionalMethods(
  f: FileInfo,
  known: Known,
  r: Resolver,
  hits: Hit[],
): void {
  for (const cls of classes(f.parsed.program)) {
    if (decoratorNames(r, f, cls).includes("Controller")) continue;
    const className = nameOf(cls.id) ?? "<anonymous>";
    const fieldTypes = collectFieldTypes(cls);
    for (const m of (cls.body as Node).body as Node[]) {
      if (m.type !== "MethodDefinition") continue;
      checkTransactionalMethod(f, known, r, m, className, fieldTypes, hits);
    }
  }
}
