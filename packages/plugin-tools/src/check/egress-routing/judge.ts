import { propName, unwrap } from "../plugin-permissions.js";
import type { Node } from "../source.js";
import {
  capitalize,
  hasMethod,
  ident,
  isFunctionLike,
  memberChain,
  returnedObject,
} from "./ast.js";
import { type Binding, isContextParam, resolveBinding, topLevel } from "./bindings.js";
import type { RoutingContext } from "./context.js";
import { notMutated, notReassigned, passThrough, unchanged } from "./flow.js";
import { type Judge, MAX_DEPTH, packageOf, type Site, WHAT } from "./sdks.js";

const GLOBAL_TRANSPORTS = new Set(["fetch", "globalThis", "global", "WebSocket", "self", "window"]);

function reportFromPackage(
  ctx: RoutingContext,
  judge: Judge,
  node: Node,
  site: Site,
  source: string,
): void {
  const message =
    judge === "awsCredentials"
      ? `The credentials of \`${site.label}\` (${site.pkg}) come from \`${source}\`, whose providers may fetch over their own transport, which bypasses ctx.net. Pass explicit credentials, or declare permissions.fullAccess.rawEgress with a purpose.`
      : `${capitalize(WHAT[judge])} of \`${site.label}\` (${site.pkg}) comes from \`${source}\`, which opens connections itself and bypasses ctx.net. Pass ctx.net.fetch or an adapter the plugin defines over it, or declare permissions.fullAccess.rawEgress with a purpose.`;
  ctx.add(site.module, node, message);
}

function reportUnrouted(
  ctx: RoutingContext,
  judge: Judge,
  node: Node,
  site: Site,
  why: string,
): void {
  ctx.add(
    site.module,
    node,
    `${capitalize(WHAT[judge])} of \`${site.label}\` (${site.pkg}) ${why}, so the SDK falls back to its own transport, which bypasses ctx.net. Pass ctx.net.fetch or an adapter the plugin defines over it, or declare permissions.fullAccess.rawEgress with a purpose.`,
  );
}

/** `ctx.net.fetch` / `ctx.net` where `ctx` is the extension context. */
function isCtxMember(chain: { root: Node; props: string[] }, judge: Judge, site: Site): boolean {
  const want = judge === "fetch" ? ["net", "fetch"] : ["net"];
  if (chain.props.length !== want.length || chain.props.some((p, n) => p !== want[n])) {
    return false;
  }
  const root = ident(chain.root);
  if (!root) return false;
  const b = resolveBinding(site.path, root);
  return b.kind === "param" && isContextParam(b.fn, b.fnPath, b.index);
}

function judgeDeclaration(
  ctx: RoutingContext,
  judge: Judge,
  decl: Node,
  use: Node,
  site: Site,
): void {
  const isClass = decl.type === "ClassDeclaration" || decl.type === "ClassExpression";
  if (judge === "fetch" && !isClass) return; // a function the plugin defines
  ctx.cannotTell(
    site.module,
    use,
    site.label,
    isClass
      ? `${WHAT[judge]} is a class reference, not an instance (construct it with \`new\`)`
      : `${WHAT[judge]} is a function, not the object the SDK expects`,
  );
}

function judgeImport(
  ctx: RoutingContext,
  judge: Judge,
  b: Extract<Binding, { kind: "import" }>,
  use: Node,
  site: Site,
): void {
  if (packageOf(b.source) !== undefined) {
    reportFromPackage(ctx, judge, use, site, b.source);
    return;
  }
  const target = ctx.ownModule(site.module, b.source);
  const exported =
    target && b.imported !== "*" && b.imported !== "default"
      ? topLevel(target.parsed.program, b.imported)
      : undefined;
  if (!target || !exported) {
    ctx.cannotTell(
      site.module,
      use,
      site.label,
      `the lint cannot read \`${b.imported}\` from ${b.source}`,
    );
    return;
  }
  if (exported.kind === "const") {
    judgeValue(ctx, judge, exported.init, {
      ...site,
      module: target,
      path: exported.scopePath,
      depth: site.depth + 1,
    });
    return;
  }
  if (exported.kind === "declaration") {
    judgeDeclaration(ctx, judge, exported.node, use, site);
    return;
  }
  ctx.cannotTell(
    site.module,
    use,
    site.label,
    `\`${b.imported}\` in ${b.source} is not a const or declaration`,
  );
}

