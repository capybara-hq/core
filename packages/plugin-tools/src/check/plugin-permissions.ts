import { dirname, resolve as resolvePath } from "node:path";
import {
  type Finding,
  isParseError,
  listSourceFiles,
  memberName,
  type Node,
  type ParsedFile,
  parseFile,
  stringValue,
  walk,
} from "./source.js";

export type { Finding };

const REVOCABLE_CAPABILITIES = ["kv", "lock", "bus", "queue", "outbox"] as const;
type RevocableCapability = (typeof REVOCABLE_CAPABILITIES)[number];

export const DYNAMIC_PERMISSION_MARKER = "capybara:allow-dynamic-permission";

const WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);

/** The expression under parentheses and TypeScript-only wrappers (`as`, `satisfies`, `!`). */
export function unwrap(n: Node): Node {
  let cur = n;
  while (WRAPPERS.has(cur.type)) cur = cur.expression as Node;
  return cur;
}

/** The static key of an object property (`a: …`, `"a": …`); undefined when computed. */
export const propName = (p: Node): string | undefined => {
  if (p.type !== "Property" || p.computed) return undefined;
  const k = p.key as Node;
  if (k.type === "Identifier") return k.name as string;
  if (k.type === "Literal" && typeof k.value === "string") return k.value;
  return undefined;
};

function prop(obj: Node, name: string): Node | undefined {
  for (const p of obj.properties as Node[]) if (propName(p) === name) return p;
  return undefined;
}

const isFn = (n: Node): boolean =>
  n.type === "ArrowFunctionExpression" ||
  n.type === "FunctionExpression" ||
  n.type === "FunctionDeclaration";

/** 文件级环境：同文件的 const 与函数，用于把标识符追到定义处。 */
function buildDecls(f: ParsedFile): Map<string, Node> {
  const decls = new Map<string, Node>();
  walk(f.program, (n) => {
    if (n.type === "VariableDeclarator") {
      const id = n.id as Node;
      if (id.type === "Identifier" && n.init) decls.set(id.name as string, n.init as Node);
    } else if (n.type === "FunctionDeclaration") {
      const id = n.id as Node | null;
      if (id) decls.set(id.name as string, n);
    }
  });
  return decls;
}

/** 追到字面量节点：直接写，或经本文件的 const 引用。 */
function resolve(n: Node, decls: Map<string, Node>): Node {
  let e = unwrap(n);
  for (let i = 0; i < 5 && e.type === "Identifier"; i++) {
    const init = decls.get(e.name as string);
    if (!init) break;
    e = unwrap(init);
  }
  return e;
}

/** Read a marker on the same line or alone on the preceding line. */
export function findMarker(f: ParsedFile, at: Node): { reason: string } | undefined {
  const first = f.lineOf(at.start);
  const last = f.lineOf(at.end);
  for (const c of f.comments) {
    if (c.type !== "Line") continue;
    const m = new RegExp(`^\\s*${DYNAMIC_PERMISSION_MARKER}(?:\\s+(.*\\S))?\\s*$`).exec(c.value);
    if (!m) continue;
    const line = f.lineOf(c.start);
    const ownLine = f.lineText(line).trimStart().startsWith("//");
    if (line === first || line === last || (line === first - 1 && ownLine)) {
      return { reason: m[1] ?? "" };
    }
  }
  return undefined;
}

