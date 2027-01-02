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

async function difference(ref: Page, page: Page, clip: Box, offset = 0) {
  const options = { animations: "disabled", caret: "hide", scale: "css" } as const;
  const [before, after] = await Promise.all([
    ref.screenshot({ ...options, clip }),
    page.screenshot({ ...options, clip: { ...clip, y: clip.y + offset } }),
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

// The design has no failed call. A real device refusal carries a tool result
// and must retain its expandable, localized error. Account for exactly that
// 28px row + 12px gap, then compare the displaced answer at its actual origin.
async function refusal(ref: Page, page: Page) {
  const step = page.locator("[data-part=tool-row]");
  const head = await box(step);
  expect(head).toMatchObject({ x: 488, y: 149, height: 28 });
  expect(head.width).toBeLessThan(225);
  await expect(step).toHaveAttribute("aria-expanded", "false");
  await expect(step).toHaveText("1 个工具· 3 秒1需要电脑");
  await expect(step.locator("[data-part=error-dot]")).toBeVisible();
  await expect(step.locator("[data-part=tool-errors]")).toHaveText("1需要电脑");
  const shifted = 40;
  for (const [left, right] of [
    ["prose", "prose"],
    ["button", "handoff"],
  ]) {
    const expected = await box(ref.locator(`[data-part=${left}]`));
    expect(await box(page.locator(`[data-part=${right}]`))).toEqual({
      ...expected,
      y: expected.y + shifted,
    });
  }
  const copy = (p: Page) => p.getByRole("button", { name: "复制", exact: true });
  const expected = await box(copy(ref));
  expect(await box(copy(page))).toEqual({ ...expected, y: expected.y + shifted });
  // An SVG stroke rounds differently across Chromium raster tiles (the
  // copy glyph moves from y=232 to 272). Check its exact paths, paint and
  // bounds independently, with no tolerance on any surrounding pixel.
  const glyph = (p: Page) => copy(p).locator("svg");
  const vector = (p: Page) =>
    glyph(p).evaluate((el) => {
      const css = getComputedStyle(el);
      return [
        el.getAttribute("viewBox"),
        ...Array.from(el.children, (c) => c.outerHTML),
        css.color,
        css.stroke,
        css.strokeWidth,
        css.fill,
        css.strokeLinecap,
        css.strokeLinejoin,
        css.opacity,
      ];
    });
  const icon = await box(glyph(ref));
  expect(icon).toEqual({ x: 487, y: 232, width: 16, height: 16 });
  expect(await box(glyph(page))).toEqual({ ...icon, y: icon.y + shifted });
  expect(await vector(page)).toEqual(await vector(ref));
  const reply = { x: 481, y: 149, width: 735, height: 105 };
  const moved = await difference(ref, page, reply, shifted);
  const raster = await difference(ref, page, icon, shifted);
  expect(moved - raster, "answer, handoff and footer at the same offset").toBe(0);
  // Charge only the actual ink columns, not the message width. The rest of
  // the viewport, including both sides of the tool row, stays pixel-exact.
  const prose = ref.locator("[data-part=prose]");
  const end = await prose.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return Math.ceil(range.getBoundingClientRect().right);
  });
  const edge = Math.ceil(head.x + head.width);
  expect(edge).toBeLessThan(end);
  // The space beside the extra tool and the gap below it must be empty.
  for (const region of [
    { x: edge, width: end - edge, y: head.y, height: head.height },
    { x: icon.x, width: end - icon.x, y: head.y + head.height, height: shifted - head.height },
  ]) {
    expect(await difference(ref, page, { ...region, y: 320 }, region.y - 320)).toBe(0);
  }
  return difference(ref, page, {
    x: icon.x,
    y: reply.y,
    width: end - icon.x,
    height: reply.height + shifted,
  });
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
        await Promise.all(
          document
            .getAnimations()
            .filter((a) => a instanceof CSSTransition)
            .map((a) => a.finished),
        );
      });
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
      const tool = name === "needs-computer" ? await refusal(ref, page) : 0;
      console.log(id, theme, { raw, bot, clock, recent, tool });
      expect(raw - bot - clock - recent - tool, "unexplained changed pixels").toBe(0);
      if (name === "chat") {
        for (const tab of [ref, page]) {
          await tab.getByRole("button", { name: "收起侧栏" }).click();
          await tab.mouse.move(-1, -1);
        }
        const [a, b] = await Promise.all([capture(ref, id), capture(page, id)]);
        expect(await pixelDifference(page, a.pixels, b.pixels), "collapsed full viewport").toBe(0);
      }
      if (name === "chat" || name === "needs-computer") {
        const step = page.locator("[data-part=tool-row]");
        await step.click();
        await expect(step).toHaveAttribute("aria-expanded", "true");
        await expect(page.locator("[data-part=process-rail]")).toBeVisible();
        expect(errors).toEqual([]);
      }
    });
}
