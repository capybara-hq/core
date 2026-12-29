import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Finding,
  isParseError,
  listSourceFiles,
  type Node,
  type ParsedFile,
  parseFile,
  stringValue,
  walk,
} from "./source.js";

/**
 * `check:platform-ops` (Platform tool spec §9): the `Platform` tool stays complete. Every kernel
 * HTTP route (`@Controller` prefix plus `@Get` / `@Post` / `@Put` / `@Patch` / `@Delete`, also the
 * argument-less form) is mirrored by an operation (`defineOperation` in `platform/ops/*.ops.ts`,
 * its `mirrors`) or excluded in `platform/exclusions.ts` with a reason. The rules:
 *
 * - platform-op-missing: a route neither mirrored nor excluded;
 * - platform-op-exclusion-reason: an exclusion with an empty reason;
 * - platform-op-later: an exclusion of category `later`: phase 2 closed the backlog, so a route
 *   is either an operation or excluded for good (human-only / secret / transport / internal);
 * - platform-op-authz: an operation's `authz` differs from the route's (`@OrgAction` / `@SuperAdmin`
 *   on the method or the class; a route without either, for any signed-in person, takes any);
 *   with `authzNote: "service-enforced"` its role must be at least the route's;
 * - platform-op-double: a route both mirrored by an operation and listed in the exclusions (an
 *   operation added without removing the route's exclusion);
 * - platform-op-orphan: a mirror or exclusion naming no route (a removed route takes its
 *   operations and exclusion entries with it, spec §14.1 item 4);
 * - platform-op-describe: an operation without `description`, `example`, or (not `read`) `summary`;
 * - platform-op-literal: `mirrors` / `authz` that are not literals (the check cannot read them);
 * - platform-op-errors: an `errors` entry without a `next` step (spec §14.5 item 7): `errors` is an
 *   array literal of `{ code, next }` object literals, `code` a string, `next` a non-empty string
 *   or an object literal keyed `superAdmin` / `orgAdmin` / `member` (non-empty strings) with an
 *   `orgAdmin` or `member` step, so every role of the org gets one;
 * - platform-op-human-only: a human-only exclusion must require an interactive session.
 * - platform-op-session-only: a `@SessionOnly()` route (a web session only, never a token) mirrored
 *   by an operation, or excluded under a category other than `human-only` / `secret`: such a route
 *   is either a person's own act or carries a secret, so the agent never gets it;
 * - platform-op-upload: an exclusion whose reason or category mentions `upload`, `multipart` or
 *   `raw bytes` (platform web parity spec §7.1, §9): "it is an upload" is no reason, since files
 *   reach an operation as file references (also `presigned`, `binary`, `file body`, `file content`,
 *   and a `transport` exclusion of an `/upload(s)` route). Only the three file upload routes (`/files`,
 *   its finalize and limits) are exempt, and they must be `internal` with a reason
 *   naming "a person's file into a conversation";
 * - platform-op-handoff: an operation whose description sends a person to the web to confirm,
 *   review, approve or decide (a sentence with such a word, by stem, and a web place: the web, a
 *   web page or app, the console, the inbox, "the <X> page") must define `handoff`, the link card
 *   that sends the person there (spec §6, §9), or `noHandoff: "<reason>"` when no web page shows
 *   it; the reason is non-empty and the opt-out is stale once the description stops matching.
 */
export const PLATFORM_OP_RULES = [
  "platform-op-missing",
  "platform-op-exclusion-reason",
  "platform-op-later",
  "platform-op-authz",
  "platform-op-orphan",
  "platform-op-double",
  "platform-op-describe",
  "platform-op-literal",
  "platform-op-errors",
  "platform-op-human-only",
  "platform-op-session-only",
  "platform-op-upload",
  "platform-op-handoff",
] as const;

