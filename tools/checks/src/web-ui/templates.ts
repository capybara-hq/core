import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import {
  type Finding,
  isParseError,
  type Node,
  type ParsedFile,
  parseFile,
  walk,
} from "../source.js";
import { DESIGN_PKG, propKey, WEB_UI_TEMPLATES } from "./shared.js";

/** Directory-style dev catalog pages that do not require a page template. */
export const TEMPLATE_EXEMPT_PREFIX = ["app", "dev"];

/** Templates whose head is not the shared page head with a breadcrumb path. */
const PATH_EXEMPT_TEMPLATES = new Set([
  "ConversationPage",
  "AuthPage",
  "OnboardingPage",
  "StatusPage",
  "TracePage",
  "InboxPage",
]);

const PAGE_PATH_RULE = "web-ui-page-path";

function collectDesignImports(p: ParsedFile): {
  named: Map<string, string>;
  namespaces: Set<string>;
} {
  const named = new Map<string, string>();
  const namespaces = new Set<string>();
  walk(p.program, (n) => {
    if (n.type !== "ImportDeclaration") return;
    if ((n.source as Node).value !== DESIGN_PKG) return;
    for (const sp of n.specifiers as Node[]) {
      const local = (sp.local as Node).name as string;
      if (sp.type === "ImportSpecifier") {
        const im = sp.imported as Node;
        named.set(local, (im.name ?? im.value) as string);
      } else if (sp.type === "ImportNamespaceSpecifier") {
        namespaces.add(local);
      }
    }
  });
  return { named, namespaces };
}

function resolveTemplateName(
  name: Node,
  named: Map<string, string>,
  namespaces: Set<string>,
): string | undefined {
  if (name.type === "JSXIdentifier") return named.get(name.name as string);
  if (
    name.type === "JSXMemberExpression" &&
    (name.object as Node).type === "JSXIdentifier" &&
    namespaces.has((name.object as Node).name as string)
  ) {
    return (name.property as Node).name as string;
  }
  return undefined;
}

/** Checks whether the file uses a page template imported from `@capybara-hq/design` (including aliases and namespaces). */
export function usesDesignTemplate(p: ParsedFile): boolean {
  const { named, namespaces } = collectDesignImports(p);
  const templates: readonly string[] = WEB_UI_TEMPLATES;
  let found = false;
  walk(p.program, (n) => {
    if (n.type !== "JSXOpeningElement") return;
    const template = resolveTemplateName(n.name as Node, named, namespaces);
    if (template !== undefined && templates.includes(template)) found = true;
  });
  return found;
}

/**
 * Pages that only trigger 404 (such as `[...rest]/page.tsx`): no JSX at all, and call `notFound()`
 * imported from `next/navigation`. They delegate rendering to `not-found.tsx` and are exempt from
 * the page template rule.
 */
export function isNotFoundOnlyPage(p: ParsedFile): boolean {
  const locals = new Set<string>();
  let hasJsx = false;
  walk(p.program, (n) => {
    if (n.type === "JSXElement" || n.type === "JSXFragment") hasJsx = true;
    if (n.type !== "ImportDeclaration" || (n.source as Node).value !== "next/navigation") return;
    for (const sp of n.specifiers as Node[]) {
      if (sp.type !== "ImportSpecifier") continue;
      const im = sp.imported as Node;
      if ((im.name ?? im.value) === "notFound") locals.add((sp.local as Node).name as string);
    }
  });
  if (hasJsx || locals.size === 0) return false;
  let calls = false;
  walk(p.program, (n) => {
    if (n.type !== "CallExpression") return;
    const callee = n.callee as Node;
    if (callee.type === "Identifier" && locals.has(callee.name as string)) calls = true;
  });
  return calls;
}

function readView(base: string) {
  for (const ext of ["tsx", "jsx", "ts", "js"]) {
    const view = `${base}.${ext}`;
    if (existsSync(view)) return parseFile(view);
  }
  return undefined;
}

/**
 * A server page that renders its client view: `import X from "./view"` whose sibling `view.tsx`
 * uses a design page template or re-exports the default view of another app route.
 */
