import type { Node } from "../source.js";
import { stringValue } from "../source.js";
import {
  ident,
  importedName,
  keyOf,
  moduleRefs,
  references,
  referencesOf,
  type Visit,
  walkValues,
} from "./ast.js";
import type { RoutingContext } from "./context.js";
import { checkSites } from "./flow.js";
import { judgeValue } from "./judge.js";
import { checkOptions } from "./options.js";
import type { OwnModule, Role, SdkImport, Site } from "./sdks.js";

/** `class X extends Client`: its `super(…)` calls are the constructions, or `new X(…)` without a constructor. */
function checkSubclass(
  ctx: RoutingContext,
  i: SdkImport,
  cls: Node,
  path: Node[],
  role: Extract<Role, { kind: "client" }>,
  label: string,
): void {
  const body = (cls.body as Node).body as Node[];
  const ctor = body.find((m) => m.type === "MethodDefinition" && m.kind === "constructor");
  if (!ctor) {
    const declarator = path.at(-1);
    const name =
      ident(cls.id) ??
      (declarator?.type === "VariableDeclarator" ? ident(declarator.id) : undefined);
    if (!name) {
      ctx.cannotTell(
        i.module,
        cls,
        `class extends ${label}`,
        "an anonymous subclass cannot be followed to where it is constructed",
      );
      return;
    }
    checkSites(
      ctx,
      i.module,
      { name, construct: true },
      (site, args, sitePath) =>
        checkOptions(ctx, args[role.arg], role.options, {
          module: site,
          path: sitePath,
          label: `new ${name}(…)`,
          pkg: i.pkg,
          depth: 1,
        }),
      `new ${name}(…)`,
      i.pkg,
    );
    return;
  }
  const ctorFn = ctor.value as Node;
  const ctorPath = [...path, cls, cls.body as Node, ctor];
  let supers = 0;
  walkValues(ctorFn.body as Node, (v) => {
    if (v.node.type === "CallExpression" && (v.node.callee as Node).type === "Super") {
      supers += 1;
      checkOptions(ctx, (v.node.arguments as Node[])[role.arg], role.options, {
        module: i.module,
        path: [...ctorPath, ctorFn, ...v.path, v.node],
        label: `super(…) of ${label}`,
        pkg: i.pkg,
        depth: 0,
      });
    }
  });
  if (supers === 0) {
    ctx.cannotTell(
      i.module,
      ctor,
      `class extends ${label}`,
      "its constructor has no super(…) call to follow",
    );
  }
}

interface ResolvedUse {
  exported: string;
  at: Visit;
  label: string;
}

function resolveNamespaceUse(
  ctx: RoutingContext,
  i: SdkImport,
  imported: string,
  local: string,
  ref: Visit,
): ResolvedUse | undefined {
  if (imported !== "*") return { exported: imported, at: ref, label: local };
  const parent = ref.path.at(-1);
  const member =
    parent?.type === "MemberExpression" && ref.key === "object" && !parent.computed
      ? ident(parent.property)
      : undefined;
  if (!parent || !member) {
    ctx.cannotTell(i.module, ref.node, i.pkg, `the namespace \`${local}\` is used as a value`);
    return undefined;
  }
  const grand = ref.path.at(-2);
  return {
    exported: member,
    at: { node: parent, path: ref.path.slice(0, -1), key: grand ? keyOf(grand, parent) : "" },
    label: `${local}.${member}`,
  };
}

function checkInvokedUse(
  ctx: RoutingContext,
  i: SdkImport,
  role: Role | undefined,
  exported: string,
  label: string,
  at: Visit,
  parent: Node,
  called: boolean,
  constructed: boolean,
): void {
  if (role?.kind === "client" && (role.call ? called : constructed)) {
    checkOptions(ctx, (parent.arguments as Node[])[role.arg], role.options, {
      module: i.module,
      path: [...at.path],
      label: `${constructed ? "new " : ""}${label}(…)`,
      pkg: i.pkg,
      depth: 0,
    });
    return;
  }
  if (role?.kind === "inert" || (!role && !i.bundlesEgress)) return;
  if (role?.kind === "raw") {
    ctx.rawClient(i.module, at.node, label, i.pkg, role.why);
    return;
  }
  ctx.cannotTell(
    i.module,
    at.node,
    `${constructed ? "new " : ""}${label}(…)`,
    role
      ? `\`${exported}\` from ${i.pkg} is ${constructed ? "constructed" : "called"} in a way its route does not use`
      : `the lint does not know whether \`${exported}\` from ${i.pkg} opens connections`,
  );
}

function checkSuperclassUse(
  ctx: RoutingContext,
  i: SdkImport,
  role: Role | undefined,
  exported: string,
  label: string,
  at: Visit,
  parent: Node,
): void {
  if (role?.kind === "inert" || (!role && !i.bundlesEgress)) return;
  if (role?.kind === "raw") {
    ctx.rawClient(i.module, at.node, label, i.pkg, role.why);
    return;
  }
  if (role?.kind !== "client" || role.call) {
    ctx.cannotTell(
      i.module,
      at.node,
      `class extends ${label}`,
      `the lint does not know \`${exported}\` from ${i.pkg} as a client class`,
    );
    return;
  }
  checkSubclass(ctx, i, parent, at.path.slice(0, -1), role, label);
}