/** The only routes that may carry an upload reason: a person's file into a conversation. */
const FILE_UPLOAD_ROUTES: ReadonlySet<string> = new Set([
  "POST /api/v1/orgs/:orgId/files",
  "POST /api/v1/orgs/:orgId/files/:id/finalize",
  "GET /api/v1/orgs/:orgId/files/limits",
]);
const ATTACHMENT_REASON = "a person's file into a conversation";
const UPLOAD_WORDS = /upload|multipart|raw bytes|presigned|binary|file body|file content/i;
const UPLOAD_PATH = /\/uploads?(\/|$)/;
/**
 * A person's decision word, by stem: confirm, confirmation, review, approve, decided, accept, and
 * "sign(s) off".
 */
const DECISION_WORD = /\b(confirm|review|approv|decid|accept)\w*|\bsign\w* off\b/i;
/**
 * Where a person acts: the web, a web page or app, the web or admin UI, the browser, a screen, the
 * console, the inbox, "the <X> page", or a relative web path (`/plugins?staging=…`).
 */
const WEB_PLACE =
  /\b(on|in) the web\b|\bweb (page|app|ui)\b|\badmin ui\b|\bbrowser\b|\bscreens?\b|\bthe (admin )?console\b|\bthe inbox\b|\bthe [\w'-]+(?: [\w'-]+)? page\b|(?:^|\s)\/[a-z]/i;
/**
 * The confirmation (approval) card named as the place of the decision. The card is shown on the
 * web, so in a sentence that names it a bare "on / in the web" is the card's place and is taken out
 * before looking for a web place; any other web place (a page, the inbox, a path…) still counts. A
 * bare "the card" names no card: "confirms the card, then reviews it on the web" is a hand-off.
 */
const ON_THE_CARD = /\b(confirmation|approval) card\b/i;
const ON_THE_WEB = /\b(on|in) the web\b/gi;

/** Whether one sentence of a description sends a person to a web place to decide something. */
export function sendsPersonToWeb(description: string): boolean {
  return description
    .split(/(?<=[.;!?])\s+/)
    .some(
      (s) =>
        DECISION_WORD.test(s) &&
        WEB_PLACE.test(ON_THE_CARD.test(s) ? s.replace(ON_THE_WEB, "") : s),
    );
}

const KERNEL_SRC = "packages/kernel/src";

const HTTP = new Map([
  ["Get", "GET"],
  ["Post", "POST"],
  ["Put", "PUT"],
  ["Patch", "PATCH"],
  ["Delete", "DELETE"],
]);

type Authz = { kind: "org"; action: string } | { kind: "super" } | { kind: "public" };

interface Route {
  key: string;
  file: string;
  line: number;
  authz: Authz | undefined;
  sessionOnly: boolean;
}

/** The exclusion categories a `@SessionOnly()` route may take. */
const SESSION_ONLY_CATEGORIES: ReadonlySet<string> = new Set(["human-only", "secret"]);

interface Op {
  id: string;
  file: string;
  line: number;
  mirrors: string[] | undefined;
  authz: Authz | undefined;
  serviceEnforced: boolean;
}

const nameOf = (n: unknown): string | undefined => {
  const x = n as Node | undefined;
  return x && (x.type === "Identifier" || x.type === "PrivateIdentifier")
    ? (x.name as string)
    : undefined;
};

/** The name a decorator is called by: `@X`, `@X(...)`, `@ns.X(...)`. */
function decoratorName(d: Node): string | undefined {
  let e = d.expression as Node;
  if (e.type === "CallExpression") e = e.callee as Node;
  if (e.type === "MemberExpression") return nameOf(e.property);
  return nameOf(e);
}

const decoratorsOf = (n: Node): Node[] => (n.decorators as Node[] | undefined) ?? [];
const callArgs = (d: Node): Node[] =>
  d.expression && (d.expression as Node).type === "CallExpression"
    ? (((d.expression as Node).arguments as Node[]) ?? [])
    : [];

