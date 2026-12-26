import { expect, test } from "@playwright/test";
import { openInteractive } from "./reference-page";

test("the selected segment casts its shadow outside its text clipping box", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openInteractive(page, "/dev/ui/reference/segmented");
  const group = page.locator('[data-ref-block="segmented-selected"]');
  const selected = group.getByRole("radio", { checked: true });
  await expect(selected).toBeVisible();
  await expect(selected).not.toHaveCSS("box-shadow", "none");
  await expect(selected).toHaveCSS("text-overflow", "ellipsis");
  await selected.press("ArrowRight");
  await expect(group.getByRole("radio", { name: "7D" })).toBeFocused();
});
