import { propName, unwrap } from "./plugin-permissions.js";
import type { Finding, Node, ParsedFile } from "./source.js";
import { stringValue } from "./source.js";

/**
 * How the egress lint judges vendor SDKs that can be routed through ctx.net (plan P1.2b routes):
 * not by scanning their bundled transport code, but by how the plugin's own code constructs them.
 * A client constructed with its transport option backed by the plugin's code (`ctx.net.fetch`, a
 * function or object the plugin defines, or `configUrlFetch(ctx.net, …)` without `platform`) is
 * routed; one constructed without it, with a transport from another package, or used in a way the
 * lint cannot follow is a finding. Every raw primitive in the plugin's own code is still found by
 * the plain scan, so a function the plugin writes can only reach the network through ctx.net or
 * through a dependency the lint reports on its own.
 */

type Role =
  /** A client whose transport is the `option` property of its `arg`-th constructor argument. */
  | {
      kind: "client";
      /** The option's key; `[name]` is a computed key of the symbol `name` exported by the SDK. */
      option: string;
      arg: number;
      /** A function called directly (`createRemoteJWKSet(…)`) rather than a class constructed with `new`. */
      call?: true;
    }
  /** Opens its own connection; only `permissions.fullAccess.rawEgress` covers it. */
  | { kind: "raw"; why: string }
  /** Values without a transport of their own (errors, commands, helpers). */
  | { kind: "inert" };

interface RoutableSdk {
  matches(pkg: string): boolean;
  /** The role of an export (`default` for the default export); undefined when the lint does not know it. */
  role(exported: string): Role | undefined;
}

