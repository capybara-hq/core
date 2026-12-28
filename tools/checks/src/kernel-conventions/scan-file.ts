import type { Node } from "../source.js";
import {
  enclosingNames,
  isAfterCommitCall,
  isConstant,
  literalStringValue,
  memberCall,
  memberPropName,
  nameOf,
  paramBinding,
  typeName,
  unwrap,
  visit,
  within,
} from "./ast.js";
import {
  KC_FORWARD_REF_ALLOWLIST,
  LEGACY_NAMES,
  MESSAGES,
  PG_ADVISORY,
  PG_XACT,
  PROCESS_INSTALLERS,
  PROCESS_LISTENERS,
  PROCESS_SOURCES,
  SCHEDULE_DECORATORS,
  SET_NX,
  TX_PARAM_NAMES,
} from "./config.js";
import type { Resolver } from "./resolver.js";
import {
  bindsOwnFetch,
  checkClass,
  checkModuleLoggers,
  checkPortedHeader,
  checkRoute,
  checkUndiciUsage,
  collectBullMqImports,
  collectModuleRefs,
  isEnqueue,
  isProcessExpr,
  xactLockAllowed,
} from "./scan-helpers.js";
import type { FactoryTracker, FileInfo, Hit, HitReporter, KcRule, Known } from "./types.js";

interface CacheSetEntry {
  fn: Node;
  key: string;
  node: Node;
  anc: Node[];
}

interface ScanContext {
  f: FileInfo;
  k: string;
  known: Known;
  r: Resolver;
  factory: FactoryTracker;
  hit: HitReporter;
  newProvider: (n: Node, anc: readonly Node[]) => void;
  textOf: (n: Node) => string;
  inInfra: boolean;
  netHome: boolean;
  ownFetch: boolean;
  bullmq: Set<string>;
  queueTyped: Set<string>;
  importsIoredis: boolean;
  isModuleFile: boolean;
  moduleRefs: Set<string>;
  forwardRefAllowed: boolean;
  cacheGets: Map<Node, Set<string>>;
  cacheSets: CacheSetEntry[];
}

function fnOf(anc: readonly Node[]): Node | undefined {
  for (let i = anc.length - 1; i >= 0; i--) {
    const a = anc[i] as Node;
    if (/Function/.test(a.type)) return a;
  }
  return undefined;
}

function handleIdentifier(ctx: ScanContext, n: Node, anc: readonly Node[]): void {
  const name = n.name as string;
  if (name === "isTransaction" && !within(ctx.k, "infra/database")) {
    ctx.hit("kc-transaction", n, anc);
  }
  if (
    (name === "LoginRateLimiter" || name === "RATE_LIMITER") &&
    !within(ctx.k, "infra/throttler")
  ) {
    ctx.hit("kc-rate-limit", n, anc);
  }
}

function handleTypeReference(ctx: ScanContext, n: Node, anc: readonly Node[]): void {
  const tn = n.typeName as Node;
  const name = tn.type === "TSQualifiedName" ? nameOf(tn.right) : nameOf(tn);
  if (name === "Transaction" && !within(ctx.k, "infra/database")) {
    ctx.hit("kc-transaction", n, anc);
  }
}

function handleFunctionType(ctx: ScanContext, n: Node, anc: readonly Node[]): void {
  const params = n.params as Node[];
  const ret = typeName(n.returnType);
  if (params.length === 0 && ret === "KernelConfig" && !within(ctx.k, "infra/config")) {
    ctx.hit("kc-config", n, anc);
  }
}

function handleLiteralOrTemplate(ctx: ScanContext, n: Node, anc: readonly Node[]): void {
  const value = literalStringValue(n);
  if (value === undefined) return;
  if (PG_ADVISORY.test(value) && !within(ctx.k, "migrations") && !xactLockAllowed(value, anc)) {
    ctx.hit(
      "kc-lock",
      n,
      anc,
      PG_XACT.test(value)
        ? `${MESSAGES["kc-lock"]} (pg_advisory_xact_lock only inside a @Transactional({ propagation: "mandatory" }) method of an @Injectable *Lock provider)`
        : MESSAGES["kc-lock"],
    );
  }
  if ((value === "NX" || SET_NX.test(value)) && !within(ctx.k, "infra/lock")) {
    ctx.hit("kc-lock", n, anc);
  }
}

