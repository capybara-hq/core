import { expect } from "@playwright/test";
import { test, VISUAL_NOW } from "./test";

test("pages load at the fixed visual time, and time passes", async ({ page }) => {
  await page.goto("/dev/ui/reference");
  const first = await page.evaluate(() => [
    Date.now(),
    Date.parse(new Date().toISOString()),
    Date.parse(Date()),
  ]);
  for (const ms of first) {
    expect(ms).toBeGreaterThan(VISUAL_NOW - 1000);
    expect(ms).toBeLessThan(VISUAL_NOW + 60_000);
  }
  await expect.poll(() => page.evaluate(() => Date.now())).toBeGreaterThan(first[0] ?? 0);
  expect(await page.evaluate(() => new Date(0) instanceof Date && new Date(0).getTime())).toBe(0);
});

test("a spec can still set its own time", async ({ page }) => {
  const time = new Date("2026-12-04T12:00:00Z");
  await page.clock.setFixedTime(time);
  await page.goto("/dev/ui/reference");
  expect(await page.evaluate(() => Date.now())).toBe(time.getTime());
});
