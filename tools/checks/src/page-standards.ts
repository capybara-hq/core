import type { Finding } from "./source.js";

function product(file: string) {
  if (file.startsWith("packages/design/src/fixtures/")) return false;
  if (
    file === "apps/web/src/app/dev/ui/whole/[id]/page.tsx" ||
    file === "apps/web/src/dev/catalog/whole-pages.ts"
  )
    return false;
  return file.startsWith("apps/web/src/") || file.startsWith("packages/design/src/");
}

function standard(file: string) {
  // Page acceptance is a data-only list. Its exhaustive partition is checked by Playwright.
  if (file === "apps/web/visual/page-acceptance.ts") return false;
  return (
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

export function checkPageStandards(files: string[], rulesChanged = false): Finding[] {
  const reference = rulesChanged ? spec : files.find(standard);
  if (!reference) return [];
  return files.filter(product).map((file) => ({
    file,
    line: 1,
    rule: "mixed-page-standards",
    message: `Submit V2 references and comparison rules (${reference}) in a separate PR from product changes.`,
  }));
}
