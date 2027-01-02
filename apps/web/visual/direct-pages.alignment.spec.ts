import { expect } from "@playwright/test";
import { pageOptions } from "../reference/pages";
import { capture, checkHovers, openScreen, pixelDifference } from "./page-comparison";
import { checkFocus } from "./page-focus";
import { compareParts } from "./page-parts";
import { checkTargets } from "./page-targets";
import { openWholePage, THEMES } from "./reference-page";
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

  // Regression #1: clicking pin/archive inside a row menu must not bubble and open the row.
  test("row menu actions do not bubble and open the conversation", async ({ page }) => {
    const ready = await openScreen(page, "page-direct-new", "dark", "react");
    const row = page
      .locator('[data-part="conversation-row"]')
      .filter({ hasText: "发布说明怎么写" })
      .first();
    await row.hover();
    await row.getByRole("button", { name: "更多" }).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.getByRole("menuitem", { name: "置顶" }).click();
    // Must stay on the new-conversation home view instead of opening "发布说明怎么写".
    await expect(page.locator('[data-part="greeting"]')).toBeVisible();
    await expect(page.locator('[data-part="title"]')).toHaveCount(0);
    await ready();
  });

  // Regression #2: reasoning effort items inside the model menu must be keyboard reachable as menuitemradio.
  test("reasoning effort choices in model menu are keyboard selectable radio items", async ({
    page,
  }) => {
    const ready = await openScreen(page, "page-direct-chat", "dark", "react");
    const modelChip = page.locator('[data-part="composer-bar"] [data-part="chip"]').nth(1);
    await modelChip.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    const high = menu.getByRole("menuitemradio", { name: "高" });
    await expect(high).toBeVisible();
    await expect(menu.getByRole("menuitemradio", { name: "中" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    // Navigate with ArrowDown through model items into the radio group, waiting for each roving focus move.
    const items = menu.locator('[role="menuitem"], [role="menuitemradio"]');
    const count = await items.count();
    for (let i = 0; i < count; i++) {
      await page.keyboard.press("ArrowDown");
      await expect(items.nth(i)).toHaveAttribute("data-highlighted", "");
    }
    await expect(high).toHaveAttribute("data-highlighted", "");
    // ArrowLeft/ArrowRight also move across the segmented radio items.
    await page.keyboard.press("ArrowLeft");
    await expect(menu.getByRole("menuitemradio", { name: "中" })).toHaveAttribute(
      "data-highlighted",
      "",
    );
    await page.keyboard.press("ArrowRight");
    await expect(high).toHaveAttribute("data-highlighted", "");
    await page.keyboard.press("Enter");
    await expect(menu).toBeHidden();
    await expect(modelChip).toContainText("高");
    await ready();
  });

  // Regression #3: Escape from Rename dialog opened via a row menu must not drop focus to document.body.
  test("Escape from row rename dialog returns focus to the row instead of body", async ({
    page,
  }) => {
    const ready = await openScreen(page, "page-direct-new", "dark", "react");
    const row = page
      .locator('[data-part="conversation-row"]')
      .filter({ hasText: "发布说明怎么写" })
      .first();
    await row.hover();
    await row.getByRole("button", { name: "更多" }).click();
    await page.getByRole("menuitem", { name: "重命名" }).click();
    await expect(page.getByRole("dialog", { name: "重命名" })).toBeVisible();
    // Move pointer away so the row's inline action buttons hide before closing.
    await page.mouse.move(1000, 500);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "重命名" })).toBeHidden();
    await expect(row).toBeFocused();
    const activePart = await page.evaluate(() => ({
      tag: document.activeElement?.localName ?? "",
      part: document.activeElement?.getAttribute("data-part") ?? "",
      text: document.activeElement?.textContent ?? "",
    }));
    expect(activePart.tag).not.toBe("body");
    expect(activePart.part).toBe("conversation-row");
    expect(activePart.text).toContain("发布说明怎么写");
    await ready();
  });

  // Regression #4a: collapsing the desktop sidebar must set inert and hand off focus.
  test("collapsed desktop sidebar becomes inert and hands focus to the reopen button", async ({
    page,
  }) => {
    const ready = await openScreen(page, "page-direct-new", "dark", "react");
    const collapseBtn = page.getByRole("button", { name: "收起侧栏" });
    await collapseBtn.focus();
    await page.keyboard.press("Enter");
    const sidebar = page.locator('[data-part="sidebar"]');
    await expect(sidebar).toHaveAttribute("inert", "");
    const reopenBtn = page.getByRole("button", { name: "侧栏" });
    await expect(reopenBtn).toBeFocused();
    // Tabbing forward must not enter the collapsed sidebar.
    await page.keyboard.press("Tab");
    const insideSidebar = await page.evaluate(
      () =>
        document.querySelector('[data-part="sidebar"]')?.contains(document.activeElement) ?? false,
    );
    expect(insideSidebar).toBe(false);
    await ready();
  });

  // Regression #6: long org name and 600-char / multi-line messages must not break layout.
  test("long organization name and long multi-line messages keep layout intact", async ({
    page,
  }) => {
    const ready = await openScreen(page, "page-direct-chat", "dark", "react");
    // Inject a very long org name and verify the search and collapse buttons stay within the 272px sidebar.
    await page.evaluate(() => {
      const org = document.querySelector('[data-part="brand-row"] [data-part="organization"]');
      if (org) {
        const textSpan = org.querySelector("span") ?? org;
        textSpan.textContent = "远山全球企业级跨境聚合支付清算科技集团控股有限公司";
      }
    });
    const brandBoxes = await page.evaluate(() => {
      const side = document.querySelector('[data-part="sidebar"]')?.getBoundingClientRect();
      const collapse = document
        .querySelector('[data-part="brand-row"] [data-part="icon-button"]:last-of-type')
        ?.getBoundingClientRect();
      return { sideRight: side?.right ?? 0, collapseRight: collapse?.right ?? 0 };
    });
    expect(brandBoxes.collapseRight).toBeLessThanOrEqual(brandBoxes.sideRight);

    // Send a 600-char unbroken string + multi-line message and verify no horizontal overflow and preserved line breaks.
    const longToken = "a".repeat(600);
    const multiLine = `${longToken}\n第二行内容`;
    const input = page.locator('[data-part="composer-input"]');
    await input.fill(multiLine);
    await input.press("Enter");
    const lastBubble = page.locator('[data-part="bubble"]').last();
    await expect(lastBubble).toContainText("第二行内容");
    const metrics = await page.evaluate(() => {
      const thread = document.querySelector('[data-part="thread"]') as HTMLElement | null;
      const bubble = [...document.querySelectorAll('[data-part="bubble"]')].at(-1) as
        | HTMLElement
        | undefined;
      return {
        threadOverflow: thread ? thread.scrollWidth - thread.clientWidth : 999,
        bubbleHeight: bubble ? bubble.getBoundingClientRect().height : 0,
      };
    });
    expect(metrics.threadOverflow).toBeLessThanOrEqual(1);
    // 600 chars + explicit newline must wrap across many lines (> 80px height).
    expect(metrics.bubbleHeight).toBeGreaterThan(80);
    await ready();
  });
  // Regression #7: search palette supports ArrowDown + Enter (Palette/cmdk keyboard logic).
  test("search palette navigates items with ArrowDown and selects on Enter", async ({ page }) => {
    const ready = await openScreen(page, "page-direct-new", "dark", "react");
    await page.getByRole("button", { name: "搜索 ⌘K" }).click();
    const dialog = page.getByRole("dialog", { name: "搜索" });
    await expect(dialog).toBeVisible();
    const input = dialog.locator('[data-part="search"]');
    await input.fill("说明");
    await expect(dialog.locator('[data-part="menu-item"]')).toHaveCount(1);
    await input.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(page.locator('[data-part="title"]')).toContainText("发布说明怎么写");
    await ready();
  });

  // Regression #10: model menu check matches displayed Codex model and updates it; empty state derives from live data.
  test("model selection stays consistent and empty home exits empty state after first send", async ({
    page,
  }) => {
    const readyNew = await openScreen(page, "page-direct-new", "dark", "react");
    const modelChip = page.locator('[data-part="composer-bar"] [data-part="chip"]').nth(1);
    await expect(modelChip).toContainText("6.3 Astra");
    await modelChip.click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem", { name: "6.3 Astra" }).locator("svg")).toHaveCount(1);
    await menu.getByRole("menuitem", { name: "Sonnet 5.6" }).click();
    await expect(modelChip).toContainText("Sonnet 5.6");
    await readyNew();

    const readyFirst = await openScreen(page, "page-direct-first", "dark", "react");
    await expect(page.locator('[data-part="empty"]')).toBeVisible();
    const input = page.locator('[data-part="composer-input"]');
    await input.fill("第一条真实消息");
    await input.press("Enter");
    await expect(page.locator('[data-part="empty"]')).toHaveCount(0);
    await expect(page.locator('[data-part="conversation-row"]').first()).toContainText(
      "第一条真实消息",
    );
    await readyFirst();
  });
});