function handleNewExpression(ctx: ScanContext, n: Node, anc: readonly Node[]): void {
  const callee = nameOf(n.callee);
  if (!callee) return;
  if (ctx.bullmq.has(callee) && !within(ctx.k, "infra/queue")) ctx.hit("kc-queue", n, anc);
  if (callee === "ZodPipe") ctx.hit("kc-zod-pipe", n, anc);
  if (!ctx.inInfra) ctx.newProvider(n, anc);
}

function checkCallLateBinding(
  ctx: ScanContext,
  n: Node,
  anc: readonly Node[],
  callee: string | undefined,
  mc: { object: Node; prop: string } | undefined,
): void {
  if (callee === "forwardRef" && !ctx.forwardRefAllowed) ctx.hit("kc-late-binding", n, anc);
  if (mc && (mc.prop === "get" || mc.prop === "resolve") && !ctx.inInfra) {
    const holder =
      mc.object.type === "MemberExpression" ? nameOf(mc.object.property) : nameOf(mc.object);
    if (holder && (ctx.moduleRefs.has(holder) || /^moduleRef$/i.test(holder))) {
      ctx.hit("kc-late-binding", n, anc);
    }
  }
}

function checkCallProcessAndSchedule(
  ctx: ScanContext,
  n: Node,
  anc: readonly Node[],
  resolved: string[],
): void {
  if (!within(ctx.k, "infra/lifecycle")) {
    if (resolved.some((c) => PROCESS_INSTALLERS.has(c))) ctx.hit("kc-process", n, anc);
    // `import { on } from "node:process"`
    const c = unwrap(n.callee as Node);
    if (
      c.type === "Identifier" &&
      ctx.r
        .syms(ctx.f, c.name as string)
        .some((s) => PROCESS_SOURCES.has(s.source as string) && PROCESS_LISTENERS.has(s.name))
    ) {
      ctx.hit("kc-process", n, anc);
    }
  }
  if (!within(ctx.k, "infra/health")) checkRoute(ctx.r, ctx.f, n, anc, resolved, ctx.hit);
  // `Cron(...)` called anywhere (held in a variable, passed to applyDecorators)
  if (
    !within(ctx.k, "infra/schedule") &&
    unwrap(n.callee as Node).type === "Identifier" &&
    ctx.r
      .syms(ctx.f, nameOf(unwrap(n.callee as Node)) as string)
      .some((s) => s.source === "@nestjs/schedule" && SCHEDULE_DECORATORS.has(s.name))
  ) {
    ctx.hit("kc-cron", n, anc);
  }
}

function recordCacheAccess(
  ctx: ScanContext,
  n: Node,
  anc: readonly Node[],
  mc: { object: Node; prop: string },
): void {
  const args = n.arguments as Node[];
  const fnNode = fnOf(anc);
  if (!fnNode || !args[0]) return;
  if (mc.prop === "get") {
    const set = ctx.cacheGets.get(fnNode) ?? new Set<string>();
    set.add(ctx.textOf(args[0]));
    ctx.cacheGets.set(fnNode, set);
  } else if (mc.prop === "set") {
    const mode = args[2];
    const nx = args.some((a) => a.type === "Literal" && a.value === "NX");
    if (
      mode?.type === "Literal" &&
      (mode.value === "EX" || mode.value === "PX") &&
      !nx &&
      !isConstant(args[1])
    ) {
      ctx.cacheSets.push({ fn: fnNode, key: ctx.textOf(args[0]), node: n, anc: [...anc] });
    }
  }
}

