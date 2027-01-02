import { PAGE_FIXTURE } from "@capybara-hq/design/fixtures";
import { expect, type Page } from "@playwright/test";
import { pageOptions } from "../reference/pages";
import { directApi, NOW } from "./direct-api";
import { openScreen, pixelDifference } from "./page-comparison";
import { THEMES } from "./reference-page";
import { test } from "./test";

test.use({ launchOptions: { args: ["--disable-partial-raster"] } });
const destinations = [
  ["/inbox", "InboxPage", "收件箱", "收件箱"],
  ["/automations?view=list", "ListPage", "自动化", "自动化"],
  ["/plugins", "ListPage", "插件", "插件"],
  ["/settings/appearance", "SettingsPage", "外观", null],
  ["/chat/limits", "ConversationPage", PAGE_FIXTURE.sessions.limits.t, "limits"],
  ["/chat/codex", "ConversationPage", PAGE_FIXTURE.sessions.codex.t, "codex"],
] as const;

async function checkPage(page: Page, path: string, template: string, title: string) {
  const sidebar = page.locator("[data-part=sidebar]");
  if (page.viewportSize()?.width === 390) {
    await page.evaluate(() => history.back());
    await expect(sidebar).toHaveAttribute("inert", "");
  }
  // The live catalog simulates only the Next document route.
  await page.evaluate((url) => history.pushState(null, "", url), path);
  await expect(page.locator("[data-template]")).toHaveAttribute("data-template", template);
  if (template === "ConversationPage") {
    const prompt =
      path === "/chat/codex" ? PAGE_FIXTURE.sessions.docs.m[0] : PAGE_FIXTURE.direct.note[0];
    await expect(page.locator(".cb-shell-main")).toContainText(prompt);
    await expect(page.locator(".cb-shell-main [data-part=title-bar]").first()).toContainText(title);
    await expect(
      sidebar.locator("[data-part=conversation-row][data-active] [data-part=label]"),
    ).toHaveText(title);
  } else await expect(page.locator(".cb-shell-main h1").first()).toHaveText(title);
  await expect(page.locator(".cb-ws-bar")).toHaveCount(0);
  await expect(page.locator("[data-part=sidebar]")).toHaveCount(1);
  await expect(page.locator(".cb-shell")).toHaveJSProperty(
    "clientHeight",
    page.viewportSize()?.height,
  );
  const issues = await page.locator(".cb-shell-main").evaluate((main) => {
    const findings: string[] = [];
    if (
      document.documentElement.scrollWidth > innerWidth ||
      document.documentElement.scrollHeight > innerHeight
    )
      findings.push("document");
    const scrolls = (e: Element) =>
      e.scrollHeight > e.clientHeight && ["auto", "scroll"].includes(getComputedStyle(e).overflowY);
    for (const el of [main, ...main.querySelectorAll("*")]) {
      if (!el.clientWidth || !el.checkVisibility({ visibilityProperty: true })) continue;
      if (el.scrollWidth > el.clientWidth && (el === main || el.hasAttribute("data-template")))
        findings.push(`width: ${el.className}`);
      if (!scrolls(el)) continue;
      for (let parent = el.parentElement; parent; parent = parent.parentElement) {
        if (scrolls(parent)) findings.push(`${parent.className} > ${el.className}`);
      }
    }
    return findings;
  });
  expect(issues, path).toEqual([]);
}

async function openSidebar(page: Page) {
  const sidebar = page.locator("[data-part=sidebar]");
  if ((await sidebar.getAttribute("inert")) !== null) {
    await page.getByRole("button", { name: /^(侧栏|打开菜单)$/ }).click();
    await expect(sidebar).not.toHaveAttribute("inert", "");
  }
  await page.mouse.move(-1, -1);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.allSettled(
      document
        .getAnimations()
        .filter((a) => a instanceof CSSTransition)
        .map((a) => a.finished),
    );
  });
  return sidebar;
}

