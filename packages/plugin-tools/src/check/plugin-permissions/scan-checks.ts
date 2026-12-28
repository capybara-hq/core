import { memberName, type Node, type ParsedFile, stringValue } from "../source.js";
import { findMarker, prop, resolve, unwrap } from "./ast.js";
import { type Manifest, policyMode, type ToolRegistration } from "./manifest.js";

export interface ScanHelpers {
  file: ParsedFile;
  decls: Map<string, Node>;
  manifest: Manifest;
  add: (at: Node, rule: string, message: string) => void;
  dynamic: (at: Node, rule: string, what: string) => void;
  onTool?: ((r: ToolRegistration) => void) | undefined;
  onCall?: ((area: string, method: string | undefined) => void) | undefined;
}

function secretPermissionTarget(
  m: Manifest,
  method: "reference" | "get" | "configReference",
): { field: string; declared: ReadonlySet<string> } {
  switch (method) {
    case "configReference":
      return { field: "credentialPlacements", declared: m.credentialPlacements };
    case "reference":
      return { field: "secretReferences", declared: m.secretReferences };
    case "get":
      return { field: "secretsRawRead", declared: m.secretsRawRead };
  }
}

function checkSecretsCall(h: ScanHelpers, n: Node, method: string | undefined, args: Node[]): void {
  if (method === "reference" || method === "get" || method === "configReference") {
    const { field, declared } = secretPermissionTarget(h.manifest, method);
    const arg = args[method === "get" ? 1 : 0];
    const name = arg ? stringValue(resolve(arg, h.decls)) : undefined;
    if (declared.size === 0 || (name !== undefined && !declared.has(name))) {
      h.add(
        n,
        "perm-secrets",
        `ctx.secrets.${method} requires a named declaration in permissions.${field}`,
      );
    } else if (name === undefined) {
      h.dynamic(n, "perm-secrets", `the secret name supplied to ctx.secrets.${method}`);
    }
  } else if (method === "set" && !h.manifest.secrets) {
    h.add(n, "perm-secrets", "ctx.secrets.set requires permissions.secrets");
  }
}

function routerEntryKey(entry: Node, decls: Map<string, Node>): string | undefined {
  const p = entry as Node & { computed?: boolean; key?: Node };
  if (p.type !== "Property" || !p.key) return undefined;
  if (p.computed) return stringValue(resolve(p.key, decls));
  if (p.key.type === "Identifier") return undefined;
  return stringValue(p.key);
}

function checkHttpRegisterRouter(h: ScanHelpers, n: Node, args: Node[]): void {
  // the handler IDs are the object's keys: each must be a declared "METHOD path"
  const router = args[0] ? resolve(args[0], h.decls) : undefined;
  if (router?.type !== "ObjectExpression") {
    h.dynamic(n, "perm-http", "the routes bound by ctx.http.registerRouter");
    return;
  }
  for (const entry of (router as Node & { properties: Node[] }).properties) {
    const key = routerEntryKey(entry, h.decls);
    if (key === undefined) {
      h.dynamic(n, "perm-http", "the route key bound by ctx.http.registerRouter");
    } else if (!h.manifest.http.has(key)) {
      h.add(
        n,
        "perm-http",
        `Route "${key}" is not declared; add it to permissions.http ({ method, path, access }) in the extension manifest`,
      );
    }
  }
}

function checkToolsRegister(h: ScanHelpers, n: Node, args: Node[]): void {
  const spec = args[0] ? resolve(args[0], h.decls) : undefined;
  const nameProp = spec?.type === "ObjectExpression" ? prop(spec, "name") : undefined;
  const name = nameProp ? stringValue(resolve(nameProp.value as Node, h.decls)) : undefined;
  h.onTool?.({
    file: h.file.file,
    line: h.file.lineOf(n.start),
    extension: h.manifest.name,
    tool: name,
    allowed: !!findMarker(h.file, n)?.reason,
  });
  if (name === undefined) {
    h.dynamic(n, "perm-tools", "the tool name");
    return;
  }
  if (!h.manifest.tools.has(name)) {
    h.add(
      n,
      "perm-tools",
      `Tool "${name}" is not declared; add it to permissions.tools in the extension manifest`,
    );
  }
}

