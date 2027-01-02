import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Finding, type Node, type ParsedFile, walk } from "../source.js";
import { CREATE_ELEMENT, callTargetName, propKey } from "./shared.js";

/**
 * Characters that were used as icons. They render inconsistently across fonts and carry no
 * accessible name; icons come from `<Icon>` (packages/design/src/icons). Box-drawing, `⌘`, `↵`,
 * `→`, `·` and `…` are text, not icons, and are allowed.
 */
export const ICON_CHARS: Readonly<Record<string, string>> = {
  "▾": "chevron-down",
  "▴": "chevron-up",
  "▸": "chevron-right",
  "◂": "chevron-left",
  "✓": "check",
  "✗": "x",
  "✕": "x",
  "◐": "spinner",
  "›": "chevron-right",
  "‹": "chevron-left",
  "«": "chevrons-left",
  "»": "chevrons-right",
  "●": "circle",
  "○": "circle",
  "⠿": "spinner",
  "▤": "file",
  "⋯": "more-horizontal",
  "↻": "refresh",
  "↗": "external-link",
  "↕": "arrow-up-down",
  "▲": "arrow-up",
  "▼": "arrow-down",
  "‖": "pause",
  "⊘": "ban",
  "◆": "diamond",
  "□": "square",
  "■": "square",
  "▶": "chevron-right",
  "∅": "empty",
  "☰": "menu",
  "⚙": "settings",
  "⌕": "search",
  "▦": "catalog",
};

const ICON_CHAR_RE = new RegExp(`[${Object.keys(ICON_CHARS).join("")}]`, "u");
const CHAR_ICON_RULE = "design-char-icon";
const FORM_METHOD_MESSAGE =
  'a <form> needs method="post": without it a native submission (client JS not loaded) is a GET that puts every field, passwords included, in the URL; add method="post" and a POST handler for the page (apps/web/src/lib/form-post.ts)';
const OLDER_KERNEL_RULE = "web-ui-older-kernel";
/** Matches the older-kernel phrase ("older kernel", "older logs", or its zh equivalent). */
const OLDER_KERNEL_RE = /older kernel|older logs|旧内核/i;

function isPostMethod(v: unknown): boolean {
  return typeof v === "string" && v.toLowerCase() === "post";
}

function jsxFormMethodLiteral(attributes: Node[]): unknown {
  const method = attributes.find(
    (a) =>
      a.type === "JSXAttribute" &&
      (a.name as Node).type === "JSXIdentifier" &&
      (a.name as Node).name === "method",
  );
  const v = method?.value as Node | null | undefined;
  if (!v) return undefined;
  if (v.type === "Literal") return v.value;
  if (v.type === "JSXExpressionContainer" && (v.expression as Node).type === "Literal") {
    return (v.expression as Node).value;
  }
  return undefined;
}

function hasObjectPostMethod(props: Node | undefined): boolean {
  if (props?.type !== "ObjectExpression") return false;
  const prop = (props.properties as Node[]).find((x) => propKey(x) === "method");
  const v = prop?.value as Node | undefined;
  return v?.type === "Literal" && isPostMethod(v.value);
}

function checkFormElementNode(n: Node, flag: (at: Node) => void): void {
  if (n.type === "JSXOpeningElement") {
    const name = n.name as Node;
    if (name.type !== "JSXIdentifier" || name.name !== "form") return;
    if (!isPostMethod(jsxFormMethodLiteral(n.attributes as Node[]))) flag(n);
    return;
  }
  if (n.type !== "CallExpression") return;
  const fn = callTargetName(n.callee as Node);
  if (fn === undefined || !CREATE_ELEMENT.has(fn)) return;
  const args = n.arguments as Node[];
  if (args[0]?.type !== "Literal" || args[0].value !== "form") return;
  if (!hasObjectPostMethod(args[1])) flag(n);
}

/**
 * `web-ui-form-method`: every `<form>` (JSX or `createElement("form", …)`) says `method="post"` as a
 * literal. When the client JS does not load (a blocked dev origin, a script error, JS turned off)
 * the browser submits the form natively, and a form without a method is a GET: every field,
 * passwords included, lands in the URL (history, server logs, Referer). Which component inside a
 * form draws a password input cannot be followed statically, so the rule asks it of every form.
 */
