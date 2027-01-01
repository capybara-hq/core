import { expect, it } from "vitest";
import { checkPageStandards, spec, v2Rules } from "../src/page-standards.js";

const reference = "docs/design/reference/src/pages/page-chat-running.html";
const product = "apps/web/src/app/chats/page.tsx";
const statuses = "apps/web/visual/page-acceptance.ts";
it.each([
  reference,
  "docs/design/reference/src/pages/touch.css",
  "apps/web/reference/serve.mjs",
  "apps/web/visual/page-alignment.spec.ts",
  "apps/web/visual/page-comparison.ts",
  "apps/web/visual/page-targets.ts",
  "apps/web/visual/page-parts.ts",
  "apps/web/visual/reference-page.ts",
  "apps/web/playwright.visual.config.ts",
  "tools/checks/src/page-standards.ts",
])("blocks %s in the same PR as either product tree", (standard) => {
  for (const implementation of [product, "packages/design/src/button.tsx"]) {
    expect(checkPageStandards([standard, implementation, statuses])).toMatchObject([
      { file: implementation, rule: "mixed-page-standards" },
    ]);
  }
});
it("allows a status transition with implementation and catalog registration", () => {
  expect(
    checkPageStandards([statuses, product, "apps/web/src/dev/catalog/whole-pages.ts"]),
  ).toEqual([]);
});
it("allows references to use the shared fixtures and full-screen catalog", () => {
  expect(
    checkPageStandards([
      reference,
      "packages/design/src/fixtures/pages.ts",
      "apps/web/src/app/dev/ui/whole/[id]/page.tsx",
      "apps/web/src/dev/catalog/whole-pages.ts",
    ]),
  ).toEqual([]);
});

it("protects V2 acceptance rules without blocking legacy component tables", () => {
  const original = "### 9.10 V2 whole-page acceptance\nZero changed pixels\n## 10. Change process";
  const files = [spec, product];
  const mixed = (text: string) => checkPageStandards(files, v2Rules(text) !== v2Rules(original));
  expect(mixed(`Legacy edits\n${original}`)).toEqual([]);
  expect(mixed(original.replace("Zero", "Ten"))).toHaveLength(1);
  expect(mixed("")).toHaveLength(1);
});
