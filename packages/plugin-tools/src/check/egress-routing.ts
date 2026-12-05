import { propName, unwrap } from "./plugin-permissions.js";
import type { Finding, Node, ParsedFile } from "./source.js";
import { stringValue } from "./source.js";

/**
 * How the egress lint judges vendor SDKs that can be routed through ctx.net (plan P1.2b routes):
 * not by scanning their bundled transport code, but by how the plugin's own code calls them.
 *
 * A route holds only when the lint can see its value: the transport option is set inline or through
 * a `const`, to `ctx.net.fetch` (where `ctx` is the `setup` parameter or an `ExtensionContext`), to a
 * function or object the plugin defines, or to `configUrlFetch(<ctx.net>, { url, platform, orgId })`
 * (every branch of it goes through ctx.net: the platform's own URL without `orgId`). Options
 * passed through parameters are followed to every call site in the plugin; an options object or
 * parameter that is changed, passed elsewhere or read through an accessor is not trusted. Every raw
 * primitive in the plugin's own code is found by the plain scan, so a function the plugin writes can
 * only reach the network through ctx.net or a dependency the lint reports on its own. Whatever the
 * lint cannot follow is a finding that says why.
 */

/** How the value of one option is judged. */
type Judge =
  /** A fetch function: `ctx.net.fetch`, plugin code, or configUrlFetch over ctx.net. */
  | "fetch"
  /** ctx.net itself, or an object whose only `fetch` is a routed fetch. */
  | "net"
  /** A plugin-built object (lark's `httpInstance`). */
  | "instance"
  /** An AWS request handler: a plugin object or class instance with a `handle` method. */
  | "awsHandler"
  /** Explicit AWS credentials (no default chain, which calls the metadata service). */
  | "awsCredentials"
  /** MCP's `eventSourceInit`, whose own `fetch` overrides the transport's for the SSE stream. */
  | "eventSourceInit";

interface Requirement {
  /** The option's key; `[name]` is a computed key of the symbol `name` exported by the SDK. */
  key: string;
  judge: Judge;
  /** Missing means the SDK's default (a finding); optional keys are judged only when present. */
  required: boolean;
}

type Role =
  /** A client whose options are its `arg`-th argument. */
  | {
      kind: "client";
      arg: number;
      options: readonly Requirement[];
      /** A function called directly (`createRemoteJWKSet(…)`) rather than constructed with `new`. */
      call?: true;
    }
  /** Opens its own connection; only `permissions.fullAccess.rawEgress` covers it. */
  | { kind: "raw"; why: string }
  /** Values without a transport of their own (errors, commands, helpers). */
  | { kind: "inert" };

interface RoutableSdk {
  /** The installed package name (from the resolved path, so an npm alias does not match). */
  matches(pkg: string): boolean;
  /** The role of an export (`default` for the default export); undefined when the lint does not know it. */
  role(exported: string): Role | undefined;
}

const INERT: Role = { kind: "inert" };
const FETCH: readonly Requirement[] = [{ key: "fetch", judge: "fetch", required: true }];

const API_ERRORS = [
  "APIError",
  "APIConnectionError",
  "APIConnectionTimeoutError",
  "APIUserAbortError",
  "AuthenticationError",
  "BadRequestError",
  "ConflictError",
  "InternalServerError",
  "NotFoundError",
  "PermissionDeniedError",
  "RateLimitError",
  "UnprocessableEntityError",
  "toFile",
];
const OPENAI_INERT = new Set([
  ...API_ERRORS,
  "OpenAIError",
  "ContentFilterFinishReasonError",
  "LengthFinishReasonError",
]);
const ANTHROPIC_INERT = new Set([...API_ERRORS, "AnthropicError"]);

/** jose exports that work on keys and tokens the plugin passes them and fetch nothing. */
const JOSE_LOCAL = new Set([
  "customFetch",
  "jwksCache",
  "errors",
  "base64url",
  "jwtVerify",
  "jwtDecrypt",
  "compactVerify",
  "flattenedVerify",
  "generalVerify",
  "compactDecrypt",
  "flattenedDecrypt",
  "generalDecrypt",
  "createLocalJWKSet",
  "importJWK",
  "importSPKI",
  "importPKCS8",
  "importX509",
  "exportJWK",
  "exportSPKI",
  "exportPKCS8",
  "decodeJwt",
  "decodeProtectedHeader",
  "calculateJwkThumbprint",
  "calculateJwkThumbprintUri",
  "generateKeyPair",
  "generateSecret",
  "SignJWT",
  "EncryptJWT",
  "UnsecuredJWT",
  "CompactSign",
  "FlattenedSign",
  "GeneralSign",
  "CompactEncrypt",
  "FlattenedEncrypt",
  "GeneralEncrypt",
  "EmbeddedJWK",
]);

/** The SDKs with a supported route (the P1.2b route table). */
export const ROUTABLE_SDKS: readonly RoutableSdk[] = [
  {
    // SDK `fetch` option → ctx.net.fetch
    matches: (pkg) => pkg === "openai",
    role: (name) =>
      ["default", "OpenAI", "AzureOpenAI"].includes(name)
        ? { kind: "client", arg: 0, options: FETCH }
        : OPENAI_INERT.has(name)
          ? INERT
          : undefined,
  },
  {
    matches: (pkg) => pkg === "@anthropic-ai/sdk",
    role: (name) =>
      ["default", "Anthropic"].includes(name)
        ? { kind: "client", arg: 0, options: FETCH }
        : ANTHROPIC_INERT.has(name)
          ? INERT
          : undefined,
  },
  {
    // a `requestHandler` backed by ctx.net, and explicit credentials (the default chain calls
    // the instance metadata service over node:http)
    matches: (pkg) => pkg.startsWith("@aws-sdk/client-"),
    role: (name) =>
      /^[A-Z][A-Za-z0-9]*Client$/.test(name)
        ? {
            kind: "client",
            arg: 0,
            options: [
              { key: "requestHandler", judge: "awsHandler", required: true },
              { key: "credentials", judge: "awsCredentials", required: true },
            ],
          }
        : /^[A-Z][A-Za-z0-9]*Command$/.test(name) || /^paginate[A-Z]/.test(name)
          ? INERT
          : undefined,
  },
  {
    // Helpers that sign locally or send through the S3 client the plugin passes them (that
    // client's own construction is what is judged).
    matches: (pkg) =>
      [
        "@aws-sdk/lib-storage",
        "@aws-sdk/s3-request-presigner",
        "@aws-sdk/s3-presigned-post",
      ].includes(pkg),
    role: (name) =>
      ["Upload", "getSignedUrl", "createPresignedPost", "S3RequestPresigner"].includes(name)
        ? INERT
        : undefined,
  },
  {
    // MCP transport `fetch` option → ctx.net.fetch (Streamable HTTP and its SSE fallback)
    matches: (pkg) => pkg === "@modelcontextprotocol/sdk",
    role: (name) =>
      name === "StreamableHTTPClientTransport"
        ? { kind: "client", arg: 1, options: FETCH }
        : name === "SSEClientTransport"
          ? {
              kind: "client",
              arg: 1,
              options: [
                ...FETCH,
                { key: "eventSourceInit", judge: "eventSourceInit", required: false },
              ],
            }
          : name === "WebSocketClientTransport"
            ? { kind: "raw", why: "opens its own WebSocket" }
            : name === "StdioClientTransport"
              ? { kind: "raw", why: "spawns a local process" }
              : undefined,
  },
  {
    // jose's remote key set: `createRemoteJWKSet(url, { [customFetch]: fn })`
    matches: (pkg) => pkg === "jose",
    role: (name) =>
      name === "createRemoteJWKSet"
        ? {
            kind: "client",
            arg: 1,
            call: true,
            options: [{ key: "[customFetch]", judge: "fetch", required: true }],
          }
        : JOSE_LOCAL.has(name)
          ? INERT
          : undefined,
  },
  {
    // the SDK's `httpInstance` → an adapter over ctx.net.fetch
    matches: (pkg) => pkg === "@larksuiteoapi/node-sdk",
    role: (name) =>
      name === "Client"
        ? {
            kind: "client",
            arg: 0,
            options: [{ key: "httpInstance", judge: "instance", required: true }],
          }
        : name === "WSClient"
          ? { kind: "raw", why: "opens its own WebSocket long connection" }
          : ["EventDispatcher", "CardActionHandler", "LoggerLevel", "AppType", "Domain"].includes(
                name,
              )
            ? INERT
            : undefined,
  },
];

