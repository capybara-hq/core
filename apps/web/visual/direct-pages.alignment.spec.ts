import { expect, type Page } from "@playwright/test";
import { pageOptions } from "../reference/pages";
import { checkPair, openScreen } from "./page-comparison";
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

for (const id of DIRECT_PAGES) {
  test.describe(id, () => {
    test.use(pageOptions(id));
    for (const theme of THEMES) {
      test(`${id} real components match the ${theme} design`, async ({ context }) => {
        await checkPair(context, id, theme, "react");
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
    // Must stay on the new-conversation home view instead of opening that conversation row.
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
  // Regression: typing in rename or search dialogs must not overwrite original focus target.
  test("typed rename from row menu restores focus to row on Escape, Cancel, and Save", async ({
    page,
  }) => {
    const ready = await openScreen(page, "page-direct-new", "dark", "react");
    const openRowRename = async (rowText: string) => {
      const row = page
        .locator('[data-part="conversation-row"]')
        .filter({ hasText: rowText })
        .first();
      await row.hover();
      await row.getByRole("button", { name: "更多" }).click();
      await page.getByRole("menuitem", { name: "重命名" }).click();
      const dialog = page.getByRole("dialog", { name: "重命名" });
      await expect(dialog).toBeVisible();
      return { row, dialog, input: dialog.locator('[data-part="input"]') };
    };

    // 1) Type then press Escape while row inline actions are hidden.
    const escCase = await openRowRename("发布说明怎么写");
    await escCase.input.fill("发布说明草稿");
    await page.mouse.move(1000, 500);
    await page.keyboard.press("Escape");
    await expect(escCase.dialog).toBeHidden();
    await expect(escCase.row).toBeFocused();

    // 2) Type then click Cancel.
    const cancelCase = await openRowRename("发布说明怎么写");
    await cancelCase.input.fill("发布说明取消");
    await page.mouse.move(1000, 500);
    await cancelCase.dialog.getByRole("button", { name: "取消" }).click();
    await expect(cancelCase.dialog).toBeHidden();
    await expect(cancelCase.row).toBeFocused();

    // 3) Type then click Save.
    const saveCase = await openRowRename("发布说明怎么写");
    await saveCase.input.fill("发布说明终版");
    await page.mouse.move(1000, 500);
    await saveCase.dialog.getByRole("button", { name: "保存" }).click();
    await expect(saveCase.dialog).toBeHidden();
    const renamedRow = page
      .locator('[data-part="conversation-row"]')
      .filter({ hasText: "发布说明终版" })
      .first();
    await expect(renamedRow).toBeFocused();
    await ready();
  });

  test("typed rename from title menu and typed search restore focus to their triggers", async ({
    page,
  }) => {
    const ready = await openScreen(page, "page-direct-chat", "dark", "react");
    const titleBtn = page.locator('[data-part="title"]');

    const openTitleRename = async () => {
      await titleBtn.click();
      await page.getByRole("menuitem", { name: "重命名" }).click();
      const dialog = page.getByRole("dialog", { name: "重命名" });
      await expect(dialog).toBeVisible();
      return { dialog, input: dialog.locator('[data-part="input"]') };
    };

    // Title rename: type + Escape.
    const r1 = await openTitleRename();
    await r1.input.fill("限流排查草稿");
    await page.keyboard.press("Escape");
    await expect(r1.dialog).toBeHidden();
    await expect(titleBtn).toBeFocused();

    // Title rename: type + Cancel.
    const r2 = await openTitleRename();
    await r2.input.fill("限流排查取消");
    await r2.dialog.getByRole("button", { name: "取消" }).click();
    await expect(r2.dialog).toBeHidden();
    await expect(titleBtn).toBeFocused();

    // Title rename: type + Save.
    const r3 = await openTitleRename();
    await r3.input.fill("限流排查定稿");
    await r3.dialog.getByRole("button", { name: "保存" }).click();
    await expect(r3.dialog).toBeHidden();
    await expect(titleBtn).toContainText("限流排查定稿");
    await expect(titleBtn).toBeFocused();

    // Search dialog: type + Escape returns focus to the search button.
    const searchBtn = page.getByRole("button", { name: "搜索 ⌘K" });
    await searchBtn.click();
    const searchDialog = page.getByRole("dialog", { name: "搜索" });
    await expect(searchDialog).toBeVisible();
    await searchDialog.locator('[data-part="search"]').fill("退款");
    await page.keyboard.press("Escape");
    await expect(searchDialog).toBeHidden();
    await expect(searchBtn).toBeFocused();
    await ready();
  });
});

const catalogOrigin = `http://localhost:${process.env.CAPYBARA_VISUAL_PORT ?? "3100"}`;

/** Generic §9.10 touch-target audit for non-dense scopes: >=44x44, zero overlap, corner/center hit ownership. */
async function auditTouchScope(page: Page, scopeSelector: string, label: string) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
  const errors = await page.evaluate(
    ({ scopeSelector, label }) => {
      if (!navigator.maxTouchPoints || !matchMedia("(pointer: coarse)").matches) {
        throw new Error(`${label}: expected touch context`);
      }
      const scope = document.querySelector(scopeSelector);
      if (!scope) throw new Error(`${label}: missing scope ${scopeSelector}`);
      const controls =
        'button, a[href], textarea, input, select, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="option"]';
      const isVisible = (el: Element) =>
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      const attr = (el: Element) =>
        el.getAttribute("data-part") ?? el.getAttribute("role") ?? el.localName;
      const region = (el: Element) =>
        (el.querySelector(":scope > [data-hit]") ?? el).getBoundingClientRect();
      const scrollParentOf = (el: Element) =>
        el.closest('[cmdk-list], [data-part="sidebar-scroll"]');

      const targets = [...scope.querySelectorAll(controls)]
        .filter((el) => isVisible(el))
        .map((el, i) => ({ el, name: `${attr(el)}#${i}`, box: region(el) }));
      if (targets.length === 0) throw new Error(`${label}: no visible controls found`);

      const failures = new Set<string>();
      const overlap = (a: DOMRect, b: DOMRect) =>
        a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

      for (const [i, a] of targets.entries()) {
        if (a.box.width < 44 || a.box.height < 44) {
          failures.add(
            `${label} ${a.name} size: expected at least 44x44, actual ${Math.round(a.box.width)}x${Math.round(a.box.height)}`,
          );
        }
        for (const b of targets.slice(i + 1)) {
          if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
          if (!overlap(a.box, b.box)) continue;
          const spA = scrollParentOf(a.el);
          const spB = scrollParentOf(b.el);
          if (spA === spB) {
            failures.add(`${label} ${a.name} overlap: expected none, actual ${b.name}`);
            continue;
          }
          const clip = (item: { el: Element; box: DOMRect }) => {
            const sp = scrollParentOf(item.el)?.getBoundingClientRect();
            if (!sp) return item.box;
            const y = Math.max(sp.top, item.box.top);
            return new DOMRect(
              item.box.x,
              y,
              item.box.width,
              Math.max(0, Math.min(sp.bottom, item.box.bottom) - y),
            );
          };
          const l = clip(a);
          const r = clip(b);
          if (l.height > 0 && r.height > 0 && overlap(l, r)) {
            failures.add(`${label} ${a.name} overlap: expected none, actual ${b.name}`);
          }
        }
      }

      for (const { el, name } of targets) {
        const hitEl = el.querySelector(":scope > [data-hit]") ?? el;
        hitEl.scrollIntoView({
          block: "center",
          inline: "nearest",
          behavior: "instant",
        });
        const r = region(el);
        const cx = r.x + r.width / 2;
        const cy = r.y + r.height / 2;
        // Rectangular [data-hit] boxes probe exact corners; rounded boxes inset corners past border-radius.
        const radius =
          hitEl === el ? Number.parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0 : 0;
        const cornerInset = radius > 0 ? Math.ceil(radius * 0.35) + 1 : 0;
        const points: Array<[number, number]> = [
          [cx, cy],
          [Math.floor(r.left) + 1, cy],
          [Math.floor(r.right) - 1, cy],
          [cx, Math.floor(r.top) + 1],
          [cx, Math.floor(r.bottom) - 1],
          [Math.floor(r.left) + cornerInset, Math.floor(r.top) + cornerInset],
          [Math.floor(r.right) - 1 - cornerInset, Math.floor(r.top) + cornerInset],
          [Math.floor(r.left) + cornerInset, Math.floor(r.bottom) - 1 - cornerInset],
          [Math.floor(r.right) - 1 - cornerInset, Math.floor(r.bottom) - 1 - cornerInset],
        ];
        for (const [px, py] of points) {
          const owner = document.elementFromPoint(px, py)?.closest(controls);
          if (owner === el || (owner && el.contains(owner))) continue;
          failures.add(
            `${label} ${name} hit at ${Math.round(px)},${Math.round(py)}: expected own control, actual ${owner ? attr(owner) : "none"}`,
          );
        }
      }

      return [...failures];
    },
    { scopeSelector, label },
  );
  if (errors.length > 0) throw new Error(errors.join("\n"));
}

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

  // Regression: 390px long org name must reserve 88px for search+collapse so chevron tap opens org menu.
  test("390px long organization name keeps hit area separate from search and opens org menu", async ({
    page,
  }) => {
    await openWholePage(page, "page-direct-chat", "dark", catalogOrigin);
    await page.locator('[data-part="title-bar"] [data-part="icon-button"]').first().tap();
    await expect(page.locator('[data-part="sidebar"]')).not.toHaveAttribute("inert", "");
    await page.evaluate(() => {
      const org = document.querySelector('[data-part="brand-row"] [data-part="organization"] span');
      if (org) org.textContent = "远山全球企业级跨境聚合支付清算科技集团控股有限公司";
      const member = document.querySelector(
        '[data-part="account"] [data-part="organization"] span.cb-ws-cut',
      );
      if (member) member.textContent = "林澈欧阳复姓超长企业员工姓名展示测试";
    });

    await auditTouchScope(page, '[data-part="brand-row"]', "brand-row-long-org");
    await auditTouchScope(page, '[data-part="account"]', "account-row-long-member");

    // Tap the organization chevron directly and verify it opens the org menu, not search.
    const chevron = page.locator('[data-part="brand-row"] [data-part="organization"] svg').last();
    const box = await chevron.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    }
    await expect(page.getByRole("menu").getByRole("menuitem", { name: "成员" })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "搜索" })).toHaveCount(0);
  });

  // Universal §9.10 touch-target audit across menus, rename, search, sidebar top, composer, and message actions.
  test("390px touch audit passes across menus, rename, search, sidebar top, composer, and message actions", async ({
    page,
  }) => {
    await openWholePage(page, "page-direct-chat", "dark", catalogOrigin);

    // 1. Composer and message actions.
    await auditTouchScope(page, '[data-part="composer"]', "composer");
    await auditTouchScope(page, '[data-part="thread"]', "message-actions");

    // 2. Model + reasoning effort menu.
    await page.locator('[data-part="composer-bar"] [data-part="chip"]').nth(1).tap();
    await expect(page.getByRole("menu")).toBeVisible();
    await auditTouchScope(page, '[role="menu"]', "model-effort-menu");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toBeHidden();

    // 3. Title menu -> Rename dialog.
    await page.locator('[data-part="title"]').tap();
    await expect(page.getByRole("menu")).toBeVisible();
    await auditTouchScope(page, '[role="menu"]', "title-menu");
    await page.getByRole("menuitem", { name: "重命名" }).tap();
    await expect(page.getByRole("dialog", { name: "重命名" })).toBeVisible();
    await auditTouchScope(page, '[role="dialog"][aria-label="重命名"]', "rename-dialog");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "重命名" })).toBeHidden();

    // 4. Sidebar top (drawer) -> Search dialog.
    await page.locator('[data-part="title-bar"] [data-part="icon-button"]').first().tap();
    await expect(page.locator('[data-part="sidebar"]')).not.toHaveAttribute("inert", "");
    await auditTouchScope(page, '[data-part="brand-row"]', "sidebar-top");
    await page.getByRole("button", { name: "搜索 ⌘K" }).tap();
    await expect(page.getByRole("dialog", { name: "搜索" })).toBeVisible();
    await auditTouchScope(page, '[role="dialog"][aria-label="搜索"]', "search-dialog");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "搜索" })).toBeHidden();
  });
});
