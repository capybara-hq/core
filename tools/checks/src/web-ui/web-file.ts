import { join, relative, sep } from "node:path";
import {
  collectImports,
  type Finding,
  isParseError,
  type Node,
  type ParsedFile,
  parseFile,
  walk,
} from "../source.js";
import { shellAccessFindings } from "../web-shell-access.js";
import { activationKeyFindings } from "./activation-keys.js";
import { charIconFindings, formMethodFindings } from "./common-rules.js";
import { queryFindings, type ReaderMap } from "./query.js";
import {
  CREATE_ELEMENT,
  callTargetName,
  colorFindings,
  isUseClient,
  propKey,
  WEB_COLOR,
  WEB_UI_TEMPLATES,
} from "./shared.js";
import { ssrFindings } from "./ssr.js";
import {
  isNotFoundOnlyPage,
  pagePathFindings,
  TEMPLATE_EXEMPT_PREFIX,
  usesDesignTemplate,
  viewUsesTemplate,
} from "./templates.js";

const ALLOWED_CSS = "@capybara-hq/design/styles.css";

const FORBIDDEN_PKG = new RegExp(
  `^(?:@radix-ui/|@dnd-kit/|@emotion/|@stitches/|@vanilla-extract/|@mui/|@chakra-ui/|@mantine/|@headlessui/|(?:${[
    "cmdk",
    "styled-components",
    "antd",
    "tailwindcss",
    "tailwind-merge",
    "clsx",
    "classnames",
    "class-variance-authority",
    "styled-jsx",
    "lucide-react",
    "react-icons",
  ].join("|")})(?:/|$))`,
);

/**
 * Overlay primitives: dialogs, popovers, menus and sheets are design components (the compact
 * forms, back-closes-overlay and focus rules live there), so a page imports no low-level overlay
 * package; the Radix overlay primitives are reported here instead of as a general `web-ui-import`.
 */
const OVERLAY_PKG = new RegExp(
  `^(?:@floating-ui/|@base-ui|@reach/|@headlessui/|(?:@radix-ui/react-(?:${[
    "dialog",
    "alert-dialog",
    "popover",
    "dropdown-menu",
    "context-menu",
    "hover-card",
    "tooltip",
    "select",
    "menubar",
    "navigation-menu",
    "toast",
    "portal",
    "focus-scope",
    "dismissable-layer",
  ].join(
    "|",
  )})|@react-aria/overlays|react-aria-components|vaul|react-modal|react-popper|react-tooltip|react-remove-scroll|react-focus-lock)(?:/|$))`,
);

/**
 * Extension UI blocks that only `<ExtensionSlot>` (components/extension-ui) may draw: the view and
 * embed blocks, and the client component and replaceable slot renderers (client extensions spec §11).
 */
const EXTENSION_BLOCKS = new Set([
  "ExtensionPanel",
  "ExtensionSection",
  "ExtensionCard",
  "ExtensionViewTab",
  "EmbedTab",
  "ClientComponentBlock",
  "ReplaceableSlot",
  "ReplaceableFrame",
]);

/** The one module that writes the address with the History API (#1402). */
const ADDRESS_FILE = join("lib", "address.ts");
const HISTORY_WRITES = new Set(["replaceState", "pushState"]);
const HISTORY_WRITE_MSG =
  "write the address with replaceAddress / pushAddress from lib/address.ts: they pass a null state, so Next's router follows the write (window.history.state carries Next's __NA marker, and Next skips such a write, leaving useSearchParams on the old address)";

/** The one file that may join a provider and a model into a label. */
const EXTENSION_LABEL_FILE = "lib/extension-label.ts";

const CLASS_MSG =
  "页面内不得写 className / class；改用 @capybara-hq/design 的组件或布局原语，页面内不写样式";
const STYLE_MSG =
  "页面内不得写 style / <style> / dangerouslySetInnerHTML；改用 @capybara-hq/design 的组件或布局原语，页面内不写样式";