const fetchClient = (arg = 0): Role => ({ kind: "client", option: "fetch", arg });
const INERT: Role = { kind: "inert" };
const vendorErrors = /(?:Error|Exception)$/;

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
        ? fetchClient()
        : vendorErrors.test(name) || name === "toFile"
          ? INERT
          : undefined,
  },
  {
    matches: (pkg) => pkg === "@anthropic-ai/sdk",
    role: (name) =>
      ["default", "Anthropic"].includes(name)
        ? fetchClient()
        : vendorErrors.test(name) || name === "toFile"
          ? INERT
          : undefined,
  },
  {
    // a `requestHandler` backed by ctx.net
    matches: (pkg) => pkg.startsWith("@aws-sdk/client-"),
    role: (name) =>
      /Client$/.test(name)
        ? { kind: "client", option: "requestHandler", arg: 0 }
        : /Command$/.test(name) || vendorErrors.test(name) || /^paginate/.test(name)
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
      ["StreamableHTTPClientTransport", "SSEClientTransport"].includes(name)
        ? fetchClient(1)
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
        ? { kind: "client", option: "[customFetch]", arg: 1, call: true }
        : JOSE_LOCAL.has(name) || vendorErrors.test(name)
          ? INERT
          : undefined,
  },
  {
    // the SDK's `httpInstance` → an adapter over ctx.net.fetch
    matches: (pkg) => pkg === "@larksuiteoapi/node-sdk",
    role: (name) =>
      name === "Client"
        ? { kind: "client", option: "httpInstance", arg: 0 }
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

const WRAPPER_TYPES = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSInstantiationExpression",
  "TSParameterProperty",
]);
const isTypeOnly = (n: Node) => n.type.startsWith("TS") && !WRAPPER_TYPES.has(n.type);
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
      (node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration") &&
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

/** Identifier uses of `name` as a value (not declarations, property keys or specifier names). */
function references(program: Node, name: string): Visit[] {
  const out: Visit[] = [];
  walkValues(program, (v) => {
    if (v.node.type !== "Identifier" || v.node.name !== name) return;
    const parent = v.path.at(-1);
    if (!parent) return;
    if (parent.type === "MemberExpression" && v.key === "property" && !parent.computed) return;
    if ((parent.type === "Property" || parent.type === "MethodDefinition") && v.key === "key") {
      // `{ name }` shorthand is a use; `{ name: … }` is a key
      if (!(parent.type === "Property" && parent.shorthand && v.key === "key")) return;
    }
    if (parent.type === "PropertyDefinition" && v.key === "key" && !parent.computed) return;
    if (
      parent.type === "ImportSpecifier" ||
      parent.type === "ImportDefaultSpecifier" ||
      parent.type === "ImportNamespaceSpecifier"
    ) {
      return;
    }
    if (parent.type === "ExportSpecifier" && v.key === "exported") return;
    if (
      (parent.type === "FunctionDeclaration" ||
        parent.type === "ClassDeclaration" ||
        parent.type === "ClassExpression" ||
        parent.type === "FunctionExpression") &&
      v.key === "id"
    ) {
      return;
    }
    if (parent.type === "VariableDeclarator" && v.key === "id") return;
    if (parent.type === "LabeledStatement" || parent.type === "BreakStatement") return;
    out.push({ node: v.node, path: [...v.path], key: v.key });
  });
  return out;
}

const enclosingFunction = (path: Node[]): Node | undefined => [...path].reverse().find(isFunction);

/** The index of a parameter named `name` of `fn` (plain or with a default), or -1. */
function paramIndex(fn: Node, name: string): number {
  return (fn.params as Node[]).findIndex((p) => {
    const param = p.type === "TSParameterProperty" ? (p.parameter as Node) : p;
    if (ident(param) === name) return true;
    return param.type === "AssignmentPattern" && ident(param.left) === name;
  });
}

/** What a function or class is called by: its name, when the plugin can call it by name. */
function calleeName(fn: Node, path: Node[]): { name: string; construct: boolean } | undefined {
  const parent = path.at(-1);
  if (fn.type === "FunctionDeclaration") {
    const name = ident(fn.id);
    return name ? { name, construct: false } : undefined;
  }
  if (parent?.type === "VariableDeclarator") {
    const name = ident(parent.id);
    return name ? { name, construct: false } : undefined;
  }
  if (parent?.type === "MethodDefinition" && parent.kind === "constructor") {
    const cls = path.at(-3);
    const name =
      ident(cls?.id) ??
      (cls?.type === "ClassExpression" && path.at(-4)?.type === "VariableDeclarator"
        ? ident(path.at(-4)?.id)
        : undefined);
    return name ? { name, construct: true } : undefined;
  }
  return undefined;
}

/** The top-level binding of `name` in a module: its declaration node, or its import. */
function declarationOf(
  program: Node,
  name: string,
):
  | { kind: "import"; source: string; imported: string }
  | { kind: "local"; node: Node }
  | undefined {
  for (const statement of program.body as Node[]) {
    const decl =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? (statement.declaration as Node | null)
        : statement;
    if (!decl) continue;
    if (decl.type === "ImportDeclaration") {
      for (const spec of decl.specifiers as Node[]) {
        if (ident(spec.local) !== name) continue;
        const source = stringValue(decl.source) ?? "";
        const imported =
          spec.type === "ImportDefaultSpecifier"
            ? "default"
            : spec.type === "ImportNamespaceSpecifier"
              ? "*"
              : (ident(spec.imported) ?? stringValue(spec.imported) ?? "");
        return { kind: "import", source, imported };
      }
    }
    if (
      (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") &&
      ident(decl.id) === name
    ) {
      return { kind: "local", node: decl };
    }
    if (decl.type === "VariableDeclaration") {
      for (const d of decl.declarations as Node[]) {
        if (ident(d.id) === name) return { kind: "local", node: d };
      }
    }
  }
  return undefined;
}

/** A local `const` inside a function body or module, for one level of value resolution. */
function localInit(path: Node[], name: string): Node | undefined {
  for (const scope of [...path].reverse()) {
    const body =
      scope.type === "Program"
        ? scope.body
        : scope.type === "BlockStatement"
          ? scope.body
          : undefined;
    if (!Array.isArray(body)) continue;
    for (const statement of body as Node[]) {
      const decl =
        statement.type === "ExportNamedDeclaration"
          ? (statement.declaration as Node | null)
          : statement;
      if (decl?.type === "VariableDeclaration") {
        for (const d of decl.declarations as Node[]) {
          if (ident(d.id) === name) return (d.init as Node | null) ?? undefined;
        }
      }
      if (
        (decl?.type === "FunctionDeclaration" || decl?.type === "ClassDeclaration") &&
        ident(decl.id) === name
      ) {
        return decl;
      }
    }
  }
  return undefined;
}

const MAX_DEPTH = 6;

/** Judges the routing of every SDK import of the plugin's own code. */
export class SdkRouting {
  private readonly findings: Finding[] = [];
  private readonly modules: OwnModule[];

  constructor(modules: Iterable<OwnModule>) {
    this.modules = [...modules];
  }

  check(imports: readonly SdkImport[]): Finding[] {
    for (const i of imports) this.checkImport(i);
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
    walkValues(program, ({ node }) => {
      const source =
        node.type === "ImportDeclaration" ||
        node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        node.type === "ImportExpression"
          ? stringValue(node.source)
          : node.type === "CallExpression" && ident(node.callee) === "require"
            ? stringValue((node.arguments as Node[])[0])
            : undefined;
      if (source !== spec) return;
      if (node.type !== "ImportDeclaration") {
        this.cannotTell(
          module,
          node,
          i.pkg,
          "the lint follows only `import … from` bindings of a vendor SDK, not re-exports, require() or import()",
        );
        return;
      }
      for (const s of node.specifiers as Node[]) {
        if (s.importKind === "type") continue;
        const local = ident(s.local);
        if (!local) continue;
        const imported =
          s.type === "ImportDefaultSpecifier"
            ? "default"
            : s.type === "ImportNamespaceSpecifier"
              ? "*"
              : (ident(s.imported) ?? stringValue(s.imported) ?? "");
        for (const ref of references(program, local)) this.checkUse(i, imported, local, ref);
      }
    });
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
      at = {
        node: parent,
        path: ref.path.slice(0, -1),
        key: ref.path.at(-2) ? keyOf(ref.path.at(-2) as Node, parent) : "",
      };
      label = `${local}.${member}`;
    }
    const role = i.sdk.role(exported);
    const parent = at.path.at(-1);
    const called = parent?.type === "CallExpression" && at.key === "callee";
    if (called && role?.kind === "client" && role.call) {
      const args = parent.arguments as Node[];
      this.checkOptions(i.module, args[role.arg], at.path, role.option, `${label}(…)`, i.pkg, 0);
      return;
    }
    const constructed = parent?.type === "NewExpression" && at.key === "callee";
    if (constructed) {
      if (!role) {
        if (i.bundlesEgress) {
          this.cannotTell(
            i.module,
            at.node,
            `new ${label}(…)`,
            `the lint does not know whether \`${exported}\` from ${i.pkg} opens connections`,
          );
        }
        return;
      }
      if (role.kind === "inert") return;
      if (role.kind === "raw") {
        this.rawClient(i.module, at.node, label, i.pkg, role.why);
        return;
      }
      const args = parent.arguments as Node[];
      this.checkOptions(
        i.module,
        args[role.arg],
        at.path,
        role.option,
        `new ${label}(…)`,
        i.pkg,
        0,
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
      if (!role) {
        this.cannotTell(
          i.module,
          at.node,
          `class extends ${label}`,
          `the lint does not know \`${exported}\` from ${i.pkg}`,
        );
        return;
      }
      this.checkSubclass(i, parent, at.path.slice(0, -1), role, label);
      return;
    }
    // Reading a static member (`Anthropic.APIError`), `instanceof`, and other non-constructing uses
    if (parent?.type === "MemberExpression" && at.key === "object") {
      const member = parent.computed ? stringValue(parent.property) : ident(parent.property);
      const grand = at.path.at(-2);
      const invoked =
        (grand?.type === "NewExpression" || grand?.type === "CallExpression") &&
        grand.callee === parent;
      const sub = member === undefined ? undefined : i.sdk.role(member);
      if (sub?.kind === "inert" || (!invoked && sub?.kind !== "client" && sub?.kind !== "raw"))
        return;
      if (sub?.kind === "raw") {
        this.rawClient(i.module, parent, `${label}.${member}`, i.pkg, sub.why);
        return;
      }
      if (
        grand &&
        sub?.kind === "client" &&
        (sub.call ? grand.type === "CallExpression" : grand.type === "NewExpression")
      ) {
        const args = grand.arguments as Node[];
        this.checkOptions(
          i.module,
          args[sub.arg],
          at.path.slice(0, -1),
          sub.option,
          `${sub.call ? "" : "new "}${label}.${member}(…)`,
          i.pkg,
          0,
        );
        return;
      }
      if (sub === undefined && !i.bundlesEgress) return;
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
    )
      return;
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

  /** `class X extends Client`: its `super(…)` calls are the constructions, or `new X(…)` when it has no constructor. */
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
      const name =
        ident(cls.id) ??
        (path.at(-1)?.type === "VariableDeclarator" ? ident(path.at(-1)?.id) : undefined);
      if (!name) {
        this.cannotTell(
          i.module,
          cls,
          `class extends ${label}`,
          "an anonymous subclass cannot be followed",
        );
        return;
      }
      this.checkSites(
        i.module,
        { name, construct: true },
        (site, args, sitePath) =>
          this.checkOptions(
            site,
            args[role.arg],
            sitePath,
            role.option,
            `new ${name}(…)`,
            i.pkg,
            1,
          ),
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
        const args = v.node.arguments as Node[];
        this.checkOptions(
          i.module,
          args[role.arg],
          [...ctorPath, ctorFn, ...v.path],
          role.option,
          `super(…) of ${label}`,
          i.pkg,
          0,
        );
      }
    });
    if (supers === 0)
      this.cannotTell(
        i.module,
        ctor,
        `class extends ${label}`,
        "its constructor has no super(…) call to follow",
      );
  }

  /** The options object of a client construction must route `option` through ctx.net. */
  private checkOptions(
    module: OwnModule,
    arg: Node | undefined,
    path: Node[],
    option: string,
    site: string,
    pkg: string,
    depth: number,
  ): void {
    const unrouted = (node: Node) =>
      this.add(
        module,
        node,
        `\`${site}\` (${pkg}) is ${site.startsWith("new ") || site.startsWith("super(") ? "constructed" : "called"} without a \`${option}\` option, so it uses the SDK's own transport, which bypasses ctx.net. Pass \`${option}\` backed by ctx.net.fetch (for example \`${option === "fetch" ? "fetch: ctx.net.fetch" : `${option}: <an adapter over ctx.net.fetch>`}\`), or declare permissions.fullAccess.rawEgress with a purpose.`,
      );
    if (depth > MAX_DEPTH) {
      if (arg) this.cannotTell(module, arg, site, "the options pass through too many functions");
      return;
    }
    if (!arg) {
      const last = path.at(-1);
      unrouted(last ?? module.parsed.program);
      return;
    }
    const node = unwrap(arg);
    if (node.type === "ObjectExpression") {
      const props = node.properties as Node[];
      let index = -1;
      const isKey = (p: Node) => optionKey(module, p, option, pkg);
      props.forEach((p, n) => {
        if (isKey(p)) index = n;
      });
      const spreadsAfter = props.slice(index + 1).filter((p) => p.type === "SpreadElement");
      if (index >= 0 && spreadsAfter.length === 0) {
        this.checkValue(module, (props[index] as Node).value as Node, path, site, pkg, depth);
        return;
      }
      if (
        props.some((p) => p.type !== "Property" && p.type !== "SpreadElement") ||
        props.some((p) => p.type === "Property" && p.computed && !isKey(p))
      ) {
        this.cannotTell(
          module,
          node,
          site,
          `its options have computed keys that may set \`${option}\``,
        );
        return;
      }
      const spreads = (index >= 0 ? spreadsAfter : props.filter((p) => p.type === "SpreadElement"))
        .map((p) => p.argument as Node)
        .filter((spread) => !literalWithout(spread, option));
      if (spreads.length === 0) {
        unrouted(node);
        return;
      }
      if (spreads.length > 1) {
        this.cannotTell(module, node, site, `\`${option}\` may come from several spread objects`);
        return;
      }
      this.checkOptions(module, spreads[0], path, option, site, pkg, depth + 1);
      return;
    }
    if (node.type === "Identifier") {
      const name = String(node.name);
      const fn = enclosingFunction(path);
      const index = fn ? paramIndex(fn, name) : -1;
      if (fn && index >= 0) {
        this.passThrough(
          module,
          fn,
          path,
          index,
          [],
          (m, a, p) => this.checkOptions(m, a, p, option, site, pkg, depth + 1),
          site,
          pkg,
          node,
        );
        return;
      }
      const init = localInit(path, name);
      if (init && init.type !== "FunctionDeclaration" && init.type !== "ClassDeclaration") {
        this.checkOptions(module, init, path, option, site, pkg, depth + 1);
        return;
      }
    }
    if (node.type === "MemberExpression") {
      const chain = memberChain(node);
      const fn = enclosingFunction(path);
      const index = chain && fn ? paramIndex(fn, chain.root) : -1;
      if (chain && fn && index >= 0) {
        this.passThrough(
          module,
          fn,
          path,
          index,
          chain.props,
          (m, a, p) => this.checkOptions(m, a, p, option, site, pkg, depth + 1),
          site,
          pkg,
          node,
        );
        return;
      }
    }
    this.cannotTell(
      module,
      node,
      site,
      `the lint cannot read \`${option}\` from this options expression`,
    );
  }

  /** A transport value is routed when it is ctx.net, plugin code, or configUrlFetch without `platform`. */
  private checkValue(
    module: OwnModule,
    value: Node,
    path: Node[],
    site: string,
    pkg: string,
    depth: number,
  ): void {
    const node = unwrap(value);
    const program = module.parsed.program;
    const fromPackage = (source: string) =>
      this.add(
        module,
        node,
        `The transport of \`${site}\` (${pkg}) comes from \`${source}\`, which opens connections itself and bypasses ctx.net. Pass ctx.net.fetch or an adapter the plugin defines over it, or declare permissions.fullAccess.rawEgress with a purpose.`,
      );
    if (depth > MAX_DEPTH) {
      this.cannotTell(module, node, site, "its transport passes through too many functions");
      return;
    }
    switch (node.type) {
      case "ArrowFunctionExpression":
      case "FunctionExpression":
      case "ObjectExpression":
      case "ClassExpression":
        // Plugin code: its own raw primitives are found by the plain scan.
        return;
      case "ConditionalExpression":
        this.checkValue(module, node.consequent as Node, path, site, pkg, depth);
        this.checkValue(module, node.alternate as Node, path, site, pkg, depth);
        return;
      case "LogicalExpression":
        this.checkValue(module, node.left as Node, path, site, pkg, depth);
        this.checkValue(module, node.right as Node, path, site, pkg, depth);
        return;
      case "MemberExpression": {
        if (isNetFetch(node)) return;
        const chain = memberChain(node);
        const fn = enclosingFunction(path);
        const index = chain && fn ? paramIndex(fn, chain.root) : -1;
        if (chain && fn && index >= 0) {
          this.passThrough(
            module,
            fn,
            path,
            index,
            chain.props,
            (m, a, p) => {
              if (a) this.checkValue(m, a, p, site, pkg, depth + 1);
              else
                this.cannotTell(
                  m,
                  p.at(-1) ?? m.parsed.program,
                  site,
                  "a caller passes no transport",
                );
            },
            site,
            pkg,
            node,
          );
          return;
        }
        if (chain) {
          const decl = declarationOf(program, chain.root);
          if (decl?.kind === "import" && packageOf(decl.source) === undefined) return; // own namespace
        }
        this.cannotTell(
          module,
          node,
          site,
          "its transport is a property the lint cannot trace to ctx.net",
        );
        return;
      }
      case "CallExpression":
      case "NewExpression": {
        const callee = unwrap(node.callee as Node);
        if (callee.type === "MemberExpression") {
          if (
            node.type === "CallExpression" &&
            ident(callee.property) === "bind" &&
            isNetFetch(unwrap(callee.object as Node))
          )
            return;
          const chain = memberChain(callee);
          const decl = chain ? declarationOf(program, chain.root) : undefined;
          if (decl?.kind === "import" && packageOf(decl.source) === undefined) return;
          if (decl?.kind === "import") {
            fromPackage(decl.source);
            return;
          }
          this.cannotTell(
            module,
            node,
            site,
            "its transport is built by a method the lint cannot follow",
          );
          return;
        }
        const name = ident(callee);
        if (!name) break;
        const decl = declarationOf(program, name) ?? localDecl(path, name);
        if (decl?.kind === "local") return; // a function or class of the plugin
        if (decl?.kind === "import") {
          if (packageOf(decl.source) === undefined) return;
          if (decl.source === "@capybara-hq/plugin-sdk" && decl.imported === "configUrlFetch") {
            this.checkConfigUrlFetch(module, node, site);
            return;
          }
          fromPackage(decl.source);
          return;
        }
        break;
      }
      case "Identifier": {
        const name = String(node.name);
        if (name === "undefined") {
          this.add(
            module,
            node,
            `\`${site}\` (${pkg}) gets an undefined transport, so the SDK uses its own, which bypasses ctx.net. Pass ctx.net.fetch or an adapter over it.`,
          );
          return;
        }
        const fn = enclosingFunction(path);
        const index = fn ? paramIndex(fn, name) : -1;
        if (fn && index >= 0) {
          this.passThrough(
            module,
            fn,
            path,
            index,
            [],
            (m, a, p) => {
              if (a) this.checkValue(m, a, p, site, pkg, depth + 1);
              else
                this.cannotTell(
                  m,
                  p.at(-1) ?? m.parsed.program,
                  site,
                  "a caller passes no transport",
                );
            },
            site,
            pkg,
            node,
          );
          return;
        }
        const init = localInit(path, name);
        if (init) {
          if (init.type === "FunctionDeclaration" || init.type === "ClassDeclaration") return;
          this.checkValue(module, init, path, site, pkg, depth + 1);
          return;
        }
        const decl = declarationOf(program, name);
        if (decl?.kind === "local") return;
        if (decl?.kind === "import") {
          if (packageOf(decl.source) === undefined) return;
          fromPackage(decl.source);
          return;
        }
        if (["fetch", "globalThis", "global", "WebSocket"].includes(name)) {
          this.add(
            module,
            node,
            `\`${site}\` (${pkg}) gets the global \`${name}\`, which bypasses ctx.net. Pass ctx.net.fetch or an adapter over it.`,
          );
          return;
        }
        break;
      }
    }
    this.cannotTell(module, node, site, "the lint cannot trace its transport to ctx.net");
  }

  private checkConfigUrlFetch(module: OwnModule, call: Node, site: string): void {
    const opts = (call.arguments as Node[])[1];
    const object = opts && unwrap(opts);
    if (object?.type !== "ObjectExpression") {
      this.cannotTell(
        module,
        call,
        site,
        "configUrlFetch's options are not an inline object, so the lint cannot see whether `platform` is set",
      );
      return;
    }
    const props = object.properties as Node[];
    if (props.some((p) => p.type !== "Property" || p.computed)) {
      this.cannotTell(
        module,
        call,
        site,
        "configUrlFetch's options are spread or computed, so `platform` may be set",
      );
      return;
    }
    const platform = props.find((p) => propName(p) === "platform");
    if (platform) {
      this.add(
        module,
        platform,
        `configUrlFetch(…, { platform }) returns the global fetch for the platform's own URL, so \`${site}\` bypasses ctx.net there. Drop \`platform\` so every request goes through ctx.net.`,
      );
    }
  }

  /**
   * A value taken from parameter `index` (then `props`) of `fn` is judged at every call site of
   * `fn` in the plugin's code. A function the lint cannot find callers of by name is a finding.
   */
  private passThrough(
    module: OwnModule,
    fn: Node,
    path: Node[],
    index: number,
    props: string[],
    check: (module: OwnModule, arg: Node | undefined, path: Node[]) => void,
    site: string,
    pkg: string,
    at: Node,
  ): void {
    const fnPath = path.slice(0, path.indexOf(fn));
    const callee = calleeName(fn, fnPath);
    if (!callee) {
      this.cannotTell(
        module,
        at,
        site,
        "its options come from a parameter of a function the lint cannot find the callers of (name it and call it directly)",
      );
      return;
    }
    this.checkSites(
      module,
      callee,
      (siteModule, args, sitePath) => {
        let arg: Node | undefined = args[index];
        for (const prop of props) {
          if (!arg) break;
          const object = unwrap(arg);
          if (object.type !== "ObjectExpression") {
            this.cannotTell(
              siteModule,
              object,
              site,
              `the lint cannot read \`${prop}\` of this argument`,
            );
            return;
          }
          const props2 = object.properties as Node[];
          const found = [...props2].reverse().find((p) => propName(p) === prop);
          if (!found || props2.some((p) => p.type === "SpreadElement")) {
            if (found) {
              this.cannotTell(
                siteModule,
                object,
                site,
                `\`${prop}\` may be overridden by a spread`,
              );
              return;
            }
            arg = undefined;
            break;
          }
          arg = found.value as Node;
        }
        check(siteModule, arg, sitePath);
      },
      site,
      pkg,
    );
  }

  /** Finds the calls (`name(…)`) or constructions (`new name(…)`) of a top-level function or class. */
  private checkSites(
    module: OwnModule,
    callee: { name: string; construct: boolean },
    check: (module: OwnModule, args: Node[], path: Node[]) => void,
    site: string,
    pkg: string,
  ): void {
    const seen = new Set<string>();
    // `local`: `name` is a binding of `m` (false for a name `m` only re-exports)
    const visit = (m: OwnModule, name: string, depth: number, local: boolean) => {
      const key = `${m.parsed.file}\0${name}\0${local}`;
      if (seen.has(key) || depth > MAX_DEPTH) return;
      seen.add(key);
      for (const ref of local ? references(m.parsed.program, name) : []) {
        const parent = ref.path.at(-1);
        const call =
          parent &&
          ref.key === "callee" &&
          (callee.construct ? parent.type === "NewExpression" : parent.type === "CallExpression");
        if (call) {
          check(m, parent.arguments as Node[], ref.path);
          continue;
        }
        if (parent?.type === "ExportSpecifier" || parent?.type === "ExportDefaultDeclaration")
          continue;
        this.cannotTell(
          m,
          ref.node,
          site,
          `\`${name}\` is used other than by a direct ${callee.construct ? "`new`" : "call"}, so the lint cannot see the options it gets (from ${pkg})`,
        );
      }
      for (const other of this.modules) {
        for (const [local, imported] of importsOf(other, m)) {
          if (
            imported === name ||
            (imported === "default" && exportsDefault(m.parsed.program, name))
          ) {
            visit(other, local, depth + 1, true);
          }
          if (imported === "*") {
            for (const ref of references(other.parsed.program, local)) {
              const parent = ref.path.at(-1);
              if (parent?.type === "MemberExpression" && ident(parent.property) === name) {
                const grand = ref.path.at(-2);
                const ok =
                  grand &&
                  (callee.construct
                    ? grand.type === "NewExpression"
                    : grand.type === "CallExpression") &&
                  grand.callee === parent;
                if (ok) check(other, grand.arguments as Node[], ref.path.slice(0, -1));
                else
                  this.cannotTell(
                    other,
                    parent,
                    site,
                    `\`${local}.${name}\` is used other than by a direct call`,
                  );
              }
            }
          }
        }
        for (const reexport of reexportsOf(other, m, name))
          visit(other, reexport, depth + 1, false);
      }
    };
    visit(module, callee.name, 0, true);
  }
}