/** `"/" + the non-empty segments`, slashes trimmed, so `a/`, `/a` and `a` join the same way. */
function joinPath(...parts: string[]): string {
  const segs = parts.flatMap((p) => p.split("/")).filter((s) => s !== "");
  return `/${segs.join("/")}`;
}

function authzOf(decorators: Node[]): Authz | undefined {
  for (const d of decorators) {
    const name = decoratorName(d);
    if (name === "OrgAction") {
      const a = stringValue(callArgs(d)[0]);
      if (a !== undefined) return { kind: "org", action: a };
    } else if (name === "SuperAdmin") return { kind: "super" };
    else if (name === "Public") return { kind: "public" };
  }
  return undefined;
}

function describeAuthz(a: Authz | undefined): string {
  if (a === undefined) return "none";
  if (a.kind === "org") return `orgAction ${a.action}`;
  if (a.kind === "super") return "superAdmin";
  return "public";
}

/** The `@Controller` prefix; `null` when it is not a string literal, `undefined` for a non-controller. */
function controllerPrefix(cls: Node): string | null | undefined {
  const d = decoratorsOf(cls).find((x) => decoratorName(x) === "Controller");
  if (!d) return undefined;
  const arg = callArgs(d)[0];
  if (!arg) return "";
  if (arg.type === "ObjectExpression") {
    const p = (arg.properties as Node[]).find(
      (q) => q.type === "Property" && nameOf(q.key) === "path",
    );
    if (!p) return "";
    return stringValue(p.value) ?? null;
  }
  return stringValue(arg) ?? null;
}

function readRoutes(p: ParsedFile, findings: Finding[]): Route[] {
  const out: Route[] = [];
  walk(p.program, (cls) => {
    if (cls.type !== "ClassDeclaration" && cls.type !== "ClassExpression") return;
    const prefix = controllerPrefix(cls);
    if (prefix === undefined) return;
    const classAuthz = authzOf(decoratorsOf(cls));
    for (const m of ((cls.body as Node).body as Node[]) ?? []) {
      if (m.type !== "MethodDefinition") continue;
      const ds = decoratorsOf(m);
      for (const route of ds.filter((d) => HTTP.has(decoratorName(d) ?? ""))) {
        const line = p.lineOf(route.start);
        const arg = callArgs(route)[0];
        const path = arg ? stringValue(arg) : "";
        if (prefix === null || path === undefined) {
          findings.push({
            file: p.file,
            line,
            rule: "platform-op-literal",
            message: `${prefix === null ? "controller prefix" : "route path"} must be a string literal, so the route cannot be matched to an operation`,
          });
          continue;
        }
        const method = HTTP.get(decoratorName(route) as string) as string;
        out.push({
          key: `${method} ${joinPath(prefix, path)}`,
          file: p.file,
          line,
          authz: authzOf(ds) ?? classAuthz,
          sessionOnly: ds.some((d) => decoratorName(d) === "SessionOnly"),
        });
      }
    }
  });
  return out;
}

const prop = (obj: Node, name: string): Node | undefined =>
  (obj.properties as Node[]).find(
    (q) => (q.type === "Property" || q.type === "MethodDefinition") && nameOf(q.key) === name,
  );

function readAuthz(n: Node | undefined): Authz | undefined {
  if (n?.type !== "ObjectExpression") return undefined;
  const oa = prop(n, "orgAction");
  if (oa) {
    const a = stringValue(oa.value);
    return a === undefined ? undefined : { kind: "org", action: a };
  }
  const sa = prop(n, "superAdmin");
  const v = sa?.value as Node | undefined;
  return v?.type === "Literal" && v.value === true ? { kind: "super" } : undefined;
}

function readMirrors(n: Node | undefined): string[] | undefined {
  if (n?.type !== "ArrayExpression") return undefined;
  const out: string[] = [];
  for (const e of n.elements as Node[]) {
    const s = stringValue(e);
    if (s === undefined) return undefined;
    out.push(s);
  }
  return out;
}