function resolveBuiltTarget(ctx: RoutingContext, site: Site, b: Binding): Node | undefined {
  if (b.kind === "declaration") return b.node;
  if (b.kind === "const") return unwrap(b.init);
  if (b.kind === "import") return ctx.importedDeclaration(site.module, b);
  return undefined;
}

function judgeAwsHandlerBuilt(
  ctx: RoutingContext,
  node: Node,
  chain: { root: Node; props: string[] } | undefined,
  b: Binding,
  site: Site,
): void {
  const { module } = site;
  if (node.type === "CallExpression" && !chain) {
    // a factory the plugin defines whose body returns the handler object literal
    const fn = resolveBuiltTarget(ctx, site, b);
    const returned = fn ? returnedObject(fn) : undefined;
    if (!returned) {
      ctx.cannotTell(
        module,
        node,
        site.label,
        "its requestHandler is built by a function that does not return an object literal",
      );
      return;
    }
    judgeObject(ctx, "awsHandler", returned, site);
    return;
  }
  if (node.type !== "NewExpression" || chain) {
    ctx.cannotTell(
      module,
      node,
      site.label,
      "its requestHandler is not `new` of a class the plugin defines with a `handle` method",
    );
    return;
  }
  const cls = resolveBuiltTarget(ctx, site, b);
  if (!cls || (cls.type !== "ClassDeclaration" && cls.type !== "ClassExpression")) {
    ctx.cannotTell(
      module,
      node,
      site.label,
      "its requestHandler class is not one the plugin defines",
    );
    return;
  }
  if (!hasMethod(cls, "handle")) {
    ctx.add(
      module,
      node,
      `The requestHandler of \`${site.label}\` (${site.pkg}) has no \`handle\` method, so the SDK builds its default Node handler, which bypasses ctx.net. Give it a \`handle\` over ctx.net.fetch, or declare permissions.fullAccess.rawEgress with a purpose.`,
    );
  }
}

/** A value the plugin builds by calling or constructing something. */
function judgeBuilt(ctx: RoutingContext, judge: Judge, node: Node, callee: Node, site: Site): void {
  const { module } = site;
  const name = ident(callee);
  const chain =
    name === undefined && callee.type === "MemberExpression" ? memberChain(callee) : undefined;
  const rootName = name ?? (chain ? ident(chain.root) : undefined);
  if (!rootName) {
    ctx.cannotTell(
      module,
      node,
      site.label,
      `${WHAT[judge]} is built by code the lint cannot follow`,
    );
    return;
  }
  const b = resolveBinding(site.path, rootName);
  if (b.kind === "import" && packageOf(b.source) !== undefined) {
    reportFromPackage(ctx, judge, node, site, b.source);
    return;
  }
  if (judge === "awsHandler") {
    judgeAwsHandlerBuilt(ctx, node, chain, b, site);
    return;
  }
  // Plugin code builds it: a function or class of the plugin (its own raw primitives are found
  // by the plain scan), or a member of an own namespace import.
  if (chain && !(b.kind === "import" && b.imported === "*")) {
    ctx.cannotTell(
      module,
      node,
      site.label,
      `${WHAT[judge]} is built by a method the lint cannot follow`,
    );
    return;
  }
  if (b.kind === "declaration" || b.kind === "import") return;
  if (b.kind === "const" && isFunctionLike(unwrap(b.init))) return;
  ctx.cannotTell(
    module,
    node,
    site.label,
    `${WHAT[judge]} is built by \`${rootName}\`, which the lint cannot follow`,
  );
}

