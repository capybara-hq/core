import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  type Finding,
  isParseError,
  listSourceFiles,
  type Node,
  type ParsedFile,
  parseFile,
  walk,
} from "../source.js";
import { routeTableClientImportFindings } from "../web-ui-route-client.js";
import { calleeName, checkLineExemption, forEachAstChild, isUseClient, propKey } from "./shared.js";

/**
 * Query-cache conventions (spec docs/superpowers/specs/2026-11-03-web-query-cache-design.md §8):
 * every network read of the web app is a `defineQuery` (`lib/query/define.ts`, hook-free: server
 * layouts import it), every write a `useAppMutation` (`lib/query/mutation.ts`), keys come
 * from `lib/query/keys.ts`, and a route's first-paint reads are listed in `lib/query/routes.ts`.
 */
const QUERY_RULES = {
  noDirectRead: "web-query-no-direct-read",
  keys: "web-query-keys",
  freshness: "web-query-freshness",
  pageRead: "web-query-page-read",
  routeTable: "web-query-route-table",
  routeClientImport: "web-query-route-client-import",
} as const;

const QUERY_SPEC = "docs/superpowers/specs/2026-11-03-web-query-cache-design.md §8";
const QUERY_EXEMPT = /\/\/\s*query-exempt:(.*)$/;
const KEYS_FILE = "lib/query/keys.ts";
const DEFINE_FILE = "lib/query/define.ts";
const ROUTES_FILE = "lib/query/routes.ts";

/** Calls whose `fn` property may reach the kernel. */
const QUERY_FN_HOSTS = new Set(["defineQuery", "useAppMutation"]);

/** Always a direct read, imported or not. */
const DIRECT_READ_CALLS = new Set(["useLoad", "useServerState", "apiFetch"]);

/** QueryClient methods whose object argument is a filter, not a query definition. */
const QUERY_FILTER_METHODS = new Set([
  "invalidateQueries",
  "cancelQueries",
  "removeQueries",
  "resetQueries",
  "refetchQueries",
  "isFetching",
  "getQueriesData",
  "setQueriesData",
]);

/** Server-side helpers that read nothing from the kernel. */
const SERVER_PURE = new Set([
  "isKernelUnavailable",
  "isSignedOut",
  "currentPath",
  // a request cookie (a remembered view, calendar spec §4.1): no kernel read
  "currentCookie",
  "PATH_HEADER",
  "dehydrateFor",
  "prefetchRoute",
  "serverQueryClient",
]);

/** Exported names of each `src/lib` module (extension stripped) that perform a kernel call. */
export type ReaderMap = Map<string, Set<string>>;

interface Bound {
  /** `reader`: a kernel-calling lib export; `server`: a `lib/server` helper that may read. */
  kind: "reader" | "server";
  imported: string;
}

interface BoundImports {
  names: Map<string, Bound>;
  namespaces: Map<string, string>;
}

type FlagFn = (rule: string, at: Node, message: string) => void;

function stripExt(path: string): string {
  return path.replace(/\.[jt]sx?$/, "");
}

function collectModuleBindings(body: Node[]): {
  fns: Map<string, Node>;
  exported: Map<string, string>;
} {
  const fns = new Map<string, Node>();
  const exported = new Map<string, string>();
  for (const st of body) {
    const isExport = st.type === "ExportNamedDeclaration";
    const decl = isExport ? (st.declaration as Node | null) : st;
    if (decl?.type === "FunctionDeclaration" && decl.id) {
      const name = (decl.id as Node).name as string;
      fns.set(name, decl);
      if (isExport) exported.set(name, name);
    } else if (decl?.type === "VariableDeclaration") {
      recordVarDecls(decl.declarations as Node[], isExport, fns, exported);
    }
    if (isExport && !st.declaration && st.source == null) {
      recordExportSpecifiers((st.specifiers as Node[]) ?? [], exported);
    }
  }
  return { fns, exported };
}

function recordVarDecls(
  declarations: Node[],
  isExport: boolean,
  fns: Map<string, Node>,
  exported: Map<string, string>,
): void {
  for (const d of declarations) {
    if ((d.id as Node).type !== "Identifier" || !d.init) continue;
    const name = (d.id as Node).name as string;
    fns.set(name, d.init as Node);
    if (isExport) exported.set(name, name);
  }
}

