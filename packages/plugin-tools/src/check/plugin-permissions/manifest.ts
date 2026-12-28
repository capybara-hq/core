import { type Node, type ParsedFile, stringValue, walk } from "../source.js";
import { buildDecls, isFn, prop, resolve, unwrap } from "./ast.js";

export const REVOCABLE_CAPABILITIES = ["kv", "lock", "bus", "queue", "outbox"] as const;
export type RevocableCapability = (typeof REVOCABLE_CAPABILITIES)[number];

export interface Manifest {
  revocable: ReadonlySet<string>;
  secrets: boolean;
  secretsRawRead: Set<string>;
  secretReferences: Set<string>;
  credentialPlacements: Set<string>;
  http: Set<string>;
  tools: Set<string>;
  silentTools: string[];
  /**
   * permissions.ui.views and permissions.ui.components: ctx.ui.view / action may only use these
   * ids (a component may have a server view, client extensions spec §5.2).
   */
  uiViews: Set<string>;
  /** permissions.ui.components: ctx.ui.query may only use these ids. */
  uiComponents: Set<string>;
  /** permissions.hooks: ctx.hooks.on may only use these mount points. */
  hooks: Set<string>;
  /** permissions.policyHooks: `mode: "policy"` only on these mount points (M-1). */
  policyHooks: Set<string>;
  /** permissions.setupChecks: ctx.setup.check may only use these ids. */
  setupChecks: Set<string>;
  caps: Set<string>;
  storage: boolean;
  models: boolean;
  /** permissions.deviceAccess is declared (the services it may use are checked at run time). */
  deviceAccess: boolean;
  /** permissions.triggers is declared (the event types it may emit are checked at run time). */
  triggers: boolean;
  /** permissions.inbox is declared (`true`). */
  inbox: boolean;
  /** permissions.agents is declared as `{ read: true }`. */
  agents: boolean;
  /** permissions.conversations is declared as `{ subjects: true }`. */
  conversations: boolean;
  /** permissions.people is declared as `{ read: true }`. */
  people: boolean;
  /** The literal extension name, when it is one. */
  name: string | undefined;
  setup: Node | undefined;
  dispose: Node | undefined;
}

/** A `ctx.tools.register({ name })` call found in an extension's setup. */
export interface ToolRegistration {
  file: string;
  line: number;
  /** The extension name of the enclosing defineExtension (undefined: not a literal). */
  extension: string | undefined;
  /** The tool name (undefined: not a literal or same-file const). */
  tool: string | undefined;
  /** The call carries a `capybara:allow-dynamic-permission <reason>` marker. */
  allowed: boolean;
}

/** The `ctx.<area>.<method>` calls an extension's setup makes (see {@link findCtxCalls}). */
export interface CtxCalls {
  /** `ctx.tools.register` is called. */
  tools: boolean;
  /** `ctx.ui.view`, `ctx.ui.action` or `ctx.ui.query` is called. */
  ui: boolean;
  /** `ctx.hooks.on` is called. */
  hooks: boolean;
}

function arrayMembers(n: Node | undefined, decls: Map<string, Node>): Node[] {
  if (!n) return [];
  const e = resolve(n, decls);
  if (e.type !== "ArrayExpression") return [];
  return (e.elements as (Node | null)[]).flatMap((element) =>
    element ? [resolve(element, decls)] : [],
  );
}

/** Read bare declarations and the exact members of inline purpose rows. */
function declarations(n: Node | undefined, decls: Map<string, Node>): Node[] {
  return arrayMembers(n, decls).flatMap((row) => {
    if (row.type !== "ObjectExpression") return [row];
    const covers = prop(row, "covers");
    const value = prop(row, "value");
    if (covers) return arrayMembers(covers.value as Node, decls);
    if (value) return [resolve(value.value as Node, decls)];
    return [row];
  });
}

const strings = (n: Node | undefined, decls: Map<string, Node>): string[] =>
  declarations(n, decls).flatMap((row) => {
    const value = stringValue(row);
    return value === undefined ? [] : [value];
  });

/** Whether hook options are statically `{ mode: "policy" }` (object literal or same-file const). */
export function policyMode(opts: Node | undefined, decls: Map<string, Node>): boolean {
  const o = opts ? resolve(opts, decls) : undefined;
  if (o?.type !== "ObjectExpression") return false;
  const mode = prop(o, "mode")?.value as Node | undefined;
  return mode !== undefined && stringValue(resolve(mode, decls)) === "policy";
}

function readPermissionFlag(pe: Node, name: string, decls: Map<string, Node>): boolean {
  const value = prop(pe, name)?.value as Node | undefined;
  if (!value) return false;
  const resolved = resolve(value, decls);
  return (
    resolved.value === true ||
    (resolved.type === "ObjectExpression" && prop(resolved, "purpose") !== undefined)
  );
}

function readNestedFlag(pe: Node, key: string, flag: string, decls: Map<string, Node>): boolean {
  const v = prop(pe, key);
  if (!v) return false;
  const o = resolve(v.value as Node, decls) as Node;
  const f = o.type === "ObjectExpression" ? prop(o, flag) : undefined;
  return !!f && (resolve(f.value as Node, decls) as Node).value === true;
}

function addNamedDeclarations(
  target: Set<string>,
  node: Node | undefined,
  keyField: string,
  decls: Map<string, Node>,
): void {
  for (const row of declarations(node, decls)) {
    if (row.type !== "ObjectExpression") continue;
    const name = stringValue(prop(row, keyField)?.value);
    if (name !== undefined) target.add(name);
  }
}

