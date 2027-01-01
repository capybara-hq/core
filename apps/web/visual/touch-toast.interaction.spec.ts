import { expect } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

test.use({ hasTouch: true, reducedMotion: "reduce" });

for (const width of [320, 390]) {
  test(`a short touch toast clears a compact detail action at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 });
    await openInteractive(page, "/dev/ui/overlays/toast");
    const error = page.getByRole("alert").filter({ hasText: "终止失败" });
    await expect(error).toBeVisible();
    const close = (kind: string) =>
      page.locator(`.cb-toast[data-kind="${kind}"] .cb-toast-close button`);
    const action = await error.locator(".cb-toast-action").boundingBox();
    expect(action?.height).toBeGreaterThanOrEqual(44);
    // At 320 the error can wrap. It must retain the full text and the close target.
    const message = error.locator(".cb-toast-msg");
    expect(
      await message.evaluate(
        (el) => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth,
      ),
    ).toBe(true);
    const bounds = await error.boundingBox();
    expect(bounds?.height).toBeGreaterThanOrEqual(48);
    expect((await close("error").boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await close("error").tap();
    const success = page.locator('.cb-toast[data-kind="success"]');
    await expect(success).toBeVisible();
    const button = await close("success").boundingBox();
    expect(button?.width).toBeGreaterThanOrEqual(44);
    expect(button?.height).toBeGreaterThanOrEqual(44);
    // The compact Web path ends at 44 and the first action starts at 104.
    // Keep the 8px top gap and leave 4px for the action's focus ring.
    expect((await success.boundingBox())?.height).toBeLessThanOrEqual(48);
    const markup = await success.evaluate((node) => node.outerHTML);
    await close("success").tap();
    await expect(close("progress")).toBeVisible();
    const bar = page.getByRole("progressbar");
    await expect(bar).toBeVisible();
    const track = await bar.boundingBox();
    const text = await page.locator('.cb-toast[data-kind="progress"] .cb-toast-msg').boundingBox();
    if (!track || !text) throw new Error("Missing progress geometry");
    expect(track.height).toBeGreaterThan(0);
    expect(track.y).toBeGreaterThanOrEqual(text.y + text.height);

    // Reuse the provider's short success on a real compact page with a primary action.
    await openInteractive(page, "/dev/ui/stress");
    await expect(page.locator(".cb-web-path")).toBeVisible();
    await page.locator('.cb-toast-group[data-group="status"]').evaluate((node, html) => {
      node.insertAdjacentHTML("beforeend", html);
    }, markup);
    const run = page.getByRole("button", { name: "试运行", exact: true });
    await expect(run).toBeVisible();
    const notice = await success.boundingBox();
    const buttonBox = await run.boundingBox();
    if (!notice || !buttonBox) throw new Error("Missing action geometry");
    expect(notice.y + notice.height + 4).toBeLessThanOrEqual(buttonBox.y);
    await run.tap();
  });
}

for (const width of [320, 600]) {
  test(`undo and close targets stay separate at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 });
    await openInteractive(page, "/dev/ui/reference/repeater");
    const block = page.locator('[data-ref-block="repeater-default"]');
    const remove = block.getByRole("button", { name: "移除 qwen" });
    await remove.tap();
    const toast = page.locator('.cb-toast[data-kind="success"]');
    const undo = toast.getByRole("button", { name: "撤销" });
    await expect(undo).toBeVisible();
    // A model identifier can exceed the space between the icon and the undo target.
    const message = toast.locator(".cb-toast-msg");
    await message.evaluate((el) => {
      el.textContent = 'Removed "my_model_name_with_a_long_suffix".';
    });
    expect(await message.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const target = await undo.boundingBox();
    const close = await toast.locator(".cb-toast-close button").boundingBox();
    if (!target || !close) throw new Error("Missing toast targets");
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
    expect(target.x + target.width).toBeLessThanOrEqual(close.x);
    await undo.tap();
    await expect(toast).toHaveCount(0);
    await expect(remove).toBeVisible();
  });
}