const catalogOrigin = `http://localhost:${process.env.CAPYBARA_VISUAL_PORT ?? "3100"}`;

test.describe("narrow phone drawer and touch hit targets (390x844)", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  // Regression #4b: 390px phone opens the sidebar drawer, traps focus, and closes via Escape/scrim.
  test("390px viewport opens sidebar drawer and manages focus", async ({ page }) => {
    await openWholePage(page, "page-direct-chat", "dark", catalogOrigin);
    const sidebar = page.locator('[data-part="sidebar"]');
    await expect(sidebar).toHaveAttribute("inert", "");
    const toggle = page.locator('[data-part="title-bar"] [data-part="icon-button"]').first();
    await toggle.tap();
    await expect(sidebar).not.toHaveAttribute("inert", "");
    await expect(sidebar).toBeInViewport();
    const scrim = page.locator('[data-part="sidebar-drawer-scrim"]');
    await expect(scrim).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sidebar).toHaveAttribute("inert", "");
    await expect(toggle).toBeFocused();
  });

  // Regression #5: 390px touch hit targets meet >= 44x44 for send, add, sidebar toggle, copy, and drawer chrome.
  test("390px touch controls meet 44x44 hit targets without overlap", async ({ page }) => {
    await openWholePage(page, "page-direct-chat", "dark", catalogOrigin);
    const measure = () =>
      page.evaluate(() => {
        const boxOf = (selector: string) => {
          const el = document.querySelector(selector);
          const hit = el?.querySelector(":scope > [data-hit]") ?? el;
          const r = hit?.getBoundingClientRect();
          return r
            ? {
                w: Math.round(r.width),
                h: Math.round(r.height),
                l: r.left,
                r: r.right,
                t: r.top,
                b: r.bottom,
              }
            : null;
        };
        return {
          openSidebar: boxOf('[data-part="title-bar"] [data-part="icon-button"]'),
          add: boxOf('[data-part="composer-bar"] [data-part="icon-button"]'),
          send: boxOf('[data-part="send"]'),
          copy: boxOf('[data-part="thread"] [data-part="icon-button"]'),
        };
      });
    const sizes = await measure();
    for (const [name, box] of Object.entries(sizes)) {
      expect(box, `${name} missing`).not.toBeNull();
      expect(box?.w ?? 0, `${name} width`).toBeGreaterThanOrEqual(44);
      expect(box?.h ?? 0, `${name} height`).toBeGreaterThanOrEqual(44);
    }

    // Open drawer and verify drawer header/footer icon buttons are also >= 44x44 with no overlap.
    await page.locator('[data-part="title-bar"] [data-part="icon-button"]').first().tap();
    const drawerSizes = await page.evaluate(() => {
      const hitRect = (el: Element | null) => {
        const hit = el?.querySelector(":scope > [data-hit]") ?? el;
        const r = hit?.getBoundingClientRect();
        return r
          ? { w: Math.round(r.width), h: Math.round(r.height), l: r.left, r: r.right }
          : null;
      };
      const topBtns = document.querySelectorAll(
        '[data-part="brand-row"] [data-part="icon-button"]',
      );
      const footBtns = document.querySelectorAll('[data-part="account"] [data-part="icon-button"]');
      return {
        search: hitRect(topBtns[0] ?? null),
        collapse: hitRect(topBtns[1] ?? null),
        computer: hitRect(footBtns[0] ?? null),
        settings: hitRect(footBtns[1] ?? null),
      };
    });
    for (const [name, box] of Object.entries(drawerSizes)) {
      expect(box, `${name} missing`).not.toBeNull();
      expect(box?.w ?? 0, `${name} width`).toBeGreaterThanOrEqual(44);
      expect(box?.h ?? 0, `${name} height`).toBeGreaterThanOrEqual(44);
    }
    expect(drawerSizes.search?.r ?? 999).toBeLessThanOrEqual((drawerSizes.collapse?.l ?? 0) + 0.5);
    expect(drawerSizes.computer?.r ?? 999).toBeLessThanOrEqual(
      (drawerSizes.settings?.l ?? 0) + 0.5,
    );
    // Run the repo's full §9.10 touch-target audit (sizes, overlap, elementFromPoint, scrim dismissal).
    await checkTargets(page, "page-direct-narrow-drawer");
    await checkTargets(page, "page-direct-narrow-chat");
  });

  // Regression #8: on touch devices, Enter inserts a newline instead of sending.
  test("touch composer Enter inserts newline instead of sending", async ({ page }) => {
    await openWholePage(page, "page-direct-chat", "dark", catalogOrigin);
    const beforeCount = await page.locator('[data-part="bubble"]').count();
    const input = page.locator('[data-part="composer-input"]');
    await input.tap();
    await input.type("第一行");
    await page.keyboard.press("Enter");
    await input.type("第二行");
    await expect(input).toHaveValue("第一行\n第二行");
    await expect(page.locator('[data-part="bubble"]')).toHaveCount(beforeCount);
    await page.locator('[data-part="send"]').tap();
    await expect(page.locator('[data-part="bubble"]')).toHaveCount(beforeCount + 1);
  });
});