/** The package of a bare module specifier (`@scope/name/sub` → `@scope/name`). */
export function packageOf(spec: string): string | undefined {
  if (spec.startsWith(".") || spec.startsWith("/") || /^[a-z]+:/i.test(spec)) return undefined;
  const [first, second] = spec.split("/");
  if (!first) return undefined;
  return first.startsWith("@") && second ? `${first}/${second}` : first;
}

export function routableSdk(pkg: string | undefined): RoutableSdk | undefined {
  return pkg === undefined ? undefined : ROUTABLE_SDKS.find((sdk) => sdk.matches(pkg));
}

/** One file of the plugin's own server code. */
export interface OwnModule {
  parsed: ParsedFile;
  /** Resolves a module specifier of this file to a bundled input (an own file or a dependency). */
  resolve(spec: string): string | undefined;
}

/** An import of a routable SDK by an own file, with whether the imported module bundles egress. */
export interface SdkImport {
  module: OwnModule;
  spec: string;
  pkg: string;
  sdk: RoutableSdk;
  /** The imported module's bundled code reaches a raw transport. */
  bundlesEgress: boolean;
}

const VALUE_TS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSInstantiationExpression",
  "TSParameterProperty",
  "TSImportEqualsDeclaration",
  "TSExternalModuleReference",
  "TSExportAssignment",
]);
const isTypeOnly = (n: Node) => n.type.startsWith("TS") && !VALUE_TS.has(n.type);
const isFunction = (n: Node) =>
  n.type === "FunctionDeclaration" ||
  n.type === "FunctionExpression" ||
  n.type === "ArrowFunctionExpression";
const ident = (n: unknown): string | undefined => {
  const node = n as Node | null | undefined;
  return node?.type === "Identifier" ? String(node.name) : undefined;
};

interface Visit {
  node: Node;
  /** Ancestors, outermost first. */
  path: Node[];
  key: string;
}

/** Depth-first walk over value code (type annotations and type-only imports skipped). */
function walkValues(root: Node, visit: (v: Visit) => void): void {
  const path: Node[] = [];
  const go = (value: unknown, key: string) => {
    if (Array.isArray(value)) {
      for (const item of value) go(item, key);
      return;
    }
    const node = value as Node | null;
    if (typeof node !== "object" || node === null || typeof node.type !== "string") return;
    if (isTypeOnly(node)) return;
    if (
      (node.type === "ImportDeclaration" ||
        node.type === "ExportNamedDeclaration" ||
        node.type === "TSImportEqualsDeclaration") &&
      node.importKind === "type"
    ) {
      return;
    }
    if (node.type === "ImportSpecifier" && node.importKind === "type") return;
    visit({ node, path, key });
    path.push(node);
    for (const [k, v] of Object.entries(node)) {
      if (k === "type" || k === "start" || k === "end" || k === "typeAnnotation") continue;
      if (typeof v === "object" && v !== null) go(v, k);
    }
    path.pop();
  };
  go(root, "");
}

/** Whether an Identifier visit is a value use (not a declaration, key or specifier name). */
function isReference(v: Visit): boolean {
  const parent = v.path.at(-1);
  if (!parent) return false;
  if (parent.type === "MemberExpression" && v.key === "property" && !parent.computed) return false;
  if (parent.type === "Property" && v.key === "key" && !parent.computed && !parent.shorthand) {
    return false;
  }
  if (
    (parent.type === "MethodDefinition" || parent.type === "PropertyDefinition") &&
    v.key === "key" &&
    !parent.computed
  ) {
    return false;
  }
  if (
    parent.type === "ImportSpecifier" ||
    parent.type === "ImportDefaultSpecifier" ||
    parent.type === "ImportNamespaceSpecifier" ||
    parent.type === "TSImportEqualsDeclaration"
  ) {
    return false;
  }
  if (parent.type === "ExportSpecifier" && v.key === "exported") return false;
  if (
    (parent.type === "FunctionDeclaration" ||
      parent.type === "ClassDeclaration" ||
      parent.type === "ClassExpression" ||
      parent.type === "FunctionExpression") &&
    v.key === "id"
  ) {
    return false;
  }
  if (parent.type === "VariableDeclarator" && v.key === "id") return false;
  // Parameter declarations (also with a default or as a TS parameter property)
  if (isFunction(parent) && v.key === "params") return false;
  if (parent.type === "AssignmentPattern" && v.key === "left") {
    const owner = v.path.at(-2);
    if (owner && (isFunction(owner) || owner.type === "TSParameterProperty")) return false;
  }
  if (parent.type === "TSParameterProperty") return false;
  if (
    parent.type === "LabeledStatement" ||
    parent.type === "BreakStatement" ||
    parent.type === "ContinueStatement"
  ) {
    return false;
  }
  return true;
}

/** Identifier value uses by name, built once per program. */
const referenceIndex = new WeakMap<Node, Map<string, Visit[]>>();
function referencesOf(program: Node): Map<string, Visit[]> {
  let index = referenceIndex.get(program);
  if (index) return index;
  index = new Map();
  const built = index;
  walkValues(program, (v) => {
    if (v.node.type !== "Identifier" || !isReference(v)) return;
    const name = String(v.node.name);
    const list = built.get(name) ?? [];
    list.push({ node: v.node, path: [...v.path], key: v.key });
    built.set(name, list);
  });
  referenceIndex.set(program, index);
  return index;
}
const references = (program: Node, name: string): Visit[] => referencesOf(program).get(name) ?? [];

/** Every module reference of a program (imports, re-exports, import(), require(), import =), built once. */
const moduleRefIndex = new WeakMap<Node, { node: Node; source: string }[]>();
function moduleRefs(program: Node): { node: Node; source: string }[] {
  let refs = moduleRefIndex.get(program);
  if (refs) return refs;
  refs = [];
  const found = refs;
  walkValues(program, ({ node }) => {
    const source =
      node.type === "ImportDeclaration" ||
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      node.type === "ImportExpression"
        ? stringValue(node.source)
        : node.type === "CallExpression" && ident(node.callee) === "require"
          ? stringValue((node.arguments as Node[])[0])
          : node.type === "TSImportEqualsDeclaration"
            ? stringValue((node.moduleReference as Node | undefined)?.expression)
            : undefined;
    if (source !== undefined) found.push({ node, source });
  });
  moduleRefIndex.set(program, refs);
  return refs;
}

/** The index of a parameter named `name` of `fn` (plain or with a default), or -1. */
function paramIndex(fn: Node, name: string): number {
  return (fn.params as Node[]).findIndex((p) => {
    const param = p.type === "TSParameterProperty" ? (p.parameter as Node) : p;
    if (ident(param) === name) return true;
    return param.type === "AssignmentPattern" && ident(param.left) === name;
  });
}

/** Whether a destructuring pattern binds `name`. */
function patternBinds(pattern: Node | null | undefined, name: string): boolean {
  if (!pattern) return false;
  switch (pattern.type) {
    case "Identifier":
      return pattern.name === name;
    case "ObjectPattern":
      return (pattern.properties as Node[]).some((p) =>
        p.type === "RestElement"
          ? patternBinds(p.argument as Node, name)
          : patternBinds(p.value as Node, name),
      );
    case "ArrayPattern":
      return (pattern.elements as (Node | null)[]).some((e) => patternBinds(e, name));
    case "AssignmentPattern":
      return patternBinds(pattern.left as Node, name);
    case "RestElement":
      return patternBinds(pattern.argument as Node, name);
    case "TSParameterProperty":
      return patternBinds(pattern.parameter as Node, name);
    default:
      return false;
  }
}

type Binding =
  | { kind: "param"; fn: Node; fnPath: Node[]; index: number }
  | { kind: "const"; init: Node; scope: Node; scopePath: Node[] }
  | { kind: "declaration"; node: Node }
  | { kind: "import"; source: string; imported: string }
  | { kind: "mutable"; why: string }
  | { kind: "global" };

