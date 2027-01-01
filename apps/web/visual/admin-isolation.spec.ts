import { expect } from "@playwright/test";
import en from "../messages/en.json" with { type: "json" };
import zh from "../messages/zh.json" with { type: "json" };
import { openInteractive } from "./reference-page";
import { heightFor } from "./size-matrix";
import { test } from "./test";

const ORIGIN = `http://localhost:${process.env.CAPYBARA_VISUAL_PORT ?? "3100"}`;
const STATES = ["not_configured", "available", "failing", "unknown"] as const;

for (const [locale, messages] of [
  ["en", en],
  ["zh", zh],
] as const) {
  const copy = messages.admin.overview.isolation;
  for (const state of STATES) {
    for (const width of [390, 768, 1440]) {
      test(`extension isolation ${state} ${locale} ${width}`, async ({ page, context }) => {
        await context.addCookies([{ name: "NEXT_LOCALE", value: locale, url: ORIGIN }]);
        await page.setViewportSize({ width, height: heightFor(width) });
        await openInteractive(
          page,
          state === "not_configured"
            ? "/dev/ui/pages/admin-overview"
            : `/dev/ui/pages/admin-overview-isolation-${state}`,
        );
        await page.evaluate(() => document.fonts.ready);
        const section = page
          .locator('[data-part="overview-section"]')
          .filter({ has: page.getByText(copy.title, { exact: true }) });

        await expect(section.getByText(copy.states[state], { exact: true })).toBeVisible();
        await expect(section).toHaveScreenshot(`admin-isolation-${state}-${locale}-${width}.png`);
        if (state === "not_configured") {
          await expect(section.getByRole("link", { name: copy.preflight })).toHaveAttribute(
            "href",
            /#host-preflight$/,
          );
          await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
          await section.locator('[data-part="code-block-copy"]').click();
          await expect(section.locator('[data-part="code-block"]')).toHaveAttribute(
            "data-state",
            "copied",
          );
          const clipboard = await page.evaluate(() => navigator.clipboard.readText());
          const command = await section.locator("pre").textContent();
          expect(clipboard).toBe(command);
          expect(clipboard).toMatch(/core\/v[^/]+\/docker\/isolation-host\/setup\.sh -o /);
          expect(clipboard).toContain("precheck --compose-dir /opt/capybara");
        }
        if (state === "failing") {
          await expect(section.getByText(copy.paused, { exact: true })).toBeVisible();
          await expect(section.getByText(/team-reports v1\.2\.0/)).toBeVisible();
          await expect(section.getByText(copy.serving.none)).toBeVisible();
          await expect(
            section.getByText(copy.replicaNotConfigured.replace("{replica}", "gateway-1")),
          ).toBeVisible();
        }
      });
    }
  }
}