function checkOpHandoff(
  obj: Node,
  id: string,
  description: string | undefined,
  add: (rule: string, message: string) => void,
): void {
  const sends = description !== undefined && sendsPersonToWeb(description);
  const noHandoff = prop(obj, "noHandoff");
  const noHandoffReason = stringValue(noHandoff?.value);
  if (noHandoff !== undefined && (noHandoffReason === undefined || noHandoffReason.trim() === "")) {
    add("platform-op-handoff", `${id}: \`noHandoff\` needs a non-empty string literal reason`);
  } else if (noHandoff !== undefined && prop(obj, "handoff")) {
    add("platform-op-handoff", `${id}: defines both \`handoff\` and \`noHandoff\`: keep one`);
  } else if (noHandoff !== undefined && !sends) {
    add(
      "platform-op-handoff",
      `${id}: stale \`noHandoff\`: the description no longer sends the person to the web, remove it`,
    );
  } else if (noHandoff === undefined && sends && !prop(obj, "handoff")) {
    add(
      "platform-op-handoff",
      `${id}: the description sends the person to decide on the web, so the operation must define \`handoff\` (the link card), or \`noHandoff: "<reason>"\` when no web page shows it`,
    );
  }
}

function readOps(p: ParsedFile, out: Finding[]): Op[] {
  const ops: Op[] = [];
  walk(p.program, (n) => {
    if (n.type !== "CallExpression" || nameOf(n.callee) !== "defineOperation") return;
    const obj = (n.arguments as Node[])[0];
    if (obj?.type !== "ObjectExpression") {
      out.push({
        file: p.file,
        line: p.lineOf(n.start),
        rule: "platform-op-literal",
        message: "defineOperation takes an object literal, so the check cannot read the operation",
      });
      return;
    }
    const line = p.lineOf((prop(obj, "id") ?? obj).start);
    const add = (rule: string, message: string) => out.push({ file: p.file, line, rule, message });
    const id = stringValue(prop(obj, "id")?.value) ?? "<unknown>";
    const mirrors = readMirrors(prop(obj, "mirrors")?.value as Node | undefined);
    const authz = readAuthz(prop(obj, "authz")?.value as Node | undefined);
    if (mirrors === undefined) {
      add("platform-op-literal", `${id}: \`mirrors\` must be an array of string literals`);
    }
    if (authz === undefined) {
      add(
        "platform-op-literal",
        `${id}: \`authz\` must be a literal { orgAction: "<action>" } or { superAdmin: true }`,
      );
    }
    const description = stringValue(prop(obj, "description")?.value);
    if (description === undefined || description.trim() === "") {
      add("platform-op-describe", `${id}: missing \`description\``);
    }
    if (!prop(obj, "example")) add("platform-op-describe", `${id}: missing \`example\``);
    const confirm = stringValue(prop(obj, "confirm")?.value);
    if (confirm !== "read" && !prop(obj, "summary")) {
      add(
        "platform-op-describe",
        `${id}: a write (confirm \`${confirm ?? "?"}\`) needs a \`summary\``,
      );
    }
    checkOpHandoff(obj, id, description, add);
    const errors = prop(obj, "errors");
    if (errors) {
      for (const problem of errorProblems(errors.value as Node))
        add("platform-op-errors", `${id}: ${problem}`);
    }
    ops.push({
      id,
      file: p.file,
      line,
      mirrors,
      authz,
      serviceEnforced: stringValue(prop(obj, "authzNote")?.value) === "service-enforced",
    });
  });
  return ops;
}

const ROLE_KEYS = new Set(["superAdmin", "orgAdmin", "member"]);
const nonEmpty = (n: Node | undefined): boolean => (stringValue(n)?.trim() ?? "") !== "";