function recordExportSpecifiers(specifiers: Node[], exported: Map<string, string>): void {
  for (const sp of specifiers) {
    const local = (sp.local as Node).name as string;
    const out = (sp.exported as Node).name ?? (sp.exported as Node).value;
    exported.set(String(out), local);
  }
}

function callsOfNode(root: Node): Set<string> {
  const names = new Set<string>();
  walk(root, (n) => {
    if (n.type !== "CallExpression") return;
    const c = n.callee as Node;
    if (c.type === "Identifier") names.add(c.name as string);
  });
  return names;
}

function findKernelReaderNames(fns: Map<string, Node>): Set<string> {
  const reads = new Set<string>();
  const calls = new Map([...fns].map(([name, node]) => [name, callsOfNode(node)]));
  for (const [name, c] of calls) {
    if (c.has("apiFetch")) reads.add(name);
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, c] of calls) {
      if (!reads.has(name) && [...c].some((x) => reads.has(x))) {
        reads.add(name);
        grew = true;
      }
    }
  }
  return reads;
}

function fileKernelReaders(file: string): Set<string> | undefined {
  const p = parseFile(file);
  if (isParseError(p)) return undefined;
  const { fns, exported } = collectModuleBindings((p.program.body as Node[] | undefined) ?? []);
  const reads = findKernelReaderNames(fns);
  const names = new Set<string>();
  for (const [out, local] of exported) {
    if (reads.has(local)) names.add(out);
  }
  return names.size > 0 ? names : undefined;
}

/** The functions `lib/**` exports that call `apiFetch`, directly or through a same-file function. */
export function kernelReaders(webSrcDir: string): ReaderMap {
  const map: ReaderMap = new Map();
  const libDir = join(webSrcDir, "lib");
  for (const { file, isTest } of listSourceFiles(libDir)) {
    const rel = relative(libDir, file).split(sep);
    if (isTest || rel[0] === "server" || rel[0] === "query") continue;
    const names = fileKernelReaders(file);
    if (names !== undefined) map.set(stripExt(file), names);
  }
  return map;
}

/** The module an import specifier names, as a path without extension (`@/` is `src/`). */
function resolveSpec(spec: string, fromFile: string, webSrcDir: string): string | undefined {
  if (spec.startsWith("@/")) return join(webSrcDir, spec.slice(2));
  if (spec.startsWith(".")) return resolve(dirname(fromFile), spec);
  return undefined;
}

/** Local names bound by value imports of kernel readers or `lib/server` helpers, and namespaces. */
function boundReaders(
  p: ParsedFile,
  file: string,
  webSrcDir: string,
  readers: ReaderMap,
): BoundImports {
  const names = new Map<string, Bound>();
  const namespaces = new Map<string, string>();
  const serverDir = join(webSrcDir, "lib", "server") + sep;
  walk(p.program, (n) => {
    if (n.type !== "ImportDeclaration" || n.importKind === "type") return;
    const base = resolveSpec(String((n.source as Node).value), file, webSrcDir);
    if (base === undefined) return;
    const key = stripExt(base);
    const isServer = key.startsWith(serverDir);
    const lib = readers.get(key) ?? readers.get(join(key, "index"));
    for (const sp of n.specifiers as Node[]) {
      if (sp.importKind === "type") continue;
      const local = (sp.local as Node).name as string;
      if (sp.type === "ImportNamespaceSpecifier") {
        if (lib) namespaces.set(local, key);
        continue;
      }
      if (sp.type !== "ImportSpecifier") continue;
      const im = sp.imported as Node;
      const imported = String(im.name ?? im.value);
      if (lib?.has(imported)) names.set(local, { kind: "reader", imported });
      else if (isServer && !SERVER_PURE.has(imported))
        names.set(local, { kind: "server", imported });
    }
  });
  return { names, namespaces };
}

function unwrapExpr(n: Node): Node {
  let cur = n;
  while (
    cur.type === "TSAsExpression" ||
    cur.type === "TSSatisfiesExpression" ||
    cur.type === "ParenthesizedExpression" ||
    cur.type === "TSNonNullExpression"
  ) {
    cur = cur.expression as Node;
  }
  return cur;
}

