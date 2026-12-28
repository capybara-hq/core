import { expect, type Page, test } from "@playwright/test";
import {
  ADMIN_PAGES,
  MEMBER_PAGES,
  SUPER_ADMIN_PAGES,
  TEMPLATE_ROUTES,
} from "../src/dev/catalog/routes";
import { findSmallTargets } from "./mobile-sizes";
import { openInteractive } from "./reference-page";
import { heightFor } from "./size-matrix";

/**
 * The responsive visual matrix (responsive system spec §7, plan decision P4): every template's
 * catalog page at three widths, one per size class, in both themes: 390 on a touch device (compact:
 * `isMobile` and `hasTouch`, so the touch forms draw), 768 (medium) and 1440 (expanded). The
 * baselines come from the `visual-update` workflow; until it has run a new shot has none and is
 * the only failure.
 *
 * Also the hit-size guard of the compact rule set: at 390 every control the mobile sizes cover is
 * a 44 x 44 tap target, with a touch device and with a fine pointer alike (maintainer decision
 * 2026-11-22). `compact.interaction.spec.ts` runs the same measurement at more widths and with
 * JavaScript off; this one keeps it next to the screenshots of the same pages.
 */
const THEMES = ["dark", "light"] as const;
type Theme = (typeof THEMES)[number];

const WIDTHS = [
  { width: 390, touch: true },
  { width: 768, touch: false },
  { width: 1440, touch: false },
] as const;

const ORIGIN = `http://localhost:${process.env.CAPYBARA_VISUAL_PORT ?? "3100"}`;

/** A member page's route: the real view drawn from a seeded cache (`member-pages.tsx`). */
const memberRoute = (p: string) => `pages/member-${p}`;

/**
 * An org admin page's route (`admin-pages.tsx`): desktop-only on touch, so a fine pointer at
 * every width.
 */
const orgRoute = (p: string) => `pages/org-${p}`;

/**
 * A super admin page's route (`super-admin-pages.tsx`): the console is desktop-only on touch, so a
 * fine pointer at every width.
 */
const platformRoute = (p: string) => `pages/platform-${p}`;

async function open(page: Page, route: string, theme: Theme) {
  await page.context().addCookies([{ name: "cb-theme", value: theme, url: ORIGIN }]);
  await openInteractive(page, `/dev/ui/${route}`);
  await page.evaluate(() => document.fonts.ready);
}

for (const theme of THEMES) {
  for (const { width, touch } of WIDTHS) {
    test.describe(`responsive ${width}${touch ? " touch" : ""} ${theme}`, () => {
      test.use({
        viewport: { width, height: heightFor(width) },
        isMobile: touch,
        hasTouch: touch,
      });

      for (const route of TEMPLATE_ROUTES) {
        test(route, async ({ page }) => {
          await open(page, route, theme);
          await expect(page).toHaveScreenshot(
            `responsive-${route.replaceAll("/", "-")}-${width}-${theme}.png`,
            { fullPage: true },
          );
        });
      }

      // The member pages (agents, skills, connectors, automations' list, conversations, inbox, the
      // account profile, a plugin package page and its extension page): the real views at a
      // member's role from a seeded query cache, so the grouped rows, the row actions and the
      // primaries draw as a person sees them.
      for (const p of MEMBER_PAGES) {
        test(`member ${p}`, async ({ page }) => {
          await open(page, memberRoute(p), theme);
          await expect(page).toHaveScreenshot(`responsive-member-${p}-${width}-${theme}.png`, {
            fullPage: true,
          });
        });
      }
    });
  }

  // The org admin pages (settings members, tokens, automations, audit, the Plugins list, a plugin
  // package's overview, its extension's page, a deployment extension, trajectories, evals with a
  // set and a run):
  // a fine pointer at every width, 390 included (they have no touch form).
  for (const width of [390, 768, 1440]) {
    test.describe(`responsive org ${width} fine pointer ${theme}`, () => {
      test.use({ viewport: { width, height: heightFor(width) }, isMobile: false, hasTouch: false });

      for (const p of ADMIN_PAGES) {
        test(`org ${p}`, async ({ page }) => {
          if (p === "directory") {
            // Match the baseline's hour so the next scheduled sync stays fixed.
            await page.clock.setFixedTime(new Date("2026-12-08T00:00:00Z"));
          } else if (p.startsWith("slack-")) {
            // The Slack fixture shows its directory sync as an age, which otherwise changes hourly.
            await page.clock.setFixedTime(new Date("2026-12-04T12:00:00Z"));
          }
          await open(page, orgRoute(p), theme);
          await expect(page).toHaveScreenshot(`responsive-org-${p}-${width}-${theme}.png`, {
            fullPage: true,
          });
        });
      }
    });
  }

  // Three super admin pages (a list, a detail, a form): the same fine pointer at every width.
  for (const width of [390, 768, 1440]) {
    test.describe(`responsive platform ${width} fine pointer ${theme}`, () => {
      test.use({ viewport: { width, height: heightFor(width) }, isMobile: false, hasTouch: false });

      for (const p of SUPER_ADMIN_PAGES) {
        test(`platform ${p}`, async ({ page }) => {
          if (
            p === "plugin" ||
            p === "plugin-permissions" ||
            p === "extension" ||
            p === "deployment-extension" ||
            p.startsWith("slack-")
          ) {
            // These fixtures show a replica heartbeat, a directory sync or an update time as an age,
            // which otherwise changes with the day.
            await page.clock.setFixedTime(new Date("2026-12-04T12:00:00Z"));
          }
          await open(page, platformRoute(p), theme);
          await expect(page).toHaveScreenshot(`responsive-platform-${p}-${width}-${theme}.png`, {
            fullPage: true,
          });
        });
      }
    });
  }
}