function checkRoleKeyedNext(next: Node, label: string, out: string[]): void {
  const keys: string[] = [];
  for (const q of next.properties as Node[]) {
    const k = q.type === "Property" ? (nameOf(q.key) ?? stringValue(q.key)) : undefined;
    if (k === undefined || !ROLE_KEYS.has(k) || !nonEmpty(q.value as Node)) {
      out.push(
        `${label}: a role-keyed \`next\` takes only superAdmin / orgAdmin / member, each a non-empty string literal`,
      );
      continue;
    }
    keys.push(k);
  }
  if (!keys.includes("orgAdmin") && !keys.includes("member")) {
    out.push(`${label}: a role-keyed \`next\` needs an orgAdmin or member step`);
  }
}

/** What is wrong with an operation's `errors` literal (rule `platform-op-errors`). */
function errorProblems(n: Node): string[] {
  if (n.type !== "ArrayExpression") {
    return ["`errors` must be an array literal of { code, next } objects"];
  }
  const out: string[] = [];
  for (const e of n.elements as Node[]) {
    if (e?.type !== "ObjectExpression") {
      out.push("each `errors` entry must be an object literal { code, next }");
      continue;
    }
    const code = stringValue(prop(e, "code")?.value);
    const label = code === undefined ? "an `errors` entry" : `error \`${code}\``;
    if (code === undefined) out.push("an `errors` entry needs a string literal `code`");
    const next = prop(e, "next")?.value as Node | undefined;
    if (next === undefined) {
      out.push(`${label} has no \`next\`: say what to do next`);
    } else if (next.type === "ObjectExpression") {
      checkRoleKeyedNext(next, label, out);
    } else if (!nonEmpty(next)) {
      out.push(`${label}: \`next\` must be a non-empty string literal or a role-keyed object`);
    }
  }
  return out;
}

interface Exclusion {
  file: string;
  route: string;
  category: string | undefined;
  reason: string | undefined;
  line: number;
}

function readExclusionElements(
  p: ParsedFile,
  init: Node | undefined,
  findings: Finding[],
  out: Exclusion[],
): void {
  let expr = init;
  while (expr && (expr.type === "TSAsExpression" || expr.type === "TSSatisfiesExpression")) {
    expr = expr.expression as Node;
  }
  if (expr?.type !== "ArrayExpression") return;
  for (const e of expr.elements as Node[]) {
    if (e?.type !== "ObjectExpression") continue;
    const route = stringValue(prop(e, "route")?.value);
    if (route === undefined) {
      findings.push({
        file: p.file,
        line: p.lineOf(e.start),
        rule: "platform-op-literal",
        message: "an exclusion's `route` must be a string literal",
      });
      continue;
    }
    out.push({
      file: p.file,
      route,
      category: stringValue(prop(e, "category")?.value),
      reason: stringValue(prop(e, "reason")?.value),
      line: p.lineOf(e.start),
    });
  }
}

function readExclusions(
  p: ParsedFile,
  findings: Finding[],
  onlyPlatformExclusions: boolean,
): Exclusion[] {
  const out: Exclusion[] = [];
  walk(p.program, (n) => {
    if (n.type !== "VariableDeclarator") return;
    if (onlyPlatformExclusions && nameOf(n.id) !== "PLATFORM_EXCLUSIONS") return;
    readExclusionElements(p, n.init as Node | undefined, findings, out);
  });
  return out;
}

const ROLE_ORDER = ["guest", "member", "admin", "owner"];

/** `ACTION_MIN_ROLE` read from orgs/roles.ts (statically, so the check runs under tsx alone). */
function readRoles(file: string): Map<string, string> {
  const roles = new Map<string, string>();
  if (!existsSync(file)) return roles;
  const p = parseFile(file);
  if (isParseError(p)) return roles;
  walk(p.program, (n) => {
    if (n.type !== "VariableDeclarator" || nameOf(n.id) !== "ACTION_MIN_ROLE") return;
    const init = n.init as Node | undefined;
    if (init?.type !== "ObjectExpression") return;
    for (const q of init.properties as Node[]) {
      if (q.type !== "Property") continue;
      const k = nameOf(q.key) ?? stringValue(q.key);
      const v = stringValue(q.value);
      if (k !== undefined && v !== undefined) roles.set(k, v);
    }
  });
  return roles;
}

