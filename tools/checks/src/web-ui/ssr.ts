import { readFileSync } from "node:fs";
import type { Finding, Node, ParsedFile } from "../source.js";
import { calleeName, checkLineExemption, forEachAstChild, isUseClient } from "./shared.js";

const SSR_RULES = {
  loading: "web-ssr-loading-file",
  client: "web-ssr-client-page",
  location: "web-ssr-location",
  viewValue: "web-ssr-view-value-import",
} as const;

const SSR_EXEMPT = /\/\/\s*ssr-exempt:(.*)$/;

/** Hooks whose function argument runs during render (so a location read there is a render read). */
const RENDER_CALLBACK_HOOKS = new Set(["useState", "useMemo", "useReducer"]);

type FnScopeKind = "component" | "init" | "other";

function isLocationRead(n: Node): boolean {
  if (n.type !== "MemberExpression" || n.computed) return false;
  const prop = (n.property as Node).name;
  if (prop !== "search" && prop !== "pathname") return false;
  const o = n.object as Node;
  if (o.type === "Identifier") return o.name === "location";
  return (
    o.type === "MemberExpression" &&
    !o.computed &&
    (o.object as Node).type === "Identifier" &&
    ["window", "globalThis", "self"].includes((o.object as Node).name as string) &&
    (o.property as Node).name === "location"
  );
}

function isFunctionNode(n: Node): boolean {
  return (
    n.type === "FunctionDeclaration" ||
    n.type === "FunctionExpression" ||
    n.type === "ArrowFunctionExpression"
  );
}

function recordDeclaratorFnName(n: Node, fnNames: Map<Node, string>): void {
  const id = n.id as Node;
  const v = n.init as Node | null;
  if (id.type === "Identifier" && v && /Function/.test(v.type)) {
    fnNames.set(v, id.name as string);
  }
}

function addRenderCallbackArgs(n: Node, init: Set<Node>): Set<Node> {
  const name = calleeName(n);
  if (name === undefined || !RENDER_CALLBACK_HOOKS.has(name)) return init;
  const nextInit = new Set(init);
  for (const a of n.arguments as Node[]) nextInit.add(a);
  return nextInit;
}

function classifyFunctionScope(
  n: Node,
  stack: FnScopeKind[],
  init: Set<Node>,
  fnNames: Map<Node, string>,
): FnScopeKind {
  const name =
    n.type === "FunctionDeclaration"
      ? ((n.id as Node | null)?.name as string | undefined)
      : fnNames.get(n);
  if (init.has(n) && !stack.includes("other")) return "init";
  if (stack.length === 0 && (name === undefined || /^(?:[A-Z]|use[A-Z])/.test(name))) {
    return "component";
  }
  return "other";
}

/**
 * Location reads during render. A text-free AST pass with a function-nesting heuristic: a read is
 * flagged when it is at module level, directly in a component or hook body (a function that is
 * not nested in another function, named with a capital or `use`, or anonymous), or in a callback
 * handed to `useState` / `useMemo` / `useReducer` (initializers run during render). Reads inside
 * any other nested function (handlers, effects, helpers) are not flagged. Limits: a module-level
 * helper that a component calls during render is not followed, and components wrapped in
 * `memo` / `forwardRef` count as anonymous top-level functions. `// ssr-exempt: <reason>`
 * covers a false positive.
 */
function locationReads(p: ParsedFile): Node[] {
  const hits: Node[] = [];
  const fnNames = new Map<Node, string>();
  const visit = (n: Node, stack: FnScopeKind[], init: Set<Node>): void => {
    let next = stack;
    let nextInit = init;
    if (n.type === "VariableDeclarator") {
      recordDeclaratorFnName(n, fnNames);
    } else if (n.type === "CallExpression") {
      nextInit = addRenderCallbackArgs(n, init);
    } else if (isFunctionNode(n)) {
      next = [...stack, classifyFunctionScope(n, stack, init, fnNames)];
    }
    if (isLocationRead(n) && !next.includes("other")) hits.push(n);
    forEachAstChild(n, (child) => visit(child, next, nextInit));
  };
  visit(p.program, [], new Set());
  return hits;
}

/**
 * Value imports and re-exports from `./view` other than its default export: in a server page they
 * are client references, never the value itself (audit docs/design/audits/2026-11-03-unslop-full.md
 * U1). `import type`, inline `type` specifiers, the default import and `export { default }` pass.
 */
function viewValueImports(p: ParsedFile): Node[] {
  const hits: Node[] = [];
  const fromView = (n: Node) =>
    n.source != null && /^\.\/view(?:\.[jt]sx?)?$/.test(String((n.source as Node).value));
  for (const n of (p.program.body as Node[] | undefined) ?? []) {
    if (!fromView(n)) continue;
    if (n.type === "ImportDeclaration") {
      if (n.importKind === "type") continue;
      const bad = (n.specifiers as Node[]).some(
        (sp) => sp.type !== "ImportDefaultSpecifier" && sp.importKind !== "type",
      );
      if (bad) hits.push(n);
    } else if (n.type === "ExportNamedDeclaration" || n.type === "ExportAllDeclaration") {
      if (n.exportKind === "type") continue;
      const specs = (n.specifiers as Node[] | undefined) ?? [];
      const value = (sp: Node) =>
        sp.exportKind !== "type" &&
        String((sp.local as Node).name ?? (sp.local as Node).value) !== "default";
      if (n.type === "ExportAllDeclaration" || specs.some(value)) hits.push(n);
    }
  }
  return hits;
}

export function ssrFindings(file: string, p: ParsedFile, segs: string[]): Finding[] {
  if (segs[0] !== "app") return [];
  const out: Finding[] = [];
  const base = segs.at(-1) ?? "";
  const lines = readFileSync(file, "utf8").split("\n");
  const flag = (rule: string, at: Node, message: string) => {
    const line = p.lineOf(at.start);
    const ex = checkLineExemption(lines, line, SSR_EXEMPT);
    if (ex === "ok") return;
    out.push({
      file,
      line,
      rule,
      message: ex === "empty" ? "`// ssr-exempt:` needs a reason after the colon" : message,
    });
  };

  if (/^loading\.[jt]sx?$/.test(base)) {
    out.push({
      file,
      line: 1,
      rule: SSR_RULES.loading,
      message:
        "no loading.tsx: it would hide the page behind a fallback; the layout prefetches the route's first-paint reads (lib/query/routes.ts) and the view draws its template's loading state from the query cache (docs/superpowers/specs/2026-11-03-web-query-cache-design.md §3)",
    });
  }

  const group = segs[1];
  if (/^page\.[jt]sx?$/.test(base) && (group === "(app)" || group === "(auth)") && isUseClient(p)) {
    out.push({
      file,
      line: 1,
      rule: SSR_RULES.client,
      message:
        'a page.tsx is a server component that renders its "use client" ./view; move the template and interaction into view.tsx, which reads its data from the query cache (the route table in lib/query/routes.ts prefetches the first paint)',
    });
  }

  if (/^page\.[jt]sx?$/.test(base) && !isUseClient(p)) {
    for (const at of viewValueImports(p)) {
      flag(
        SSR_RULES.viewValue,
        at,
        'a server page.tsx imports only the default export and types from its "use client" ./view: any other value is a client reference on the server (a number becomes a function); move the value into a lib module both import',
      );
    }
  }

  for (const hit of locationReads(p)) {
    flag(
      SSR_RULES.location,
      hit,
      "location.search / location.pathname read during render: it differs on the server; take `searchParams` in page.tsx or use `usePathname()` (or `// ssr-exempt: <reason>`)",
    );
  }
  return out;
}
