import { expect, type Locator, type Page } from "@playwright/test";
import { pageOptions } from "../reference/pages";
import { capture, compareScreen, openScreen, pixelDifference } from "./page-comparison";
import { THEMES } from "./reference-page";
import { test } from "./test";

test.use({
  ...pageOptions("page-direct-chat"),
  timezoneId: "Asia/Shanghai",
  reducedMotion: "reduce",
  launchOptions: { args: ["--disable-partial-raster"] },
});

type Box = { x: number; y: number; width: number; height: number };
async function box(node: Locator) {
  const rect = await node.boundingBox();
  if (!rect) throw new Error(`Missing ${node}`);
  return rect;
}

async function difference(ref: Page, page: Page, clip: Box) {
  const options = { animations: "disabled", caret: "hide", scale: "css" } as const;
  const [before, after] = await Promise.all([
    ref.screenshot({ ...options, clip }),
    page.screenshot({ ...options, clip }),
  ]);
  return pixelDifference(page, before, after);
}

// A Bot with no sessions has no latest-session timestamp. The design supplies
// a stand-alone "9:00". Assert the absence of both the timestamp and count.
async function noBotTime(ref: Page, page: Page) {
  const bot = (p: Page) => p.locator("[data-part=agent-row]").filter({ hasText: "对账助手" });
  const time = bot(ref).getByText("9:00", { exact: true });
  await expect(bot(page).locator(".cb-ws-rest")).toBeEmpty();
  await expect(bot(page).locator("[data-part=agent-toggle]")).toHaveCount(0);
  expect(await box(bot(page))).toEqual(await box(bot(ref)));
  const r = await box(time);
  expect(r.width).toBeLessThan(32);
  return difference(ref, page, {
    // Linux glyphs can extend one pixel past the text advance.
    x: Math.floor(r.x) - 1,
    y: Math.floor(r.y),
    width: Math.ceil(r.width) + 2,
    height: Math.ceil(r.height),
  });
}

// Today, more than an hour ago: show the viewer's clock, not elapsed hours.
// Compare only the two spans' text boxes at the same right-aligned edge.
async function clockTime(ref: Page, page: Page, part: string) {
  const row = (p: Page) => p.locator(`[data-part=${part}]`).filter({ hasText: "升级构建脚本" });
  const left = await box(row(ref).getByText("2 小时", { exact: true }));
  const right = await box(row(page).getByText("18:00", { exact: true }));
  expect(left.y).toEqual(right.y);
  expect(left.height).toEqual(right.height);
  expect(left.x + left.width).toBe(right.x + right.width);
  expect(await box(row(page))).toEqual(await box(row(ref)));
  const x = Math.floor(Math.min(left.x, right.x)) - 1;
  const width = Math.ceil(left.x + left.width) - x + 1;
  expect(width).toBeLessThan(46);
  return difference(ref, page, { x, y: Math.floor(left.y), width, height: Math.ceil(left.height) });
}

async function selectHome(page: Page) {
  // The design starts with auto and medium selected. Use the real controls;
  // the application's initial permission remains request-approval.
  await page.getByText("先问我", { exact: true }).click();
  await page.getByText("帮我批准", { exact: true }).click();
  await page.getByText("Opus 5.6", { exact: true }).first().click();
  await page.getByText("中等", { exact: true }).click();
  await page.keyboard.press("Escape");
}