function checkUiCall(h: ScanHelpers, n: Node, method: string | undefined, args: Node[]): void {
  if (method === "view" || method === "action") {
    const id = args[0] ? stringValue(resolve(args[0], h.decls)) : undefined;
    if (id === undefined) {
      h.dynamic(n, "perm-ui", `the ctx.ui.${method} id`);
      return;
    }
    if (!h.manifest.uiViews.has(id)) {
      h.add(
        n,
        "perm-ui",
        `UI view "${id}" is not declared; add it to permissions.ui.views (or permissions.ui.components for a component) and ui in the extension manifest`,
      );
    }
  } else if (method === "query") {
    const id = args[0] ? stringValue(resolve(args[0], h.decls)) : undefined;
    if (id === undefined) {
      h.dynamic(n, "perm-ui", "the ctx.ui.query id");
      return;
    }
    if (!h.manifest.uiComponents.has(id)) {
      h.add(
        n,
        "perm-ui",
        `UI component "${id}" is not declared; ctx.ui.query takes a component id: add it to permissions.ui.components and ui in the extension manifest`,
      );
    }
  }
}

function checkSetupCheckCall(h: ScanHelpers, n: Node, args: Node[]): void {
  const id = args[0] ? stringValue(resolve(args[0], h.decls)) : undefined;
  if (id === undefined) {
    h.dynamic(n, "perm-setup-check", "the ctx.setup.check id");
    return;
  }
  if (!h.manifest.setupChecks.has(id)) {
    h.add(
      n,
      "perm-setup-check",
      `Setup check "${id}" is not declared; add it to permissions.setupChecks in the extension manifest`,
    );
  }
}

function checkHooksOnCall(h: ScanHelpers, n: Node, args: Node[]): void {
  const mount = args[0] ? stringValue(resolve(args[0], h.decls)) : undefined;
  if (mount === undefined) {
    h.dynamic(n, "perm-hooks", "the hook mount point");
    return;
  }
  if (!h.manifest.hooks.has(mount)) {
    h.add(
      n,
      "perm-hooks",
      `Hook "${mount}" is not declared; add it to permissions.hooks in the extension manifest`,
    );
  } else if (policyMode(args[2], h.decls) && !h.manifest.policyHooks.has(mount)) {
    // a non-literal mode is left to the runtime check (ExtensionPermissionError)
    h.add(
      n,
      "perm-hooks",
      `Policy hook "${mount}" is not declared; add it to permissions.policyHooks in the extension manifest`,
    );
  }
}

export function checkCtxCall(
  h: ScanHelpers,
  n: Node,
  callee: Node,
  args: Node[],
  isCtx: (node: unknown) => boolean,
): void {
  if (callee.type !== "MemberExpression") return;
  const method = memberName(callee);
  const obj = unwrap(callee.object as Node);
  if (obj.type !== "MemberExpression" || !isCtx(obj.object)) return;
  const area = memberName(obj);
  if (area !== undefined) h.onCall?.(area, method);
  if (area === "secrets") checkSecretsCall(h, n, method, args);
  else if (area === "http" && method === "registerRouter") checkHttpRegisterRouter(h, n, args);
  else if (area === "tools" && method === "register") checkToolsRegister(h, n, args);
  else if (area === "ui") checkUiCall(h, n, method, args);
  else if (area === "setup" && method === "check") checkSetupCheckCall(h, n, args);
  else if (area === "hooks" && method === "on") checkHooksOnCall(h, n, args);
}

const CONFIRMABLE_AREA_RULES: ReadonlyMap<string, string> = new Map([
  ["http", "perm-http"],
  ["tools", "perm-tools"],
  ["ui", "perm-ui"],
  ["hooks", "perm-hooks"],
  ["setup", "perm-setup-check"],
]);

const UI_CONFIRMABLE_METHODS = new Set([
  "view",
  "action",
  "query",
  "invalidate",
  "verifyEmbedToken",
]);

