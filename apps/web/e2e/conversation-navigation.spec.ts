import { expect, test } from "@playwright/test";
import { composer, createAgent, currentOrg, replies } from "./support/chat";
import { hydrated } from "./support/nav";
import { signIn } from "./support/sign-in";

test.use({ hasTouch: true, reducedMotion: "reduce" });

test("compact Web keeps the conversation drawer reachable before and after the first send", async ({
  page,
}) => {
  await signIn(page);
  const agent = await createAgent(page, await currentOrg(page), "Cap drawer");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/?agent=${agent}`);
  await hydrated(page);
  const input = composer(page);
  const menu = page.locator('[data-lead="menu"] button').first();
  const drawer = page.locator('[data-part="drawer"]');
  const checkDrawer = async () => {
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 740 });
      await expect(menu).toBeInViewport({ ratio: 1 });
      await expect(input).toBeVisible();
      const title = page.locator('[data-part="title-bar"]');
      await expect(title).toBeVisible();
      await expect
        .poll(async () => {
          const box = await title.boundingBox();
          const trigger = await menu.boundingBox();
          const field = await input.boundingBox();
          return (
            box &&
            trigger &&
            field &&
            trigger.y >= box.y - 1 &&
            trigger.y + trigger.height <= box.y + box.height + 1 &&
            field.y >= box.y + box.height &&
            field.x >= 0 &&
            field.x + field.width <= width
          );
        })
        .toBe(true);
      await menu.tap();
      await expect(drawer).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();
    }
  };
  await input.fill("echo:drawer");
  await checkDrawer();
  await expect(input).toHaveText("echo:drawer");
  await page.locator('[data-part="send"]').tap();
  await expect(replies(page).last()).toHaveText("drawer");
  await expect(page).toHaveURL(/\/chat\//);
  await checkDrawer();
});