const IFRAME_MSG =
  "pages never render an iframe themselves; use @capybara-hq/design's EmbedFrame (fixed sandbox, forwards only its own messages) or HtmlDocumentFrame for an HTML file (fixed sandbox, no referrer)";
const EXT_SLOT_MSG = "render extension UI through <ExtensionSlot> (UI slots spec §7)";

type FlagFn = (rule: string, message: string, at: Node) => void;

function isProviderExpr(e: Node): boolean {
  if (e.type === "Identifier") return e.name === "provider";
  if (e.type === "MemberExpression" && !e.computed) {
    return (e.property as Node).name === "provider";
  }
  return false;
}

/**
 * A provider label built by hand shows the extension id: a template literal that puts `<…>.provider`
 * (or `provider`) before ` / `, or one that holds such an expression and is the value of a `label`
 * property or JSX attribute (spaced or not). Option values (`value:`, encode helpers) stay allowed.
 * Labels go through `modelLabel` / `extensionLabel` (display names).
 */
function extensionLabelFindings(p: ParsedFile): Finding[] {
  const seen = new Set<number>();
  const out: Finding[] = [];
  const flag = (n: Node) => {
    if (seen.has(n.start)) return;
    seen.add(n.start);
    out.push({
      file: p.file,
      line: p.lineOf(n.start),
      rule: "web-ui-extension-label",
      message:
        "provider label built by hand shows the extension id; use modelLabel / extensionLabel from lib/extension-label.ts (display names)",
    });
  };
  const hasProvider = (t: Node) => (t.expressions as Node[]).some(isProviderExpr);
  walk(p.program, (n) => {
    if (n.type === "TemplateLiteral") {
      const exprs = n.expressions as Node[];
      const quasis = n.quasis as Node[];
      exprs.forEach((e, i) => {
        const next = (quasis[i + 1]?.value as { cooked: string | null } | undefined)?.cooked;
        if (isProviderExpr(e) && typeof next === "string" && next.startsWith(" / ")) flag(n);
      });
    } else if (n.type === "Property" && propKey(n) === "label") {
      const v = n.value as Node;
      if (v.type === "TemplateLiteral" && hasProvider(v)) flag(v);
    } else if (n.type === "JSXAttribute") {
      const name = n.name as Node;
      const v = n.value as Node | null;
      if (
        name.type === "JSXIdentifier" &&
        name.name === "label" &&
        v?.type === "JSXExpressionContainer"
      ) {
        const e = v.expression as Node;
        if (e.type === "TemplateLiteral" && hasProvider(e)) flag(e);
      }
    }
  });
  return out;
}

/** `history` or `window.history` (also `globalThis.history`), the receiver of a History API write. */
function isHistoryObject(n: Node): boolean {
  if (n.type === "Identifier") return n.name === "history";
  if (n.type !== "MemberExpression" || n.computed) return false;
  const obj = n.object as Node;
  return (
    (n.property as Node).name === "history" &&
    obj.type === "Identifier" &&
    (obj.name === "window" || obj.name === "globalThis")
  );
}

/**
 * `web-lib-client-hook`: server layouts and pages import `lib/**` modules (loaders, `defineQuery`
 * options, the route table), and a server component may not reach a client-only hook (`next build`
 * rejects it; vitest and tsc do not). So a `lib/**` module that imports a hook (`use*`) is a client
 * module and says so with `"use client"` on its first line (`lib/query/mutation.ts`,
 * `page-query.ts`, `workspace.ts`), and the modules server code imports stay hook-free.
 */
