import { expect, test } from "@playwright/test";
import { openInteractive } from "./reference-page";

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
    await openInteractive(page, "/dev/ui/reference/prose");
    const reply = page.locator('[data-ref-block="prose-reply-actions"]');
    await expect(reply.locator('[data-part="reply-time"]').first()).toBeVisible();
    await reply.locator('[data-part="reply-copy"]').first().focus();
    await expect(reply.locator('[data-part="reply-copy"]').first()).toBeFocused();
  });
}