interface Manifest {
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
function policyMode(opts: Node | undefined, decls: Map<string, Node>): boolean {
  const o = opts ? resolve(opts, decls) : undefined;
  if (o?.type !== "ObjectExpression") return false;
  const mode = prop(o, "mode")?.value as Node | undefined;
  return mode !== undefined && stringValue(resolve(mode, decls)) === "policy";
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
  if (pe?.type === "ObjectExpression") {
    const flag = (name: string): boolean => {
      const value = prop(pe, name)?.value as Node | undefined;
      if (!value) return false;
      const flag = resolve(value, decls);
      return (
        flag.value === true ||
        (flag.type === "ObjectExpression" && prop(flag, "purpose") !== undefined)
      );
    };
    for (const name of REVOCABLE_CAPABILITIES) if (flag(name)) revocable.add(name);
    m.secrets = flag("secrets");
    for (const list of ["secretsRawRead", "secretReferences", "credentialPlacements"] as const) {
      for (const row of declarations(prop(pe, list)?.value as Node | undefined, decls)) {
        if (row.type !== "ObjectExpression") continue;
        const name = stringValue(prop(row, list === "credentialPlacements" ? "id" : "name")?.value);
        if (name !== undefined) m[list].add(name);
      }
    }
    m.storage = flag("storage");
    // an empty list declares nothing (ctx.models is gated on at least one purpose)
    const models = prop(pe, "models");
    const me = models ? resolve(models.value as Node, decls) : undefined;
    m.models =
      me !== undefined && !(me.type === "ArrayExpression" && (me.elements as Node[]).length === 0);
    m.deviceAccess = prop(pe, "deviceAccess") !== undefined;
    m.triggers = prop(pe, "triggers") !== undefined;
    m.inbox = flag("inbox");
    const flagged = (key: string, flag: string): boolean => {
      const v = prop(pe, key);
      if (!v) return false;
      const o = resolve(v.value as Node, decls) as Node;
      const f = o.type === "ObjectExpression" ? prop(o, flag) : undefined;
      return !!f && (resolve(f.value as Node, decls) as Node).value === true;
    };
    m.agents = flagged("agents", "read");
    m.conversations = flagged("conversations", "subjects");
    m.people = flagged("people", "read");
    for (const t of strings(prop(pe, "tools")?.value as Node | undefined, decls)) m.tools.add(t);
    m.silentTools = strings(prop(pe, "silentTools")?.value as Node | undefined, decls);
    for (const h of strings(prop(pe, "hooks")?.value as Node | undefined, decls)) m.hooks.add(h);
    for (const h of strings(prop(pe, "policyHooks")?.value as Node | undefined, decls)) {
      m.policyHooks.add(h);
    }
    for (const c of strings(prop(pe, "setupChecks")?.value as Node | undefined, decls)) {
      m.setupChecks.add(c);
    }
    const ui = prop(pe, "ui");
    const ue = ui ? resolve(ui.value as Node, decls) : undefined;
    if (ue?.type === "ObjectExpression") {
      for (const list of ["views", "components"]) {
        for (const v of strings(prop(ue, list)?.value as Node | undefined, decls)) {
          m.uiViews.add(v);
          if (list === "components") m.uiComponents.add(v);
        }
      }
    }
    for (const route of declarations(prop(pe, "http")?.value as Node | undefined, decls)) {
      if (route.type !== "ObjectExpression") continue;
      const method = stringValue(prop(route, "method")?.value);
      const path = stringValue(prop(route, "path")?.value);
      if (method !== undefined && path !== undefined) m.http.add(`${method} ${path}`);
    }
  }
  for (const method of ["setup", "dispose"] as const) {
    const value = prop(obj, method)?.value as Node | undefined;
    if (!value) continue;
    const fn = resolve(value, decls);
    if (isFn(fn)) m[method] = fn;
  }
  return m;
}

interface Scope {
  file: ParsedFile;
  decls: Map<string, Node>;
  fn: Node;
  names: Set<string>;
  legacyChecks: boolean;
}

type SourceLookup = (path: string) => ParsedFile | undefined;

/** Resolve a directly exported function brought in by a relative named import. */
function importedHelper(file: ParsedFile, name: string, lookup: SourceLookup) {
  for (const statement of file.program.body as Node[]) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const specifier = stringValue(statement.source);
    if (!specifier?.startsWith("./") && !specifier?.startsWith("../")) continue;
    for (const spec of statement.specifiers as Node[]) {
      if (
        spec.type !== "ImportSpecifier" ||
        spec.importKind === "type" ||
        (spec.local as Node).name !== name
      ) {
        continue;
      }
      const path = resolvePath(dirname(file.file), specifier);
      const target = lookup(path) ?? lookup(path.replace(/\.js$/, ".ts")) ?? lookup(`${path}.ts`);
      if (!target) return undefined;
      const imported = (spec.imported as Node).name;
      for (const exported of target.program.body as Node[]) {
        if (exported.type !== "ExportNamedDeclaration") continue;
        const declaration = exported.declaration as Node | null;
        if (
          declaration?.type === "FunctionDeclaration" &&
          (declaration.id as Node)?.name === imported
        ) {
          return { file: target, fn: declaration };
        }
        if (declaration?.type !== "VariableDeclaration") continue;
        for (const binding of declaration.declarations as Node[]) {
          if ((binding.id as Node).name !== imported || !binding.init) continue;
          const fn = unwrap(binding.init as Node);
          if (isFn(fn)) return { file: target, fn };
        }
      }
    }
  }
  return undefined;
}

