import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type Finding, type Node, type ParsedFile, walk } from "../source.js";

/** The page templates of spec §5; must equal @capybara-hq/design PAGE_TEMPLATES (a test checks). */
export const WEB_UI_TEMPLATES = [
  "OverviewPage",
  "ListPage",
  "DetailPage",
  "FormPage",
  "SettingsPage",
  "InboxPage",
  "ConversationPage",
  "TracePage",
  "WizardPage",
  "AuthPage",
  "StatusPage",
  "OnboardingPage",
  "SetupPage",
  "SharedFilePage",
  "LibraryPage",
] as const;

export const DESIGN_PKG = "@capybara-hq/design";

/** For packages/design: color-mix( etc. legitimately reference tokens in CSS, so match literal syntax only. */
export const COLOR = /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i;

/** For apps/web: pages must not contain any color function (including color-mix; colors come only from design). */
export const WEB_COLOR =
  /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\(/i;

export const CREATE_ELEMENT = new Set(["createElement", "jsx", "jsxs", "jsxDEV"]);

export function listCssFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const visit = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules") visit(p);
      } else if (e.isFile() && e.name.endsWith(".css")) out.push(p);
    }
  };
  visit(dir);
  return out;
}

/** Replaces CSS comments with equal-length spaces (preserving newlines) so line numbers stay intact. */
export function stripCssComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

export function propKey(prop: Node): string | undefined {
  if (prop.type !== "Property") return undefined;
  const k = prop.key as Node;
  if (k.type === "Identifier" && !prop.computed) return k.name as string;
  if (k.type === "Literal" && typeof k.value === "string") return k.value;
  return undefined;
}

/** Callee identifier or static (non-computed) member property name. */
export function calleeName(n: Node): string | undefined {
  const c = n.callee as Node;
  if (c.type === "Identifier") return c.name as string;
  if (c.type === "MemberExpression" && !c.computed) return (c.property as Node).name as string;
  return undefined;
}

/** Callee identifier or member property name (matches createElement / History API call sites). */
export function callTargetName(callee: Node): string | undefined {
  if (callee.type === "Identifier") return callee.name as string;
  if (callee.type === "MemberExpression")
    return (callee.property as Node).name as string | undefined;
  return undefined;
}

export function isUseClient(p: ParsedFile): boolean {
  const body = p.program.body as Node[] | undefined;
  for (const st of body ?? []) {
    if (st.type !== "ExpressionStatement") return false;
    if (st.directive === "use client") return true;
    const e = st.expression as Node;
    if (e.type === "Literal" && e.value === "use client") return true;
    if (typeof st.directive !== "string" && e.type !== "Literal") return false;
  }
  return false;
}

export function colorFindings(
  p: ParsedFile,
  rule: string,
  message: (snippet: string) => string,
  re: RegExp = COLOR,
): Finding[] {
  const out: Finding[] = [];
  const hit = (text: string | null | undefined, at: Node) => {
    if (typeof text !== "string") return;
    const m = re.exec(text);
    if (m) out.push({ file: p.file, line: p.lineOf(at.start), rule, message: message(m[0]) });
  };
  walk(p.program, (n) => {
    if (n.type === "Literal" && typeof n.value === "string") hit(n.value, n);
    else if (n.type === "TemplateElement") {
      hit((n.value as { cooked: string | null; raw: string }).cooked, n);
    }
  });
  return out;
}

/** Checks an exemption comment on `line` or the line above: "none" | "ok" | "empty". */
export function checkLineExemption(
  lines: string[],
  line: number,
  pattern: RegExp,
): "none" | "ok" | "empty" {
  for (const i of [line - 1, line - 2]) {
    const m = pattern.exec(lines[i] ?? "");
    if (m) return (m[1] ?? "").trim() === "" ? "empty" : "ok";
  }
  return "none";
}

/** Visits every direct AST child node of `n`. */
export function forEachAstChild(n: Node, fn: (child: Node) => void): void {
  for (const v of Object.values(n)) {
    if (Array.isArray(v)) {
      for (const c of v) {
        if (c && typeof c === "object" && "type" in c) fn(c as Node);
      }
    } else if (v && typeof v === "object" && "type" in v) {
      fn(v as Node);
    }
  }
}