function judgeObject(ctx: RoutingContext, judge: Judge, object: Node, site: Site): void {
  const props = object.properties as Node[];
  const { module } = site;
  const opaque = props.some(
    (p) => p.type === "SpreadElement" || (p.type === "Property" && p.computed),
  );
  const prop = (key: string) =>
    [...props].reverse().find((p) => p.type === "Property" && !p.computed && propName(p) === key);
  switch (judge) {
    case "fetch":
      ctx.cannotTell(
        module,
        object,
        site.label,
        "its transport is an object, not a fetch function",
      );
      return;
    case "net": {
      const fetch = prop("fetch");
      if (!fetch || opaque || fetch.kind !== "init") {
        ctx.cannotTell(
          module,
          object,
          site.label,
          "the client passed to configUrlFetch is not ctx.net or `{ fetch }` with a routed fetch",
        );
        return;
      }
      judgeValue(ctx, "fetch", fetch.value as Node, site);
      return;
    }
    case "awsHandler": {
      const handle = prop("handle");
      if (!handle) {
        ctx.add(
          module,
          object,
          `The requestHandler of \`${site.label}\` (${site.pkg}) has no \`handle\` method, so the SDK builds its default Node handler, which bypasses ctx.net. Give it a \`handle\` over ctx.net.fetch, or declare permissions.fullAccess.rawEgress with a purpose.`,
        );
        return;
      }
      if (handle.kind !== "init" || !isFunctionLike(unwrap(handle.value as Node))) {
        ctx.cannotTell(
          module,
          handle,
          site.label,
          "its requestHandler's `handle` is not a method the plugin defines",
        );
      }
      return;
    }
    case "eventSourceInit": {
      if (opaque) {
        ctx.cannotTell(
          module,
          object,
          site.label,
          "its eventSourceInit has spreads or computed keys that may set `fetch`",
        );
        return;
      }
      const fetch = prop("fetch");
      if (!fetch) return;
      if (fetch.kind !== "init") {
        ctx.cannotTell(module, fetch, site.label, "its eventSourceInit `fetch` is an accessor");
        return;
      }
      judgeValue(ctx, "fetch", fetch.value as Node, {
        ...site,
        label: `${site.label} eventSourceInit`,
      });
      return;
    }
    case "instance":
    case "awsCredentials":
      if (props.some((p) => p.type === "Property" && (p.kind === "get" || p.kind === "set"))) {
        ctx.cannotTell(
          module,
          object,
          site.label,
          `${WHAT[judge]} has accessors the lint cannot see through`,
        );
      }
      return;
  }
}

function judgeGlobalIdentifier(
  ctx: RoutingContext,
  judge: Judge,
  name: string,
  node: Node,
  site: Site,
): void {
  if (name === "undefined") {
    reportUnrouted(ctx, judge, node, site, "is undefined");
    return;
  }
  if (GLOBAL_TRANSPORTS.has(name)) {
    ctx.add(
      site.module,
      node,
      `${capitalize(WHAT[judge])} of \`${site.label}\` (${site.pkg}) is the global \`${name}\`, which bypasses ctx.net. Pass ctx.net.fetch or an adapter over it.`,
    );
    return;
  }
  ctx.cannotTell(site.module, node, site.label, `\`${name}\` is not defined in the plugin`);
}

function judgeIdentifier(ctx: RoutingContext, judge: Judge, node: Node, site: Site): void {
  const name = String(node.name);
  const b = resolveBinding(site.path, name);
  switch (b.kind) {
    case "const":
      judgeValue(ctx, judge, b.init, { ...site, path: b.scopePath, depth: site.depth + 1 });
      return;
    case "param":
      if (isContextParam(b.fn, b.fnPath, b.index)) {
        ctx.cannotTell(
          site.module,
          node,
          site.label,
          "the extension context itself is not a transport",
        );
        return;
      }
      if (notReassigned(ctx, site, b.fn, name)) {
        passThrough(ctx, b, [], node, site, (m, a, p, depth) => {
          if (a) judgeValue(ctx, judge, a, { ...site, module: m, path: p, depth });
          else reportUnrouted(ctx, judge, node, site, "is not passed by a caller");
        });
      }
      return;
    case "declaration":
      judgeDeclaration(ctx, judge, b.node, node, site);
      return;
    case "import":
      judgeImport(ctx, judge, b, node, site);
      return;
    case "mutable":
      ctx.cannotTell(
        site.module,
        node,
        site.label,
        `\`${name}\` is not a const binding (${b.why}), so it may be undefined or changed`,
      );
      return;
    case "global":
      judgeGlobalIdentifier(ctx, judge, name, node, site);
      return;
  }
}