function resolveBoundCall(
  n: Node,
  bound: BoundImports,
  readers: ReaderMap,
): { label: string; bound: Bound | undefined } | undefined {
  const c = n.callee as Node;
  if (c.type === "Identifier") {
    const b = bound.names.get(c.name as string);
    return b ? { label: b.imported, bound: b } : undefined;
  }
  if (c.type === "MemberExpression" && !c.computed && (c.object as Node).type === "Identifier") {
    const key = bound.namespaces.get((c.object as Node).name as string);
    const prop = (c.property as Node).name as string;
    if (key !== undefined && readers.get(key)?.has(prop)) {
      return { label: prop, bound: { kind: "reader", imported: prop } };
    }
  }
  return undefined;
}

function checkQueryKeys(p: ParsedFile, flag: FlagFn): void {
  const keyMessage = `a query key is built only by lib/query/keys.ts: call \`keys.org(id).<area>()\` instead of an array literal (${QUERY_SPEC})`;
  walk(p.program, (n) => {
    if (n.type === "Property" && propKey(n) === "queryKey") {
      if (unwrapExpr(n.value as Node).type === "ArrayExpression") {
        flag(QUERY_RULES.keys, n, keyMessage);
      }
    } else if (n.type === "CallExpression" && calleeName(n) === "defineQuery") {
      for (const a of n.arguments as Node[]) {
        if (a.type !== "ObjectExpression") continue;
        for (const q of a.properties as Node[]) {
          if (propKey(q) === "key" && unwrapExpr(q.value as Node).type === "ArrayExpression") {
            flag(QUERY_RULES.keys, q, keyMessage);
          }
        }
      }
    }
  });
}

function checkQueryFreshness(p: ParsedFile, flag: FlagFn): void {
  const filters = new Set<Node>();
  walk(p.program, (n) => {
    if (n.type !== "CallExpression") return;
    const name = calleeName(n);
    if (name !== undefined && QUERY_FILTER_METHODS.has(name)) {
      for (const a of n.arguments as Node[]) filters.add(a);
    }
  });
  walk(p.program, (n) => {
    if (n.type !== "ObjectExpression" || filters.has(n)) return;
    const hit = (n.properties as Node[]).find((q) => {
      const k = propKey(q);
      return k === "queryKey" || k === "queryFn";
    });
    if (hit) {
      flag(
        QUERY_RULES.freshness,
        n,
        `an inline \`${propKey(hit)}\` object has no freshness class: declare the read with \`defineQuery({ key, fn, freshness })\` and spread it into \`useQuery\` (${QUERY_SPEC})`,
      );
    }
  });
}

function recordAllowedFnNodes(n: Node, allowedFns: Set<Node>): void {
  const name = calleeName(n);
  if (name === undefined || !QUERY_FN_HOSTS.has(name)) return;
  for (const a of n.arguments as Node[]) {
    if (a.type !== "ObjectExpression") continue;
    for (const q of a.properties as Node[]) {
      if (propKey(q) === "fn" && q.value) allowedFns.add(q.value as Node);
    }
  }
}

function checkDirectReadCall(
  n: Node,
  ok: boolean,
  bound: BoundImports,
  readers: ReaderMap,
  flag: FlagFn,
): void {
  const c = n.callee as Node;
  if (c.type === "Identifier" && DIRECT_READ_CALLS.has(c.name as string)) {
    flag(
      QUERY_RULES.noDirectRead,
      n,
      `${c.name as string}() reads outside the query cache: declare the read with \`defineQuery\` and use \`useQuery\` (${QUERY_SPEC})`,
    );
    return;
  }
  if (ok) return;
  const hit = resolveBoundCall(n, bound, readers);
  if (hit && hit.bound?.kind === "reader") {
    flag(
      QUERY_RULES.noDirectRead,
      n,
      `${hit.label}() reaches the kernel outside a query: call it only inside the \`fn\` of \`defineQuery\` / \`useAppMutation\` (${QUERY_SPEC})`,
    );
  }
}

function checkNoDirectReads(
  p: ParsedFile,
  bound: BoundImports,
  readers: ReaderMap,
  flag: FlagFn,
): void {
  const allowedFns = new Set<Node>();
  const visit = (n: Node, ok: boolean): void => {
    if (n.type === "CallExpression") {
      recordAllowedFnNodes(n, allowedFns);
      checkDirectReadCall(n, ok, bound, readers, flag);
    }
    forEachAstChild(n, (child) => visit(child, ok || allowedFns.has(child)));
  };
  visit(p.program, false);
}

