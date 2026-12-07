import { expect, test } from "@playwright/test";
import en from "../messages/en.json" with { type: "json" };
import zh from "../messages/zh.json" with { type: "json" };
import { openInteractive } from "./reference-page";

for (const [locale, messages] of [
  ["en", en],
  ["zh", zh],
] as const) {
  for (const width of [390, 768, 1440]) {
    for (const [surface, states] of [
      [
        "platform-plugin-permissions",
        [messages.packagePermissions.toolSilent, messages.packagePermissions.toolAsksEachTime],
      ],
      [
        "org-plugin-permissions",
        [messages.packagePermissions.toolSilent, messages.packagePermissions.toolAsks],
      ],
      [
        "org-security",
        [messages.orgSecurity.toolDefaultAllow, messages.orgSecurity.toolDefaultAsk],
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
        for (const state of states) {
          await expect(page.getByText(state, { exact: true }).last()).toBeVisible();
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