/**
 * A spread that cannot set `option`: an object literal without it (also behind `cond && …`,
 * `a ? … : …`), or a falsy literal. Spreading those keeps the SDK's default for `option`.
 */
function literalWithout(spread: Node, option: string): boolean {
  const node = unwrap(spread);
  switch (node.type) {
    case "ObjectExpression":
      return (node.properties as Node[]).every((p) =>
        p.type === "SpreadElement"
          ? literalWithout(p.argument as Node, option)
          : p.type === "Property" && !p.computed && propName(p) !== option,
      );
    case "LogicalExpression":
      return node.operator === "&&"
        ? literalWithout(node.right as Node, option)
        : literalWithout(node.left as Node, option) && literalWithout(node.right as Node, option);
    case "ConditionalExpression":
      return (
        literalWithout(node.consequent as Node, option) &&
        literalWithout(node.alternate as Node, option)
      );
    case "Literal":
      return true;
    case "Identifier":
      return node.name === "undefined";
    default:
      return false;
  }
}

/** Whether property `p` sets `option`: its static name, or `[symbol]` for a symbol the SDK exports. */
function optionKey(module: OwnModule, p: Node, option: string, pkg: string): boolean {
  if (!option.startsWith("[")) return propName(p) === option;
  if (p.type !== "Property" || !p.computed) return false;
  const symbol = option.slice(1, -1);
  const key = unwrap(p.key as Node);
  const program = module.parsed.program;
  const name = ident(key);
  if (name !== undefined) {
    const decl = declarationOf(program, name);
    return decl?.kind === "import" && packageOf(decl.source) === pkg && decl.imported === symbol;
  }
  const chain = key.type === "MemberExpression" ? memberChain(key) : undefined;
  if (chain?.props.length !== 1 || chain.props[0] !== symbol) return false;
  const decl = declarationOf(program, chain.root);
  return decl?.kind === "import" && packageOf(decl.source) === pkg && decl.imported === "*";
}

