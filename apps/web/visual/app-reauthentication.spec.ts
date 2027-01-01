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
    test(`app consent reauthentication ${locale} ${width}`, async ({ page, baseURL }) => {
      await page
        .context()
        .addCookies([
          { name: "NEXT_LOCALE", value: locale, url: baseURL ?? "http://localhost:3100" },
        ]);
      await page.setViewportSize({ width, height: 950 });
      await page.route("**/api/v1/app-auth/authorize", (route) =>
        route.fulfill({
          status: 403,
          json: {
            error: {
              code: "auth.reauth_required",
              message: "Verify your identity again",
              details: [{ methods: ["password", "example-sso"] }],
            },
          },
        }),
      );
      await openInteractive(page, "/dev/ui/pages/app-reauthentication");
      await expect(page.getByTestId("app-reauthentication-ready")).toBeAttached();
      await page.getByRole("button", { name: messages.appAuth.confirm }).click();
      const dialog = page.getByRole("dialog", { name: messages.reauthentication.title });
      const password = dialog.getByLabel(messages.reauthentication.password);
      await expect(password).toBeVisible();
      // The compact dialog keeps focus off the password field until the user asks to type.
      if (width >= 600) await expect(password).toBeFocused();
      else await expect(password).not.toBeFocused();
      await expect(
        dialog.getByRole("button", { name: messages.reauthentication.verify }),
      ).toBeDisabled();
      await expect(
        dialog.getByRole("button", {
          name: locale === "zh" ? "继续使用 示例单点登录" : "Continue with Example SSO",
        }),
      ).toBeVisible();
      await expect(page).toHaveScreenshot(`app-reauthentication-${locale}-${width}.png`);
    });
  }
}
