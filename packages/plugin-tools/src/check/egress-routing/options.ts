import { unwrap } from "../plugin-permissions.js";
import type { Node } from "../source.js";
import { stringValue } from "../source.js";
import { ident, memberChain } from "./ast.js";
import { literalWithout, optionKey, resolveBinding } from "./bindings.js";
import type { RoutingContext } from "./context.js";
import { notMutated, passThrough, unchanged } from "./flow.js";
import { judgeValue } from "./judge.js";
import { MAX_DEPTH, type Requirement, type Site } from "./sdks.js";

/** One requirement against an options object literal. */
function checkRequirement(ctx: RoutingContext, object: Node, req: Requirement, site: Site): void {
  const props = object.properties as Node[];
  const isKey = (p: Node) => optionKey(site.path, p, req.key, site.pkg);
  let index = -1;
  props.forEach((p, n) => {
    if (isKey(p)) index = n;
  });
  const unknownKeys = props
    .slice(index + 1)
    .filter(
      (p) => p.type === "Property" && p.computed && !isKey(p) && stringValue(p.key) === undefined,
    );
  if (unknownKeys.length > 0) {
    ctx.cannotTell(
      site.module,
      object,
      site.label,
      `its options have computed keys that may set \`${req.key}\``,
    );
    return;
  }
  const later = props
    .slice(index + 1)
    .filter((p) => p.type === "SpreadElement")
    .map((p) => p.argument as Node)
    .filter((spread) => !literalWithout(spread, req.key));
  if (index >= 0) {
    if (later.length > 0) {
      ctx.cannotTell(
        site.module,
        later[0] as Node,
        site.label,
        `a spread after \`${req.key}\` may override it`,
      );
      return;
    }
    const prop = props[index] as Node;
    if (prop.kind === "get" || prop.kind === "set") {
      ctx.cannotTell(
        site.module,
        prop,
        site.label,
        `\`${req.key}\` is an accessor, whose value the lint cannot see`,
      );
      return;
    }
    judgeValue(ctx, req.judge, prop.value as Node, site);
    return;
  }
  if (later.length === 0) {
    if (req.required) ctx.missing(site, object, req);
    return;
  }
  if (later.length > 1) {
    ctx.cannotTell(
      site.module,
      object,
      site.label,
      `\`${req.key}\` may come from several spread objects`,
    );
    return;
  }
  checkOptions(ctx, later[0], [req], { ...site, depth: site.depth + 1 });
}

function checkIdentifierOptions(
  ctx: RoutingContext,
  node: Node,
  name: string,
  reqs: readonly Requirement[],
  site: Site,
): void {
  const b = resolveBinding(site.path, name);
  if (b.kind === "const") {
    if (unchanged(ctx, site, b.scope, name, node, "its options object")) {
      checkOptions(ctx, b.init, reqs, { ...site, path: b.scopePath, depth: site.depth + 1 });
    }
    return;
  }
  if (b.kind === "param") {
    if (notMutated(ctx, site, b.fn, name)) {
      passThrough(ctx, b, [], node, site, (m, a, p, depth) =>
        checkOptions(ctx, a, reqs, { ...site, module: m, path: p, depth }),
      );
    }
    return;
  }
  ctx.cannotTell(
    site.module,
    node,
    site.label,
    b.kind === "mutable"
      ? `its options \`${name}\` are not a const object (${b.why})`
      : "the lint cannot read its options",
  );
}

function checkMemberOptions(
  ctx: RoutingContext,
  node: Node,
  reqs: readonly Requirement[],
  site: Site,
): boolean {
  const chain = memberChain(node);
  const root = chain && ident(chain.root);
  const b = root ? resolveBinding(site.path, root) : undefined;
  if (!chain || !root || b?.kind !== "param") return false;
  if (notMutated(ctx, site, b.fn, root)) {
    passThrough(ctx, b, chain.props, node, site, (m, a, p, depth) =>
      checkOptions(ctx, a, reqs, { ...site, module: m, path: p, depth }),
    );
  }
  return true;
}

/** The options of an SDK call must set each requirement to a routed value the lint can see. */
export function checkOptions(
  ctx: RoutingContext,
  arg: Node | undefined,
  reqs: readonly Requirement[],
  site: Site,
): void {
  if (site.depth > MAX_DEPTH) {
    ctx.cannotTell(
      site.module,
      arg ?? site.path.at(-1) ?? site.module.parsed.program,
      site.label,
      "its options pass through too many functions",
    );
    return;
  }
  if (!arg) {
    for (const req of reqs) {
      if (req.required) ctx.missing(site, site.path.at(-1) ?? site.module.parsed.program, req);
    }
    return;
  }
  const node = unwrap(arg);
  if (node.type === "ObjectExpression") {
    for (const req of reqs) checkRequirement(ctx, node, req, site);
    return;
  }
  const name = ident(node);
  if (name === "undefined") {
    checkOptions(ctx, undefined, reqs, site);
    return;
  }
  if (name !== undefined) {
    checkIdentifierOptions(ctx, node, name, reqs, site);
    return;
  }
  if (node.type === "MemberExpression" && checkMemberOptions(ctx, node, reqs, site)) return;
  ctx.cannotTell(site.module, node, site.label, "the lint cannot read its options");
}