function handleCallExpression(ctx: ScanContext, n: Node, anc: readonly Node[]): void {
  const callee = nameOf(n.callee);
  const mc = memberCall(n);
  const fn = callee ?? mc?.prop;
  if (!ctx.netHome) {
    const viaGlobal = mc?.prop === "fetch" && nameOf(unwrap(mc.object)) === "globalThis";
    if ((callee === "fetch" && !ctx.ownFetch) || viaGlobal) ctx.hit("kc-global-fetch", n, anc);
  }
  if (
    (fn === "transaction" || fn === "startTransaction") &&
    mc &&
    !within(ctx.k, "infra/database")
  ) {
    ctx.hit("kc-transaction", n, anc);
  }
  if (mc?.prop === "upsertJobScheduler" && !within(ctx.k, "infra/queue")) {
    ctx.hit("kc-queue", n, anc);
  }
  if (mc && isEnqueue(mc, ctx.queueTyped)) {
    ctx.hit("kc-enqueue-via-outbox", n, anc);
    if (anc.some(isAfterCommitCall)) ctx.hit("kc-after-commit-hint", n, anc);
  }
  checkCallLateBinding(ctx, n, anc, callee, mc);
  if ((mc?.prop === "incr" || mc?.prop === "incrby") && !within(ctx.k, "infra/throttler")) {
    ctx.hit("kc-rate-limit", n, anc);
  }
  if (callee === "setInterval" && ctx.importsIoredis && !ctx.inInfra) ctx.hit("kc-lock", n, anc);
  const resolved = ctx.r.callee(ctx.f, n);
  checkCallProcessAndSchedule(ctx, n, anc, resolved);
  if (mc && !ctx.inInfra) recordCacheAccess(ctx, n, anc, mc);
}

function handleFunctionParams(ctx: ScanContext, n: Node, anc: readonly Node[]): void {
  if (within(ctx.k, "infra/database")) return;
  for (const p of n.params as Node[]) {
    const name = nameOf(paramBinding(p));
    if (name && TX_PARAM_NAMES.has(name)) {
      ctx.hit("kc-transaction", p, anc, `${MESSAGES["kc-transaction"]} (parameter ${name})`);
    }
  }
}

function handleMemberExpression(ctx: ScanContext, n: Node, anc: readonly Node[]): void {
  // process.on, p.on with `const p = process`, process["on"], proc.on with node:process
  if (within(ctx.k, "infra/lifecycle")) return;
  const prop = memberPropName(n);
  if (
    typeof prop === "string" &&
    PROCESS_LISTENERS.has(prop) &&
    isProcessExpr(ctx.r, ctx.f, n.object as Node)
  ) {
    ctx.hit("kc-process", n, anc);
  }
}

function handleVariableDeclarator(ctx: ScanContext, n: Node, anc: readonly Node[]): void {
  // const { on } = process
  const id = n.id as Node;
  if (within(ctx.k, "infra/lifecycle") || id.type !== "ObjectPattern" || !n.init) return;
  if (!isProcessExpr(ctx.r, ctx.f, n.init as Node)) return;
  const takes = (id.properties as Node[]).some(
    (p) => p.type === "RestElement" || PROCESS_LISTENERS.has(nameOf(p.key) ?? ""),
  );
  if (takes) ctx.hit("kc-process", n, anc);
}

function handleModuleFactoryProperty(ctx: ScanContext, n: Node, anc: readonly Node[]): void {
  if (!ctx.isModuleFile || n.computed) return;
  const key = nameOf(n.key);
  if (key !== "useFactory" && key !== "useValue") return;
  const owner = anc[anc.length - 1] as Node;
  const provide = ((owner.properties as Node[]) ?? []).find(
    (p) => p.type === "Property" && nameOf(p.key) === "provide",
  );
  if (!provide) return;
  const token = ctx.textOf(provide.value as Node);
  const allowed = ctx.factory.tokens.find((t) => t.token === token && t.path === ctx.f.rel);
  if (allowed) {
    ctx.factory.used.add(allowed);
    return;
  }
  ctx.hit("kc-wiring", n, anc, `${MESSAGES["kc-wiring"]} (${key} for ${token})`);
}