/** A static member (`Anthropic.APIError`) read, called or constructed. */
function checkStaticMemberUse(
  ctx: RoutingContext,
  i: SdkImport,
  label: string,
  at: Visit,
  parent: Node,
): void {
  const member = parent.computed ? stringValue(parent.property) : ident(parent.property);
  const grand = at.path.at(-2);
  const invoked =
    (grand?.type === "NewExpression" || grand?.type === "CallExpression") &&
    grand.callee === parent;
  const sub = member === undefined ? undefined : i.sdk.role(member);
  if (sub?.kind === "inert") return;
  if (sub?.kind === "raw") {
    ctx.rawClient(i.module, parent, `${label}.${member}`, i.pkg, sub.why);
    return;
  }
  if (
    grand &&
    invoked &&
    sub?.kind === "client" &&
    (sub.call ? grand.type === "CallExpression" : grand.type === "NewExpression")
  ) {
    checkOptions(ctx, (grand.arguments as Node[])[sub.arg], sub.options, {
      module: i.module,
      path: at.path.slice(0, -1),
      label: `${sub.call ? "" : "new "}${label}.${member}(…)`,
      pkg: i.pkg,
      depth: 0,
    });
    return;
  }
  if (!invoked && sub === undefined && member !== undefined) return; // a static read
  if (sub === undefined && member !== undefined && !i.bundlesEgress) return;
  ctx.cannotTell(
    i.module,
    parent,
    `${label}.${member ?? "[…]"}`,
    `the lint does not follow this use of ${i.pkg}`,
  );
}

function checkValueUse(
  ctx: RoutingContext,
  i: SdkImport,
  role: Role | undefined,
  label: string,
  at: Visit,
): void {
  if (role?.kind === "inert") return;
  if (role?.kind === "raw") {
    ctx.rawClient(i.module, at.node, label, i.pkg, role.why);
    return;
  }
  if (!role && !i.bundlesEgress) return;
  ctx.cannotTell(
    i.module,
    at.node,
    label,
    `\`${label}\` from ${i.pkg} is used as a value (passed, returned, called or exported), so the lint cannot see where it is constructed; construct it where it is imported`,
  );
}

/** One use of an imported SDK binding. */
function checkUse(
  ctx: RoutingContext,
  i: SdkImport,
  imported: string,
  local: string,
  ref: Visit,
): void {
  const resolved = resolveNamespaceUse(ctx, i, imported, local, ref);
  if (!resolved) return;
  const { exported, at, label } = resolved;
  const role = i.sdk.role(exported);
  const parent = at.path.at(-1);
  const called = parent?.type === "CallExpression" && at.key === "callee";
  const constructed = parent?.type === "NewExpression" && at.key === "callee";
  if ((called || constructed) && parent) {
    checkInvokedUse(ctx, i, role, exported, label, at, parent, called, constructed);
    return;
  }
  if (
    (parent?.type === "ClassDeclaration" || parent?.type === "ClassExpression") &&
    at.key === "superClass"
  ) {
    checkSuperclassUse(ctx, i, role, exported, label, at, parent);
    return;
  }
  if (parent?.type === "MemberExpression" && at.key === "object") {
    checkStaticMemberUse(ctx, i, label, at, parent);
    return;
  }
  if (
    parent?.type === "BinaryExpression" &&
    parent.operator === "instanceof" &&
    at.key === "right"
  ) {
    return;
  }
  checkValueUse(ctx, i, role, label, at);
}

export function checkImport(ctx: RoutingContext, i: SdkImport): void {
  const { module, spec } = i;
  const program = module.parsed.program;
  for (const { node, source } of moduleRefs(program)) {
    if (source !== spec) continue;
    if (node.type !== "ImportDeclaration" || node.importKind === "type") {
      if (node.type === "ImportDeclaration") continue;
      ctx.cannotTell(
        module,
        node,
        i.pkg,
        "the lint follows only `import … from` bindings of a vendor SDK, not re-exports, `import = require()`, require() or import()",
      );
      continue;
    }
    for (const s of node.specifiers as Node[]) {
      if (s.importKind === "type") continue;
      const local = ident(s.local);
      if (!local) continue;
      for (const ref of references(program, local)) {
        checkUse(ctx, i, importedName(s), local, ref);
      }
    }
  }
}

/**
 * Every configUrlFetch call in the plugin's own code, wherever its result goes: the client must
 * be ctx.net. Its options do not change the route: every URL goes through the client, the
 * platform's own (`platform`) without `orgId`, so a `net.privateEndpoints` alias can admit it.
 */
export function checkConfigUrlFetchCalls(ctx: RoutingContext, module: OwnModule): void {
  const program = module.parsed.program;
  const uses: { callee: Node; path: Node[] }[] = [];
  for (const [name, refs] of referencesOf(program)) {
    for (const ref of refs) {
      const parent = ref.path.at(-1);
      if (
        parent?.type === "MemberExpression" &&
        ref.key === "object" &&
        ident(parent.property) === "configUrlFetch"
      ) {
        uses.push({ callee: parent, path: ref.path.slice(0, -1) });
      } else if (name === "configUrlFetch") {
        uses.push({ callee: ref.node, path: ref.path });
      }
    }
  }
  for (const { callee, path } of uses) {
    if (!ctx.isConfigUrlFetch(callee, path)) continue;
    const call = path.at(-1);
    if (call?.type !== "CallExpression" || call.callee !== callee) {
      ctx.cannotTell(module, callee, "configUrlFetch", "it is used other than by a direct call");
      continue;
    }
    const site: Site = {
      module,
      path,
      label: "configUrlFetch(…)",
      pkg: "@capybara-hq/plugin-sdk",
      depth: 0,
    };
    const [client] = call.arguments as Node[];
    if (client) judgeValue(ctx, "net", client, site);
    else ctx.cannotTell(module, call, "configUrlFetch(…)", "it is called without a client");
  }
}
