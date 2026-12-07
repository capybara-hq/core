import { expect, test } from "@playwright/test";
import en from "../messages/en.json" with { type: "json" };
import zh from "../messages/zh.json" with { type: "json" };
import { openInteractive } from "./reference-page";

for (const [locale, messages] of [
  ["en", en],
  ["zh", zh],
] as const) {
  for (const width of [390, 768, 1440]) {
    test(`service token reauthentication ${locale} ${width}`, async ({ page, baseURL }) => {
      await page
        .context()
        .addCookies([
          { name: "NEXT_LOCALE", value: locale, url: baseURL ?? "http://localhost:3100" },
        ]);
      await page.setViewportSize({ width, height: 950 });
      await page.route("**/api/v1/orgs/*/service-tokens", (route) =>
        route.request().method() === "POST"
          ? route.fulfill({
              status: 403,
              json: {
                error: {
                  code: "auth.reauth_required",
                  message: "Verify your identity again",
                  details: [{ methods: ["password", "example-sso"] }],
                },
              },
            })
          : route.continue(),
      );
      await page.route("**/api/v1/auth/sources", (route) =>
        route.fulfill({
          json: {
            sources: [{ plugin: "example-sso", label: { en: "Example SSO", zh: "示例单点登录" } }],
          },
        }),
      );
      await openInteractive(page, "/dev/ui/pages/org-tokens");
      await page.getByRole("button", { name: messages.tokens.create, exact: true }).click();
      const create = page.getByRole("dialog", { name: messages.tokens.createTitle });
      await create.getByRole("textbox", { name: messages.tokens.name }).fill("Backup");
      await create.getByRole("button", { name: messages.tokens.createSubmit }).click();
      const dialog = page.getByRole("dialog", { name: messages.reauthentication.title });
      const password = dialog.getByLabel(messages.reauthentication.password);
      await expect(password).toBeVisible();
      if (width >= 600) await expect(password).toBeFocused();
      await expect(
        dialog.getByRole("button", {
          name: locale === "zh" ? "继续使用 示例单点登录" : "Continue with Example SSO",
        }),
      ).toBeVisible();
      await expect(page).toHaveScreenshot(`service-token-reauthentication-${locale}-${width}.png`);
    });
  }
}
