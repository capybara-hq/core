import { test as base } from "@playwright/test";

/**
 * The browser's time when a visual page loads: within the fixtures' year, since list times show the
 * year of any other one. On the real clock every baseline with a list changed on 2027-01-01.
 */
export const VISUAL_NOW = Date.parse("2026-12-31T12:00:00Z");

/**
 * Playwright's `test` with the browser's `Date` moved to {@link VISUAL_NOW} on every page load. Time
 * still passes and timers stay real, unlike with `page.clock`, which a spec may use on top. Server
 * renders keep the real time; a page shows the browser's once it has hydrated (`useNow`).
 */
export const test = base.extend({
  context: async ({ context }, use) => {
    await context.addInitScript((start) => {
      const RealDate = Date;
      const offset = start - RealDate.now();
      const now = () => RealDate.now() + offset;
      const ShiftedDate = new Proxy(RealDate, {
        construct: (target, args, newTarget) =>
          Reflect.construct(target, args.length === 0 ? [now()] : args, newTarget),
        apply: () => new RealDate(now()).toString(),
        get: (target, key) => (key === "now" ? now : Reflect.get(target, key)),
      });
      RealDate.prototype.constructor = ShiftedDate;
      globalThis.Date = ShiftedDate;
    }, VISUAL_NOW);
    await use(context);
  },
});
