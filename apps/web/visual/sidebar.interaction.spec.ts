import { expect, type Locator, type Page } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

/**
 * Sidebar v3 interaction (design spec §6.11, §6.13; §9.5): keyboard path, group collapse motion
 * and its reduced-motion form, the admin entry, the rail's conversations sheet. Runs on the live
 * `/dev/ui/reference/sidebar` blocks. The viewport cases (the rail on medium, no sidebar and a top
 * bar below 600, no horizontal page scroll, the first paint) run on `/dev/ui/templates/list`,
 * whose FixtureShell is the AppShell.
 */
const block = (page: Page, id: string) => page.locator(`[data-ref-block="${id}"]`);

async function open(page: Page) {
  await openInteractive(page, "/dev/ui/reference/sidebar");
  // `sidebar-more-open` draws its More menu open, and Radix focuses a menu as it opens: that
  // happens when the menu mounts after hydration and took away a focus a case had already placed
  // (#380). Every case starts once it has happened.
  await expect(page.getByRole("menu", { name: "更多" })).toBeFocused();
}

test("keyboard: Tab enters the nav at the current item, ↓ moves, Enter follows the link", async ({
  page,
}) => {
  await open(page);
  const b = block(page, "sidebar-default");
  // The brand row's search and inbox buttons come first, then the nav's one tab stop.
  await b.getByRole("link", { name: /^收件箱/ }).focus();
  await page.keyboard.press("Tab");
  await expect(b.getByRole("link", { name: "智能体" })).toBeFocused();
  // Nav order (option B, 2026-11-29): New conversation, Agents, Skills · Connectors, Automations,
  // then More.
  await page.keyboard.press("ArrowDown");
  await expect(b.getByRole("link", { name: "技能 · 连接器" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(b.getByRole("link", { name: "自动化" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(b.getByRole("button", { name: "更多", exact: true })).toBeFocused();
  await expect(b.getByRole("link", { name: "首页" })).toHaveCount(0);
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(b.getByRole("link", { name: "技能 · 连接器" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/at=skills-connectors/);
});

test("group collapse animates its height over motion.expand", async ({ page }) => {
  await open(page);
  const b = block(page, "sidebar-default");
  const toggle = b.getByRole("button", { name: "MacBook Pro · core", exact: true });
  const body = b.locator('[data-part="group-body"]').first();
  // No height motion until the viewer toggles: the remembered state applies without it.
  expect(await body.evaluate((e) => getComputedStyle(e).transitionDuration)).toBe("0s");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(await body.evaluate((e) => getComputedStyle(e).transitionDuration)).toBe("0.16s");
  await expect.poll(() => body.evaluate((e) => e.getBoundingClientRect().height)).toBe(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  // Leave the viewer's storage as it was for the other cases.
  await page.evaluate(() => localStorage.removeItem("cap.sidebar.collapsed"));
});

test("reduced motion: the collapse is instant", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page);
  const body = block(page, "sidebar-default").locator('[data-part="group-body"]').first();
  const seconds = await body.evaluate((e) =>
    Number.parseFloat(getComputedStyle(e).transitionDuration),
  );
  expect(seconds * 1000).toBeLessThanOrEqual(0.01);
});

test("rail: icons only; 会话 opens the conversations sheet; Esc closes it and returns focus", async ({
  page,
}) => {
  await page.setViewportSize({ width: 840, height: 900 });
  await openInteractive(page, "/dev/ui/templates/list");
  const rail = page.locator('[data-part="sidebar"][data-mode="rail"]');
  // Icons only: no visible labels in the rail.
  await expect(rail.locator('[data-part="nav-item"] .cb-sidebar-label')).toHaveCount(0);
  const conversations = rail.getByRole("button", { name: "会话" });
  const sheet = page.locator('[data-part="conversations-sheet"]');
  await expect(sheet).toHaveCount(0);
  await conversations.click();
  await expect(sheet).toHaveCount(1);
  await expect(sheet.getByRole("region", { name: "会话" })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "关闭导航" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(conversations).toBeFocused();
});

test("mouse actions align at the row end without moving the conversation title", async ({
  page,
}) => {
  await open(page);
  const group = block(page, "sidebar-default").locator(".cb-sidebar-group").first();
  const header = group.locator(".cb-sidebar-group-head");
  const plus = header.locator(".cb-icon-btn");
  await header.hover();
  await plus.hover();
  const hover = await plus.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((animation) => animation.finished));
    return getComputedStyle(el).backgroundColor;
  });
  const create = await plus.boundingBox();
  const head = await header.boundingBox();
  if (!create || !head) throw new Error("Missing group action");
  expect(create).toMatchObject({ width: 24, height: 24 });
  expect(head.width + head.x - create.x - create.width / 2).toBe(16);
  await expect(plus).toHaveCSS("border-radius", "5px");
  const row = group.locator('[data-part="conversation-row"]').first();
  const menu = row.locator('[data-part="row-menu"]');
  const dots = menu.locator(".cb-icon");
  const time = menu.locator("time");
  const title = row.locator('[data-part="conversation"] .cb-sidebar-label');
  const widths = new Set<number>();
  // Exercise both widths without relying on the date of the fixture or the system clock.
  for (const label of ["刚刚", "59 分钟前"]) {
    await header.hover();
    await time.evaluate((el, text) => {
      el.textContent = text;
    }, label);
    await expect(time).toBeVisible();
    const before = await title.boundingBox();
    const target = await menu.boundingBox();
    if (!before || !target) throw new Error("Missing conversation action");
    expect(target.width).toBeGreaterThanOrEqual(32);
    expect(target.height).toBe(28);
    widths.add(target.width);
    await menu.hover();
    await expect(time).toBeHidden();
    await expect(dots).toHaveCSS("background-color", hover);
    await expect(dots).toHaveCSS("border-radius", "5px");
    const box = await row.boundingBox();
    if (!box) throw new Error("Missing conversation row");
    expect(await dots.boundingBox()).toMatchObject({
      x: create.x,
      y: box.y + (box.height - create.height) / 2,
      width: create.width,
      height: create.height,
    });
    expect(await title.boundingBox()).toEqual(before);
    expect(await menu.boundingBox()).toEqual(target);
  }
  expect(widths.size).toBe(2);
  await menu.click({ position: { x: 2, y: 14 } });
  await expect(menu).toHaveAttribute("data-state", "open");
  await expect(dots).toHaveCSS("background-color", hover);
});

test("long titles truncate inside the 256 sidebar", async ({ page }) => {
  await open(page);
  const b = block(page, "sidebar-long-title");
  const sidebar = b.locator('[data-part="sidebar"]');
  expect(await sidebar.evaluate((e) => e.getBoundingClientRect().width)).toBe(256);
  const row = b.locator('[data-part="conversation"][aria-current="page"]');
  const fits = await row.evaluate((e) => {
    const label = e.querySelector(".cb-sidebar-label") as HTMLElement;
    return {
      clipped: label.scrollWidth > label.clientWidth,
      width: e.getBoundingClientRect().width,
    };
  });
  expect(fits.clipped).toBe(true);
  expect(fits.width).toBeLessThanOrEqual(256);
});

test("Home / End go to the first and last nav item", async ({ page }) => {
  await open(page);
  const b = block(page, "sidebar-default");
  await b.getByRole("link", { name: "智能体" }).focus();
  // 更多 is a flyout button: the nav's last item (管理后台 sits outside the nav, above the
  // account row).
  await page.keyboard.press("End");
  await expect(b.getByRole("button", { name: "更多", exact: true })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(b.getByRole("link", { name: "新会话" })).toBeFocused();
});

test("更多: → opens the flyout to the right, the current item marked; Escape returns focus", async ({
  page,
}) => {
  await open(page);
  const b = block(page, "sidebar-default");
  const more = b.getByRole("button", { name: "更多", exact: true });
  await more.focus();
  await page.keyboard.press("ArrowRight");
  const menu = page.getByRole("menu", { name: "更多" });
  await expect(menu).toBeVisible();
  // to the right of the sidebar
  const sidebarRight = await b
    .locator('[data-part="sidebar"]')
    .evaluate((e) => e.getBoundingClientRect().right);
  const menuLeft = await menu.evaluate((e) => e.getBoundingClientRect().left);
  expect(menuLeft).toBeGreaterThan(sidebarRight);
  // extension pages after a separator
  await expect(menu.getByRole("separator")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(more).toBeFocused();
});

test("更多 is active while the current page is one of its items", async ({ page }) => {
  await open(page);
  const b = block(page, "sidebar-more-open");
  await expect(b.getByRole("button", { name: "更多", exact: true })).toHaveAttribute(
    "data-active",
    "true",
  );
});

async function expectAccountActions(sidebar: Locator) {
  const account = await sidebar.locator('[data-part="account"]').boundingBox();
  const shield = await sidebar.getByRole("link", { name: "管理后台" }).boundingBox();
  const theme = await sidebar.getByRole("radiogroup").boundingBox();
  const panel = await sidebar.boundingBox();
  if (!account || !shield || !theme || !panel) throw new Error("Missing footer geometry");
  expect(account.x).toBeGreaterThanOrEqual(panel.x);
  expect(account.x + account.width).toBeLessThanOrEqual(shield.x);
  expect(shield.x + shield.width).toBeLessThanOrEqual(theme.x);
  expect(theme.x + theme.width).toBeLessThanOrEqual(panel.x + panel.width);
  const center = shield.y + shield.height / 2;
  expect(account.y + account.height / 2).toBeCloseTo(center);
  expect(theme.y + theme.height / 2).toBeCloseTo(center);
}

test("the compact org switcher and the admin shield in the account row", async ({
  page,
  baseURL,
}) => {
  if (!baseURL) throw new Error("Missing catalog origin");
  await page.context().addCookies([{ name: "cb-theme", value: "light", url: baseURL }]);
  await open(page);
  const b = block(page, "sidebar-account-status").locator('.cb-sidebar[data-mode="full"]');
  await expect(b.locator('[data-part="org-switcher"]')).toHaveCSS("height", "34px");
  await expect(b.locator('[data-part="org-initial"]')).toHaveCSS("width", "20px");
  const entry = b.getByRole("link", { name: "管理后台" });
  await expect(entry).toHaveCSS("width", "30px");
  await expect(entry).toHaveCSS("height", "30px");
  const account = b.locator('[data-part="account"]');
  await account.focus();
  await page.keyboard.press("Tab");
  await expect(entry).toBeFocused();
  await expect(page.locator(".cb-tooltip").filter({ hasText: "管理后台" })).toHaveAttribute(
    "data-side",
    "top",
  );
  await expectAccountActions(b);
  await page.keyboard.press("Tab");
  await expect(b.getByRole("radio", { name: "浅色", checked: true })).toBeFocused();
});

test("many groups: the conversation section scrolls on its own, the account stays pinned", async ({
  page,
}) => {
  await open(page);
  const b = block(page, "sidebar-many-groups");
  const section = b.getByRole("region", { name: "会话" });
  const m = await section.evaluate((e) => ({
    scroll: e.scrollHeight,
    client: e.clientHeight,
    overflow: getComputedStyle(e).overflowY,
  }));
  expect(m.overflow).toBe("auto");
  expect(m.scroll).toBeGreaterThan(m.client);
  const sidebar = b.locator('[data-part="sidebar"]');
  const account = b.locator('[data-part="account"]');
  const before = await account.boundingBox();
  await section.evaluate((e) => {
    e.scrollTop = e.scrollHeight;
  });
  const after = await account.boundingBox();
  const box = await sidebar.boundingBox();
  expect(after?.y).toBe(before?.y);
  // Pinned at the bottom: the footer ends inside the sidebar, within its bottom padding
  // (sidebar v3: space.2, the 8 px rhythm).
  expect((box?.y ?? 0) + (box?.height ?? 0) - ((after?.y ?? 0) + (after?.height ?? 0))).toBe(8);
});

test("a long location name truncates in its group toggle, full name in title", async ({ page }) => {
  await open(page);
  const b = block(page, "sidebar-long-title");
  const toggle = b.locator('[data-part="group-label"]').first();
  const fits = await toggle.evaluate((e) => {
    const label = e.querySelector(".cb-sidebar-label") as HTMLElement;
    return {
      clipped: label.scrollWidth > label.clientWidth,
      right: e.getBoundingClientRect().right,
      sidebarRight: (e.closest('[data-part="sidebar"]') as HTMLElement).getBoundingClientRect()
        .right,
      title: e.getAttribute("title") ?? "",
    };
  });
  expect(fits.clipped).toBe(true);
  expect(fits.right).toBeLessThanOrEqual(fits.sidebarRight);
  expect(fits.title.length).toBeGreaterThanOrEqual(20);
});

test.describe("short windows: the nav scrolls, the account stays pinned (#1705)", () => {
  const full = (page: Page) => page.locator('[data-part="sidebar"][data-mode="full"]');

  test("admin console at 1280x700: the account row shows, the last nav item scrolls into reach", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 700 });
    await openInteractive(page, "/dev/ui/pages/platform-plugins");
    const sidebar = full(page);
    const nav = sidebar.locator("nav.cb-sidebar-nav");
    const account = sidebar.locator('[data-part="account"]');
    // The account row stays inside the sidebar and the window.
    await expect(account).toBeInViewport({ ratio: 1 });
    const box = await sidebar.boundingBox();
    const foot = await account.boundingBox();
    expect((foot?.y ?? 0) + (foot?.height ?? 0)).toBeLessThanOrEqual(
      (box?.y ?? 0) + (box?.height ?? 0),
    );
    // The nav is taller than its box and scrolls on its own.
    const m = await nav.evaluate((e) => ({
      scroll: e.scrollHeight,
      client: e.clientHeight,
      overflow: getComputedStyle(e).overflowY,
    }));
    expect(m.overflow).toBe("auto");
    expect(m.scroll).toBeGreaterThan(m.client);
    const last = nav.locator(".cb-sidebar-item").last();
    await nav.evaluate((e) => {
      e.scrollTop = e.scrollHeight;
    });
    await expect(last).toBeInViewport({ ratio: 1 });
    const navBox = await nav.boundingBox();
    const lastBox = await last.boundingBox();
    expect((lastBox?.y ?? 0) + (lastBox?.height ?? 0)).toBeLessThanOrEqual(
      (navBox?.y ?? 0) + (navBox?.height ?? 0),
    );
    // Scrolling the nav leaves the account row where it was.
    expect((await account.boundingBox())?.y).toBe(foot?.y);
  });

  for (const hasTouch of [false, true]) {
    test.describe(hasTouch ? "touch" : "mouse", () => {
      test.use({ hasTouch });
      test("sharing the scroller preserves resting positions and the gap above the footer", async ({
        page,
      }) => {
        await page.setViewportSize({ width: 844, height: 700 });
        await openInteractive(page, "/dev/ui/templates/list");
        const sidebar = full(page);
        const positions = () =>
          sidebar
            .locator(
              '[data-part="org-switcher"], .cb-sidebar-nav, .cb-sidebar-convs, .cb-sidebar-group-head',
            )
            .evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().top));
        const resting = await positions();
        await page.setViewportSize({ width: 844, height: 390 });
        const middle = sidebar.locator(".cb-sidebar-work-scroll");
        await expect(middle).toHaveCSS("overflow-y", "auto");
        expect(await positions()).toEqual(resting);
        const viewport = await middle.boundingBox();
        const footer = await sidebar.locator(".cb-sidebar-foot").boundingBox();
        if (!viewport || !footer) throw new Error("Missing workspace geometry");
        expect(footer.y - viewport.y - viewport.height).toBe(hasTouch ? 4 : 8);
      });

      test("the full workspace shares one scroller below 480px and keeps row actions reachable", async ({
        page,
      }) => {
        await page.setViewportSize({ width: 932, height: 320 });
        await openInteractive(page, "/dev/ui/templates/list");
        const sidebar = full(page);
        const middle = sidebar.locator(".cb-sidebar-work-scroll");
        const nav = sidebar.locator(".cb-sidebar-nav");
        const list = sidebar.locator(".cb-sidebar-convs");
        const brand = sidebar.locator('[data-part="brand-row"]');
        const account = sidebar.locator('[data-part="account"]');
        const trigger = list.locator('[data-part="row-menu"]').last();
        for (const height of [320, 479]) {
          await page.setViewportSize({ width: 932, height });
          await expect(sidebar).toHaveCSS("height", `${height}px`);
          await expect(middle).toHaveCSS("overflow-y", "auto");
          await expect(nav).toHaveCSS("overflow-y", "visible");
          await expect(list).toHaveCSS("overflow-y", "visible");
          await nav.locator(".cb-sidebar-item").first().focus();
          const top = await brand.boundingBox();
          const bottom = await account.boundingBox();
          await trigger.focus();
          await expect(trigger).toBeInViewport({ ratio: 1 });
          await page.keyboard.press("Enter");
          await expect(page.getByRole("menu")).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(trigger).toBeFocused();
          expect(await middle.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
          expect(await brand.boundingBox()).toEqual(top);
          expect(await account.boundingBox()).toEqual(bottom);
        }
        await page.setViewportSize({ width: 932, height: 480 });
        await expect(middle).toHaveCSS("display", "contents");
        await expect(nav).toHaveCSS("overflow-y", "auto");
        await expect(list).toHaveCSS("overflow-y", "auto");
        await expect(trigger).toBeFocused();
        await expect(trigger).toBeInViewport({ ratio: 1 });
        for (const height of [479, 320, 700, 320]) {
          await page.setViewportSize({ width: 932, height });
          await expect(sidebar).toHaveCSS("height", `${height}px`);
          await expect(trigger).toBeFocused();
          await expect(trigger).toBeInViewport({ ratio: 1 });
        }
        // A manual scroll away from focus wins over subsequent resizes.
        await middle.evaluate((el) => {
          const scrolled = new Promise<void>((resolve) => {
            el.addEventListener("scroll", () => resolve(), { once: true });
          });
          el.scrollTop = 0;
          return scrolled;
        });
        await page.setViewportSize({ width: 932, height: 390 });
        await expect(sidebar).toHaveCSS("height", "390px");
        expect(await middle.evaluate((el) => el.scrollTop)).toBe(0);
      });
    });
  }

  test("workspace at 1280x700: the nav keeps its height, the conversations take the rest", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 700 });
    await openInteractive(page, "/dev/ui/templates/list");
    const sidebar = full(page);
    const nav = sidebar.locator("nav.cb-sidebar-nav");
    const fits = await nav.evaluate((e) => e.scrollHeight <= e.clientHeight);
    expect(fits).toBe(true);
    const convs = await sidebar.getByRole("region", { name: "会话" }).boundingBox();
    expect(convs?.height ?? 0).toBeGreaterThan(100);
    await expect(sidebar.locator('[data-part="account"]')).toBeInViewport({ ratio: 1 });
  });
});

