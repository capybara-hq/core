import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { RECORD_ROW_MENU } from "./support/chat";
import { hydrated } from "./support/nav";
import { signIn } from "./support/sign-in";

/** 界面文案取自 zh 文案文件，避免与实现重复硬编码。 */
const zh = JSON.parse(
  readFileSync(new URL("../messages/zh.json", import.meta.url), "utf8"),
) as typeof import("../messages/zh.json");

/** DataTable 行菜单的触发按钮名称（设计系统文案 table.rowActions，zh）。 */
const A = zh.admin;

const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

test("a super admin can dismiss organization limits, reopen from the row and save concurrency", async ({
  page,
}) => {
  // the shell (an org with an agent), whose sidebar carries the admin console's entry
  await signIn(page);

  // the admin console's entry sits above the account row (super admins)
  await page.getByRole("link", { name: "管理后台" }).click();
  await expect(page).toHaveURL(/\/admin$/);
  // /admin renders the console's overview
  await expect(page.locator('[data-template="OverviewPage"]:visible')).toBeVisible();
  // the 组织 number is the link to the orgs page
  await page.getByRole("link", { name: new RegExp(`^${A.overview.metrics.orgs} \\d`) }).click();
  await expect(page).toHaveURL(/\/admin\/orgs$/);

  const row = page.getByRole("row").filter({ hasText: "Acme" });
  const actions = row.getByRole("button", { name: RECORD_ROW_MENU });
  await actions.click();
  await page.getByRole("menuitem", { name: A.orgs.edit }).click();
  const dialog = page.getByRole("dialog", { name: fill(A.orgs.dialog.title, { name: "Acme" }) });
  const concurrency = dialog.getByRole("textbox", { name: A.orgs.dialog.runConcurrency });
  await expect(concurrency).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  await actions.press("Enter");
  await page.getByRole("menuitem", { name: A.orgs.edit }).click();
  await concurrency.fill("17");
  await dialog.getByRole("button", { name: A.orgs.dialog.save }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(A.orgs.saved)).toBeVisible();
  await expect(row.getByRole("cell", { name: "17", exact: true })).toBeVisible();

  // 刷新后仍是保存的值（存在部署设置里）
  await page.reload();
  await expect(
    page
      .getByRole("row")
      .filter({ hasText: "Acme" })
      .getByRole("cell", { name: "17", exact: true }),
  ).toBeVisible();
});

test.describe("compact template lists", () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 640 } });

  test("English owner filters keep every label and count visible", async ({ page, baseURL }) => {
    await signIn(page, { org: false });
    if (!baseURL) throw new Error("The Web test requires a base URL");
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL }]);
    for (const path of ["/admin/agents/templates", "/admin/connectors/templates"]) {
      await page.goto(path);
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await hydrated(page);
      const filters = page.locator('[data-part="segmented"]').getByRole("radio");
      await expect(filters).toHaveCount(3);

      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      for (const filter of await filters.all()) {
        await filter.tap();
        await expect(filter).toBeChecked();
        await expect(filters).toHaveText([/^All \d+$/, /^Platform \d+$/, /^Org-owned \d+$/]);
        for (const option of await filters.all()) {
          const label = option.locator("span");
          await expect(label).toBeVisible();
          expect(await label.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
            0,
          );
        }
      }
      // Use a separate page even when the fixture has no org-owned detail to open.
      await expect(page).toHaveURL(/[?&]owner=org(?:&|$)/);
      await page.goto("/admin");
      await page.goBack();
      await hydrated(page);
      await expect(filters.last()).toBeChecked();
      await page.reload();
      await hydrated(page);
      await expect(filters.last()).toBeChecked();
      await filters.first().tap();
      await expect(filters.first()).toBeChecked();
      await expect(page).toHaveURL((url) => !url.searchParams.has("owner"));
    }
  });
});

test.describe("compact deployment settings", () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 740 } });

  test("the sticky action row leaves the focused currency and its error readable", async ({
    page,
  }) => {
    await signIn(page, { org: false });
    await page.goto("/admin/settings");
    await hydrated(page);
    const currency = page.getByRole("textbox", { name: A.settings.currency.label, exact: true });
    const error = page.getByText(A.settings.currency.invalid, { exact: true });
    await expect(currency).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    // Place the input at the lower edge before editing. Scrolling after validation would
    // hide the regression, and a viewport intersection alone cannot detect a sticky bar.
    await currency.evaluate((el) => el.scrollIntoView({ block: "end", behavior: "instant" }));
    await currency.fill("q1");
    await expect(currency).toHaveAttribute("aria-invalid", "true");
    await expect(error).toBeVisible();
    await expect
      .poll(() =>
        currency.or(error).evaluateAll(
          (parts) =>
            parts.length === 2 &&
            parts.every((el) => {
              const rect = el.getBoundingClientRect();
              const x = rect.left + rect.width / 2;
              return [rect.top + 1, rect.bottom - 1].every((y) =>
                el.contains(document.elementFromPoint(x, y)),
              );
            }),
        ),
      )
      .toBe(true);
    await expect(currency).toBeFocused();
    await expect(page.getByRole("button", { name: A.settings.save, exact: true })).toBeDisabled();
  });
});
