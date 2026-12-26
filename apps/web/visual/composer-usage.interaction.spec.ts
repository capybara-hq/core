import { expect, test } from "@playwright/test";
import { openInteractive } from "./reference-page";

test("context preview stays passive, activation opens details and Escape restores focus", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 780 });
  await openInteractive(page, "/dev/ui/reference/composer");
  const block = page.locator('[data-ref-block="composer-context-meter"]');
  const trigger = block.getByRole("button", { name: /43%/ });
  const details = page.locator('[data-part="composer-usage-details"]');
  await expect(trigger).toHaveCount(1);
  await trigger.hover();
  await expect(page.getByRole("tooltip").filter({ hasText: "43%" })).toBeVisible();
  await expect(details).toHaveCount(0);
  await trigger.click();
  await expect(details).toBeVisible();
  await expect(details.getByRole("meter")).toHaveCount(2);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(details).toBeVisible();
  await details.getByRole("button").click();
  await expect(details).toHaveCount(0);
});
