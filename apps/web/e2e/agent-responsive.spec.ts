import { expect, test } from "@playwright/test";
import { hydrated } from "./support/nav";
import { signIn } from "./support/sign-in";

test("agent cards keep actions and admin table names stay readable across breakpoints", async ({
  page,
}) => {
  await signIn(page);
  await page.setViewportSize({ width: 390, height: 804 });
  await page.goto("/agents");
  await hydrated(page);
  const card = page.locator(".cb-object-card").filter({ hasText: "Setup agent" }).first();
  await expect(card.locator(".cb-object-card-foot a")).toBeVisible();
  await expect(card.locator(".cb-object-card-foot button")).toBeVisible();
  await expect(page.locator(".cb-body-rail")).not.toBeVisible();
  await page.goto("/admin/agents");
  await hydrated(page);
  const first = page.locator("tbody tr").first();
  await expect(first.locator("td[data-lead] .cb-text")).toBeVisible();
  const values = first.locator("td[data-fit] .cb-table-cell");
  await expect(values).toHaveCount(2);
  for (const value of await values.all()) {
    await expect(value).toBeVisible();
    expect(await value.evaluate((el) => el.clientWidth >= el.scrollWidth)).toBe(true);
  }

  for (const width of [600, 768, 900, 1440]) {
    await page.setViewportSize({ width, height: 804 });
    // Measure the name itself. The cell can look populated even with only its avatar left.
    const name = first.locator("td[data-lead] .cb-text");
    await expect(name).toBeVisible();
    await expect
      .poll(() =>
        name.evaluate((el) => {
          const minimum = Math.min(
            el.scrollWidth,
            6 * Number.parseFloat(getComputedStyle(el).fontSize),
          );
          return el.clientWidth >= minimum;
        }),
      )
      .toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
});

test.describe("narrow agent creation", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 804 } });

  test("opens an anchored model list and consumes Back without abandoning the form", async ({
    page,
  }) => {
    await signIn(page);
    await page.goto("/agents/new");
    await hydrated(page);
    const field = page
      .locator(".cb-select-root")
      .filter({ has: page.locator("select[name=model]") });
    const trigger = field.locator('[role="combobox"]');
    await trigger.tap();
    const list = page.getByRole("listbox");
    await expect(list).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect
      .poll(async () => {
        const box = await list.boundingBox();
        const anchor = await trigger.boundingBox();
        if (!box || !anchor) return false;
        const gap = Math.min(
          Math.abs(box.y + box.height - anchor.y),
          Math.abs(anchor.y + anchor.height - box.y),
        );
        return (
          gap <= 8 &&
          box.x >= 0 &&
          box.x + box.width <= 390 &&
          box.y >= 0 &&
          box.y + box.height <= 804
        );
      })
      .toBe(true);
    await page.evaluate(() => history.back());
    await expect(list).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(page).toHaveURL(/\/agents\/new$/);
  });
});
