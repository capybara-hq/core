import { expect } from "@playwright/test";
import en from "../messages/en.json" with { type: "json" };
import zh from "../messages/zh.json" with { type: "json" };
import { browserKillReport, browserKillSummary } from "../src/dev/catalog/browser-kill-fixture";
import { openInteractive } from "./reference-page";
import { test } from "./test";

for (const [locale, messages] of [
  ["en", en],
  ["zh", zh],
] as const) {
  for (const width of [390, 768, 1440]) {
    test(`browser kill containment ${locale} ${width}`, async ({ page, baseURL }) => {
      const ui = messages.admin.extensions.browserKills;
      const image = (stage: string) => `browser-kill-${locale}-${width}-${stage}.png`;
      await page
        .context()
        .addCookies([
          { name: "NEXT_LOCALE", value: locale, url: baseURL ?? "http://localhost:3100" },
        ]);
      await page.emulateMedia({ colorScheme: "light" });
      await page.setViewportSize({ width, height: 950 });
      const submitted: unknown[] = [];
      let verified = false;
      await page.route("**/api/v1/admin/extension-permissions/*/kills", (route) =>
        route.fulfill({ status: 200, json: { kills: [browserKillSummary] } }),
      );
      await page.route(
        `**/api/v1/admin/extension-permissions/*/kills/${browserKillReport.id}`,
        (route) => route.fulfill({ status: 200, json: browserKillReport }),
      );
      await page.route("**/api/v1/auth/reauth", (route) => {
        verified = true;
        return route.fulfill({ status: 200, json: { ok: true } });
      });
      await page.route("**/api/v1/admin/extension-permissions/*/kills/*/contain", (route) => {
        submitted.push(route.request().postDataJSON());
        if (verified) return route.fulfill({ status: 204 });
        return route.fulfill({
          status: 403,
          json: {
            error: {
              code: "auth.reauth_required",
              message: "Verify again",
              details: [{ methods: ["password"] }],
            },
          },
        });
      });

      await openInteractive(page, "/dev/ui/pages/platform-browser-kills");
      const list = page.getByRole("table", { name: ui.title, exact: true });
      const rev = list.getByText("v1.2.0", { exact: true });
      await rev.scrollIntoViewIfNeeded();
      await expect(page).toHaveScreenshot(image("kills"));
      await rev.click();
      const report = page.getByRole("dialog", { name: ui.report, exact: true });
      await expect(report.getByText(ui.suspectedReport)).toBeVisible();
      await expect(page).toHaveScreenshot(image("report"));
      if (width === 390) {
        await report.getByRole("link", { name: ui.eventLink }).scrollIntoViewIfNeeded();
        await expect(page).toHaveScreenshot(image("report-details"));
      }
      await report.getByRole("button", { name: ui.reviewAction }).click();
      const confirm = page.getByRole("dialog", { name: ui.review, exact: true });
      const cancel = confirm.getByRole("button", { name: messages.common.cancel });
      await expect(cancel).toBeFocused();
      const accept = confirm.getByRole("button", { name: ui.confirm });
      await expect(accept).toBeDisabled();
      await confirm.getByRole("checkbox", { name: /Ken Chen/ }).uncheck();
      await confirm.getByRole("textbox").fill(ui.phrase);
      await expect(accept).toBeEnabled();
      await expect(page).toHaveScreenshot(image("confirm"));
      await accept.click();
      const challenge = page.getByRole("dialog", { name: messages.reauthentication.title });
      const password = challenge.getByLabel(messages.reauthentication.password);
      await expect(password).toBeVisible();
      // On compact screens the previous button can leave the pointer over the new Cancel button.
      await page.mouse.move(0, 0);
      await expect(page).toHaveScreenshot(image("step-up"));
      await password.fill("test-password");
      await challenge.getByRole("button", { name: messages.reauthentication.verify }).click();
      await expect(challenge).toBeHidden();
      await expect(page.getByText(ui.contained, { exact: true })).toBeVisible();
      expect(submitted).toEqual([
        {
          reportId: "307e6395-11ec-4a54-9cd5-16f1180d0fe4",
          accounts: ["loaded-person"],
          tokens: ["token-073fc08d"],
          shares: ["share-36b70d21"],
          embedNotBefore: false,
        },
        submitted[0],
      ]);

      await report.getByRole("button", { name: locale === "en" ? "Close" : "关闭" }).click();
      await page.getByRole("button", { name: ui.actions }).click();
      await page.getByRole("menuitem", { name: ui.revokeGrant }).click();
      const revoke = page.getByRole("dialog", { name: ui.revokeTitle, exact: true });
      const suspected = revoke.getByRole("switch", { name: ui.suspected });
      await expect(suspected).not.toBeChecked();
      await suspected.click();
      await expect(suspected).toBeChecked();
      await expect(page).toHaveScreenshot(image("revoke"));
    });
  }
}

for (const theme of ["dark", "light"] as const) {
  test(`full-screen compact Dialog in ${theme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 390, height: 844 });
    await openInteractive(page, "/dev/ui/overlays/dialog-fullscreen");
    const dialog = page.getByRole("dialog", { name: "确认撤销访问权限" });
    await expect(dialog.getByRole("button", { name: "取消" })).toBeFocused();
    await expect(dialog).toHaveAttribute("data-compact-form", "fullscreen");
    await expect(dialog.locator('[data-part="dialog-head"]')).toHaveCSS("text-align", "left");
    await expect(page).toHaveScreenshot(`dialog-compact-fullscreen-${theme}.png`);
  });
}