export function formMethodFindings(p: ParsedFile): Finding[] {
  const out: Finding[] = [];
  const flag = (at: Node) =>
    out.push({
      file: p.file,
      line: p.lineOf(at.start),
      rule: "web-ui-form-method",
      message: FORM_METHOD_MESSAGE,
    });
  walk(p.program, (n) => checkFormElementNode(n, flag));
  return out;
}

function charIconMessage(ch: string): string {
  return `"${ch}" used as an icon: use <Icon name="${ICON_CHARS[ch]}"> (packages/design/src/icons); characters are not icons`;
}

/** String literals, template chunks and JSX text that contain an icon character. */
export function charIconFindings(p: ParsedFile): Finding[] {
  const out: Finding[] = [];
  const hit = (text: unknown, at: Node) => {
    if (typeof text !== "string") return;
    const m = ICON_CHAR_RE.exec(text);
    if (m) {
      out.push({
        file: p.file,
        line: p.lineOf(at.start),
        rule: CHAR_ICON_RULE,
        message: charIconMessage(m[0]),
      });
    }
  };
  walk(p.program, (n) => {
    if (n.type === "Literal" || n.type === "JSXText") hit(n.value, n);
    else if (n.type === "TemplateElement") {
      hit((n.value as { cooked: string | null; raw: string }).cooked, n);
    }
  });
  return out;
}

/** UI messages (`apps/web/messages/*.json`): one finding per line whose text has an icon character. */
export function charIconMessageFindings(messagesDir: string): Finding[] {
  if (!existsSync(messagesDir)) return [];
  const out: Finding[] = [];
  for (const name of readdirSync(messagesDir).sort()) {
    if (!name.endsWith(".json")) continue;
    const file = join(messagesDir, name);
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((text, i) => {
        const m = ICON_CHAR_RE.exec(text);
        if (m)
          out.push({ file, line: i + 1, rule: CHAR_ICON_RULE, message: charIconMessage(m[0]) });
      });
  }
  return out;
}

/**
 * The web is released with the kernel (no compatibility before 0.1.0): a branch, type or comment that
 * handles "an older kernel" (or its "older logs") is dead code. A text scan, comments included.
 */
export function olderKernelFindings(file: string): Finding[] {
  const out: Finding[] = [];
  readFileSync(file, "utf8")
    .split("\n")
    .forEach((text, i) => {
      if (OLDER_KERNEL_RE.test(text)) {
        out.push({
          file,
          line: i + 1,
          rule: OLDER_KERNEL_RULE,
          message:
            "the web ships with its kernel: delete the older-kernel branch and make the field required (no compatibility before 0.1.0)",
        });
      }
    });
  return out;
}

const RADIX_OVERLAY =
  /^@radix-ui\/react-(dialog|alert-dialog|dropdown-menu|context-menu|menu|popover|tooltip|select|hover-card)$/;

function overlayTags(p: ParsedFile) {
  const tags = new Set<string>();
  for (const stmt of p.program.body as Node[]) {
    if (
      stmt.type !== "ImportDeclaration" ||
      !RADIX_OVERLAY.test(String((stmt.source as Node).value))
    )
      continue;
    for (const spec of stmt.specifiers as Node[]) {
      const local = String((spec.local as Node).name);
      if (spec.type === "ImportNamespaceSpecifier") {
        tags.add(`${local}.Content`);
        tags.add(`${local}.SubContent`);
      } else if (
        spec.type === "ImportSpecifier" &&
        /Content$/.test(String((spec.imported as Node).name))
      ) {
        tags.add(local);
      }
    }
  }
  return tags;
}

/** Radix handles Escape before a field can veto it. Guard each layer, including submenus. */
export function overlayKeyFindings(p: ParsedFile): Finding[] {
  const tags = overlayTags(p);
  const out: Finding[] = [];
  if (!tags.size) return out;
  walk(p.program, (node) => {
    if (node.type !== "JSXOpeningElement") return;
    const tag = node.name as Node;
    if (!tags.has(p.source.slice(tag.start, tag.end))) return;
    const guarded = (node.attributes as Node[]).some(
      (attr) =>
        attr.type === "JSXSpreadAttribute" && (attr.argument as Node).name === "overlayKeys",
    );
    if (!guarded)
      out.push({
        file: p.file,
        line: p.lineOf(node.start),
        rule: "design-overlay-keys",
        message:
          "Spread overlayKeys from controls/activation on Radix content and compose any custom key handlers.",
      });
  });
  return out;
}