function readUiPermissions(pe: Node, decls: Map<string, Node>, m: Manifest): void {
  const ui = prop(pe, "ui");
  const ue = ui ? resolve(ui.value as Node, decls) : undefined;
  if (ue?.type !== "ObjectExpression") return;
  for (const list of ["views", "components"]) {
    for (const v of strings(prop(ue, list)?.value as Node | undefined, decls)) {
      m.uiViews.add(v);
      if (list === "components") m.uiComponents.add(v);
    }
  }
}

function readHttpPermissions(pe: Node, decls: Map<string, Node>, m: Manifest): void {
  for (const route of declarations(prop(pe, "http")?.value as Node | undefined, decls)) {
    if (route.type !== "ObjectExpression") continue;
    const method = stringValue(prop(route, "method")?.value);
    const path = stringValue(prop(route, "path")?.value);
    if (method !== undefined && path !== undefined) m.http.add(`${method} ${path}`);
  }
}

function readPermissions(
  pe: Node,
  decls: Map<string, Node>,
  m: Manifest,
  revocable: Set<RevocableCapability>,
): void {
  for (const name of REVOCABLE_CAPABILITIES) {
    if (readPermissionFlag(pe, name, decls)) revocable.add(name);
  }
  m.secrets = readPermissionFlag(pe, "secrets", decls);
  addNamedDeclarations(
    m.secretsRawRead,
    prop(pe, "secretsRawRead")?.value as Node | undefined,
    "name",
    decls,
  );
  addNamedDeclarations(
    m.secretReferences,
    prop(pe, "secretReferences")?.value as Node | undefined,
    "name",
    decls,
  );
  addNamedDeclarations(
    m.credentialPlacements,
    prop(pe, "credentialPlacements")?.value as Node | undefined,
    "id",
    decls,
  );
  m.storage = readPermissionFlag(pe, "storage", decls);
  // an empty list declares nothing (ctx.models is gated on at least one purpose)
  const models = prop(pe, "models");
  const me = models ? resolve(models.value as Node, decls) : undefined;
  m.models =
    me !== undefined && !(me.type === "ArrayExpression" && (me.elements as Node[]).length === 0);
  m.deviceAccess = prop(pe, "deviceAccess") !== undefined;
  m.triggers = prop(pe, "triggers") !== undefined;
  m.inbox = readPermissionFlag(pe, "inbox", decls);
  m.agents = readNestedFlag(pe, "agents", "read", decls);
  m.conversations = readNestedFlag(pe, "conversations", "subjects", decls);
  m.people = readNestedFlag(pe, "people", "read", decls);
  for (const t of strings(prop(pe, "tools")?.value as Node | undefined, decls)) m.tools.add(t);
  m.silentTools = strings(prop(pe, "silentTools")?.value as Node | undefined, decls);
  for (const h of strings(prop(pe, "hooks")?.value as Node | undefined, decls)) m.hooks.add(h);
  for (const h of strings(prop(pe, "policyHooks")?.value as Node | undefined, decls)) {
    m.policyHooks.add(h);
  }
  for (const c of strings(prop(pe, "setupChecks")?.value as Node | undefined, decls)) {
    m.setupChecks.add(c);
  }
  readUiPermissions(pe, decls, m);
  readHttpPermissions(pe, decls, m);
}

function readManifest(obj: Node, decls: Map<string, Node>): Manifest {
  const revocable = new Set<RevocableCapability>();
  const m: Manifest = {
    revocable,
    secrets: false,
    secretsRawRead: new Set(),
    secretReferences: new Set(),
    credentialPlacements: new Set(),
    http: new Set(),
    tools: new Set(),
    silentTools: [],
    uiViews: new Set(),
    uiComponents: new Set(),
    hooks: new Set(),
    policyHooks: new Set(),
    setupChecks: new Set(),
    caps: new Set(),
    storage: false,
    models: false,
    deviceAccess: false,
    triggers: false,
    inbox: false,
    agents: false,
    conversations: false,
    people: false,
    name: stringValue(
      prop(obj, "name")?.value ? resolve(prop(obj, "name")?.value as Node, decls) : undefined,
    ),
    setup: undefined,
    dispose: undefined,
  };
  for (const point of strings(prop(obj, "provides")?.value as Node | undefined, decls)) {
    m.caps.add(point);
  }
  const perm = prop(obj, "permissions");
  const pe = perm ? resolve(perm.value as Node, decls) : undefined;
  if (pe?.type === "ObjectExpression") readPermissions(pe, decls, m, revocable);
  const setupVal = prop(obj, "setup")?.value as Node | undefined;
  if (setupVal) {
    const fn = resolve(setupVal, decls);
    if (isFn(fn)) m.setup = fn;
  }
  const disposeVal = prop(obj, "dispose")?.value as Node | undefined;
  if (disposeVal) {
    const fn = resolve(disposeVal, decls);
    if (isFn(fn)) m.dispose = fn;
  }
  return m;
}

export function visitManifests(
  f: ParsedFile,
  visit: (manifest: Manifest, decls: Map<string, Node>, node: Node) => void,
): void {
  const decls = buildDecls(f);
  walk(f.program, (n) => {
    if (n.type !== "CallExpression") return;
    const callee = unwrap(n.callee as Node);
    if (callee.type !== "Identifier" || callee.name !== "defineExtension") return;
    const arg = (n.arguments as Node[])[0];
    const obj = arg ? resolve(arg, decls) : undefined;
    if (obj?.type !== "ObjectExpression") return;
    visit(readManifest(obj, decls), decls, obj);
  });
}