function visitKernelNode(ctx: ScanContext, n: Node, anc: readonly Node[]): void {
  switch (n.type) {
    case "Identifier":
      handleIdentifier(ctx, n, anc);
      break;
    case "TSTypeReference":
      handleTypeReference(ctx, n, anc);
      break;
    case "TSFunctionType":
      handleFunctionType(ctx, n, anc);
      break;
    case "Literal":
    case "TemplateElement":
      handleLiteralOrTemplate(ctx, n, anc);
      break;
    case "NewExpression":
      handleNewExpression(ctx, n, anc);
      break;
    case "CallExpression":
      handleCallExpression(ctx, n, anc);
      break;
    case "ClassDeclaration":
    case "ClassExpression":
      checkClass(ctx.r, ctx.f, ctx.k, ctx.known, n, anc, ctx.hit);
      break;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      handleFunctionParams(ctx, n, anc);
      break;
    case "Decorator":
      if (
        ctx.r.decorators(ctx.f, n.expression as Node).some((d) => SCHEDULE_DECORATORS.has(d)) &&
        !within(ctx.k, "infra/schedule")
      ) {
        ctx.hit("kc-cron", n, anc);
      }
      break;
    case "MemberExpression":
      handleMemberExpression(ctx, n, anc);
      break;
    case "VariableDeclarator":
      handleVariableDeclarator(ctx, n, anc);
      break;
    case "Property":
      handleModuleFactoryProperty(ctx, n, anc);
      break;
  }
}

export function scanFile(
  f: FileInfo,
  known: Known,
  r: Resolver,
  hits: Hit[],
  factory: FactoryTracker,
): void {
  const { parsed, rel, k } = f;
  const hit: HitReporter = (
    rule: KcRule,
    at: Node | number,
    anc: readonly Node[],
    message = MESSAGES[rule],
  ) => {
    const line = typeof at === "number" ? at : parsed.lineOf(at.start);
    hits.push({ rule, rel, line, message, within: enclosingNames(anc) });
  };

  // kc-facade / kc-legacy: everywhere in scope.
  visit(parsed.program, (n, anc) => {
    if (n.type !== "Identifier") return;
    const name = n.name as string;
    if (name === "createKernel" || name === "Kernel") hit("kc-facade", n, anc);
    else if (LEGACY_NAMES.has(name)) hit("kc-legacy", n, anc, `${MESSAGES["kc-legacy"]} (${name})`);
  });

  const newProvider = (n: Node, anc: readonly Node[]) => {
    const callee = nameOf(n.callee);
    if (
      callee &&
      callee !== "Service" &&
      (callee.endsWith("Service") || known.providers.has(callee))
    ) {
      hit("kc-wiring", n, anc, `${MESSAGES["kc-wiring"]} (new ${callee})`);
    }
  };

  if (k === undefined) {
    if (f.wiring) {
      visit(parsed.program, (n, anc) => {
        if (n.type === "NewExpression") newProvider(n, anc);
      });
    }
    return;
  }

  const inInfra = within(k, "infra");
  const netHome = within(k, "net");
  const ownFetch = !netHome && bindsOwnFetch(parsed.program);
  if (!netHome) checkUndiciUsage(parsed.program, hit);

  const { bullmq, queueTyped, importsIoredis } = collectBullMqImports(parsed.program);
  const ctx: ScanContext = {
    f,
    k,
    known,
    r,
    factory,
    hit,
    newProvider,
    textOf: (n: Node) => parsed.source.slice(n.start, n.end),
    inInfra,
    netHome,
    ownFetch,
    bullmq,
    queueTyped,
    importsIoredis,
    isModuleFile: k === "kernel.module.ts" || (k.endsWith(".module.ts") && !inInfra),
    moduleRefs: collectModuleRefs(parsed.program),
    forwardRefAllowed: KC_FORWARD_REF_ALLOWLIST.some((a) => a.path === rel),
    cacheGets: new Map(),
    cacheSets: [],
  };

  visit(parsed.program, (n, anc) => visitKernelNode(ctx, n, anc));

  for (const s of ctx.cacheSets) {
    if (ctx.cacheGets.get(s.fn)?.has(s.key)) hit("kc-cache", s.node, s.anc);
  }

  const loggerHome = k === "log.ts" || k === "log-config.ts" || within(k, "infra/logging");
  if (!loggerHome) checkModuleLoggers(r, f, hit);
  checkPortedHeader(f, hit);
}
