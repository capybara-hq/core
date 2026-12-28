import { propName, unwrap } from "../plugin-permissions.js";
import type { Node } from "../source.js";
import { ident, keyOf, memberChain, references } from "./ast.js";
import {
  type Binding,
  calleeName,
  exportsDefault,
  importsOf,
  isContextParam,
  literalWithout,
  reexportsOf,
  resolveBinding,
  useKind,
} from "./bindings.js";
import type { RoutingContext } from "./context.js";
import { MAX_DEPTH, type OwnModule, type Site } from "./sdks.js";

export type ArgCheck = (
  module: OwnModule,
  arg: Node | undefined,
  path: Node[],
  depth: number,
) => void;

export type SiteCheck = (module: OwnModule, args: Node[], path: Node[]) => void;

/**
 * A const or parameter holding options must only be read or copied in its scope: changing it,
 * calling a method on it or passing it elsewhere could change what the SDK finally gets.
 */
export function unchanged(
  ctx: RoutingContext,
  site: Site,
  scope: Node,
  name: string,
  use: Node,
  what: string,
  /** Only a property is read: passing the object elsewhere is allowed, changing it is not. */
  propertyRead = false,
): boolean {
  for (const ref of references(site.module.parsed.program, name)) {
    if (ref.node === use || ref.node.start < scope.start || ref.node.end > scope.end) continue;
    const kind = useKind(ref);
    if (kind === "read" || (propertyRead && kind === "escapes")) continue;
    ctx.cannotTell(
      site.module,
      ref.node,
      site.label,
      kind === "changed"
        ? `${what} \`${name}\` is changed after it is built`
        : `${what} \`${name}\` is also passed or used elsewhere, where it may be changed`,
    );
    return false;
  }
  return true;
}

/** A parameter must not be reassigned or have its members assigned or deleted in its function. */
export function notMutated(ctx: RoutingContext, site: Site, fn: Node, name: string): boolean {
  for (const ref of references(site.module.parsed.program, name)) {
    if (ref.node.start < fn.start || ref.node.end > fn.end) continue;
    if (useKind(ref) === "changed") {
      ctx.cannotTell(
        site.module,
        ref.node,
        site.label,
        `the parameter \`${name}\` is changed in its function`,
      );
      return false;
    }
  }
  return true;
}

export function notReassigned(ctx: RoutingContext, site: Site, fn: Node, name: string): boolean {
  for (const ref of references(site.module.parsed.program, name)) {
    if (ref.node.start < fn.start || ref.node.end > fn.end) continue;
    const parent = ref.path.at(-1);
    if (
      (parent?.type === "AssignmentExpression" && ref.key === "left") ||
      parent?.type === "UpdateExpression"
    ) {
      ctx.cannotTell(site.module, ref.node, site.label, `the parameter \`${name}\` is reassigned`);
      return false;
    }
  }
  return true;
}

interface SiteSearch {
  ctx: RoutingContext;
  callee: { name: string; construct: boolean };
  check: SiteCheck;
  label: string;
  pkg: string;
  seen: Set<string>;
}

function isDirectInvocation(construct: boolean, parent: Node | undefined, key: string): boolean {
  return (
    parent !== undefined &&
    key === "callee" &&
    (construct ? parent.type === "NewExpression" : parent.type === "CallExpression")
  );
}

function visitLocalReferences(search: SiteSearch, m: OwnModule, name: string): void {
  const { ctx, callee, check, label, pkg } = search;
  for (const ref of references(m.parsed.program, name)) {
    const parent = ref.path.at(-1);
    if (parent && isDirectInvocation(callee.construct, parent, ref.key)) {
      check(m, parent.arguments as Node[], [...ref.path, parent]);
      continue;
    }
    if (parent?.type === "ExportSpecifier" || parent?.type === "ExportDefaultDeclaration") {
      continue;
    }
    ctx.cannotTell(
      m,
      ref.node,
      label,
      `\`${name}\` is used other than by a direct ${callee.construct ? "`new`" : "call"}, so the lint cannot see the options it gets (from ${pkg})`,
    );
  }
}

function visitNamespaceReferences(
  search: SiteSearch,
  other: OwnModule,
  localName: string,
  name: string,
): void {
  const { ctx, callee, check, label } = search;
  for (const ref of references(other.parsed.program, localName)) {
    const parent = ref.path.at(-1);
    if (parent?.type !== "MemberExpression" || ident(parent.property) !== name) continue;
    const grand = ref.path.at(-2);
    if (grand && isDirectInvocation(callee.construct, grand, keyOf(grand, parent))) {
      check(other, grand.arguments as Node[], [...ref.path.slice(0, -1), grand]);
    } else {
      ctx.cannotTell(
        other,
        parent,
        label,
        `\`${localName}.${name}\` is used other than by a direct call`,
      );
    }
  }
}

function visitModuleSites(
  search: SiteSearch,
  m: OwnModule,
  name: string,
  depth: number,
  local: boolean,
): void {
  const key = `${m.parsed.file}\0${name}\0${local}`;
  if (search.seen.has(key) || depth > MAX_DEPTH) return;
  search.seen.add(key);
  if (local) visitLocalReferences(search, m, name);

  for (const other of search.ctx.modules) {
    for (const [localName, imported] of importsOf(other, m)) {
      if (imported === name || (imported === "default" && exportsDefault(m.parsed.program, name))) {
        visitModuleSites(search, other, localName, depth + 1, true);
      }
      if (imported === "*") {
        visitNamespaceReferences(search, other, localName, name);
      }
    }
    for (const reexport of reexportsOf(other, m, name)) {
      visitModuleSites(search, other, reexport, depth + 1, false);
    }
  }
}