function isConfirmableOuterCall(name: string, n: Node, parent: Node | undefined): boolean {
  if (parent?.type !== "MemberExpression" || parent.object !== n) return false;
  const outerMethod = memberName(parent);
  switch (name) {
    case "http":
      return outerMethod === "registerRouter";
    case "tools":
      return outerMethod === "register";
    case "hooks":
      return outerMethod === "on";
    case "setup":
      return outerMethod === "check";
    case "ui":
      return outerMethod !== undefined && UI_CONFIRMABLE_METHODS.has(outerMethod);
    default:
      return false;
  }
}

function checkSecretsMember(h: ScanHelpers, n: Node, parent: Node | undefined): void {
  const method = parent?.type === "MemberExpression" ? memberName(parent) : undefined;
  if (
    method === "get" ||
    method === "set" ||
    method === "reference" ||
    method === "configReference"
  ) {
    return;
  }
  const m = h.manifest;
  if (
    !m.secrets &&
    m.secretsRawRead.size === 0 &&
    m.secretReferences.size === 0 &&
    m.credentialPlacements.size === 0
  ) {
    h.add(
      n,
      "perm-secrets",
      "ctx.secrets requires permissions.secrets, permissions.secretsRawRead, permissions.secretReferences or permissions.credentialPlacements",
    );
  }
}

function checkSimplePermissionMember(h: ScanHelpers, n: Node, name: string): boolean {
  const m = h.manifest;
  switch (name) {
    case "storage":
      if (!m.storage) {
        h.add(
          n,
          "perm-storage",
          "ctx.storage is used but not declared; set permissions.storage to true in the extension manifest",
        );
      }
      return true;
    case "models":
      if (!m.models) {
        h.add(
          n,
          "perm-models",
          "ctx.models is used but not declared; declare its purposes in permissions.models in the extension manifest",
        );
      }
      return true;
    case "deviceAccess":
      if (!m.deviceAccess) {
        h.add(
          n,
          "perm-device-access",
          "ctx.deviceAccess is used but not declared; list its services in permissions.deviceAccess in the extension manifest",
        );
      }
      return true;
    case "triggers":
      if (!m.triggers) {
        h.add(
          n,
          "perm-triggers",
          "ctx.triggers is used but not declared; list the event types it emits in permissions.triggers.emit in the extension manifest",
        );
      }
      return true;
    case "agents":
      if (!m.agents) {
        h.add(
          n,
          "perm-agents",
          "ctx.agents is used but not declared; set permissions.agents: { read: true } in the extension manifest",
        );
      }
      return true;
    case "conversations":
      // a conversation-target@1 provider uses the external-conversation methods without it
      if (!m.conversations && !m.caps.has("conversation-target@1")) {
        h.add(
          n,
          "perm-conversations",
          "ctx.conversations is used but not declared; set permissions.conversations: { subjects: true } in the extension manifest",
        );
      }
      return true;
    case "people":
      if (!m.people) {
        h.add(
          n,
          "perm-people",
          "ctx.people is used but not declared; set permissions.people: { read: true } in the extension manifest",
        );
      }
      return true;
    case "inbox":
      if (!m.inbox) {
        h.add(
          n,
          "perm-inbox",
          "ctx.inbox is used but not declared; set permissions.inbox: true in the extension manifest",
        );
      }
      return true;
    case "extensionPoints":
      h.add(
        n,
        "perm-extension-point",
        "The kernel brokers extension points; use the matching ctx API",
      );
      return true;
    default:
      return false;
  }
}

export function checkCtxMember(
  h: ScanHelpers,
  n: Node,
  parent: Node | null | undefined,
  name: string | undefined,
): void {
  const parentNode = parent ?? undefined;
  if (name === undefined) {
    h.dynamic(n, "perm-reserved", "a computed ctx member");
    return;
  }
  if (name === "secrets") {
    checkSecretsMember(h, n, parentNode);
    return;
  }
  if (checkSimplePermissionMember(h, n, name)) return;
  const confirmRule = CONFIRMABLE_AREA_RULES.get(name);
  if (confirmRule !== undefined) {
    // Only the supported registration and ctx methods can be confirmed.
    // ctx.ui.view|action|query|invalidate|verifyEmbedToken can be confirmed; other spellings cannot
    // (likewise only ctx.hooks.on and ctx.setup.check are confirmable)
    if (!isConfirmableOuterCall(name, n, parentNode)) {
      h.dynamic(n, confirmRule, `how ctx.${name} is used`);
    }
  }
}