function keyOf(parent: Node, child: Node): string {
  for (const [k, v] of Object.entries(parent)) {
    if (v === child) return k;
    if (Array.isArray(v) && v.includes(child)) return k;
  }
  return "";
}

function localDecl(path: Node[], name: string): { kind: "local"; node: Node } | undefined {
  const init = localInit(path, name);
  return init ? { kind: "local", node: init } : undefined;
}

function memberChain(node: Node): { root: string; props: string[] } | undefined {
  const props: string[] = [];
  let cur = unwrap(node);
  while (cur.type === "MemberExpression") {
    const name = cur.computed ? stringValue(cur.property) : ident(cur.property);
    if (name === undefined) return undefined;
    props.unshift(name);
    cur = unwrap(cur.object as Node);
  }
  const root = ident(cur) ?? (cur.type === "ThisExpression" ? "this" : undefined);
  return root === undefined ? undefined : { root, props };
}

/** `ctx.net.fetch`, `this.ctx.net.fetch`, `net.fetch`: the brokered fetch itself. */
function isNetFetch(node: Node): boolean {
  const chain = memberChain(node);
  if (chain?.props.at(-1) !== "fetch") return false;
  const owner = chain.props.length >= 2 ? chain.props.at(-2) : chain.root;
  return owner === "net";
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
      out.push([
        local,
        s.type === "ImportDefaultSpecifier"
          ? "default"
          : s.type === "ImportNamespaceSpecifier"
            ? "*"
            : (ident(s.imported) ?? stringValue(s.imported) ?? ""),
      ]);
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
 * Pure members of node's network modules: helpers that open no connection. Anything else of these
 * modules (`connect`, `createConnection`, `Socket`, `request`, `get`, `Agent`, `createSocket`, …)
 * or a use the lint cannot follow counts as raw egress.
 */
export const PURE_NODE_MEMBERS: Readonly<Record<string, ReadonlySet<string>>> = {
  "node:net": new Set(["isIP", "isIPv4", "isIPv6", "BlockList", "SocketAddress"]),
  "node:http": new Set(["STATUS_CODES", "METHODS", "validateHeaderName", "validateHeaderValue"]),
  "node:https": new Set([]),
  "node:tls": new Set(["checkServerIdentity", "rootCertificates", "getCiphers"]),
  "node:http2": new Set(["constants"]),
  "node:dgram": new Set([]),
};

/**
 * Whether every reference to `spec` in the module uses only `allowed` members: named imports of
 * them, or a default / namespace binding read only as `x.member` with a static name. Any other form
 * (a dynamic member, the binding as a value, `require()`, `import()`, a re-export) is not.
 */
export function usesOnlyMembers(
  program: Node,
  spec: string,
  allowed: ReadonlySet<string>,
): boolean {
  const bare = (m: string) => m.replace(/^node:/, "");
  let pure = true;
  let found = false;
  walkValues(program, ({ node }) => {
    if (!pure) return;
    const source =
      node.type === "ImportDeclaration" ||
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      node.type === "ImportExpression"
        ? stringValue(node.source)
        : node.type === "CallExpression" && ident(node.callee) === "require"
          ? stringValue((node.arguments as Node[])[0])
          : undefined;
    if (source === undefined || bare(source) !== bare(spec)) return;
    found = true;
    if (node.type !== "ImportDeclaration") {
      pure = false;
      return;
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
  });
  // An import the lint cannot locate in the source is not known to be pure.
  return pure && found;
}