function scanContext(
  f: ParsedFile,
  m: Manifest,
  decls: Map<string, Node>,
  onTool?: (r: ToolRegistration) => void,
  onCall?: (area: string, method: string | undefined) => void,
  lookup?: SourceLookup,
): Finding[] {
  const out: Finding[] = [];
  /** 明确的违规：豁免注释不起作用。 */
  const add = (at: Node, rule: string, message: string): void => {
    out.push({ file: f.file, line: f.lineOf(at.start), rule, message });
  };
  /** 「无法静态确认」：只有这类可以用豁免注释放行（原因必填）。 */
  const dynamic = (at: Node, rule: string, what: string): void => {
    const marker = findMarker(f, at);
    if (marker?.reason) return;
    add(
      at,
      rule,
      marker
        ? `// ${DYNAMIC_PERMISSION_MARKER} must be followed by a reason (not empty)`
        : `Cannot statically confirm ${what}. Use a string literal (or a same-file const), or add // ${DYNAMIC_PERMISSION_MARKER} <reason>`,
    );
  };

  const reportedCapabilities = new Set<string>();
  const checkCapability = (file: ParsedFile, at: Node, name: string | undefined): void => {
    if (
      name === undefined ||
      !REVOCABLE_CAPABILITIES.some((capability) => capability === name) ||
      m.revocable.has(name)
    ) {
      return;
    }
    const key = `${file.file}:${at.start}:${name}`;
    if (reportedCapabilities.has(key)) return;
    reportedCapabilities.add(key);
    out.push({
      file: file.file,
      line: file.lineOf(at.start),
      rule: "capability-undeclared",
      message: `ctx.${name} is used but not declared; set permissions.${name} to true or add a bilingual purpose declaration in the extension manifest`,
    });
  };
  const checkPattern = (file: ParsedFile, pattern: Node): void => {
    if (pattern.type !== "ObjectPattern") return;
    for (const property of pattern.properties as Node[]) {
      checkCapability(file, property, propName(property));
    }
  };

  const queue: Scope[] = [];
  const seen = new Set<string>();
  const declarations = new Map([[f, decls]]);
  const enqueue = (
    file: ParsedFile,
    fn: Node,
    param: Node | undefined,
    legacyChecks: boolean,
  ): void => {
    const binding = param?.type === "AssignmentPattern" ? (param.left as Node) : param;
    if (!binding) return;
    if (binding.type === "ObjectPattern") {
      checkPattern(file, binding);
      return;
    }
    if (binding.type !== "Identifier") return;
    const key = `${file.file}:${fn.start}:${binding.name as string}:${legacyChecks}`;
    if (seen.has(key)) return;
    seen.add(key);
    let fileDecls = declarations.get(file);
    if (!fileDecls) {
      fileDecls = buildDecls(file);
      declarations.set(file, fileDecls);
    }
    queue.push({
      file,
      decls: fileDecls,
      fn,
      names: new Set([binding.name as string]),
      legacyChecks,
    });
  };
  for (const method of ["setup", "dispose"] as const) {
    const fn = m[method];
    const first = (fn?.params as Node[] | undefined)?.[0];
    if (!fn || !first) continue;
    enqueue(f, fn, first, method === "setup");
    const binding = first.type === "AssignmentPattern" ? (first.left as Node) : first;
    if (method === "setup" && binding.type === "ObjectPattern") {
      dynamic(binding, "perm-reserved", "platform access through a destructured setup parameter");
    }
  }

  while (queue.length > 0) {
    const { file, decls: fileDecls, fn, names, legacyChecks } = queue.shift() as Scope;
    const isCtx = (n: unknown): boolean => {
      const e = n ? unwrap(n as Node) : undefined;
      return e?.type === "Identifier" && names.has(e.name as string);
    };
    // Collect simple context aliases before checking member accesses.
    walk(fn.body, (n) => {
      if (n.type !== "VariableDeclarator" || !n.init || !isCtx(n.init)) return;
      const id = n.id as Node;
      if (id.type === "Identifier") {
        names.add(id.name as string);
      } else {
        checkPattern(file, id);
        if (legacyChecks) dynamic(n, "perm-reserved", "platform access through a destructured ctx");
      }
    });
    walk(fn.body, (n, parent) => {
      if (n.type === "CallExpression") {
        const callee = unwrap(n.callee as Node);
        const args = n.arguments as Node[];
        if (callee.type === "Identifier" && args.some(isCtx)) {
          const name = callee.name as string;
          const local = fileDecls.get(name);
          const target = local
            ? { file, fn: unwrap(local) }
            : lookup && importedHelper(file, name, lookup);
          if (target && isFn(target.fn)) {
            args.forEach((arg, i) => {
              if (isCtx(arg)) {
                enqueue(
                  target.file,
                  target.fn,
                  (target.fn.params as Node[])[i],
                  legacyChecks && target.file === f,
                );
              }
            });
          }
        }
        if (!legacyChecks) return;
        if (callee.type !== "MemberExpression") return;
        const method = memberName(callee);
        const obj = unwrap(callee.object as Node);
        if (obj.type !== "MemberExpression" || !isCtx(obj.object)) return;
        const area = memberName(obj);
        if (area !== undefined) onCall?.(area, method);
        if (
          area === "secrets" &&
          (method === "reference" || method === "get" || method === "configReference")
        ) {
          const field =
            method === "configReference"
              ? "credentialPlacements"
              : method === "reference"
                ? "secretReferences"
                : "secretsRawRead";
          const arg = args[method === "get" ? 1 : 0];
          const name = arg ? stringValue(resolve(arg, decls)) : undefined;
          if (m[field].size === 0 || (name !== undefined && !m[field].has(name))) {
            add(
              n,
              "perm-secrets",
              `ctx.secrets.${method} requires a named declaration in permissions.${field}`,
            );
          } else if (name === undefined) {
            dynamic(n, "perm-secrets", `the secret name supplied to ctx.secrets.${method}`);
          }
        } else if (area === "secrets" && method === "set") {
          if (!m.secrets) {
            add(n, "perm-secrets", "ctx.secrets.set requires permissions.secrets");
          }
        } else if (area === "http" && method === "registerRouter") {
          // the handler IDs are the object's keys: each must be a declared "METHOD path"
          const router = args[0] ? resolve(args[0], decls) : undefined;
          if (router?.type !== "ObjectExpression") {
            return dynamic(n, "perm-http", "the routes bound by ctx.http.registerRouter");
          }
          for (const entry of (router as Node & { properties: Node[] }).properties) {
            const p = entry as Node & { computed?: boolean; key?: Node };
            const key =
              p.type === "Property" && p.key
                ? p.computed
                  ? stringValue(resolve(p.key, decls))
                  : p.key.type === "Identifier"
                    ? undefined
                    : stringValue(p.key)
                : undefined;
            if (key === undefined) {
              dynamic(n, "perm-http", "the route key bound by ctx.http.registerRouter");
            } else if (!m.http.has(key)) {
              add(
                n,
                "perm-http",
                `Route "${key}" is not declared; add it to permissions.http ({ method, path, access }) in the extension manifest`,
              );
            }
          }
        } else if (area === "tools" && method === "register") {
          const spec = args[0] ? resolve(args[0], decls) : undefined;
          const nameProp = spec?.type === "ObjectExpression" ? prop(spec, "name") : undefined;
          const name = nameProp ? stringValue(resolve(nameProp.value as Node, decls)) : undefined;
          onTool?.({
            file: f.file,
            line: f.lineOf(n.start),
            extension: m.name,
            tool: name,
            allowed: !!findMarker(f, n)?.reason,
          });
          if (name === undefined) return dynamic(n, "perm-tools", "the tool name");
          if (!m.tools.has(name)) {
            add(
              n,
              "perm-tools",
              `Tool "${name}" is not declared; add it to permissions.tools in the extension manifest`,
            );
          }
        } else if (area === "ui" && (method === "view" || method === "action")) {
          const id = args[0] ? stringValue(resolve(args[0], decls)) : undefined;
          if (id === undefined) return dynamic(n, "perm-ui", `the ctx.ui.${method} id`);
          if (!m.uiViews.has(id)) {
            add(
              n,
              "perm-ui",
              `UI view "${id}" is not declared; add it to permissions.ui.views (or permissions.ui.components for a component) and ui in the extension manifest`,
            );
          }
        } else if (area === "ui" && method === "query") {
          const id = args[0] ? stringValue(resolve(args[0], decls)) : undefined;
          if (id === undefined) return dynamic(n, "perm-ui", "the ctx.ui.query id");
          if (!m.uiComponents.has(id)) {
            add(
              n,
              "perm-ui",
              `UI component "${id}" is not declared; ctx.ui.query takes a component id: add it to permissions.ui.components and ui in the extension manifest`,
            );
          }
        } else if (area === "setup" && method === "check") {
          const id = args[0] ? stringValue(resolve(args[0], decls)) : undefined;
          if (id === undefined) return dynamic(n, "perm-setup-check", "the ctx.setup.check id");
          if (!m.setupChecks.has(id)) {
            add(
              n,
              "perm-setup-check",
              `Setup check "${id}" is not declared; add it to permissions.setupChecks in the extension manifest`,
            );
          }
        } else if (area === "hooks" && method === "on") {
          const mount = args[0] ? stringValue(resolve(args[0], decls)) : undefined;
          if (mount === undefined) return dynamic(n, "perm-hooks", "the hook mount point");
          if (!m.hooks.has(mount)) {
            add(
              n,
              "perm-hooks",
              `Hook "${mount}" is not declared; add it to permissions.hooks in the extension manifest`,
            );
          } else if (policyMode(args[2], decls) && !m.policyHooks.has(mount)) {
            // a non-literal mode is left to the runtime check (ExtensionPermissionError)
            add(
              n,
              "perm-hooks",
              `Policy hook "${mount}" is not declared; add it to permissions.policyHooks in the extension manifest`,
            );
          }
        }
      } else if (n.type === "MemberExpression" && isCtx(n.object)) {
        const name = memberName(n);
        checkCapability(file, n, name);
        if (!legacyChecks) return;
        const unconfirmed = (rule: string, what: string) => dynamic(n, rule, what);
        if (name === undefined) return unconfirmed("perm-reserved", "a computed ctx member");
        if (name === "secrets") {
          const method = parent?.type === "MemberExpression" ? memberName(parent) : undefined;
          if (
            method === "get" ||
            method === "set" ||
            method === "reference" ||
            method === "configReference"
          )
            return;
          if (
            !m.secrets &&
            m.secretsRawRead.size === 0 &&
            m.secretReferences.size === 0 &&
            m.credentialPlacements.size === 0
          ) {
            add(
              n,
              "perm-secrets",
              "ctx.secrets requires permissions.secrets, permissions.secretsRawRead, permissions.secretReferences or permissions.credentialPlacements",
            );
          }
        } else if (name === "storage") {
          if (!m.storage) {
            add(
              n,
              "perm-storage",
              "ctx.storage is used but not declared; set permissions.storage to true in the extension manifest",
            );
          }
        } else if (name === "models") {
          if (!m.models) {
            add(
              n,
              "perm-models",
              "ctx.models is used but not declared; declare its purposes in permissions.models in the extension manifest",
            );
          }
        } else if (name === "deviceAccess") {
          if (!m.deviceAccess) {
            add(
              n,
              "perm-device-access",
              "ctx.deviceAccess is used but not declared; list its services in permissions.deviceAccess in the extension manifest",
            );
          }
        } else if (name === "triggers") {
          if (!m.triggers) {
            add(
              n,
              "perm-triggers",
              "ctx.triggers is used but not declared; list the event types it emits in permissions.triggers.emit in the extension manifest",
            );
          }
        } else if (name === "agents") {
          if (!m.agents) {
            add(
              n,
              "perm-agents",
              "ctx.agents is used but not declared; set permissions.agents: { read: true } in the extension manifest",
            );
          }
        } else if (name === "conversations") {
          // a conversation-target@1 provider uses the external-conversation methods without it
          if (!m.conversations && !m.caps.has("conversation-target@1")) {
            add(
              n,
              "perm-conversations",
              "ctx.conversations is used but not declared; set permissions.conversations: { subjects: true } in the extension manifest",
            );
          }
        } else if (name === "people") {
          if (!m.people) {
            add(
              n,
              "perm-people",
              "ctx.people is used but not declared; set permissions.people: { read: true } in the extension manifest",
            );
          }
        } else if (name === "inbox") {
          if (!m.inbox) {
            add(
              n,
              "perm-inbox",
              "ctx.inbox is used but not declared; set permissions.inbox: true in the extension manifest",
            );
          }
        } else if (name === "extensionPoints") {
          add(
            n,
            "perm-extension-point",
            "The kernel brokers extension points; use the matching ctx API",
          );
        } else if (
          name === "http" ||
          name === "tools" ||
          name === "ui" ||
          name === "hooks" ||
          name === "setup"
        ) {
          // Only the supported registration and ctx methods can be confirmed.
          // ctx.ui.view|action|query|invalidate|verifyEmbedToken can be confirmed; other spellings cannot
          // (likewise only ctx.hooks.on and ctx.setup.check are confirmable)
          const rule =
            name === "http"
              ? "perm-http"
              : name === "tools"
                ? "perm-tools"
                : name === "ui"
                  ? "perm-ui"
                  : name === "hooks"
                    ? "perm-hooks"
                    : "perm-setup-check";
          const outer = parent;
          const ok =
            outer?.type === "MemberExpression" &&
            outer.object === n &&
            ((name === "http" && memberName(outer) === "registerRouter") ||
              (name === "tools" && memberName(outer) === "register") ||
              (name === "hooks" && memberName(outer) === "on") ||
              (name === "setup" && memberName(outer) === "check") ||
              (name === "ui" &&
                ["view", "action", "query", "invalidate", "verifyEmbedToken"].includes(
                  memberName(outer) ?? "",
                )));
          if (!ok) unconfirmed(rule, `how ctx.${name} is used`);
        }
      }
    });
  }
  return out;
}