for (const name of ["chat", "needs-computer", "first", "new"]) {
  const id = `page-direct-${name}`;
  for (const theme of THEMES)
    test(`${id} live ${theme}`, async ({ context, page, baseURL }) => {
      const ref = await context.newPage();
      await openScreen(ref, id, theme, "design");
      // The returning-user example opens on a local agent. Select the direct
      // state using the unmodified design's own device menu.
      const localExample = name === "new" ? await capture(ref, id) : null;
      if (name === "new") {
        await ref.locator('[data-a="menu:where"]').click();
        await ref.locator('[data-a="set:dev:不用电脑"]').click();
        await ref.mouse.move(-1, -1);
      }
      const { directApi, NOW } = await import("./direct-api");
      await page.clock.install({ time: NOW });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await directApi(page, id, errors);
      if (!baseURL) throw new Error("Missing catalog URL");
      await context.addCookies([{ name: "cb-theme", value: theme, url: baseURL }]);
      await page.goto(`/dev/ui/whole/${id}/live`);
      await expect(page.locator("textarea[data-part=composer-input]")).toBeVisible();
      await expect(page.getByText("Opus 5.6", { exact: true }).first()).toBeVisible();
      if (name !== "first") {
        await page.locator("[data-part=agent-toggle]").first().click();
        await expect(page.locator("[data-part=conversation-row][data-live=true]")).toHaveCount(2);
      }
      if (name === "first" || name === "new") await selectHome(page);
      else {
        await expect(page.locator("[data-part=reply-time]")).toBeVisible();
        await expect(page.locator("[data-run-status=ok]")).toHaveCount(0);
      }
      await page.locator("[data-part=panel]").click({ position: { x: 60, y: 90 } });
      await page.mouse.move(-1, -1);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      // A replacement hover transition cancels the old finished promise.
      // Check each frame so we also wait for the replacement to settle.
      await page.waitForFunction(
        () =>
          !document
            .getAnimations()
            .some((a) => a instanceof CSSTransition && (a.pending || a.playState === "running")),
      );
      const [left, right] = await Promise.all([capture(ref, id), capture(page, id)]);
      for (const [label, snap] of [
        ["reference", left],
        ["live", right],
      ] as const)
        await test
          .info()
          .attach(`${id}-${theme}-${label}`, { body: snap.pixels, contentType: "image/png" });
      expect(errors).toEqual([]);
      if (name === "first") return compareScreen(page, id, left, right);
      // Compare every pixel of the original, unmasked viewport. Any difference
      // outside these disjoint, individually checked fields fails the test.
      const raw = await pixelDifference(page, left.pixels, right.pixels);
      if (localExample) {
        await expect(page.locator("[data-part=composer-extras]")).toHaveText("直接聊不用电脑");
        console.log(
          id,
          theme,
          "original Codex preset",
          await pixelDifference(page, localExample.pixels, right.pixels),
        );
      }
      const bot = await noBotTime(ref, page);
      const clock = await clockTime(ref, page, "conversation-row");
      const recent = name === "new" ? await clockTime(ref, page, "item-row") : 0;
      console.log(id, theme, { raw, bot, clock, recent });
      expect(raw - bot - clock - recent, "unexplained changed pixels").toBe(0);
      if (name === "chat" || name === "needs-computer") {
        for (const tab of [ref, page]) {
          await tab.getByRole("button", { name: "收起侧栏" }).click();
          await tab.mouse.move(-1, -1);
        }
        const [a, b] = await Promise.all([capture(ref, id), capture(page, id)]);
        expect(await pixelDifference(page, a.pixels, b.pixels), "collapsed full viewport").toBe(0);
      }
      if (name === "needs-computer") {
        await expect(page.locator("[data-part=handoff]")).toBeVisible();
        await expect(page.locator("[data-entry=process]")).toHaveCount(0);
      }
      if (name === "chat") {
        const step = page.locator("[data-part=tool-row]");
        await step.click();
        await expect(step).toHaveAttribute("aria-expanded", "true");
        await expect(page.locator("[data-part=process-rail]")).toBeVisible();
        expect(errors).toEqual([]);
      }
    });
}

for (const width of [1440, 390]) {
  for (const theme of THEMES) {
    test(`direct markdown ${width} ${theme}`, async ({ context, page, baseURL }) => {
      const { directApi, NOW } = await import("./direct-api");
      const id = "page-direct-chat";
      const identifier = `refund_${"payment_gateway_transaction_".repeat(4)}id`;
      const reply = [
        "退款成功时，状态码为 `S`。排查重复退款时可以核对以下字段。",
        "",
        "| 字段 | 含义 |",
        "| --- | --- |",
        `| ${identifier} | 原始交易标识符 |`,
        "| status | 退款状态 |",
      ].join("\n");
      const errors: string[] = [];
      if (!baseURL) throw new Error("Missing catalog URL");
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.clock.install({ time: NOW });
      await context.addCookies([{ name: "cb-theme", value: theme, url: baseURL }]);
      await directApi(page, id, errors, reply);
      await page.goto(`/dev/ui/whole/${id}/live`);
      const cell = page.getByRole("cell", { name: identifier, exact: true });
      await expect(cell).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const code = page.locator(".cb-prose .cb-md-code");
      await expect(code).toHaveText("S");
      await expect(code).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      const layout = await cell.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const lines = Array.from(range.getClientRects());
        const wrap = el.closest(".cb-md-table-wrap");
        if (!wrap) throw new Error("Missing table scroller");
        const { left, right } = wrap.getBoundingClientRect();
        return {
          wraps: lines.length > 1,
          visible: lines.every(
            (r) => r.left >= Math.max(0, left) && r.right <= Math.min(innerWidth, right),
          ),
          fits:
            wrap.scrollWidth <= wrap.clientWidth &&
            document.documentElement.scrollWidth <= innerWidth,
        };
      });
      expect(layout).toEqual({ wraps: true, visible: true, fits: true });
      expect(errors).toEqual([]);
      await test.info().attach(`page-direct-markdown-${width}-${theme}-live`, {
        body: await page.screenshot({ animations: "disabled", caret: "hide" }),
        contentType: "image/png",
      });
    });
  }
}