async function sidebarPixels(page: Page, expected: string | null) {
  const side = await openSidebar(page);
  const selected = side.locator("[data-active=true]");
  await expect(selected).toHaveCount(expected ? 1 : 0);
  await expect(side.locator('[aria-current="page"]')).toHaveCount(expected ? 1 : 0);
  const active = expected ? await selected.elementHandle() : null;
  if (expected) {
    await expect(selected).toBeVisible();
    await expect(selected).toHaveAttribute("aria-current", "page");
    await expect(selected).toHaveAttribute("data-cap-part", "sidebar.item");
    if (expected === "c1" || expected === "limits" || expected === "codex")
      await expect(selected).toHaveAttribute("data-rove", expected);
    else await expect(selected.locator("[data-part=label]")).toHaveText(expected);
    expect(await selected.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(
      "rgba(0, 0, 0, 0)",
    );
    // Only the selection changes. Compare every pixel of the unselected rows too.
    await selected.evaluate((el) => el.removeAttribute("data-active"));
  }
  const pixels = await side.screenshot({ animations: "disabled", caret: "hide", scale: "css" });
  await active?.evaluate((el) => el.setAttribute("data-active", "true"));
  return pixels;
}

// As in direct-live, a Bot without sessions has no timestamp and today's
// recent session uses local clock time. Account for exactly those two text
// boxes in the untouched design. The cross-page check includes both fields.
async function timestampDifferences(ref: Page, page: Page) {
  const bot = page.locator("[data-part=agent-row]").filter({ hasText: "对账助手" });
  await expect(bot.locator(".cb-ws-rest")).toBeEmpty();
  const side = "[data-part=sidebar]";
  const clock = await page.locator(side).getByText("18:00", { exact: true }).boundingBox();
  if (!clock) throw new Error("Missing local time");
  let delta = 0;
  for (const text of ["9:00", "2 小时"]) {
    const box = await ref.locator(side).getByText(text, { exact: true }).boundingBox();
    if (!box) throw new Error("Missing design time");
    const x = Math.floor(text === "9:00" ? box.x : Math.min(box.x, clock.x)) - 1;
    const clip = {
      x,
      y: Math.floor(box.y),
      width: Math.ceil(box.x + box.width) - x + 1,
      height: Math.ceil(box.height),
    };
    expect(clip.width).toBeLessThan(46);
    expect(clip.height).toBeLessThanOrEqual(20);
    const [before, after] = await Promise.all([
      ref.screenshot({ clip }),
      page.screenshot({ clip }),
    ]);
    delta += await pixelDifference(page, before, after);
  }
  return delta;
}

for (const width of [1440, 390]) {
  test.describe(`workspace ${width}`, () => {
    test.use({
      ...pageOptions(width === 390 ? "page-direct-narrow-drawer" : "page-direct-chat"),
      timezoneId: "Asia/Shanghai",
      reducedMotion: "reduce",
    });
    for (const theme of THEMES)
      test(`session actions and filtering in ${theme}`, async ({ page, context, baseURL }) => {
        if (!baseURL) throw new Error("Missing catalog URL");
        await context.addCookies([{ name: "cb-theme", value: theme, url: baseURL }]);
        await page.clock.install({ time: NOW });
        const errors: string[] = [];
        const searched = new Set<string | null>();
        await directApi(page, "page-direct-chat", errors);
        await page.route("**/conversations/groups?*", (route) => {
          const params = new URL(route.request().url()).searchParams;
          if (params.get("q") !== "无此标题") return route.fallback();
          searched.add(params.get("entry"));
          return route.fulfill({
            json: { groups: [], next: null, archivedCount: 0, recentAgentIds: [] },
          });
        });
        await page.goto("/dev/ui/whole/page-direct-chat/live");
        await expect(page.locator("textarea[data-part=composer-input]")).toBeVisible();
        const side = await openSidebar(page);
        const trigger = side.getByRole("button", { name: "会话菜单" });
        if (width === 390) {
          await expect(trigger).toHaveText("会话");
          await trigger.tap();
        } else {
          const actions = side
            .locator(".cb-ws-acts")
            .filter({ has: page.getByRole("button", { name: "会话菜单" }) });
          await expect(actions).toHaveCSS("opacity", "0");
          await trigger.hover();
          await expect(actions).toHaveCSS("opacity", "1");
          await page.mouse.move(-1, -1);
          await trigger.focus();
          await expect(actions).toHaveCSS("opacity", "1");
          await trigger.press("Enter");
        }
        const menu = page.getByRole("menu");
        await expect(menu.getByRole("menuitem")).toHaveText([
          "筛选会话",
          "刷新会话",
          "其他会话方式",
        ]);
        await menu.getByText("筛选会话").click();
        const field = side.getByRole("textbox", { name: "按标题搜索" });
        await expect(field).toBeFocused();
        await expect(field).toHaveCSS("outline-style", "none");
        await expect(side.locator(".cb-input")).toHaveCSS("height", "30px");
        await expect(side.getByText("同时筛选 Bot 下的会话")).toBeVisible();
        await field.fill("无此标题");
        await expect(side.getByText("没有找到")).toBeVisible();
        for (const entry of ["direct", "target", "bot"]) expect(searched.has(entry)).toBe(true);
        await expect(side.getByText("聊过的会出现在这里")).toHaveCount(0);
        await field.press("Escape");
        await expect(field).toHaveCount(0);
        await expect(trigger).toBeFocused();
        await trigger.click();
        await menu.getByText("筛选会话").click();
        await expect(field).toHaveValue("");
        await side.getByText("运行中", { exact: true }).click();
        await expect(side.locator("[data-filtered]")).toBeVisible();
        await side.getByRole("button", { name: "清除筛选" }).click();
        await expect(field).toHaveCount(0);
        await expect(trigger).toBeFocused();
        expect(errors).toEqual([]);
      });

    for (const theme of THEMES)
      test(`persistent navigation in ${theme}`, async ({ page, context, baseURL }) => {
        const ref = await context.newPage();
        await openScreen(ref, "page-direct-chat", theme, "design");
        if (width === 390) {
          await ref.setViewportSize({ width, height: 844 });
          await ref.locator("[data-a=side]:visible").last().click();
        }
        await ref.mouse.move(-1, -1);
        const design = ref.locator("[data-part=sidebar]");
        await expect(design).toBeInViewport();
        const originalPixels = await design.screenshot({
          animations: "disabled",
          caret: "hide",
          scale: "css",
        });
        if (!baseURL) throw new Error("Missing catalog URL");
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await context.addCookies([{ name: "cb-theme", value: theme, url: baseURL }]);
        await page.clock.install({ time: NOW });
        await directApi(page, "page-direct-chat", errors);
        await page.goto("/dev/ui/whole/page-direct-chat/live");
        await expect(page.locator("textarea[data-part=composer-input]")).toBeVisible();
        const side = await openSidebar(page);
        await side.locator("[data-part=agent-toggle]").first().click();
        await expect(side.locator("[data-part=conversation-row][data-live=true]")).toHaveCount(2);
        await expect(side.locator("[data-part=archive-count]")).toHaveText("2");
        await side.click({ position: { x: 4, y: 4 } });
        await openSidebar(page);
        const original = await side.elementHandle();
        const bounds = await design.boundingBox();
        expect(await side.boundingBox()).toEqual(bounds);
        const raw = await pixelDifference(
          page,
          originalPixels,
          await side.screenshot({ animations: "disabled", caret: "hide", scale: "css" }),
        );
        const fields = await timestampDifferences(ref, page);
        console.log("page-direct-chat sidebar", width, theme, { raw, fields });
        expect(raw).toBe(fields);
        await ref.close();
        // direct-live.alignment checks this exact live reference against the design,
        // including the two dynamic timestamp fields. Neither time is masked here.
        const reference = await sidebarPixels(page, "c1");
        for (const [path, template, title, active] of destinations) {
          await checkPage(page, path, template, title);
          const pixels = await sidebarPixels(page, active);
          expect(await side.boundingBox()).toEqual(bounds);
          expect(await pixelDifference(page, reference, pixels), path).toBe(0);
          expect(await side.evaluate((el, first) => el === first, original)).toBe(true);
          expect(errors).toEqual([]);
        }
        // A shorter window gives even the small reference list real overflow.
        await page.setViewportSize({ width, height: 480 });
        const scroll = side.locator("[data-part=sidebar-scroll]");
        await expect
          .poll(() => scroll.evaluate((el) => el.scrollHeight - el.clientHeight))
          .toBeGreaterThan(56);
        const offset = await scroll.evaluate((el) => {
          el.scrollTop = 56;
          return el.scrollTop;
        });
        expect(offset).toBeGreaterThan(0);
        for (const [path, template, title] of destinations) {
          await checkPage(page, path, template, title);
          await openSidebar(page);
          expect(await side.evaluate((el, first) => el === first, original)).toBe(true);
          expect(await scroll.evaluate((el) => el.scrollTop), path).toBe(offset);
        }
        expect(errors).toEqual([]);
      });
  });
}