for (const touch of [true, false]) {
  test.describe(`hit size 390 ${touch ? "touch" : "fine pointer"}`, () => {
    test.use({ viewport: { width: 390, height: 844 }, isMobile: touch, hasTouch: touch });

    for (const route of TEMPLATE_ROUTES) {
      test(route, async ({ page }) => {
        await open(page, route, "dark");
        const small = await findSmallTargets(page, undefined, touch ? 44 : 24);
        expect(small.out, "controls below the pointer target size").toEqual([]);
      });
    }

    // the member pages: the same pointer target rule on the real views
    for (const p of MEMBER_PAGES) {
      test(`member ${p}`, async ({ page }) => {
        await open(page, memberRoute(p), "dark");
        const small = await findSmallTargets(page, undefined, touch ? 44 : 24);
        expect(small.out, "controls below the pointer target size").toEqual([]);
      });
    }
    for (const p of ADMIN_PAGES) {
      test(`org ${p}`, async ({ page }) => {
        await open(page, orgRoute(p), "dark");
        const small = await findSmallTargets(page, undefined, touch ? 44 : 24);
        expect(small.out, "controls below the pointer target size").toEqual([]);
      });
    }

    // the super admin pages: the pointer target rule and no horizontal page scroll at 390
    for (const p of SUPER_ADMIN_PAGES) {
      test(`platform ${p}`, async ({ page }) => {
        await open(page, platformRoute(p), "dark");
        // A page with an open Sheet: the sheet covers the page at 390, so its own controls are
        // probed once its slide-in has ended; the page under it is its own route.
        const sheet = p.endsWith("-sheet");
        if (sheet) {
          await page.waitForFunction(() =>
            document.getAnimations().every((a) => a.playState !== "running"),
          );
        }
        const small = await findSmallTargets(
          page,
          sheet ? ".cb-sheet" : undefined,
          touch ? 44 : 24,
        );
        expect(small.out, "controls below the pointer target size").toEqual([]);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, "horizontal page scroll in px").toBeLessThanOrEqual(0);
      });
    }
  });
}

test.describe("touch list tabs in forced colors", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("the selected tab has a visible bottom rule and no solid top spacer", async ({ page }) => {
    await page.emulateMedia({ forcedColors: "active" });
    await open(page, platformRoute("plugins"), "dark");
    const current = page
      .locator('main .cb-tab:is([aria-current="page"], [data-state="selected"])')
      .first();
    await expect(current).toBeVisible();
    const edges = await current.evaluate((el) => ({
      top: getComputedStyle(el).borderTopWidth,
      bottom: getComputedStyle(el, "::after").borderBottomWidth,
    }));
    expect(edges).toEqual({ top: "0px", bottom: "2px" });
  });
});

test.describe("compact plugin summaries", () => {
  test.use({ isMobile: true, hasTouch: true });

  test("a locked status gets a full line without crowding the plugin title", async ({ page }) => {
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await open(page, platformRoute("plugins"), "light");
      const status = page
        .locator("main .cb-table-compact-trailing:has(.cb-switch:disabled)")
        .first();
      await expect(status).toBeVisible();
      const layout = await status.evaluate((el) => {
        const row = el.closest(".cb-table-compact-row");
        const meta = row?.querySelector(".cb-table-compact-meta")?.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return (
          !!meta &&
          box.top >= meta.bottom &&
          Math.abs(box.left - meta.left) < 1 &&
          Math.abs(box.right - meta.right) < 1 &&
          box.right <= innerWidth
        );
      });
      expect(layout).toBe(true);
    }
  });
});