export function viewUsesTemplate(file: string, p: ParsedFile, webSrcDir: string): boolean {
  let imported = false;
  walk(p.program, (n) => {
    if (n.type !== "ImportDeclaration") return;
    const spec = (n.source as Node).value;
    if (spec === "./view" || /^\.\/view\.[jt]sx?$/.test(String(spec))) imported = true;
  });
  if (!imported) return false;
  const sibling = readView(join(dirname(file), "view"));
  if (sibling === undefined || isParseError(sibling)) return false;
  if (usesDesignTemplate(sibling)) return true;

  const [reexport, ...rest] = sibling.program.body as Node[];
  if (rest.length > 0 || reexport?.type !== "ExportNamedDeclaration") return false;
  const [binding, ...others] = reexport.specifiers as Node[];
  if (
    others.length > 0 ||
    binding?.type !== "ExportSpecifier" ||
    (binding.local as Node).name !== "default" ||
    (binding.exported as Node).name !== "default"
  ) {
    return false;
  }
  const spec = String((reexport.source as Node | null)?.value);
  if (!spec.startsWith(".") || !/\/view$/.test(spec)) return false;
  const shared = resolve(dirname(file), spec);
  if (!shared.startsWith(join(webSrcDir, "app") + sep)) return false;
  const target = readView(shared);
  return target !== undefined && !isParseError(target) && usesDesignTemplate(target);
}

function checkTemplateHeader(
  n: Node,
  template: string,
  consts: Map<string, Node>,
  add: (at: Node, message: string) => void,
  unconfirmed: (at: Node, why: string) => void,
): void {
  const attrs = n.attributes as Node[];
  const attr = attrs.find((a) => a.type === "JSXAttribute" && (a.name as Node).name === "header");
  if (!attr && attrs.some((a) => a.type === "JSXSpreadAttribute")) {
    unconfirmed(n, "no explicit header attribute and a spread attribute");
    return;
  }
  if (!attr) {
    add(n, `${template} has no \`header\`; pass header={{ path: [...], title }}`);
    return;
  }
  const value = attr.value as Node | null;
  let expr: Node | undefined =
    value?.type === "JSXExpressionContainer" ? (value.expression as Node) : undefined;
  if (expr?.type === "Identifier") {
    const bound = consts.get(expr.name as string);
    if (bound === undefined) {
      unconfirmed(attr, `\`${expr.name}\` is not a same-file const`);
      return;
    }
    expr = bound;
  }
  if (expr?.type !== "ObjectExpression") {
    unconfirmed(attr, "not an object literal");
    return;
  }
  const props = expr.properties as Node[];
  if (props.some((q) => propKey(q) === "path")) return;
  if (props.some((q) => q.type !== "Property")) {
    unconfirmed(attr, "a spread at the top level of the header and no literal path");
    return;
  }
  add(attr, `the header of ${template} has no \`path\`; every app page sets the breadcrumb path`);
}

/**
 * In an app page, the object passed as `header` to a design page template must have a `path`
 * property (the breadcrumb of the shared page head). Follows a same-file const bound to an object
 * literal; a top-level spread, a call result, an import or anything else is reported as
 * "cannot be confirmed statically".
 */
export function pagePathFindings(file: string, p: ParsedFile): Finding[] {
  const { named, namespaces } = collectDesignImports(p);
  const consts = new Map<string, Node>();
  walk(p.program, (n) => {
    if (n.type !== "VariableDeclarator") return;
    const id = n.id as Node;
    if (id.type === "Identifier" && n.init) consts.set(id.name as string, n.init as Node);
  });
  const templates: readonly string[] = WEB_UI_TEMPLATES;
  const out: Finding[] = [];
  const add = (at: Node, message: string) =>
    out.push({ file, line: p.lineOf(at.start), rule: PAGE_PATH_RULE, message });
  const unconfirmed = (at: Node, why: string) =>
    add(
      at,
      `the header of this page template cannot be confirmed statically (${why}); write an object literal with a \`path\` (inline or a same-file const)`,
    );
  walk(p.program, (n) => {
    if (n.type !== "JSXOpeningElement") return;
    const template = resolveTemplateName(n.name as Node, named, namespaces);
    if (template === undefined || !templates.includes(template)) return;
    if (PATH_EXEMPT_TEMPLATES.has(template)) return;
    checkTemplateHeader(n, template, consts, add, unconfirmed);
  });
  return out;
}
