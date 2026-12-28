import { unwrap } from "../plugin-permissions.js";
import type { Finding, Node } from "../source.js";
import { ident, memberChain } from "./ast.js";
import { type Binding, resolveBinding, topLevel } from "./bindings.js";
import type { OwnModule, Requirement, Site } from "./sdks.js";

const REMEDY =
  "Route it through ctx.net, or declare permissions.fullAccess.rawEgress with a purpose.";

/** Shared finding collector and module lookup helpers for an SdkRouting run. */
export class RoutingContext {
  readonly findings: Finding[] = [];
  readonly modules: OwnModule[];

  constructor(modules: Iterable<OwnModule>) {
    this.modules = [...modules];
  }

  add(module: OwnModule, node: Node, message: string): void {
    this.findings.push({
      file: module.parsed.file,
      line: module.parsed.lineOf(node.start),
      rule: "extension-raw-egress",
      message,
    });
  }

  cannotTell(module: OwnModule, node: Node, what: string, detail: string): void {
    this.add(
      module,
      node,
      `Cannot tell whether \`${what}\` goes through ctx.net: ${detail}. ${REMEDY}`,
    );
  }

  rawClient(module: OwnModule, node: Node, label: string, pkg: string, why: string): void {
    this.add(
      module,
      node,
      `\`${label}\` (${pkg}) ${why}, which ctx.net cannot carry yet. Declare permissions.fullAccess.rawEgress with a purpose (brokered WebSocket and process access arrive with plan 3.1c).`,
    );
  }

  missing(site: Site, node: Node, req: Requirement): void {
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

  ownModule(module: OwnModule, source: string): OwnModule | undefined {
    const file = module.resolve(source);
    return file === undefined ? undefined : this.modules.find((m) => m.parsed.file === file);
  }

  importedDeclaration(
    module: OwnModule,
    b: Extract<Binding, { kind: "import" }>,
  ): Node | undefined {
    const target = this.ownModule(module, b.source);
    if (!target || b.imported === "*" || b.imported === "default") return undefined;
    const decl = topLevel(target.parsed.program, b.imported);
    if (decl.kind === "declaration") return decl.node;
    if (decl.kind === "const") return unwrap(decl.init);
    return undefined;
  }

  isConfigUrlFetch(callee: Node, path: Node[]): boolean {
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
}