test.describe("viewport widths (full shell)", () => {
  for (const width of [1440, 1279, 840, 599, 390]) {
    test(`no horizontal page scroll at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await openInteractive(page, "/dev/ui/templates/list");
      const { scroll, inner } = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        inner: window.innerWidth,
      }));
      expect(scroll).toBeLessThanOrEqual(inner);
    });
  }
  test("840: the rail shows icons only", async ({ page }) => {
    await page.setViewportSize({ width: 840, height: 900 });
    await page.goto("/dev/ui/templates/list");
    await expect(page.locator('[data-part="sidebar"][data-mode="rail"]')).toBeVisible();
    await expect(page.locator('[data-part="sidebar"][data-mode="full"]')).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "主导航" }).getByText("智能体")).toHaveCount(
      0,
    );
  });
  test("599: no sidebar; the floating row leads the page", async ({ page }) => {
    await page.setViewportSize({ width: 599, height: 900 });
    await openInteractive(page, "/dev/ui/templates/list");
    await expect(page.locator('[data-part="sidebar"]')).toHaveCount(0);
    await expect(page.getByRole("button", { name: "打开导航" })).toHaveCount(0);
    await expect(page.locator('[data-part="floating-bar"]')).toBeVisible();
  });
});

// The server render, before any script runs: CSS media queries pick the variant (no layout shift).
test.describe("first paint without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  const visibleModes = (page: Page) =>
    page.$$eval('[data-part="sidebar"]', (els) =>
      els.filter((e) => getComputedStyle(e).display !== "none").map((e) => e.dataset.mode),
    );
  for (const [width, modes, bar] of [
    [1440, ["full"], false],
    [1279, ["full"], false],
    [840, ["rail"], false],
    [600, ["rail"], false],
    [599, [], true],
    [390, [], true],
  ] as const) {
    test(`${width}: sidebar ${modes.join(",") || "hidden"}, floating row ${bar ? "shown" : "hidden"}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/dev/ui/templates/list");
      expect(await visibleModes(page)).toEqual([...modes]);
      const barShown = await page
        .locator('[data-part="floating-bar-slot"]')
        .evaluate((e) => getComputedStyle(e).display !== "none");
      expect(barShown).toBe(bar);
      const { scroll, inner } = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        inner: window.innerWidth,
      }));
      expect(scroll).toBeLessThanOrEqual(inner);
    });
  }

  // m6: below 600 (compact) the header's non-primary actions are folded at first paint, not after
  // hydration; from 600 (medium) they are inline (design spec §4.2 "Below 600").
  for (const [width, labels] of [
    [599, ["更多操作", "新建智能体"]],
    [600, ["导入", "导出", "新建智能体"]],
    [1440, ["导入", "导出", "新建智能体"]],
  ] as const) {
    test(`${width}: the page header shows ${labels.join(" / ")}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/dev/ui/templates/list");
      const shown = await page.$$eval(
        '[data-part="page-header"] .cb-pageheader-actions :is(button, a)',
        (els) =>
          els
            .filter((e) => e.getClientRects().length > 0)
            .map((e) => e.getAttribute("aria-label") ?? e.textContent?.trim() ?? ""),
      );
      expect(shown).toEqual([...labels]);
    });
  }
});

test.describe("touch conversation groups", () => {
  test.use({ hasTouch: true, viewport: { width: 1440, height: 900 } });

  test("indents titles under the location and gives the row menu the same target as New", async ({
    page,
  }) => {
    await open(page);
    const group = block(page, "sidebar-default").locator(".cb-sidebar-group").first();
    const create = await group.locator(".cb-sidebar-group-head .cb-icon-btn").boundingBox();
    const label = await group.locator(".cb-sidebar-group-toggle .cb-sidebar-label").boundingBox();
    if (!create || !label) throw new Error("Missing group actions");
    expect(create).toMatchObject({ width: 44, height: 36 });
    const rows = group.locator('[data-part="conversation-row"]');
    await expect(rows.first()).toBeVisible();
    for (const row of await rows.all()) {
      const menu = await row.locator('[data-part="row-menu"]').boundingBox();
      const title = await row.locator('[data-part="conversation"] .cb-sidebar-label').boundingBox();
      expect(menu).toMatchObject({ width: 44, height: 36, x: create.x });
      const link = row.locator('[data-part="conversation"]');
      await expect(link).toHaveCSS("height", "36px");
      const box = await row.boundingBox();
      expect(menu?.y).toBe(box?.y);
      const icon = await link.locator(".cb-sidebar-agent").boundingBox();
      if (!icon || !title) throw new Error("Missing agent or title");
      expect(title.x).toBeGreaterThan(label.x);
      expect(title.x - icon.x - icon.width).toBe(8);
    }
  });

  test("renaming the last touch row keeps the field and focus inside the row", async ({ page }) => {
    await open(page);
    const row = block(page, "sidebar-default").locator('[data-part="conversation-row"]').last();
    await row.locator('[data-part="row-menu"]').tap();
    await page.getByRole("menuitem", { name: "重命名", exact: true }).tap();
    const field = row.locator(".cb-sidebar-rename .cb-input");
    await expect(field.locator("input")).toBeFocused();
    await expect(field).toHaveCSS("box-shadow", /0px 0px 0px 3px/);
    const box = await row.boundingBox();
    const input = await field.boundingBox();
    if (!box || !input) throw new Error("Missing rename field");
    expect(box.height).toBe(36);
    expect(input.y).toBeGreaterThanOrEqual(box.y + 3);
    expect(input.y + input.height).toBeLessThanOrEqual(box.y + box.height - 3);
    await page.keyboard.press("Escape");
    await expect(row.locator('[data-part="conversation"]')).toBeFocused();
  });

  for (const height of [320, 420, 600]) {
    test(`keeps navigation and the final conversation reachable at ${height}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1024, height });
      await open(page);
      const sidebar = block(page, "sidebar-account-status").locator(
        '.cb-sidebar[data-mode="full"]',
      );
      await sidebar.evaluate((el, height) => {
        el.style.height = `${height}px`;
      }, height);
      const org = sidebar.locator(".cb-sidebar-org").first();
      await expect(org).toHaveCSS("height", "44px");
      const orgBox = await org.boundingBox();
      const navBox = await sidebar.locator(".cb-sidebar-nav").boundingBox();
      if (!orgBox || !navBox) throw new Error("Missing sidebar geometry");
      expect(navBox.y).toBeGreaterThanOrEqual(orgBox.y + orgBox.height);
      const current = sidebar.locator('.cb-sidebar-item[aria-current="page"]');
      await expect(current).toHaveCSS("height", "44px");
      await expect(current).toHaveCSS("background-clip", "padding-box");
      await expect(org).toHaveCSS("background-clip", "padding-box");
      await expect(sidebar.locator(".cb-sidebar-org-initial").first()).toHaveCSS("width", "20px");
      const entry = sidebar.locator('[data-part="admin-entry"]');
      await expect(entry).toHaveCSS("width", "44px");
      await expect(entry).toHaveCSS("height", "44px");
      await expectAccountActions(sidebar);
      const list = sidebar.locator(".cb-sidebar-convs");
      const last = list.locator('[data-part="conversation"]').last();
      await last.focus();
      await expect(last).toBeFocused();
      expect(navBox.height).toBeGreaterThanOrEqual(44);
      await expect
        .poll(() =>
          last.evaluate((el) => {
            const area = el.closest(".cb-sidebar-convs")?.getBoundingClientRect();
            const row = el.getBoundingClientRect();
            return (
              !!area &&
              row.top >= area.top &&
              row.bottom <= area.bottom + 0.5 - (innerHeight < 480 ? 0 : 16)
            );
          }),
        )
        .toBe(true);
    });
  }
});

test("Escape from a sibling control returns to Conversations while search keeps its caret", async ({
  page,
}) => {
  await page.setViewportSize({ width: 840, height: 900 });
  await openInteractive(page, "/dev/ui/templates/list");
  const trigger = page
    .locator('[data-part="sidebar"][data-mode="rail"]')
    .getByRole("button", { name: "会话" });
  const sheet = page.locator('[data-part="conversations-sheet"]');
  const search = page.locator(".cb-table-toolbar input").first();
  const scope = page.getByRole("combobox", { name: "来源" });
  for (const target of [scope, search]) {
    await trigger.press("Enter");
    await expect(sheet).toBeVisible();
    await target.focus();
    await expect(target).toBeFocused();
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(target === scope ? trigger : search).toBeFocused();
  }
});
