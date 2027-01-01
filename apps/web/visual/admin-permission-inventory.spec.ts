import { expect } from "@playwright/test";
import en from "../messages/en.json" with { type: "json" };
import zh from "../messages/zh.json" with { type: "json" };
import { openInteractive } from "./reference-page";
import { heightFor } from "./size-matrix";
import { test } from "./test";

const ORIGIN = `http://localhost:${process.env.CAPYBARA_VISUAL_PORT ?? "3100"}`;

for (const [locale, messages] of [
  ["en", en],
  ["zh", zh],
] as const) {
  const copy = messages.catalog.admin.permissionInventory;
  for (const view of ["inventory", "pending"] as const) {
    for (const width of [390, 768, 1440]) {
      test(`permission ${view} ${locale} ${width}`, async ({ page, context }) => {
        await context.addCookies([{ name: "NEXT_LOCALE", value: locale, url: ORIGIN }]);
        await page.setViewportSize({ width, height: heightFor(width) });
        await openInteractive(page, `/dev/ui/pages/platform-permission-${view}`);
        await page.evaluate(() => document.fonts.ready);
        if (view === "pending" && width === 390) {
          for (const [name, status] of [
            ["team-reports", copy.status.missing_purposes],
            ["calendar-sync", copy.unsupportedHost],
          ] as const) {
            const meta = page
              .getByRole("listitem")
              .filter({ has: page.getByRole("link", { name, exact: true }) })
              .locator("[data-state]");
            await expect(meta).toBeVisible();
            await expect(meta).toHaveAttribute("data-state", status);
            expect(await meta.evaluate((el) => getComputedStyle(el, "::after").content)).toBe(
              JSON.stringify(status),
            );
          }
        } else {
          await expect(page.getByText(copy.status.missing_purposes, { exact: true })).toBeVisible();
          await expect(page.getByText(copy.unsupportedHost, { exact: true })).toBeVisible();
        }
        if (view === "inventory") {
          await expect(page.getByText(/gateway-1 · v1\.1\.0 ·/)).toBeVisible();
          await expect(page.getByText(copy.hostReasonRetired, { exact: true })).toBeVisible();
          await expect(page.getByText("host.no-isolation", { exact: true })).toBeVisible();
          await expect(
            page.getByText(copy.status.partially_revoked, { exact: true }),
          ).toBeVisible();
          await expect(page.getByText(copy.admitted, { exact: true }).first()).toBeVisible();
          await expect(
            page.getByText(copy.admissionBlocked, { exact: true }).first(),
          ).toBeVisible();
          await expect(page.getByRole("link", { name: copy.disableExtension })).toHaveAttribute(
            "href",
            "/admin/plugins/extensions/ticket-triage",
          );
          await expect(
            page.getByText("permissions.tools:publish_ticket", { exact: true }),
          ).toBeVisible();
          await expect(
            page.getByText("permissions.tools:read_ticket", { exact: true }),
          ).toBeVisible();
        } else {
          await expect(page.getByText("v1.3.0", { exact: true })).toBeVisible();
        }
        await expect(page).toHaveScreenshot(`admin-permission-${view}-${locale}-${width}.png`, {
          fullPage: true,
        });
      });
    }
  }
}