test.describe("compact direct controls", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test("limits long computer menus and the selected label", async ({ page }) => {
    const { directApi } = await import("./direct-api");
    const id = "page-direct-first";
    await directApi(page, id, []);
    const name = `工作电脑${"资料".repeat(55)}`;
    await page.route("**/devices", (r) =>
      r.fulfill({
        json: {
          items: Array.from({ length: 32 }, (_, i) => ({
            id: `pc${i}`,
            name: i ? `Computer ${i}` : name,
            provider: { declarations: { owner: true } },
            available: true,
            ownerKind: "personal",
            dialIn: true,
            online: true,
          })),
          providers: [],
        },
      }),
    );
    await page.goto(`/dev/ui/whole/${id}/live`);
    await page.getByText("不用电脑", { exact: true }).click();
    const menu = page.getByRole("menu");
    await expect(menu.getByText("Computer 31")).toBeAttached();
    await expect(menu).toBeInViewport();
    const rect = await box(menu);
    expect.soft(rect.y).toBeGreaterThanOrEqual(0);
    expect.soft(rect.y + rect.height).toBeLessThanOrEqual(844);
    expect.soft(await menu.evaluate((el) => getComputedStyle(el).overflowY)).toMatch(/auto|scroll/);
    await menu.getByText(name).click();
    const chip = page.locator("[data-part=composer-extras]").getByText(name);
    await expect(chip).toBeVisible();
    expect(await chip.evaluate((el) => getComputedStyle(el).textOverflow)).toBe("ellipsis");
  });
  test("names the current mode and separates stop and send targets", async ({ page }) => {
    const { directApi, transcript } = await import("./direct-api");
    const id = "page-direct-chat";
    await directApi(page, id, []);
    await page.route("**/conversations/c1/events*", (r) =>
      r.fulfill({ json: { events: transcript(false).slice(0, 3), turnsBefore: 0, people: {} } }),
    );
    await page.goto(`/dev/ui/whole/${id}/live`);
    const composer = page.locator("[data-part=composer-bar]");
    await expect(composer.getByText("自动", { exact: true })).toBeAttached();
    await expect.soft(composer.locator("button[title=权限]")).toHaveAccessibleName(/自动/);
    await page.locator("textarea[data-part=composer-input]").fill("继续");
    const stop = await box(composer.getByRole("button", { name: "停止" }).locator("[data-hit]"));
    const send = await box(composer.locator("[data-part=send] [data-hit]"));
    expect(stop.width).toBeGreaterThanOrEqual(44);
    expect(send.width).toBeGreaterThanOrEqual(44);
    expect(stop.x + stop.width).toBeLessThanOrEqual(send.x);
    const model = await box(composer.getByText("Opus 5.6").locator("..").locator("[data-hit]"));
    expect(model.x + model.width).toBeLessThanOrEqual(stop.x);
  });
});

for (const width of [1440, 390]) {
  for (const theme of THEMES) {
    test(`direct delivery ${width} ${theme}`, async ({ context, page, baseURL }) => {
      const { directApi, NOW } = await import("./direct-api");
      if (!baseURL) throw new Error("Missing catalog URL");
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.clock.install({ time: NOW });
      await context.addCookies([{ name: "cb-theme", value: theme, url: baseURL }]);
      for (const surface of ["first", "chat"]) {
        const id = `page-direct-${surface}`;
        const errors: string[] = [];
        await directApi(page, id, errors);
        let requests = 0;
        const path = surface === "first" ? "first-message" : "c1/messages";
        await page.route(`**/conversations/${path}`, (route) => {
          requests++;
          if (requests === 1) return route.abort("connectionreset");
          return route.fulfill({
            status: 403,
            json: { error: { code: "forbidden", message: "Denied" } },
          });
        });
        await page.goto(`/dev/ui/whole/${id}/live`);
        const editor = page.locator("textarea[data-part=composer-input]");
        const text = "请把退款修复整理成一段发布说明。";
        await editor.fill(text);
        await page.locator("[data-part=send]").click();
        await editor.fill("再加一句给商家的提醒。");
        for (const state of ["unknown", "refused"]) {
          const unknown = state === "unknown";
          await expect(
            page.getByText(unknown ? "尚未确认送达" : "消息未发送", { exact: true }),
          ).toBeVisible();
          await expect(page.getByText(text, { exact: true })).toHaveCount(1);
          await expect(page.getByText("放回输入框", { exact: true })).toHaveCount(unknown ? 0 : 1);
          await expect(editor).toHaveValue("再加一句给商家的提醒。");
          await page.evaluate(() => document.fonts.ready);
          await page.mouse.move(-1, -1);
          await test.info().attach(`${id}-${state}-${width}-${theme}-live`, {
            body: await page.screenshot({ animations: "disabled", caret: "hide" }),
            contentType: "image/png",
          });
          if (unknown) await page.getByRole("button", { name: "重试", exact: true }).click();
        }
        expect(requests).toBe(2);
        expect(errors).toEqual([]);
        await page.unrouteAll({ behavior: "wait" });
      }
    });
  }
}