export function queryFindings(
  file: string,
  p: ParsedFile,
  segs: string[],
  webSrcDir: string,
  readers: ReaderMap,
): Finding[] {
  const out: Finding[] = [];
  const rel = segs.join("/");
  const lines = readFileSync(file, "utf8").split("\n");
  const flag: FlagFn = (rule, at, message) => {
    const line = p.lineOf(at.start);
    const ex = checkLineExemption(lines, line, QUERY_EXEMPT);
    if (ex === "ok") return;
    out.push({
      file,
      line,
      rule,
      message: ex === "empty" ? "`// query-exempt:` needs a reason after the colon" : message,
    });
  };

  // web-query-keys: keys are built only in lib/query/keys.ts.
  if (rel !== KEYS_FILE) checkQueryKeys(p, flag);

  // web-query-freshness: a query definition is `defineQuery`, whose type requires `freshness`.
  if (rel !== DEFINE_FILE) checkQueryFreshness(p, flag);

  const isPage = /^page\.[jt]sx?$/.test(segs.at(-1) ?? "");
  const client = isUseClient(p);
  const inApp = segs[0] === "app" && (segs[1] === "(app)" || segs[1] === "(auth)");
  const bound = boundReaders(p, file, webSrcDir, readers);

  // web-query-page-read: a server page reads nothing; its view reads through queries.
  if (inApp && isPage && !client) {
    walk(p.program, (n) => {
      if (n.type !== "CallExpression") return;
      const hit = resolveBoundCall(n, bound, readers);
      if (hit) {
        flag(
          QUERY_RULES.pageRead,
          n,
          `a server page.tsx does not read: ${hit.label}() belongs in a query of its view, prefetched through lib/query/routes.ts (${QUERY_SPEC})`,
        );
      }
    });
  }

  // web-query-no-direct-read: client code reads and writes only through defineQuery / useAppMutation.
  if (segs[0] === "components" || (segs[0] === "app" && client)) {
    checkNoDirectReads(p, bound, readers, flag);
  }
  return out;
}

/** The `pattern` / `none` of every entry of `lib/query/routes.ts`, read from the source. */
function routeEntries(p: ParsedFile): Map<string, { none: Node | undefined }> {
  const entries = new Map<string, { none: Node | undefined }>();
  walk(p.program, (n) => {
    if (n.type !== "ObjectExpression") return;
    const props = n.properties as Node[];
    const pat = props.find((q) => propKey(q) === "pattern");
    const v = pat?.value as Node | undefined;
    if (v?.type !== "Literal" || typeof v.value !== "string") return;
    entries.set(v.value, { none: props.find((q) => propKey(q) === "none")?.value as Node });
  });
  return entries;
}

/** web-query-route-table: every page has a ROUTES entry, and an entry without queries says why. */
export function routeTableFindings(webSrcDir: string): Finding[] {
  const routesFile = join(webSrcDir, ROUTES_FILE);
  if (!existsSync(routesFile)) return [];
  const p = parseFile(routesFile);
  if (isParseError(p)) return [];
  const entries = routeEntries(p);
  const out = routeTableClientImportFindings(p, webSrcDir, QUERY_RULES.routeClientImport);
  for (const { file, isTest } of listSourceFiles(webSrcDir)) {
    const segs = relative(webSrcDir, file).split(sep);
    if (isTest || segs[0] !== "app" || (segs[1] !== "(app)" && segs[1] !== "(auth)")) continue;
    if (!/^page\.[jt]sx?$/.test(segs.at(-1) ?? "")) continue;
    const pattern = `/${segs
      .slice(1, -1)
      .filter((s) => !/^\(.*\)$/.test(s))
      .join("/")}`;
    const entry = entries.get(pattern);
    if (entry === undefined) {
      out.push({
        file,
        line: 1,
        rule: QUERY_RULES.routeTable,
        message: `no ROUTES entry for "${pattern}" in lib/query/routes.ts: list the queries of its first paint, or \`none: "<reason>"\` (${QUERY_SPEC})`,
      });
    } else if (
      entry.none?.type === "Literal" &&
      typeof entry.none.value === "string" &&
      entry.none.value.trim() === ""
    ) {
      out.push({
        file,
        line: 1,
        rule: QUERY_RULES.routeTable,
        message: `the ROUTES entry for "${pattern}" has \`none: ""\`: give the reason it prefetches nothing (${QUERY_SPEC})`,
      });
    }
  }
  return out;
}