/**
 * Whether a file can declare routes: a `@Controller` decorator names `Controller` in the text, so
 * a file without the word is skipped unparsed (about 60 of the kernel's 700 files have it; parsing
 * them all made the parity test slow).
 */
const mayDeclareRoutes = (file: string): boolean =>
  file.endsWith(".ts") && readFileSync(file, "utf8").includes("Controller");

/** The `<METHOD> <path>` keys of every kernel HTTP route under `root` (the parity test's list). */
export function kernelRoutes(root: string): Set<string> {
  const keys = new Set<string>();
  for (const { file, isTest } of listSourceFiles(join(root, KERNEL_SRC))) {
    if (isTest || !mayDeclareRoutes(file)) continue;
    const p = parseFile(file);
    if (isParseError(p)) continue;
    for (const r of readRoutes(p, [])) keys.add(r.key);
  }
  return keys;
}

function checkMirroredOp(
  op: Op,
  routes: Map<string, Route>,
  rank: (a: Authz | undefined) => number | undefined,
  mirrored: Map<string, string>,
  out: Finding[],
): void {
  for (const m of op.mirrors ?? []) {
    if (!mirrored.has(m)) mirrored.set(m, op.id);
    const route = routes.get(m);
    if (!route) {
      out.push({
        file: op.file,
        line: op.line,
        rule: "platform-op-orphan",
        message: `${op.id}: operation mirrors a route that does not exist: \`${m}\``,
      });
      continue;
    }
    if (route.sessionOnly) {
      out.push({
        file: op.file,
        line: op.line,
        rule: "platform-op-session-only",
        message: `${op.id}: \`${m}\` is @SessionOnly (a web session only): exclude it as human-only or secret, never mirror it`,
      });
    }
    if (!op.authz || describeAuthz(op.authz) === describeAuthz(route.authz)) continue;
    // a route for any signed-in person (`/me/…`, no decorator): the operation may ask more, since
    // every run's actor is a member of the conversation's org
    if (route.authz === undefined) continue;
    let ok = false;
    if (op.serviceEnforced) {
      const a = rank(op.authz);
      const b = rank(route.authz);
      ok = a !== undefined && b !== undefined && a >= b;
    }
    if (!ok) {
      out.push({
        file: op.file,
        line: op.line,
        rule: "platform-op-authz",
        message: `${op.id}: authz is ${describeAuthz(op.authz)} but \`${m}\` requires ${describeAuthz(route.authz)}${
          op.serviceEnforced
            ? " (service-enforced needs a role at least the route's)"
            : ' (use `authzNote: "service-enforced"` only when the service enforces a higher role)'
        }`,
      });
    }
  }
}

