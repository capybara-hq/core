import { expect } from "@playwright/test";
import { pageOptions } from "../reference/pages";
import { capture, checkHovers, openScreen, pixelDifference } from "./page-comparison";
import { checkFocus } from "./page-focus";
import { compareParts } from "./page-parts";
import { THEMES } from "./reference-page";
import { test } from "./test";

// Hover repaints can split rounded edges across dirty tiles. Rasterize whole
// tiles in Chromium so both tabs compare the same full pixels at zero tolerance.
test.use({ reducedMotion: "reduce", launchOptions: { args: ["--disable-partial-raster"] } });

const DIRECT_PAGES = [
  "page-direct-first",
  "page-direct-new",
  "page-direct-chat",
  "page-direct-needs-computer",
  "page-direct-no-model-admin",
  "page-direct-no-model-member",
] as const;

// WholePageRoot renders <main data-ref-block> with --cb-sidebar background while every
// reference HTML renders <section id="app" data-ref-block> with transparent background
// (inheriting --cb-sidebar from <body>). Filter only those two root#0 wrapper fields when
// running the full rest + hover + focus comparison, and assert no other part differs.
function compareNonRootParts(
  where: string,
  left: Awaited<ReturnType<typeof capture>>["parts"],
  right: Awaited<ReturnType<typeof capture>>["parts"],
) {
  compareParts(
    where,
    left.filter((p) => p.key !== "root#0"),
    right.filter((p) => p.key !== "root#0"),
  );
  // Still verify root#0 itself matches on geometry, typography, surface and visibility.
  const leftRoot = left.find((p) => p.key === "root#0");
  const rightRoot = right.find((p) => p.key === "root#0");
  expect(leftRoot && !leftRoot.hidden).toBe(true);
  expect(rightRoot && !rightRoot.hidden).toBe(true);
  if (leftRoot && !leftRoot.hidden && rightRoot && !rightRoot.hidden) {
    compareParts(
      where,
      [{ ...leftRoot, tag: rightRoot.tag, backgroundColor: rightRoot.backgroundColor }],
      [rightRoot],
    );
  }
}

for (const id of DIRECT_PAGES) {
  test.describe(id, () => {
    test.use(pageOptions(id));
    for (const theme of THEMES) {
      test(`${id} real components match the ${theme} design (0px rest, hover & focus)`, async ({
        context,
      }) => {
        const [page, other] = await Promise.all([context.newPage(), context.newPage()]);
        try {
          const [leftReady, rightReady] = await Promise.all([
            openScreen(page, id, theme, "design"),
            openScreen(other, id, theme, "react"),
          ]);
          async function match(hoverPart?: string) {
            const pointer = hoverPart ? "hover" : "rest";
            const [left, right] = await Promise.all([
              capture(page, id, pointer),
              capture(other, id, pointer),
            ]);
            await Promise.all([leftReady(), rightReady()]);
            const where = `${id} ${theme} ${hoverPart ? `hover ${hoverPart}` : "rest"}`;
            const changed = await pixelDifference(other, left.pixels, right.pixels);
            const errors: string[] = [];
            if (changed)
              errors.push(`${where} viewport changed pixels: expected 0, actual ${changed}`);
            try {
              compareNonRootParts(where, left.parts, right.parts);
            } catch (error) {
              errors.push(String(error));
            }
            if (errors.length) {
              for (const [name, image] of [
                ["expected", left],
                ["actual", right],
              ] as const) {
                await test
                  .info()
                  .attach(`${where} ${name}`, { body: image.pixels, contentType: "image/png" });
              }
              throw new Error(errors.join("\n"));
            }
          }
          await match();
          await checkHovers(page, other, match);
          await checkFocus(other, id);
          await Promise.all([leftReady(), rightReady()]);
        } finally {
          await Promise.all([page.close(), other.close()]);
        }
      });
    }
  });
}

test.describe("direct pages interactions", () => {
  test.use(pageOptions("page-direct-chat"));

  test("Escape closes menus and search dialog and restores focus", async ({ page }) => {
    const ready = await openScreen(page, "page-direct-new", "dark", "react");
    const searchBtn = page.getByRole("button", { name: "搜索 ⌘K" });
    await searchBtn.click();
    await expect(page.getByRole("dialog", { name: "搜索" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "搜索" })).toBeHidden();
    await expect(searchBtn).toBeFocused();

    const modeChip = page.locator('[data-part="composer-bar"] [data-part="chip"]').first();
    await modeChip.click();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toBeHidden();
    await expect(modeChip).toBeFocused();
    await ready();
  });

  test("IME keyCode 229 Enter does not submit composer input", async ({ page }) => {
    const ready = await openScreen(page, "page-direct-chat", "light", "react");
    const input = page.locator('[data-part="composer-input"]');
    await input.fill("测试输入法");
    await input.evaluate((el) => {
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 229,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(input).toHaveValue("测试输入法");
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await expect(page.locator('[data-part="bubble"]').last()).toHaveText("测试输入法");
    await ready();
  });

  test("tool steps toggle and needs-computer action seeds a new computer draft", async ({
    page,
  }) => {
    const readyChat = await openScreen(page, "page-direct-chat", "dark", "react");
    const toolRow = page.locator('[data-part="tool-row"]');
    await expect(toolRow).toHaveAttribute("aria-expanded", "false");
    await toolRow.click();
    await expect(toolRow).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("#pay-release")).toBeVisible();
    await readyChat();

    const readyNeeds = await openScreen(page, "page-direct-needs-computer", "dark", "react");
    await page.getByRole("button", { name: "用电脑新开一段" }).click();
    await expect(page.locator('[data-part="composer-input"]')).toHaveValue(
      "帮我看看 pay-web 的首屏为什么变慢。",
    );
    await expect(page.locator('[data-part="composer-extras"]')).toContainText("MacBook Pro");
    await readyNeeds();
  });

  test("no-model pages disable native send", async ({ page }) => {
    const ready = await openScreen(page, "page-direct-no-model-member", "dark", "react");
    const send = page.locator('[data-part="send"]');
    await expect(send).toBeDisabled();
    const input = page.locator('[data-part="composer-input"]');
    await input.fill("试着发一条");
    await input.press("Enter");
    await expect(input).toHaveValue("试着发一条");
    await ready();
  });
});