function visitManifests(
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

/** The names in static silent-tool declarations, with the manifest location for warnings. */
export function silentToolDeclarations(f: ParsedFile): { name: string; line: number }[] {
  const out: { name: string; line: number }[] = [];
  visitManifests(f, (manifest, _decls, node) => {
    for (const name of manifest.silentTools) out.push({ name, line: f.lineOf(node.start) });
  });
  return out;
}

function scanFile(
  f: ParsedFile,
  onTool?: (r: ToolRegistration) => void,
  onCall?: (area: string, method: string | undefined) => void,
  lookup?: SourceLookup,
): Finding[] {
  const out: Finding[] = [];
  visitManifests(f, (manifest, decls) => {
    out.push(...scanContext(f, manifest, decls, onTool, onCall, lookup));
  });
  return out;
}

/**
 * 插件权限静态检查（AST）：把 setup(ctx) 里对平台能力的访问与 defineExtension 清单比对。规则：
 * - perm-secrets: a secret operation is missing its write, raw-read, or reference declaration;
 * - perm-http: a key of ctx.http.registerRouter ("METHOD path") is not in permissions.http;
 * - perm-tools：ctx.tools.register({ name }) 的名字不在 permissions.tools 里；
 * - perm-extension-point: direct extension point access was removed;
 * - perm-ui: the id of ctx.ui.view|action(id) is in neither permissions.ui.views nor
 *   permissions.ui.components, or the id of ctx.ui.query(id) is not in permissions.ui.components;
 * - perm-storage：用了 ctx.storage 而 permissions.storage 不是 true；
 * - perm-hooks: the mount point of ctx.hooks.on(mount, …) is not in permissions.hooks (the mount
 *   point must be a string literal or a same-file const, like the names below), or the options are
 *   `{ mode: "policy" }` and the mount point is not in permissions.policyHooks;
 * - perm-setup-check: the id of ctx.setup.check(id, …) is not in permissions.setupChecks (a string
 *   literal or same-file const, like the names below);
 * - perm-models: ctx.models is used but permissions.models is not declared (the purposes it may use
 *   are checked at run time);
 * - perm-device-access: ctx.deviceAccess is used but permissions.deviceAccess is not declared (the
 *   services it may use are checked at run time);
 * - perm-triggers: ctx.triggers is used but permissions.triggers is not declared (the event types
 *   it may emit are checked at run time);
 * - perm-inbox: ctx.inbox is used but permissions.inbox is not `true`;
 * - perm-agents / perm-conversations / perm-people: ctx.agents, ctx.conversations or ctx.people is
 *   used but permissions.agents is not `{ read: true }`, permissions.conversations is not
 *   `{ subjects: true }` or permissions.people is not `{ read: true }`;
 * - capability-undeclared: ctx.kv, ctx.lock, ctx.bus, ctx.queue or ctx.outbox without its manifest flag;
 * - perm-reserved: platform access that cannot be confirmed (a destructured ctx, a computed member).
 * 路由路径、工具名、能力 ref、界面 id 须是字符串字面量或本文件的 const；动态的写法报「无法静态确认」，
 * 豁免：`// capybara:allow-dynamic-permission <原因>`（行尾或紧邻上一行，原因必填）。
 * The scanner follows context aliases and positional arguments to local functions. The
 * revocable-capability rule also follows named relative function imports and scans dispose.
 * Dynamic manifest values, reassignment and context carried inside objects require review and
 * runtime enforcement. The scan covers non-test source files in the given directories.
 */
export function checkPluginPermissions(pluginDirs: string[]): Finding[] {
  const findings: Finding[] = [];
  for (const dir of pluginDirs) {
    const sources = new Map<string, ParsedFile>();
    for (const { file, isTest } of listSourceFiles(dir)) {
      if (isTest) continue;
      const parsed = parseFile(file);
      if (isParseError(parsed)) findings.push(parsed);
      else sources.set(resolvePath(file), parsed);
    }
    for (const parsed of sources.values()) {
      findings.push(
        ...scanFile(parsed, undefined, undefined, (path) => sources.get(path)).sort(
          (a, b) => a.file.localeCompare(b.file) || a.line - b.line,
        ),
      );
    }
  }
  return findings;
}

/**
 * Every `ctx.tools.register({ name })` of the non-test sources under `pluginDirs`, found by the
 * same scanner as {@link checkPluginPermissions} (so it follows ctx aliases and same-file helpers).
 * Unparseable files are skipped here; the permissions check reports them.
 */
export function findToolRegistrations(pluginDirs: string[]): ToolRegistration[] {
  const out: ToolRegistration[] = [];
  for (const dir of pluginDirs) {
    for (const { file, isTest } of listSourceFiles(dir)) {
      if (isTest) continue;
      const parsed = parseFile(file);
      if (isParseError(parsed)) continue;
      scanFile(parsed, (r) => out.push(r));
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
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

/**
 * Which of `ctx.tools.register`, `ctx.ui.view|action|query` and `ctx.hooks.on` the non-test sources
 * under `pluginDir` call, found by the same scanner as {@link checkPluginPermissions}.
 */
export function findCtxCalls(pluginDir: string): CtxCalls {
  const out: CtxCalls = { tools: false, ui: false, hooks: false };
  for (const { file, isTest } of listSourceFiles(pluginDir)) {
    if (isTest) continue;
    const parsed = parseFile(file);
    if (isParseError(parsed)) continue;
    scanFile(parsed, undefined, (area, method) => {
      if (area === "tools" && method === "register") out.tools = true;
      else if (area === "ui" && ["view", "action", "query"].includes(method ?? "")) out.ui = true;
      else if (area === "hooks" && method === "on") out.hooks = true;
    });
  }
  return out;
}