function importedName(spec: Node): string {
  return spec.type === "ImportDefaultSpecifier"
    ? "default"
    : spec.type === "ImportNamespaceSpecifier"
      ? "*"
      : (ident(spec.imported) ?? stringValue(spec.imported) ?? "");
}

/** The binding `name` refers to at `path`, by lexical scope. */
function resolveBinding(path: Node[], name: string): Binding {
  for (let i = path.length - 1; i >= 0; i--) {
    const node = path[i] as Node;
    if (isFunction(node)) {
      const index = paramIndex(node, name);
      if (index >= 0) return { kind: "param", fn: node, fnPath: path.slice(0, i), index };
      if ((node.params as Node[]).some((p) => patternBinds(p, name))) {
        return { kind: "mutable", why: "it is destructured from a parameter" };
      }
      if (node.type === "FunctionExpression" && ident(node.id) === name) {
        return { kind: "declaration", node };
      }
    }
    if (node.type === "CatchClause" && patternBinds(node.param as Node, name)) {
      return { kind: "mutable", why: "it is a caught error" };
    }
    if (
      (node.type === "ForOfStatement" || node.type === "ForInStatement") &&
      patternBinds(((node.left as Node).declarations as Node[] | undefined)?.[0]?.id as Node, name)
    ) {
      return { kind: "mutable", why: "it is a loop variable" };
    }
    if (node.type === "ClassExpression" && ident(node.id) === name) {
      return { kind: "declaration", node };
    }
    const body =
      node.type === "Program" || node.type === "BlockStatement" || node.type === "StaticBlock"
        ? (node.body as Node[])
        : node.type === "SwitchCase"
          ? (node.consequent as Node[])
          : undefined;
    if (!body) continue;
    for (const statement of body) {
      const decl =
        statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
          ? (statement.declaration as Node | null)
          : statement;
      if (!decl) continue;
      if (decl.type === "VariableDeclaration") {
        for (const d of decl.declarations as Node[]) {
          if (ident(d.id) === name) {
            const init = d.init as Node | null;
            if (decl.kind === "const" && init) {
              return { kind: "const", init, scope: node, scopePath: path.slice(0, i + 1) };
            }
            return { kind: "mutable", why: `it is declared with \`${decl.kind}\`` };
          }
          if (patternBinds(d.id as Node, name)) {
            return { kind: "mutable", why: "it is destructured" };
          }
        }
      }
      if (
        (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") &&
        ident(decl.id) === name
      ) {
        return { kind: "declaration", node: decl };
      }
      if (decl.type === "ImportDeclaration" && decl.importKind !== "type") {
        for (const spec of decl.specifiers as Node[]) {
          if (ident(spec.local) === name && spec.importKind !== "type") {
            return {
              kind: "import",
              source: stringValue(decl.source) ?? "",
              imported: importedName(spec),
            };
          }
        }
      }
      if (decl.type === "TSImportEqualsDeclaration" && ident(decl.id) === name) {
        return { kind: "mutable", why: "it is an `import = require()` binding" };
      }
    }
  }
  return { kind: "global" };
}

/** Whether `fn` is an extension's `setup`, or takes an `ExtensionContext`, as its parameter `index`. */
function isContextParam(fn: Node, fnPath: Node[], index: number): boolean {
  const param = (fn.params as Node[])[index];
  const annotation = (param?.typeAnnotation as Node | undefined)?.typeAnnotation as
    | Node
    | undefined;
  if (annotation?.type === "TSTypeReference") {
    const type = annotation.typeName as Node;
    const name = ident(type) ?? (type.type === "TSQualifiedName" ? ident(type.right) : undefined);
    if (name === "ExtensionContext") return true;
  }
  if (index !== 0) return false;
  const parent = fnPath.at(-1);
  if ((parent?.type === "Property" || parent?.type === "MethodDefinition") && !parent.computed) {
    return propName({ ...parent, type: "Property" } as Node) === "setup";
  }
  return false;
}

/** What a function or class is called by: its name, when the plugin can call it by name. */
function calleeName(fn: Node, fnPath: Node[]): { name: string; construct: boolean } | undefined {
  const parent = fnPath.at(-1);
  if (fn.type === "FunctionDeclaration") {
    const name = ident(fn.id);
    return name ? { name, construct: false } : undefined;
  }
  if (parent?.type === "VariableDeclarator" && fnPath.at(-2)?.kind === "const") {
    const name = ident(parent.id);
    return name ? { name, construct: false } : undefined;
  }
  if (parent?.type === "MethodDefinition" && parent.kind === "constructor") {
    const cls = fnPath.at(-3);
    const name =
      ident(cls?.id) ??
      (cls?.type === "ClassExpression" && fnPath.at(-4)?.type === "VariableDeclarator"
        ? ident(fnPath.at(-4)?.id)
        : undefined);
    return name ? { name, construct: true } : undefined;
  }
  return undefined;
}

/** The top-level binding of `name` in a module (for names imported from another own file). */
function topLevel(program: Node, name: string): Binding {
  return resolveBinding([program], name);
}

function memberChain(node: Node): { root: Node; props: string[] } | undefined {
  const props: string[] = [];
  let cur = unwrap(node);
  while (cur.type === "MemberExpression") {
    const name = cur.computed ? stringValue(cur.property) : ident(cur.property);
    if (name === undefined) return undefined;
    props.unshift(name);
    cur = unwrap(cur.object as Node);
  }
  return { root: cur, props };
}

/** Whether property `p` sets `key`: its static name, or `[symbol]` for a symbol the SDK exports. */
function optionKey(path: Node[], p: Node, key: string, pkg: string): boolean {
  if (!key.startsWith("[")) return p.type === "Property" && !p.computed && propName(p) === key;
  if (p.type !== "Property" || !p.computed) return false;
  const symbol = key.slice(1, -1);
  const k = unwrap(p.key as Node);
  const name = ident(k);
  if (name !== undefined) {
    const b = resolveBinding(path, name);
    return b.kind === "import" && packageOf(b.source) === pkg && b.imported === symbol;
  }
  const chain = k.type === "MemberExpression" ? memberChain(k) : undefined;
  const root = chain && ident(chain.root);
  if (!chain || !root || chain.props.length !== 1 || chain.props[0] !== symbol) return false;
  const b = resolveBinding(path, root);
  return b.kind === "import" && packageOf(b.source) === pkg && b.imported === "*";
}

/**
 * A spread that cannot set `key`: an object literal without it (also behind `cond && …`,
 * `a ? … : …`), or a falsy literal. Spreading those keeps whatever was set before.
 */
function literalWithout(spread: Node, key: string): boolean {
  const node = unwrap(spread);
  switch (node.type) {
    case "ObjectExpression":
      return (node.properties as Node[]).every((p) =>
        p.type === "SpreadElement"
          ? literalWithout(p.argument as Node, key)
          : p.type === "Property" && !p.computed && propName(p) !== key,
      );
    case "LogicalExpression":
      return node.operator === "&&"
        ? literalWithout(node.right as Node, key)
        : literalWithout(node.left as Node, key) && literalWithout(node.right as Node, key);
    case "ConditionalExpression":
      return (
        literalWithout(node.consequent as Node, key) && literalWithout(node.alternate as Node, key)
      );
    case "Literal":
      return true;
    case "Identifier":
      return node.name === "undefined";
    default:
      return false;
  }
}

function keyOf(parent: Node, child: Node): string {
  for (const [k, v] of Object.entries(parent)) {
    if (v === child) return k;
    if (Array.isArray(v) && v.includes(child)) return k;
  }
  return "";
}

/** How a use of a binding treats it: reading, copying, or something that may change or leak it. */
function useKind(v: Visit): "read" | "changed" | "escapes" {
  const parent = v.path.at(-1);
  const grand = v.path.at(-2);
  if (!parent) return "escapes";
  if (parent.type === "AssignmentExpression" && v.key === "left") return "changed";
  if (parent.type === "UpdateExpression") return "changed";
  if (parent.type === "MemberExpression" && v.key === "object") {
    if (grand?.type === "AssignmentExpression" && grand.left === parent) return "changed";
    if (grand?.type === "UpdateExpression") return "changed";
    if (grand?.type === "UnaryExpression" && grand.operator === "delete") return "changed";
    if (grand?.type === "CallExpression" && grand.callee === parent) return "escapes";
    return "read";
  }
  if (parent.type === "SpreadElement") {
    return grand?.type === "ObjectExpression" ? "read" : "escapes";
  }
  if (parent.type === "UnaryExpression" && parent.operator === "typeof") return "read";
  if (parent.type === "BinaryExpression") return "read";
  return "escapes";
}

/** The label of a judged value for messages. */
const WHAT: Record<Judge, string> = {
  fetch: "its transport",
  net: "the client passed to configUrlFetch",
  instance: "its transport instance",
  awsHandler: "its requestHandler",
  awsCredentials: "its credentials",
  eventSourceInit: "its eventSourceInit",
};

const MAX_DEPTH = 6;

interface Site {
  module: OwnModule;
  path: Node[];
  /** The SDK call being judged, for messages (`new OpenAI(…)`). */
  label: string;
  pkg: string;
  depth: number;
}

/** Judges the routing of every SDK import, and every configUrlFetch call, of the plugin's own code. */
export class SdkRouting {
  private readonly findings: Finding[] = [];
  private readonly modules: OwnModule[];

  constructor(modules: Iterable<OwnModule>) {
    this.modules = [...modules];
  }

  check(imports: readonly SdkImport[]): Finding[] {
    for (const i of imports) this.checkImport(i);
    for (const module of this.modules) this.checkConfigUrlFetchCalls(module);
    return this.findings;
  }

  private add(module: OwnModule, node: Node, message: string): void {
    this.findings.push({
      file: module.parsed.file,
      line: module.parsed.lineOf(node.start),
      rule: "extension-raw-egress",
      message,
    });
  }

  private static readonly REMEDY =
    "Route it through ctx.net, or declare permissions.fullAccess.rawEgress with a purpose.";

  private cannotTell(module: OwnModule, node: Node, what: string, detail: string): void {
    this.add(
      module,
      node,
      `Cannot tell whether \`${what}\` goes through ctx.net: ${detail}. ${SdkRouting.REMEDY}`,
    );
  }

  private checkImport(i: SdkImport): void {
    const { module, spec } = i;
    const program = module.parsed.program;
    for (const { node, source } of moduleRefs(program)) {
      if (source !== spec) continue;
      if (node.type !== "ImportDeclaration" || node.importKind === "type") {
        if (node.type === "ImportDeclaration") continue;
        this.cannotTell(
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
          this.checkUse(i, importedName(s), local, ref);
        }
      }
    }
  }

  /** One use of an imported SDK binding. */
  private checkUse(i: SdkImport, imported: string, local: string, ref: Visit): void {
    let exported = imported;
    let at: Visit = ref;
    let label = local;
    if (imported === "*") {
      const parent = ref.path.at(-1);
      const member =
        parent?.type === "MemberExpression" && ref.key === "object" && !parent.computed
          ? ident(parent.property)
          : undefined;
      if (!parent || !member) {
        this.cannotTell(i.module, ref.node, i.pkg, `the namespace \`${local}\` is used as a value`);
        return;
      }
      exported = member;
      const grand = ref.path.at(-2);
      at = { node: parent, path: ref.path.slice(0, -1), key: grand ? keyOf(grand, parent) : "" };
      label = `${local}.${member}`;
    }
    const role = i.sdk.role(exported);
    const parent = at.path.at(-1);
    const called = parent?.type === "CallExpression" && at.key === "callee";
    const constructed = parent?.type === "NewExpression" && at.key === "callee";
    if ((called || constructed) && role?.kind === "client" && (role.call ? called : constructed)) {
      this.checkOptions((parent.arguments as Node[])[role.arg], role.options, {
        module: i.module,
        path: [...at.path],
        label: `${constructed ? "new " : ""}${label}(…)`,
        pkg: i.pkg,
        depth: 0,
      });
      return;
    }
    if (constructed || called) {
      if (role?.kind === "inert" || (!role && !i.bundlesEgress)) return;
      if (role?.kind === "raw") {
        this.rawClient(i.module, at.node, label, i.pkg, role.why);
        return;
      }
      this.cannotTell(
        i.module,
        at.node,
        `${constructed ? "new " : ""}${label}(…)`,
        role
          ? `\`${exported}\` from ${i.pkg} is ${constructed ? "constructed" : "called"} in a way its route does not use`
          : `the lint does not know whether \`${exported}\` from ${i.pkg} opens connections`,
      );
      return;
    }
    if (
      (parent?.type === "ClassDeclaration" || parent?.type === "ClassExpression") &&
      at.key === "superClass"
    ) {
      if (role?.kind === "inert" || (!role && !i.bundlesEgress)) return;
      if (role?.kind === "raw") {
        this.rawClient(i.module, at.node, label, i.pkg, role.why);
        return;
      }
      if (role?.kind !== "client" || role.call) {
        this.cannotTell(
          i.module,
          at.node,
          `class extends ${label}`,
          `the lint does not know \`${exported}\` from ${i.pkg} as a client class`,
        );
        return;
      }
      this.checkSubclass(i, parent, at.path.slice(0, -1), role, label);
      return;
    }
    // A static member (`Anthropic.APIError`) read, called or constructed
    if (parent?.type === "MemberExpression" && at.key === "object") {
      const member = parent.computed ? stringValue(parent.property) : ident(parent.property);
      const grand = at.path.at(-2);
      const invoked =
        (grand?.type === "NewExpression" || grand?.type === "CallExpression") &&
        grand.callee === parent;
      const sub = member === undefined ? undefined : i.sdk.role(member);
      if (sub?.kind === "inert") return;
      if (sub?.kind === "raw") {
        this.rawClient(i.module, parent, `${label}.${member}`, i.pkg, sub.why);
        return;
      }
      if (
        grand &&
        invoked &&
        sub?.kind === "client" &&
        (sub.call ? grand.type === "CallExpression" : grand.type === "NewExpression")
      ) {
        this.checkOptions((grand.arguments as Node[])[sub.arg], sub.options, {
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
      this.cannotTell(
        i.module,
        parent,
        `${label}.${member ?? "[…]"}`,
        `the lint does not follow this use of ${i.pkg}`,
      );
      return;
    }
    if (
      parent?.type === "BinaryExpression" &&
      parent.operator === "instanceof" &&
      at.key === "right"
    ) {
      return;
    }
    if (role?.kind === "inert") return;
    if (role?.kind === "raw") {
      this.rawClient(i.module, at.node, label, i.pkg, role.why);
      return;
    }
    if (!role && !i.bundlesEgress) return;
    this.cannotTell(
      i.module,
      at.node,
      label,
      `\`${label}\` from ${i.pkg} is used as a value (passed, returned, called or exported), so the lint cannot see where it is constructed; construct it where it is imported`,
    );
  }

  private rawClient(module: OwnModule, node: Node, label: string, pkg: string, why: string): void {
    this.add(
      module,
      node,
      `\`${label}\` (${pkg}) ${why}, which ctx.net cannot carry yet. Declare permissions.fullAccess.rawEgress with a purpose (brokered WebSocket and process access arrive with plan 3.1c).`,
    );
  }

  /** `class X extends Client`: its `super(…)` calls are the constructions, or `new X(…)` without a constructor. */
  private checkSubclass(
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
        this.cannotTell(
          i.module,
          cls,
          `class extends ${label}`,
          "an anonymous subclass cannot be followed to where it is constructed",
        );
        return;
      }
      this.checkSites(
        i.module,
        { name, construct: true },
        (site, args, sitePath) =>
          this.checkOptions(args[role.arg], role.options, {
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
        this.checkOptions((v.node.arguments as Node[])[role.arg], role.options, {
          module: i.module,
          path: [...ctorPath, ctorFn, ...v.path, v.node],
          label: `super(…) of ${label}`,
          pkg: i.pkg,
          depth: 0,
        });
      }
    });
    if (supers === 0) {
      this.cannotTell(
        i.module,
        ctor,
        `class extends ${label}`,
        "its constructor has no super(…) call to follow",
      );
    }
  }

  private missing(site: Site, node: Node, req: Requirement): void {
    if (req.judge === "awsCredentials") {
      this.add(
        site.module,
        node,
        `\`${site.label}\` (${site.pkg}) has no explicit \`credentials\`, so the SDK's default credential chain may call the instance metadata service over node:http, which bypasses ctx.net. Pass the credentials explicitly, or declare permissions.fullAccess.rawEgress with a purpose.`,
      );
      return;
    }
    const example =
      req.judge === "fetch"
        ? `${req.key}: ctx.net.fetch`
        : `${req.key}: <an adapter over ctx.net.fetch>`;
    const verb =
      site.label.startsWith("new ") || site.label.startsWith("super(") ? "constructed" : "called";
    this.add(
      site.module,
      node,
      `\`${site.label}\` (${site.pkg}) is ${verb} without a \`${req.key}\` option, so it uses the SDK's own transport, which bypasses ctx.net. Pass \`${req.key}\` backed by ctx.net.fetch (for example \`${example}\`), or declare permissions.fullAccess.rawEgress with a purpose.`,
    );
  }

  /** The options of an SDK call must set each requirement to a routed value the lint can see. */
  private checkOptions(arg: Node | undefined, reqs: readonly Requirement[], site: Site): void {
    if (site.depth > MAX_DEPTH) {
      this.cannotTell(
        site.module,
        arg ?? site.path.at(-1) ?? site.module.parsed.program,
        site.label,
        "its options pass through too many functions",
      );
      return;
    }
    if (!arg) {
      for (const req of reqs) {
        if (req.required) this.missing(site, site.path.at(-1) ?? site.module.parsed.program, req);
      }
      return;
    }
    const node = unwrap(arg);
    if (node.type === "ObjectExpression") {
      for (const req of reqs) this.checkRequirement(node, req, site);
      return;
    }
    const name = ident(node);
    if (name === "undefined") {
      this.checkOptions(undefined, reqs, site);
      return;
    }
    if (name !== undefined) {
      const b = resolveBinding(site.path, name);
      if (b.kind === "const") {
        if (this.unchanged(site, b.scope, name, node, "its options object")) {
          this.checkOptions(b.init, reqs, { ...site, path: b.scopePath, depth: site.depth + 1 });
        }
        return;
      }
      if (b.kind === "param") {
        if (this.notMutated(site, b.fn, name)) {
          this.passThrough(b, [], node, site, (m, a, p, depth) =>
            this.checkOptions(a, reqs, { ...site, module: m, path: p, depth }),
          );
        }
        return;
      }
      this.cannotTell(
        site.module,
        node,
        site.label,
        b.kind === "mutable"
          ? `its options \`${name}\` are not a const object (${b.why})`
          : "the lint cannot read its options",
      );
      return;
    }
    if (node.type === "MemberExpression") {
      const chain = memberChain(node);
      const root = chain && ident(chain.root);
      const b = root ? resolveBinding(site.path, root) : undefined;
      if (chain && root && b?.kind === "param") {
        if (this.notMutated(site, b.fn, root)) {
          this.passThrough(b, chain.props, node, site, (m, a, p, depth) =>
            this.checkOptions(a, reqs, { ...site, module: m, path: p, depth }),
          );
        }
        return;
      }
    }
    this.cannotTell(site.module, node, site.label, "the lint cannot read its options");
  }

  /** One requirement against an options object literal. */
  private checkRequirement(object: Node, req: Requirement, site: Site): void {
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
      this.cannotTell(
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
        this.cannotTell(
          site.module,
          later[0] as Node,
          site.label,
          `a spread after \`${req.key}\` may override it`,
        );
        return;
      }
      const prop = props[index] as Node;
      if (prop.kind === "get" || prop.kind === "set") {
        this.cannotTell(
          site.module,
          prop,
          site.label,
          `\`${req.key}\` is an accessor, whose value the lint cannot see`,
        );
        return;
      }
      this.judge(req.judge, prop.value as Node, site);
      return;
    }
    if (later.length === 0) {
      if (req.required) this.missing(site, object, req);
      return;
    }
    if (later.length > 1) {
      this.cannotTell(
        site.module,
        object,
        site.label,
        `\`${req.key}\` may come from several spread objects`,
      );
      return;
    }
    this.checkOptions(later[0], [req], { ...site, depth: site.depth + 1 });
  }

  /**
   * A const or parameter holding options must only be read or copied in its scope: changing it,
   * calling a method on it or passing it elsewhere could change what the SDK finally gets.
   */
  private unchanged(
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
      this.cannotTell(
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

  /** Judges one option value. */
  private judge(judge: Judge, value: Node, site: Site): void {
    const node = unwrap(value);
    const { module } = site;
    if (site.depth > MAX_DEPTH) {
      this.cannotTell(module, node, site.label, `${WHAT[judge]} passes through too many functions`);
      return;
    }
    const fromPackage = (source: string) =>
      this.add(
        module,
        node,
        judge === "awsCredentials"
          ? `The credentials of \`${site.label}\` (${site.pkg}) come from \`${source}\`, whose providers may fetch over their own transport, which bypasses ctx.net. Pass explicit credentials, or declare permissions.fullAccess.rawEgress with a purpose.`
          : `${capitalize(WHAT[judge])} of \`${site.label}\` (${site.pkg}) comes from \`${source}\`, which opens connections itself and bypasses ctx.net. Pass ctx.net.fetch or an adapter the plugin defines over it, or declare permissions.fullAccess.rawEgress with a purpose.`,
      );
    const unrouted = (why: string) =>
      this.add(
        module,
        node,
        `${capitalize(WHAT[judge])} of \`${site.label}\` (${site.pkg}) ${why}, so the SDK falls back to its own transport, which bypasses ctx.net. Pass ctx.net.fetch or an adapter the plugin defines over it, or declare permissions.fullAccess.rawEgress with a purpose.`,
      );
    switch (node.type) {
      case "ConditionalExpression":
        this.judge(judge, node.consequent as Node, site);
        this.judge(judge, node.alternate as Node, site);
        return;
      case "LogicalExpression":
        if (node.operator === "&&") {
          unrouted("is `a && b`, which passes a falsy `a` on");
          return;
        }
        this.judge(judge, node.left as Node, site);
        this.judge(judge, node.right as Node, site);
        return;
      case "Literal":
        unrouted("is a literal");
        return;
      case "Identifier": {
        const name = String(node.name);
        const b = resolveBinding(site.path, name);
        switch (b.kind) {
          case "const":
            this.judge(judge, b.init, { ...site, path: b.scopePath, depth: site.depth + 1 });
            return;
          case "param":
            if (isContextParam(b.fn, b.fnPath, b.index)) {
              this.cannotTell(
                module,
                node,
                site.label,
                "the extension context itself is not a transport",
              );
              return;
            }
            if (this.notReassigned(site, b.fn, name)) {
              this.passThrough(b, [], node, site, (m, a, p, depth) => {
                if (a) this.judge(judge, a, { ...site, module: m, path: p, depth });
                else unrouted("is not passed by a caller");
              });
            }
            return;
          case "declaration":
            this.judgeDeclaration(judge, b.node, node, site);
            return;
          case "import":
            this.judgeImport(judge, b, node, site, fromPackage);
            return;
          case "mutable":
            this.cannotTell(
              module,
              node,
              site.label,
              `\`${name}\` is not a const binding (${b.why}), so it may be undefined or changed`,
            );
            return;
          case "global":
            if (name === "undefined") {
              unrouted("is undefined");
            } else if (
              ["fetch", "globalThis", "global", "WebSocket", "self", "window"].includes(name)
            ) {
              this.add(
                module,
                node,
                `${capitalize(WHAT[judge])} of \`${site.label}\` (${site.pkg}) is the global \`${name}\`, which bypasses ctx.net. Pass ctx.net.fetch or an adapter over it.`,
              );
            } else {
              this.cannotTell(module, node, site.label, `\`${name}\` is not defined in the plugin`);
            }
            return;
        }
        return;
      }
      case "MemberExpression": {
        const chain = memberChain(node);
        if (!chain) break;
        if ((judge === "fetch" || judge === "net") && this.isCtxMember(chain, judge, site)) return;
        const root = ident(chain.root);
        const b = root ? resolveBinding(site.path, root) : undefined;
        if (
          root &&
          b?.kind === "param" &&
          !isContextParam(b.fn, b.fnPath, b.index) &&
          chain.props.length > 0
        ) {
          if (this.notMutated(site, b.fn, root)) {
            this.passThrough(b, chain.props, node, site, (m, a, p, depth) => {
              if (a) this.judge(judge, a, { ...site, module: m, path: p, depth });
              else unrouted(`is not passed by a caller (\`${chain.props.join(".")}\`)`);
            });
          }
          return;
        }
        if (root && b?.kind === "const" && chain.props.length === 1) {
          const object = unwrap(b.init);
          const props = object.type === "ObjectExpression" ? (object.properties as Node[]) : [];
          const prop = [...props]
            .reverse()
            .find((p) => p.type === "Property" && !p.computed && propName(p) === chain.props[0]);
          if (
            prop &&
            prop.kind === "init" &&
            !props.some((p) => p.type === "SpreadElement" || (p.type === "Property" && p.computed))
          ) {
            if (this.unchanged(site, b.scope, root, chain.root, "the object", true)) {
              this.judge(judge, prop.value as Node, {
                ...site,
                path: b.scopePath,
                depth: site.depth + 1,
              });
            }
            return;
          }
        }
        this.cannotTell(
          module,
          node,
          site.label,
          judge === "fetch" || judge === "net"
            ? "it is a property the lint cannot trace to the extension context's ctx.net"
            : `${WHAT[judge]} is a property the lint cannot follow`,
        );
        return;
      }
      case "CallExpression":
      case "NewExpression": {
        const callee = unwrap(node.callee as Node);
        if (
          node.type === "CallExpression" &&
          judge === "fetch" &&
          callee.type === "MemberExpression" &&
          !callee.computed &&
          ident(callee.property) === "bind"
        ) {
          this.judge(judge, callee.object as Node, site);
          return;
        }
        if (
          judge === "fetch" &&
          node.type === "CallExpression" &&
          this.isConfigUrlFetch(callee, site.path)
        ) {
          return; // judged on its own by checkConfigUrlFetchCalls
        }
        this.judgeBuilt(judge, node, callee, site, fromPackage);
        return;
      }
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        if (judge === "fetch") return;
        this.cannotTell(
          module,
          node,
          site.label,
          `${WHAT[judge]} is a function, not the object the SDK expects`,
        );
        return;
      case "ObjectExpression":
        this.judgeObject(judge, node, site);
        return;
    }
    this.cannotTell(module, node, site.label, `the lint cannot trace ${WHAT[judge]} to ctx.net`);
  }

  /** `ctx.net.fetch` / `ctx.net` where `ctx` is the extension context. */
  private isCtxMember(chain: { root: Node; props: string[] }, judge: Judge, site: Site): boolean {
    const want = judge === "fetch" ? ["net", "fetch"] : ["net"];
    if (chain.props.length !== want.length || chain.props.some((p, n) => p !== want[n])) {
      return false;
    }
    const root = ident(chain.root);
    if (!root) return false;
    const b = resolveBinding(site.path, root);
    return b.kind === "param" && isContextParam(b.fn, b.fnPath, b.index);
  }

  private judgeDeclaration(judge: Judge, decl: Node, use: Node, site: Site): void {
    const isClass = decl.type === "ClassDeclaration" || decl.type === "ClassExpression";
    if (judge === "fetch" && !isClass) return; // a function the plugin defines
    this.cannotTell(
      site.module,
      use,
      site.label,
      isClass
        ? `${WHAT[judge]} is a class reference, not an instance (construct it with \`new\`)`
        : `${WHAT[judge]} is a function, not the object the SDK expects`,
    );
  }

  private judgeImport(
    judge: Judge,
    b: Extract<Binding, { kind: "import" }>,
    use: Node,
    site: Site,
    fromPackage: (source: string) => void,
  ): void {
    if (packageOf(b.source) !== undefined) {
      fromPackage(b.source);
      return;
    }
    const target = this.ownModule(site.module, b.source);
    const exported =
      target && b.imported !== "*" && b.imported !== "default"
        ? topLevel(target.parsed.program, b.imported)
        : undefined;
    if (!target || !exported) {
      this.cannotTell(
        site.module,
        use,
        site.label,
        `the lint cannot read \`${b.imported}\` from ${b.source}`,
      );
      return;
    }
    if (exported.kind === "const") {
      this.judge(judge, exported.init, {
        ...site,
        module: target,
        path: exported.scopePath,
        depth: site.depth + 1,
      });
      return;
    }
    if (exported.kind === "declaration") {
      this.judgeDeclaration(judge, exported.node, use, site);
      return;
    }
    this.cannotTell(
      site.module,
      use,
      site.label,
      `\`${b.imported}\` in ${b.source} is not a const or declaration`,
    );
  }

  /** A value the plugin builds by calling or constructing something. */
  private judgeBuilt(
    judge: Judge,
    node: Node,
    callee: Node,
    site: Site,
    fromPackage: (source: string) => void,
  ): void {
    const { module } = site;
    const name = ident(callee);
    const chain =
      name === undefined && callee.type === "MemberExpression" ? memberChain(callee) : undefined;
    const rootName = name ?? (chain ? ident(chain.root) : undefined);
    if (!rootName) {
      this.cannotTell(
        module,
        node,
        site.label,
        `${WHAT[judge]} is built by code the lint cannot follow`,
      );
      return;
    }
    const b = resolveBinding(site.path, rootName);
    if (b.kind === "import" && packageOf(b.source) !== undefined) {
      fromPackage(b.source);
      return;
    }
    if (judge === "awsHandler") {
      if (node.type === "CallExpression" && !chain) {
        // a factory the plugin defines whose body returns the handler object literal
        const fn =
          b.kind === "declaration"
            ? b.node
            : b.kind === "const"
              ? unwrap(b.init)
              : b.kind === "import"
                ? this.importedDeclaration(module, b)
                : undefined;
        const returned = fn ? returnedObject(fn) : undefined;
        if (!returned) {
          this.cannotTell(
            module,
            node,
            site.label,
            "its requestHandler is built by a function that does not return an object literal",
          );
          return;
        }
        this.judgeObject("awsHandler", returned, site);
        return;
      }
      if (node.type !== "NewExpression" || chain) {
        this.cannotTell(
          module,
          node,
          site.label,
          "its requestHandler is not `new` of a class the plugin defines with a `handle` method",
        );
        return;
      }
      const cls =
        b.kind === "declaration"
          ? b.node
          : b.kind === "const"
            ? unwrap(b.init)
            : b.kind === "import"
              ? this.importedDeclaration(module, b)
              : undefined;
      if (!cls || (cls.type !== "ClassDeclaration" && cls.type !== "ClassExpression")) {
        this.cannotTell(
          module,
          node,
          site.label,
          "its requestHandler class is not one the plugin defines",
        );
        return;
      }
      if (!hasMethod(cls, "handle")) {
        this.add(
          module,
          node,
          `The requestHandler of \`${site.label}\` (${site.pkg}) has no \`handle\` method, so the SDK builds its default Node handler, which bypasses ctx.net. Give it a \`handle\` over ctx.net.fetch, or declare permissions.fullAccess.rawEgress with a purpose.`,
        );
      }
      return;
    }
    // Plugin code builds it: a function or class of the plugin (its own raw primitives are found
    // by the plain scan), or a member of an own namespace import.
    if (chain && !(b.kind === "import" && b.imported === "*")) {
      this.cannotTell(
        module,
        node,
        site.label,
        `${WHAT[judge]} is built by a method the lint cannot follow`,
      );
      return;
    }
    if (b.kind === "declaration" || b.kind === "import") return;
    if (b.kind === "const" && isFunctionLike(unwrap(b.init))) return;
    this.cannotTell(
      module,
      node,
      site.label,
      `${WHAT[judge]} is built by \`${rootName}\`, which the lint cannot follow`,
    );
  }

  private judgeObject(judge: Judge, object: Node, site: Site): void {
    const props = object.properties as Node[];
    const { module } = site;
    const opaque = props.some(
      (p) => p.type === "SpreadElement" || (p.type === "Property" && p.computed),
    );
    const prop = (key: string) =>
      [...props].reverse().find((p) => p.type === "Property" && !p.computed && propName(p) === key);
    switch (judge) {
      case "fetch":
        this.cannotTell(
          module,
          object,
          site.label,
          "its transport is an object, not a fetch function",
        );
        return;
      case "net": {
        const fetch = prop("fetch");
        if (!fetch || opaque || fetch.kind !== "init") {
          this.cannotTell(
            module,
            object,
            site.label,
            "the client passed to configUrlFetch is not ctx.net or `{ fetch }` with a routed fetch",
          );
          return;
        }
        this.judge("fetch", fetch.value as Node, site);
        return;
      }
      case "awsHandler": {
        const handle = prop("handle");
        if (!handle) {
          this.add(
            module,
            object,
            `The requestHandler of \`${site.label}\` (${site.pkg}) has no \`handle\` method, so the SDK builds its default Node handler, which bypasses ctx.net. Give it a \`handle\` over ctx.net.fetch, or declare permissions.fullAccess.rawEgress with a purpose.`,
          );
          return;
        }
        if (handle.kind !== "init" || !isFunctionLike(unwrap(handle.value as Node))) {
          this.cannotTell(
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
          this.cannotTell(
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
          this.cannotTell(module, fetch, site.label, "its eventSourceInit `fetch` is an accessor");
          return;
        }
        this.judge("fetch", fetch.value as Node, {
          ...site,
          label: `${site.label} eventSourceInit`,
        });
        return;
      }
      case "instance":
      case "awsCredentials":
        if (props.some((p) => p.type === "Property" && (p.kind === "get" || p.kind === "set"))) {
          this.cannotTell(
            module,
            object,
            site.label,
            `${WHAT[judge]} has accessors the lint cannot see through`,
          );
        }
        return;
    }
  }

  private notReassigned(site: Site, fn: Node, name: string): boolean {
    for (const ref of references(site.module.parsed.program, name)) {
      if (ref.node.start < fn.start || ref.node.end > fn.end) continue;
      const parent = ref.path.at(-1);
      if (
        (parent?.type === "AssignmentExpression" && ref.key === "left") ||
        parent?.type === "UpdateExpression"
      ) {
        this.cannotTell(
          site.module,
          ref.node,
          site.label,
          `the parameter \`${name}\` is reassigned`,
        );
        return false;
      }
    }
    return true;
  }

  private ownModule(module: OwnModule, source: string): OwnModule | undefined {
    const file = module.resolve(source);
    return file === undefined ? undefined : this.modules.find((m) => m.parsed.file === file);
  }

  private importedDeclaration(
    module: OwnModule,
    b: Extract<Binding, { kind: "import" }>,
  ): Node | undefined {
    const target = this.ownModule(module, b.source);
    if (!target || b.imported === "*" || b.imported === "default") return undefined;
    const decl = topLevel(target.parsed.program, b.imported);
    return decl.kind === "declaration"
      ? decl.node
      : decl.kind === "const"
        ? unwrap(decl.init)
        : undefined;
  }

  private isConfigUrlFetch(callee: Node, path: Node[]): boolean {
    const name = ident(callee);
    if (name !== undefined) {
      const b = resolveBinding(path, name);
      return (
        b.kind === "import" &&
        b.source === "@capybara-hq/plugin-sdk" &&
        b.imported === "configUrlFetch"
      );
    }
    const chain = callee.type === "MemberExpression" ? memberChain(callee) : undefined;
    const root = chain && ident(chain.root);
    if (!chain || !root || chain.props.length !== 1 || chain.props[0] !== "configUrlFetch") {
      return false;
    }
    const b = resolveBinding(path, root);
    return b.kind === "import" && b.source === "@capybara-hq/plugin-sdk" && b.imported === "*";
  }

  /**
   * Every configUrlFetch call in the plugin's own code, wherever its result goes: the client must
   * be ctx.net. Its options do not change the route: every URL goes through the client, the
   * platform's own (`platform`) without `orgId`, so a `net.privateEndpoints` alias can admit it.
   */
  private checkConfigUrlFetchCalls(module: OwnModule): void {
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
      if (!this.isConfigUrlFetch(callee, path)) continue;
      const call = path.at(-1);
      if (call?.type !== "CallExpression" || call.callee !== callee) {
        this.cannotTell(module, callee, "configUrlFetch", "it is used other than by a direct call");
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
      if (client) this.judge("net", client, site);
      else this.cannotTell(module, call, "configUrlFetch(…)", "it is called without a client");
    }
  }

  /**
   * A value taken from parameter `b.index` (then `props`) of `b.fn` is judged at every call site of
   * the function in the plugin's code. A function the lint cannot find callers of by name is a finding.
   */
  private passThrough(
    b: Extract<Binding, { kind: "param" }>,
    props: string[],
    at: Node,
    site: Site,
    check: (module: OwnModule, arg: Node | undefined, path: Node[], depth: number) => void,
  ): void {
    if (site.depth >= MAX_DEPTH) {
      this.cannotTell(site.module, at, site.label, "it passes through too many functions");
      return;
    }
    const callee = calleeName(b.fn, b.fnPath);
    if (!callee) {
      this.cannotTell(
        site.module,
        at,
        site.label,
        "it comes from a parameter of a function the lint cannot find the callers of (declare it with a name and call it directly)",
      );
      return;
    }
    this.checkSites(
      site.module,
      callee,
      (siteModule, args, sitePath) =>
        this.descend(
          args[b.index],
          props,
          { ...site, module: siteModule, path: sitePath, depth: site.depth + 1 },
          check,
        ),
      site.label,
      site.pkg,
    );
  }

  /**
   * Reads `props` of a call-site argument: through object literals, consts, and further
   * parameters (whose callers are then followed), then hands the value to `check`.
   */
  private descend(
    value: Node | undefined,
    props: string[],
    site: Site,
    check: (module: OwnModule, arg: Node | undefined, path: Node[], depth: number) => void,
  ): void {
    let arg = value;
    let path = site.path;
    let depth = site.depth;
    for (let n = 0; n < props.length; n++) {
      const prop = props[n] as string;
      if (!arg) break;
      if (depth > MAX_DEPTH) {
        this.cannotTell(site.module, arg, site.label, "it passes through too many functions");
        return;
      }
      const node = unwrap(arg);
      const rest = props.slice(n);
      const name = ident(node);
      const chain =
        name === undefined && node.type === "MemberExpression" ? memberChain(node) : undefined;
      const rootName = name ?? (chain ? ident(chain.root) : undefined);
      if (rootName !== undefined && node.type !== "ObjectExpression") {
        const b = resolveBinding(path, rootName);
        const here: Site = { ...site, path, depth };
        if (b.kind === "param" && !isContextParam(b.fn, b.fnPath, b.index)) {
          if (this.notMutated(here, b.fn, rootName)) {
            this.passThrough(b, [...(chain?.props ?? []), ...rest], node, here, check);
          }
          return;
        }
        if (b.kind === "const" && !chain) {
          if (!this.unchanged(here, b.scope, rootName, node, "the object", true)) return;
          arg = b.init;
          path = b.scopePath;
          depth += 1;
          n -= 1; // read the same prop from the const's value
          continue;
        }
        this.cannotTell(
          site.module,
          node,
          site.label,
          `the lint cannot read \`${prop}\` of this argument`,
        );
        return;
      }
      if (node.type !== "ObjectExpression") {
        this.cannotTell(
          site.module,
          node,
          site.label,
          `the lint cannot read \`${prop}\` of this argument`,
        );
        return;
      }
      const objectProps = node.properties as Node[];
      const index = objectProps.findLastIndex(
        (p) => p.type === "Property" && !p.computed && propName(p) === prop,
      );
      const after = objectProps
        .slice(index + 1)
        .filter((p) => p.type === "SpreadElement" && !literalWithout(p.argument as Node, prop));
      const computed = objectProps.some((p) => p.type === "Property" && p.computed);
      if (after.length > 0 || computed) {
        this.cannotTell(
          site.module,
          node,
          site.label,
          `\`${prop}\` may be set by a spread or computed key`,
        );
        return;
      }
      const found = objectProps[index];
      if (found && found.kind !== "init") {
        this.cannotTell(site.module, found, site.label, `\`${prop}\` is an accessor`);
        return;
      }
      arg = found ? (found.value as Node) : undefined;
    }
    check(site.module, arg, path, depth);
  }

  /** A parameter must not be reassigned or have its members assigned or deleted in its function. */
  private notMutated(site: Site, fn: Node, name: string): boolean {
    for (const ref of references(site.module.parsed.program, name)) {
      if (ref.node.start < fn.start || ref.node.end > fn.end) continue;
      if (useKind(ref) === "changed") {
        this.cannotTell(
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

  /** Finds the calls (`name(…)`) or constructions (`new name(…)`) of a top-level function or class. */
  private checkSites(
    module: OwnModule,
    callee: { name: string; construct: boolean },
    check: (module: OwnModule, args: Node[], path: Node[]) => void,
    label: string,
    pkg: string,
  ): void {
    const seen = new Set<string>();
    const direct = (parent: Node | undefined, key: string): boolean =>
      parent !== undefined &&
      key === "callee" &&
      (callee.construct ? parent.type === "NewExpression" : parent.type === "CallExpression");
    // `local`: `name` is a binding of `m` (false for a name `m` only re-exports)
    const visit = (m: OwnModule, name: string, depth: number, local: boolean) => {
      const key = `${m.parsed.file}\0${name}\0${local}`;
      if (seen.has(key) || depth > MAX_DEPTH) return;
      seen.add(key);
      for (const ref of local ? references(m.parsed.program, name) : []) {
        const parent = ref.path.at(-1);
        if (parent && direct(parent, ref.key)) {
          check(m, parent.arguments as Node[], [...ref.path, parent]);
          continue;
        }
        if (parent?.type === "ExportSpecifier" || parent?.type === "ExportDefaultDeclaration") {
          continue;
        }
        this.cannotTell(
          m,
          ref.node,
          label,
          `\`${name}\` is used other than by a direct ${callee.construct ? "`new`" : "call"}, so the lint cannot see the options it gets (from ${pkg})`,
        );
      }
      for (const other of this.modules) {
        for (const [localName, imported] of importsOf(other, m)) {
          if (
            imported === name ||
            (imported === "default" && exportsDefault(m.parsed.program, name))
          ) {
            visit(other, localName, depth + 1, true);
          }
          if (imported === "*") {
            for (const ref of references(other.parsed.program, localName)) {
              const parent = ref.path.at(-1);
              if (parent?.type !== "MemberExpression" || ident(parent.property) !== name) continue;
              const grand = ref.path.at(-2);
              if (grand && direct(grand, keyOf(grand, parent))) {
                check(other, grand.arguments as Node[], [...ref.path.slice(0, -1), grand]);
              } else {
                this.cannotTell(
                  other,
                  parent,
                  label,
                  `\`${localName}.${name}\` is used other than by a direct call`,
                );
              }
            }
          }
        }
        for (const reexport of reexportsOf(other, m, name)) {
          visit(other, reexport, depth + 1, false);
        }
      }
    };
    visit(module, callee.name, 0, true);
  }
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The object literal a function returns: an arrow function's expression body, or the argument of
 * the only `return` among its body's top-level statements. Undefined for anything else.
 */
function returnedObject(fn: Node): Node | undefined {
  if (
    fn.type !== "FunctionDeclaration" &&
    fn.type !== "FunctionExpression" &&
    fn.type !== "ArrowFunctionExpression"
  ) {
    return undefined;
  }
  const body = fn.body as Node;
  if (body.type !== "BlockStatement") {
    const value = unwrap(body);
    return value.type === "ObjectExpression" ? value : undefined;
  }
  const returns = (body.body as Node[]).filter((s) => s.type === "ReturnStatement");
  if (returns.length !== 1) return undefined;
  const argument = (returns[0] as Node).argument as Node | null;
  const value = argument ? unwrap(argument) : undefined;
  return value?.type === "ObjectExpression" ? value : undefined;
}

function isFunctionLike(node: Node): boolean {
  return node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";
}

function hasMethod(cls: Node, name: string): boolean {
  return ((cls.body as Node).body as Node[]).some(
    (m) =>
      (m.type === "MethodDefinition" &&
        m.kind === "method" &&
        !m.computed &&
        ident(m.key) === name) ||
      (m.type === "PropertyDefinition" &&
        !m.computed &&
        ident(m.key) === name &&
        m.value != null &&
        isFunctionLike(unwrap(m.value as Node))),
  );
}

/** Local names `importer` binds from `target` (`[local, imported]`, `*` for a namespace). */
function importsOf(importer: OwnModule, target: OwnModule): [string, string][] {
  const out: [string, string][] = [];
  for (const statement of importer.parsed.program.body as Node[]) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const source = stringValue(statement.source);
    if (source === undefined || importer.resolve(source) !== target.parsed.file) continue;
    for (const s of statement.specifiers as Node[]) {
      const local = ident(s.local);
      if (!local || s.importKind === "type") continue;
      out.push([local, importedName(s)]);
    }
  }
  return out;
}

/** Names under which `module` re-exports `name` of `target` (`export { name as x } from`). */
function reexportsOf(module: OwnModule, target: OwnModule, name: string): string[] {
  const out: string[] = [];
  for (const statement of module.parsed.program.body as Node[]) {
    if (statement.type !== "ExportNamedDeclaration" || !statement.source) continue;
    const source = stringValue(statement.source);
    if (source === undefined || module.resolve(source) !== target.parsed.file) continue;
    for (const s of statement.specifiers as Node[]) {
      if ((ident(s.local) ?? stringValue(s.local)) === name) {
        const exported = ident(s.exported) ?? stringValue(s.exported);
        if (exported) out.push(exported);
      }
    }
  }
  return out;
}

function exportsDefault(program: Node, name: string): boolean {
  for (const statement of program.body as Node[]) {
    if (statement.type !== "ExportDefaultDeclaration") continue;
    const decl = statement.declaration as Node;
    if (ident(decl) === name || ident(decl.id) === name) return true;
  }
  return false;
}

/**
 * Pure members of node's network modules and of `node:process`: helpers that open no connection
 * and load no code. Anything else of these modules, or a use the lint cannot follow, counts as raw
 * egress.
 */
export const PURE_NODE_MEMBERS: Readonly<Record<string, ReadonlySet<string>>> = {
  "node:net": new Set(["isIP", "isIPv4", "isIPv6", "BlockList", "SocketAddress"]),
  "node:http": new Set(["STATUS_CODES", "METHODS", "validateHeaderName", "validateHeaderValue"]),
  "node:https": new Set([]),
  "node:tls": new Set(["checkServerIdentity", "rootCertificates", "getCiphers"]),
  "node:http2": new Set(["constants"]),
  "node:dgram": new Set([]),
  "node:process": new Set([
    "env",
    "platform",
    "arch",
    "version",
    "versions",
    "release",
    "pid",
    "ppid",
    "cwd",
    "nextTick",
    "hrtime",
    "memoryUsage",
    "cpuUsage",
    "resourceUsage",
    "uptime",
    "argv",
    "execArgv",
    "exitCode",
    "emitWarning",
    "on",
    "off",
    "once",
    "stdout",
    "stderr",
    "title",
    "features",
  ]),
};

/**
 * Whether every reference to `spec` in the module uses only `allowed` members: named imports of
 * them, or a default / namespace binding read only as `x.member` with a static name. Any other form
 * (a dynamic member, the binding as a value, `require()`, `import()`, `import = require()`, a
 * re-export) is not, nor is an import the lint cannot find in the source.
 */
export function usesOnlyMembers(
  program: Node,
  spec: string,
  allowed: ReadonlySet<string>,
): boolean {
  const bare = (m: string) => m.replace(/^node:/, "");
  let pure = true;
  let found = false;
  for (const { node, source } of moduleRefs(program)) {
    if (bare(source) !== bare(spec)) continue;
    found = true;
    if (node.type !== "ImportDeclaration") {
      pure = false;
      break;
    }
    for (const s of node.specifiers as Node[]) {
      if (s.importKind === "type") continue;
      if (s.type === "ImportSpecifier") {
        const name = ident(s.imported) ?? stringValue(s.imported);
        if (name === undefined || !allowed.has(name)) pure = false;
        continue;
      }
      const local = ident(s.local);
      if (!local) {
        pure = false;
        continue;
      }
      for (const ref of references(program, local)) {
        const parent = ref.path.at(-1);
        const member =
          parent?.type === "MemberExpression" && ref.key === "object"
            ? parent.computed
              ? stringValue(parent.property)
              : ident(parent.property)
            : undefined;
        if (member === undefined || !allowed.has(member)) pure = false;
      }
    }
  }
  // An import the lint cannot locate in the source is not known to be pure.
  return pure && found;
}