/** Finds the calls (`name(…)`) or constructions (`new name(…)`) of a top-level function or class. */
export function checkSites(
  ctx: RoutingContext,
  module: OwnModule,
  callee: { name: string; construct: boolean },
  check: SiteCheck,
  label: string,
  pkg: string,
): void {
  const search: SiteSearch = { ctx, callee, check, label, pkg, seen: new Set() };
  visitModuleSites(search, module, callee.name, 0, true);
}

/**
 * A value taken from parameter `b.index` (then `props`) of `b.fn` is judged at every call site of
 * the function in the plugin's code. A function the lint cannot find callers of by name is a finding.
 */
export function passThrough(
  ctx: RoutingContext,
  b: Extract<Binding, { kind: "param" }>,
  props: string[],
  at: Node,
  site: Site,
  check: ArgCheck,
): void {
  if (site.depth >= MAX_DEPTH) {
    ctx.cannotTell(site.module, at, site.label, "it passes through too many functions");
    return;
  }
  const callee = calleeName(b.fn, b.fnPath);
  if (!callee) {
    ctx.cannotTell(
      site.module,
      at,
      site.label,
      "it comes from a parameter of a function the lint cannot find the callers of (declare it with a name and call it directly)",
    );
    return;
  }
  checkSites(
    ctx,
    site.module,
    callee,
    (siteModule, args, sitePath) =>
      descend(
        ctx,
        args[b.index],
        props,
        { ...site, module: siteModule, path: sitePath, depth: site.depth + 1 },
        check,
      ),
    site.label,
    site.pkg,
  );
}

type DescendStep = { kind: "done" } | { kind: "const"; arg: Node; path: Node[] };

function descendBinding(
  ctx: RoutingContext,
  node: Node,
  rootName: string,
  chain: { root: Node; props: string[] } | undefined,
  prop: string,
  rest: string[],
  here: Site,
  check: ArgCheck,
): DescendStep {
  const b = resolveBinding(here.path, rootName);
  if (b.kind === "param" && !isContextParam(b.fn, b.fnPath, b.index)) {
    if (notMutated(ctx, here, b.fn, rootName)) {
      passThrough(ctx, b, [...(chain?.props ?? []), ...rest], node, here, check);
    }
    return { kind: "done" };
  }
  if (b.kind === "const" && !chain) {
    if (!unchanged(ctx, here, b.scope, rootName, node, "the object", true)) {
      return { kind: "done" };
    }
    return { kind: "const", arg: b.init, path: b.scopePath };
  }
  ctx.cannotTell(
    here.module,
    node,
    here.label,
    `the lint cannot read \`${prop}\` of this argument`,
  );
  return { kind: "done" };
}

function readObjectProp(
  ctx: RoutingContext,
  node: Node,
  prop: string,
  site: Site,
): { ok: true; value: Node | undefined } | { ok: false } {
  const objectProps = node.properties as Node[];
  const index = objectProps.findLastIndex(
    (p) => p.type === "Property" && !p.computed && propName(p) === prop,
  );
  const after = objectProps
    .slice(index + 1)
    .filter((p) => p.type === "SpreadElement" && !literalWithout(p.argument as Node, prop));
  const computed = objectProps.some((p) => p.type === "Property" && p.computed);
  if (after.length > 0 || computed) {
    ctx.cannotTell(
      site.module,
      node,
      site.label,
      `\`${prop}\` may be set by a spread or computed key`,
    );
    return { ok: false };
  }
  const found = objectProps[index];
  if (found && found.kind !== "init") {
    ctx.cannotTell(site.module, found, site.label, `\`${prop}\` is an accessor`);
    return { ok: false };
  }
  return { ok: true, value: found ? (found.value as Node) : undefined };
}

/**
 * Reads `props` of a call-site argument: through object literals, consts, and further
 * parameters (whose callers are then followed), then hands the value to `check`.
 */
export function descend(
  ctx: RoutingContext,
  value: Node | undefined,
  props: string[],
  site: Site,
  check: ArgCheck,
): void {
  let arg = value;
  let path = site.path;
  let depth = site.depth;
  for (let n = 0; n < props.length; n++) {
    const prop = props[n] as string;
    if (!arg) break;
    if (depth > MAX_DEPTH) {
      ctx.cannotTell(site.module, arg, site.label, "it passes through too many functions");
      return;
    }
    const node = unwrap(arg);
    const name = ident(node);
    const chain =
      name === undefined && node.type === "MemberExpression" ? memberChain(node) : undefined;
    const rootName = name ?? (chain ? ident(chain.root) : undefined);
    if (rootName !== undefined && node.type !== "ObjectExpression") {
      const step = descendBinding(
        ctx,
        node,
        rootName,
        chain,
        prop,
        props.slice(n),
        { ...site, path, depth },
        check,
      );
      if (step.kind === "done") return;
      arg = step.arg;
      path = step.path;
      depth += 1;
      n -= 1; // read the same prop from the const's value
      continue;
    }
    if (node.type !== "ObjectExpression") {
      ctx.cannotTell(
        site.module,
        node,
        site.label,
        `the lint cannot read \`${prop}\` of this argument`,
      );
      return;
    }
    const read = readObjectProp(ctx, node, prop, site);
    if (!read.ok) return;
    arg = read.value;
  }
  check(site.module, arg, path, depth);
}
