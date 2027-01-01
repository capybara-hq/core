import { expect } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

for (const width of [390, 720, 1280]) {
  test(`stream rows at ${width}: action, inline task and result facts`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openInteractive(page, "/dev/ui/reference/subagent-group");
    const row = page
      .locator('[data-ref-block="subagent-group-running"] [data-part="subagent-row"]')
      .first();
    const toggle = row.locator('[data-part="subagent-toggle"]');
    const action = row.locator('[data-part="subagent-action"]');
    const box = await toggle.boundingBox();
    const text = await action.boundingBox();
    if (!box || !text) throw new Error("Missing task or current action");
    expect(text.y >= box.y + box.height).toBe(width < 600);
    await toggle.press("Enter");
    await expect(row.locator('[data-part="subagent-prompt"]')).toBeVisible();
    await toggle.press("Space");
    await expect(row.locator('[data-part="subagent-prompt"]')).toHaveCount(0);
    await openInteractive(page, "/dev/ui/reference/tool-row");
    const fact = page
      .locator('[data-ref-block="tool-row-result-facts"] [data-part="result-fact"]')
      .first();
    const key = await fact.locator("dt").boundingBox();
    const value = await fact.locator("dd").boundingBox();
    if (!key || !value) throw new Error("Missing result key or value");
    expect(value.y >= key.y + key.height).toBe(width < 600);
    const long = page.getByTestId("long-result-key");
    await expect(long.locator("dd")).toHaveText("9007199254740993");
    const bounds = await long.evaluate((el) => {
      const key = el.querySelector("dt");
      const value = el.querySelector("dd");
      if (!key || !value) throw new Error("Missing long result");
      return {
        wrapped: key.clientHeight > Number.parseFloat(getComputedStyle(key).lineHeight),
        fits:
          key.scrollWidth <= key.clientWidth &&
          el.scrollWidth <= el.clientWidth &&
          value.scrollWidth <= value.clientWidth,
        width: value.clientWidth,
      };
    });
    expect(bounds.wrapped).toBe(true);
    expect(bounds.fits).toBe(true);
    expect(bounds.width).toBeGreaterThan(120);
  });
}

for (const touch of [false, true]) {
  test.describe(touch ? "touch reply" : "pointer reply", () => {
    test.use({ hasTouch: touch, viewport: { width: touch ? 390 : 1280, height: 844 } });
    test("copies only the reply Markdown with unpinned controls", async ({ page, context }) => {
      await openInteractive(page, "/dev/ui/reference/prose");
      const reply = page.getByTestId("interactive-reply");
      const actions = reply.locator('[data-part="reply-actions"]');
      const copy = actions.locator('[data-part="reply-copy"]');
      await context.grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: new URL(page.url()).origin,
      });
      await expect(actions).not.toHaveAttribute("data-shown", "true");
      if (!touch) {
        await expect(actions).toHaveCSS("opacity", "0");
        await reply.hover();
        await expect(actions).toHaveCSS("opacity", "1");
        await page.mouse.move(0, 0);
        await expect(actions).toHaveCSS("opacity", "0");
        await copy.focus();
        await expect(copy).toBeFocused();
      }
      await expect(actions).toHaveCSS("opacity", "1");
      await expect(actions.locator("time")).toBeVisible();
      const button = await copy.boundingBox();
      const time = await actions.locator("time").boundingBox();
      if (!button || !time) throw new Error("Missing reply controls");
      expect(time.x - button.x - button.width).toBeCloseTo(4, 0);
      if (touch) await copy.tap();
      else await copy.press("Enter");
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(await reply.getAttribute("data-markdown"));
    });
  });
}
