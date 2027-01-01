import { expect } from "@playwright/test";
import en from "../messages/en.json" with { type: "json" };
import zh from "../messages/zh.json" with { type: "json" };
import { openInteractive } from "./reference-page";
import { test } from "./test";

for (const [locale, messages] of [
  ["en", en],
  ["zh", zh],
] as const) {
  for (const width of [390, 768, 1440]) {
    for (const [surface, states] of [
      [
        "platform-plugin-permissions",
        [
          ["list_models", messages.packagePermissions.toolSilent],
          ["inspect_model", messages.packagePermissions.toolAsksEachTime],
          ["refresh_models", messages.packagePermissions.toolAsksEachTime],
        ],
      ],
      [
        "org-plugin-permissions",
        [
          ["list_messages", messages.packagePermissions.toolSilent],
          ["send_message", messages.packagePermissions.toolAsks],
        ],
      ],
      [
        "org-security",
        [
          ["plugin__lark__list_messages", messages.orgSecurity.toolDefaultAllow],
          ["plugin__lark__send_message", messages.orgSecurity.toolDefaultAsk],
        ],
      ],
    ] as const) {
      test(`silent tool disclosure ${surface} ${locale} ${width}`, async ({ page, baseURL }) => {
        await page
          .context()
          .addCookies([
            { name: "NEXT_LOCALE", value: locale, url: baseURL ?? "http://localhost:3100" },
          ]);
        await page.setViewportSize({ width, height: 950 });
        await openInteractive(page, `/dev/ui/pages/${surface}`);
        for (const [tool, state] of states) {
          if (surface === "org-security" && width === 390) {
            const compact = page.locator('[data-part="compact-row"]').filter({
              has: page.getByText(tool, { exact: true }),
            });
            const origin = messages.orgSecurity.extension;
            await expect(compact.getByText(`${origin} · ${state}`, { exact: true })).toBeVisible();
            for (const label of [
              messages.orgSecurity.policy,
              messages.orgSecurity.unattendedPolicy,
            ]) {
              await expect(compact.getByText(label, { exact: true })).toBeVisible();
            }
            continue;
          }
          const row = page
            .getByText(tool, { exact: true })
            .locator("..")
            .filter({ has: page.getByText(state, { exact: true }) });
          await expect(row).toBeVisible();
        }
        if (surface === "platform-plugin-permissions") {
          await expect(
            page.getByRole("heading", {
              name: locale === "en" ? "Polaris" : "北辰模型",
              exact: true,
            }),
          ).toBeVisible();
        }
        if (surface === "org-security") {
          if (width >= 768) {
            const sources = page.getByRole("cell", {
              name: messages.orgSecurity.extension,
              exact: true,
            });
            await expect(sources).toHaveCount(states.length);
            for (const source of await sources.all()) {
              await expect
                .poll(() =>
                  source
                    .locator(".cb-table-cell")
                    .evaluate((element) => element.scrollWidth - element.clientWidth),
                )
                .toBeLessThanOrEqual(0);
            }
          }
          for (const [tool] of states) {
            for (const policy of [
              messages.orgSecurity.policy,
              messages.orgSecurity.unattendedPolicy,
            ]) {
              const control = page.getByRole("combobox", {
                name: messages.orgSecurity.toolPolicy
                  .replace("{tool}", tool)
                  .replace("{policy}", policy),
                exact: true,
              });
              const label = control.locator('[data-part="select-label"][data-current="true"]');
              const expected = tool === "plugin__lark__list_messages" ? "allow" : "ask";
              await expect(label).toBeVisible();
              await expect(label).toHaveText(messages.orgSecurity[expected]);
              await expect
                .poll(() => label.evaluate((element) => element.scrollWidth - element.clientWidth))
                .toBeLessThanOrEqual(0);
            }
            expect(
              await page.getByText(tool, { exact: true }).evaluate((element) => {
                const cell = element.closest("td") ?? element.parentElement;
                if (!cell) return false;
                const text = document.createRange();
                text.selectNodeContents(element);
                return Array.from(text.getClientRects()).every(
                  (line) => line.right <= cell.getBoundingClientRect().right + 1,
                );
              }),
            ).toBe(true);
          }
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        await expect(page).toHaveScreenshot(`silent-tools-${surface}-${locale}-${width}.png`, {
          fullPage: true,
        });
      });
    }
  }
}

test.describe("narrow policy labels", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 800 } });

  test("both English policies keep their selected values inside the tool row", async ({
    page,
    baseURL,
  }) => {
    await page
      .context()
      .addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL ?? "http://localhost:3100" }]);
    await openInteractive(page, "/dev/ui/pages/org-security");
    const row = page.locator('[data-part="compact-row"]').filter({
      has: page.getByText("plugin__lark__send_message", { exact: true }),
    });
    await expect(row).toBeVisible();
    const bounds = await row.boundingBox();
    if (!bounds) throw new Error("Missing policy row");
    let bottom = bounds.y;
    for (const policy of [en.orgSecurity.policy, en.orgSecurity.unattendedPolicy]) {
      await expect(row.getByText(policy, { exact: true })).toBeVisible();
      const control = row.getByRole("combobox", {
        name: en.orgSecurity.toolPolicy
          .replace("{tool}", "plugin__lark__send_message")
          .replace("{policy}", policy),
        exact: true,
      });
      const value = control.locator('[data-part="select-label"][data-current="true"]');
      await expect(value).toBeVisible();
      await expect(value).toHaveText(en.orgSecurity.ask);
      expect(await value.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
      const box = await control.boundingBox();
      if (!box) throw new Error("Missing policy selector");
      expect(box.x).toBeGreaterThanOrEqual(bounds.x);
      expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
      expect(box.y).toBeGreaterThanOrEqual(bottom);
      bottom = box.y + box.height;
      expect(bottom).toBeLessThanOrEqual(bounds.y + bounds.height);
    }
  });
});
