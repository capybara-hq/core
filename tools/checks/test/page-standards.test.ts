import { expect, it } from "vitest";
import { checkPageStandards, spec, v2Rules } from "../src/page-standards.js";

const reference = "docs/design/reference/src/pages/page-chat-running.html";
const product = "apps/web/src/app/(app)/settings/members/view.tsx";
const component = "packages/design/src/controls/field.tsx";
const stylesheet = "packages/design/src/styles/conversation-page.css";
const statuses = "apps/web/visual/page-acceptance.ts";
it.each([
  reference,
  "packages/design/src/fixtures/pages.ts",
  "packages/design/src/display/logo.tsx",
  "packages/design/src/display/avatar-presets.ts",
  "apps/web/src/app/dev/ui/whole/[id]/page.tsx",
  "apps/web/test/fixtures/whole/page-root.tsx",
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
  expect(checkPageStandards([standard])).toEqual([]);
  for (const implementation of [product, component, stylesheet]) {
    expect(checkPageStandards([standard, implementation, statuses])).toMatchObject([
      { file: implementation, rule: "mixed-page-standards" },
    ]);
  }
});
it("allows component and responsive changes alongside legacy spec and catalog edits", () => {
  expect(
    checkPageStandards([
      product,
      component,
      stylesheet,
      spec,
      "apps/web/src/dev/catalog/super-admin-pages.tsx",
      "apps/web/visual/mobile-sizes.interaction.spec.ts",
      "apps/web/visual/responsive.spec.ts",
    ]),
  ).toEqual([]);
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

const accepted = 'export const ACCEPTED_PAGES: readonly string[] = ["page-chat-new"];';
it("blocks demoting or deleting accepted pages, including a same-size swap", () => {
  for (const after of [
    "",
    accepted.replace("new", "first"),
    `${accepted.replace('"page-chat-new"', "")}export const UNIMPLEMENTED_PAGES=["page-chat-new"];`,
  ]) {
    expect(
      checkPageStandards([statuses, product], false, { before: accepted, after }),
    ).toHaveLength(1);
  }
});
it("allows adding accepted pages with implementation", () => {
  const after = accepted.replace('"];', '", "page-chat-first"];');
  expect(checkPageStandards([statuses, product], false, { before: accepted, after })).toEqual([]);
});
it("blocks token deletions and edits but allows pure additions", () => {
  const tokens = "packages/design/src/styles/tokens.css";
  expect(checkPageStandards([tokens, product], false, { tokenDeletions: 1 })).toMatchObject([
    { file: product },
  ]);
  expect(checkPageStandards([tokens], false, { tokenDeletions: 1 })).toEqual([]);
  expect(checkPageStandards([tokens, product], false, { tokenDeletions: 0 })).toEqual([]);
});
