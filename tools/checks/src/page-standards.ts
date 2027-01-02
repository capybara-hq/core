import { type Finding, isParseError, type Node, parseFile } from "./source.js";

export const acceptance = "apps/web/visual/page-acceptance.ts";
export const tokens = "packages/design/src/styles/tokens.css";
const inputs = new Set([
  "packages/design/src/fixtures/pages.ts",
  "packages/design/src/display/logo.tsx",
  "packages/design/src/display/avatar-presets.ts",
  "apps/web/src/app/dev/ui/whole/[id]/page.tsx",
]);

function product(file: string) {
  if (
    inputs.has(file) ||
    file === tokens ||
    file.startsWith("packages/design/src/fixtures/") ||
    file === "apps/web/src/dev/catalog/whole-pages.ts"
  )
    return false;
  return file.startsWith("apps/web/src/") || file.startsWith("packages/design/src/");
}

function standard(file: string) {
  if (file === acceptance) return false;
  return (
    inputs.has(file) ||
    file.startsWith("docs/design/reference/src/pages/") ||
    file.startsWith("apps/web/reference/") ||
    file.startsWith("apps/web/test/fixtures/whole/") ||
    file.startsWith("apps/web/visual/page-") ||
    file === "apps/web/visual/reference-page.ts" ||
    file === "apps/web/visual/test.ts" ||
    file === "apps/web/playwright.visual.config.ts" ||
    file === "tools/checks/src/page-standards.ts" ||
    file === "tools/checks/src/cli/page-standards.ts"
  );
}

export const spec = "docs/design/spec.md";

// Legacy size tables and component states still change with their implementation.
export function v2Rules(text: string) {
  const start = text.search(/^### 9\.10 /m);
  if (start === -1) return "";
  return text.slice(start).split(/^## /m, 1)[0]?.trimEnd() ?? "";
}

function literalIds(init: Node | null) {
  if (init?.type !== "ArrayExpression") return null;
  const ids: string[] = [];
  for (const el of init.elements as (Node | null)[]) {
    if (el?.type !== "Literal" || typeof el.value !== "string") return null;
    ids.push(el.value);
  }
  return ids;
}

// Read the exported data without executing code from the PR. Only literal arrays
// can prove that previously accepted screens remain in the gate.
function accepted(text: string) {
  const parsed = parseFile(acceptance, text);
  if (isParseError(parsed)) return null;
  const lists = new Map<string, string[]>();
  for (const statement of parsed.program.body as Node[]) {
    if (statement.type !== "ExportNamedDeclaration") return null;
    const decl = statement.declaration as Node | null;
    if (decl?.type !== "VariableDeclaration" || decl.kind !== "const") return null;
    for (const variable of decl.declarations as Node[]) {
      const name = (variable.id as Node).name;
      if (name !== "ACCEPTED_PAGES" && name !== "UNIMPLEMENTED_PAGES") return null;
      const ids = literalIds(variable.init as Node | null);
      if (lists.has(name) || !ids) return null;
      lists.set(name, ids);
    }
  }
  return lists.size === 2 ? lists.get("ACCEPTED_PAGES") : null;
}

interface Changes {
  before?: string | undefined;
  after?: string | undefined;
  tokenDeletions?: number;
}

export function checkPageStandards(
  files: string[],
  rulesChanged = false,
  changes: Changes = {},
): Finding[] {
  let reference = rulesChanged ? spec : files.find(standard);
  if (changes.tokenDeletions) reference = tokens;
  if (files.includes(acceptance)) {
    const old = changes.before === undefined ? [] : accepted(changes.before);
    const current = accepted(changes.after ?? "");
    if (!old || !current)
      return [
        {
          file: acceptance,
          line: 1,
          rule: "invalid-page-acceptance",
          message: "Export only ACCEPTED_PAGES and UNIMPLEMENTED_PAGES as literal string arrays.",
        },
      ];
    if (old.some((id) => !current.includes(id))) reference = acceptance;
  }
  if (!reference) return [];
  return files.filter(product).map((file) => ({
    file,
    line: 1,
    rule: "mixed-page-standards",
    message: `Submit V2 references and comparison rules (${reference}) in a separate PR from product changes.`,
  }));
}