function judgeConstObjectMember(
  ctx: RoutingContext,
  judge: Judge,
  root: string,
  chain: { root: Node; props: string[] },
  b: Extract<Binding, { kind: "const" }>,
  site: Site,
): boolean {
  const object = unwrap(b.init);
  const props = object.type === "ObjectExpression" ? (object.properties as Node[]) : [];
  const prop = [...props]
    .reverse()
    .find((p) => p.type === "Property" && !p.computed && propName(p) === chain.props[0]);
  if (
    prop?.kind !== "init" ||
    props.some((p) => p.type === "SpreadElement" || (p.type === "Property" && p.computed))
  ) {
    return false;
  }
  if (unchanged(ctx, site, b.scope, root, chain.root, "the object", true)) {
    judgeValue(ctx, judge, prop.value as Node, {
      ...site,
      path: b.scopePath,
      depth: site.depth + 1,
    });
  }
  return true;
}

function judgeMember(ctx: RoutingContext, judge: Judge, node: Node, site: Site): boolean {
  const chain = memberChain(node);
  if (!chain) return false;
  if ((judge === "fetch" || judge === "net") && isCtxMember(chain, judge, site)) return true;
  const root = ident(chain.root);
  const b = root ? resolveBinding(site.path, root) : undefined;
  if (
    root &&
    b?.kind === "param" &&
    !isContextParam(b.fn, b.fnPath, b.index) &&
    chain.props.length > 0
  ) {
    if (notMutated(ctx, site, b.fn, root)) {
      passThrough(ctx, b, chain.props, node, site, (m, a, p, depth) => {
        if (a) judgeValue(ctx, judge, a, { ...site, module: m, path: p, depth });
        else {
          reportUnrouted(
            ctx,
            judge,
            node,
            site,
            `is not passed by a caller (\`${chain.props.join(".")}\`)`,
          );
        }
      });
    }
    return true;
  }
  if (root && b?.kind === "const" && chain.props.length === 1) {
    if (judgeConstObjectMember(ctx, judge, root, chain, b, site)) return true;
  }
  ctx.cannotTell(
    site.module,
    node,
    site.label,
    judge === "fetch" || judge === "net"
      ? "it is a property the lint cannot trace to the extension context's ctx.net"
      : `${WHAT[judge]} is a property the lint cannot follow`,
  );
  return true;
}

function judgeCallOrNew(ctx: RoutingContext, judge: Judge, node: Node, site: Site): void {
  const callee = unwrap(node.callee as Node);
  if (
    node.type === "CallExpression" &&
    judge === "fetch" &&
    callee.type === "MemberExpression" &&
    !callee.computed &&
    ident(callee.property) === "bind"
  ) {
    judgeValue(ctx, judge, callee.object as Node, site);
    return;
  }
  if (
    judge === "fetch" &&
    node.type === "CallExpression" &&
    ctx.isConfigUrlFetch(callee, site.path)
  ) {
    return; // judged on its own by checkConfigUrlFetchCalls
  }
  judgeBuilt(ctx, judge, node, callee, site);
}

/** Judges one option value. */
export function judgeValue(ctx: RoutingContext, judge: Judge, value: Node, site: Site): void {
  const node = unwrap(value);
  const { module } = site;
  if (site.depth > MAX_DEPTH) {
    ctx.cannotTell(module, node, site.label, `${WHAT[judge]} passes through too many functions`);
    return;
  }
  switch (node.type) {
    case "ConditionalExpression":
      judgeValue(ctx, judge, node.consequent as Node, site);
      judgeValue(ctx, judge, node.alternate as Node, site);
      return;
    case "LogicalExpression":
      if (node.operator === "&&") {
        reportUnrouted(ctx, judge, node, site, "is `a && b`, which passes a falsy `a` on");
        return;
      }
      judgeValue(ctx, judge, node.left as Node, site);
      judgeValue(ctx, judge, node.right as Node, site);
      return;
    case "Literal":
      reportUnrouted(ctx, judge, node, site, "is a literal");
      return;
    case "Identifier":
      judgeIdentifier(ctx, judge, node, site);
      return;
    case "MemberExpression":
      if (judgeMember(ctx, judge, node, site)) return;
      break;
    case "CallExpression":
    case "NewExpression":
      judgeCallOrNew(ctx, judge, node, site);
      return;
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      if (judge === "fetch") return;
      ctx.cannotTell(
        module,
        node,
        site.label,
        `${WHAT[judge]} is a function, not the object the SDK expects`,
      );
      return;
    case "ObjectExpression":
      judgeObject(ctx, judge, node, site);
      return;
  }
  ctx.cannotTell(module, node, site.label, `the lint cannot trace ${WHAT[judge]} to ctx.net`);
}