function checkExclusionEntry(
  e: Exclusion,
  routes: Map<string, Route>,
  mirrored: Map<string, string>,
  out: Finding[],
): void {
  const at = { file: e.file, line: e.line };
  const by = mirrored.get(e.route);
  if (by !== undefined) {
    out.push({
      ...at,
      rule: "platform-op-double",
      message: `\`${e.route}\` is mirrored by ${by} and excluded too: remove the exclusion`,
    });
  }
  const route = routes.get(e.route);
  if (!route) {
    out.push({
      ...at,
      rule: "platform-op-orphan",
      message: `exclusion names a route that does not exist: \`${e.route}\``,
    });
  }
  if (
    e.category === "human-only" &&
    route &&
    (!route.sessionOnly || route.authz?.kind === "public")
  ) {
    out.push({
      ...at,
      rule: "platform-op-human-only",
      message: `\`${e.route}\` is human-only and requires @SessionOnly()`,
    });
  }
  if (route?.sessionOnly && !SESSION_ONLY_CATEGORIES.has(e.category ?? "")) {
    out.push({
      ...at,
      rule: "platform-op-session-only",
      message: `\`${e.route}\` is @SessionOnly (a web session only): its category must be human-only or secret, not \`${e.category ?? "none"}\``,
    });
  }
  if (e.reason === undefined || e.reason.trim() === "") {
    out.push({
      ...at,
      rule: "platform-op-exclusion-reason",
      message: `\`${e.route}\` has no reason`,
    });
  }
  const uploadish = UPLOAD_WORDS.test(`${e.category ?? ""} ${e.reason ?? ""}`);
  if (FILE_UPLOAD_ROUTES.has(e.route)) {
    if (e.category !== "internal" || !(e.reason ?? "").toLowerCase().includes(ATTACHMENT_REASON)) {
      out.push({
        ...at,
        rule: "platform-op-upload",
        message: `\`${e.route}\` is a file upload route: it must be \`internal\` with a reason naming "${ATTACHMENT_REASON}"`,
      });
    }
  } else if (uploadish || (e.category === "transport" && UPLOAD_PATH.test(e.route))) {
    out.push({
      ...at,
      rule: "platform-op-upload",
      message: `\`${e.route}\`: "upload" is no reason to exclude a route (files reach operations as file references): add its operation, or state the real reason (the person must be the actor, or nothing an agent acts on)`,
    });
  }
  if (e.category === "later") {
    out.push({
      ...at,
      rule: "platform-op-later",
      message: `\`${e.route}\` is excluded as \`later\`: add its operation, or exclude it for good (human-only / secret / transport / internal) with the reason`,
    });
  }
}

export function checkPlatformOps(root: string): Finding[] {
  const out: Finding[] = [];
  const src = join(root, KERNEL_SRC);
  const routes = new Map<string, Route>();
  const ops: Op[] = [];
  const exclusions: Exclusion[] = [];
  const exclusionsFile = join(src, "platform/exclusions.ts");

  for (const { file, isTest } of listSourceFiles(src)) {
    if (isTest) continue;
    const isOps = /\/platform\/ops\/[^/]+\.ops\.ts$/.test(file);
    const isExclusionsMain = file === exclusionsFile;
    const isExclusionsPart = /\/platform\/exclusions\/[^/]+\.ts$/.test(file);
    const isController = mayDeclareRoutes(file);
    if (!isOps && !isExclusionsMain && !isExclusionsPart && !isController) continue;
    const p = parseFile(file);
    if (isParseError(p)) {
      out.push(p);
      continue;
    }
    if (isOps) ops.push(...readOps(p, out));
    if (isExclusionsMain || isExclusionsPart) {
      exclusions.push(...readExclusions(p, out, isExclusionsMain));
    }
    for (const r of readRoutes(p, out)) routes.set(r.key, r);
  }

  const roles = readRoles(join(src, "orgs/roles.ts"));
  const rank = (a: Authz | undefined): number | undefined => {
    if (a?.kind !== "org") return undefined;
    const r = roles.get(a.action);
    return r === undefined ? undefined : ROLE_ORDER.indexOf(r);
  };

  const mirrored = new Map<string, string>();
  for (const op of ops) checkMirroredOp(op, routes, rank, mirrored, out);

  const excluded = new Set<string>();
  for (const e of exclusions) {
    excluded.add(e.route);
    checkExclusionEntry(e, routes, mirrored, out);
  }

  for (const r of routes.values()) {
    if (mirrored.has(r.key) || excluded.has(r.key)) continue;
    out.push({
      file: r.file,
      line: r.line,
      rule: "platform-op-missing",
      message: `${r.key} is neither mirrored by a Platform operation nor excluded in platform/exclusions.ts`,
    });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