function libClientHookFindings(file: string, p: ParsedFile): Finding[] {
  if (isUseClient(p)) return [];
  const out: Finding[] = [];
  for (const st of (p.program.body as Node[] | undefined) ?? []) {
    if (st.type !== "ImportDeclaration" || st.importKind === "type") continue;
    for (const sp of (st.specifiers as Node[] | undefined) ?? []) {
      if (sp.type !== "ImportSpecifier" || sp.importKind === "type") continue;
      const imported = sp.imported as Node;
      const name = (imported.name ?? imported.value) as string | undefined;
      if (name === undefined || !/^use[A-Z]/.test(name)) continue;
      out.push({
        file,
        line: p.lineOf(sp.start),
        rule: "web-lib-client-hook",
        message: `${name} is a client-only hook: server components import lib/** modules, so a lib module that uses hooks starts with "use client" (move the hook out of a module server code imports, e.g. writes into lib/query/mutation.ts)`,
      });
    }
  }
  return out;
}

function checkWebImports(file: string, p: ParsedFile): Finding[] {
  const out: Finding[] = [];
  for (const imp of collectImports(p.program)) {
    const line = p.lineOf(imp.start);
    if (OVERLAY_PKG.test(imp.spec)) {
      out.push({
        file,
        line,
        rule: "web-ui-overlay-primitive",
        message: `Do not import the overlay primitive ${imp.spec}: dialogs, popovers, menus and sheets are @capybara-hq/design components (Dialog, Popover, Menu, ActionSheet, BottomSheet); add the missing one to the design package`,
      });
    } else if (FORBIDDEN_PKG.test(imp.spec)) {
      out.push({
        file,
        line,
        rule: "web-ui-import",
        message: `不得直接导入 ${imp.spec}；改用 @capybara-hq/design 导出的组件，缺组件时先在 design 包里补`,
      });
    } else if (/\.css(?:[?#].*)?$/.test(imp.spec) && imp.spec !== ALLOWED_CSS) {
      out.push({
        file,
        line,
        rule: "web-ui-import",
        message: `不得导入样式文件 ${imp.spec}；apps/web 只允许导入 ${ALLOWED_CSS}，样式写进 design 包`,
      });
    }
  }
  return out;
}

function collectDeclaredNames(program: Node): Set<string> {
  const declared = new Set<string>();
  walk(program, (n) => {
    if (n.type === "FunctionDeclaration" || n.type === "VariableDeclarator") {
      const id = n.id as Node | null;
      if (id?.type === "Identifier") declared.add(id.name as string);
    }
  });
  return declared;
}

function checkStyleObject(obj: unknown, flag: FlagFn): void {
  const o = obj as Node | undefined;
  if (o?.type !== "ObjectExpression") return;
  for (const prop of o.properties as Node[]) {
    const key = propKey(prop);
    if (key === "className" || key === "class") flag("web-ui-class-name", CLASS_MSG, prop);
    else if (key === "style" || key === "dangerouslySetInnerHTML")
      flag("web-ui-style", STYLE_MSG, prop);
  }
}

function checkJsxAttribute(n: Node, flag: FlagFn): void {
  const name = n.name as Node;
  if (name.type !== "JSXIdentifier") return;
  if (name.name === "className" || name.name === "class") flag("web-ui-class-name", CLASS_MSG, n);
  else if (name.name === "style" || name.name === "dangerouslySetInnerHTML")
    flag("web-ui-style", STYLE_MSG, n);
}

function checkJsxOpeningElement(
  n: Node,
  inExtensionUi: boolean,
  inDev: boolean,
  declared: Set<string>,
  flag: FlagFn,
): void {
  const name = n.name as Node;
  if (name.type !== "JSXIdentifier") return;
  const tag = name.name as string;
  if (tag === "style") flag("web-ui-style", STYLE_MSG, n);
  else if (tag === "iframe") flag("web-ui-iframe", IFRAME_MSG, n);
  else if (EXTENSION_BLOCKS.has(tag) && !inExtensionUi && !inDev && !declared.has(tag)) {
    flag("web-ui-extension-slot", EXT_SLOT_MSG, n);
  }
}

function checkCallExpression(n: Node, isAddressFile: boolean, flag: FlagFn): void {
  const callee = n.callee as Node;
  const fn = callTargetName(callee);
  if (fn === undefined) return;
  if (CREATE_ELEMENT.has(fn)) {
    const args = n.arguments as Node[];
    if (args[0]?.type === "Literal" && args[0].value === "iframe") {
      flag("web-ui-iframe", IFRAME_MSG, n);
    }
    checkStyleObject(args[1], flag);
  }
  if (
    HISTORY_WRITES.has(fn) &&
    callee.type === "MemberExpression" &&
    isHistoryObject(callee.object as Node) &&
    !isAddressFile
  ) {
    flag("web-ui-history-write", HISTORY_WRITE_MSG, n);
  }
}

function checkWebAst(file: string, p: ParsedFile, segs: string[], webSrcDir: string): Finding[] {
  const out: Finding[] = [];
  const inExtensionUi = segs[0] === "components" && segs[1] === "extension-ui";
  const inDev = segs[0] === "dev";
  const isAddressFile = relative(webSrcDir, file) === ADDRESS_FILE;
  const declared = collectDeclaredNames(p.program);
  const flag: FlagFn = (rule, message, at) =>
    out.push({ file, line: p.lineOf(at.start), rule, message });

  walk(p.program, (n) => {
    if (n.type === "JSXAttribute") checkJsxAttribute(n, flag);
    else if (n.type === "JSXSpreadAttribute") checkStyleObject(n.argument, flag);
    else if (n.type === "JSXOpeningElement")
      checkJsxOpeningElement(n, inExtensionUi, inDev, declared, flag);
    else if (n.type === "CallExpression") checkCallExpression(n, isAddressFile, flag);
  });
  return out;
}

export function checkWebFile(
  file: string,
  isTest: boolean,
  webSrcDir: string,
  readers: ReaderMap,
): Finding[] {
  if (isTest) return [];
  const p = parseFile(file);
  if (isParseError(p)) return [p];
  const out: Finding[] = [];
  const relPath = relative(webSrcDir, file);
  const segs = relPath.split(sep);
  if (relPath !== join("lib", "shell.ts")) out.push(...shellAccessFindings(p));

  out.push(...checkWebImports(file, p));
  out.push(...checkWebAst(file, p, segs, webSrcDir));
  out.push(
    ...colorFindings(
      p,
      "web-ui-color",
      (s) =>
        `不得出现颜色字面量「${s}」；颜色只能来自 @capybara-hq/design 的 token，页面内不写颜色`,
      WEB_COLOR,
    ),
  );
  out.push(...activationKeyFindings(p), ...charIconFindings(p));
  out.push(...formMethodFindings(p));

  if (segs.join("/") !== EXTENSION_LABEL_FILE) out.push(...extensionLabelFindings(p));
  const exempt = TEMPLATE_EXEMPT_PREFIX.every((s, i) => segs[i] === s);
  if (segs[0] === "app" && /^page\.[jt]sx?$/.test(segs.at(-1) ?? "") && !exempt) {
    if (!usesDesignTemplate(p) && !isNotFoundOnlyPage(p) && !viewUsesTemplate(file, p, webSrcDir)) {
      out.push({
        file,
        line: 1,
        rule: "web-ui-template",
        message: `page 文件必须使用从 @capybara-hq/design 导入的页面模板之一（${WEB_UI_TEMPLATES.join(" / ")}）作为页面骨架`,
      });
    }
  }
  if (
    segs[0] === "app" &&
    segs[1] === "(app)" &&
    /^(?:page|view)\.[jt]sx?$/.test(segs.at(-1) ?? "")
  ) {
    out.push(...pagePathFindings(file, p));
  }
  out.push(...ssrFindings(file, p, segs));
  out.push(...queryFindings(file, p, segs, webSrcDir, readers));
  if (segs[0] === "lib") out.push(...libClientHookFindings(file, p));
  return out;
}
