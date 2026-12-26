import { expect, type Page, test } from "@playwright/test";
import { composer, createAgent, currentOrg, designZh, replies, users, zh } from "./support/chat";
import { signIn } from "./support/sign-in";

/**
 * The send experience (conversation send spec 2026-11-04 §4): from `/` the composer clears at
 * once, the planning row shows before the first token, and the reply streams.
 */

const LONG = "Capybaras are the largest living rodents and very calm swimmers. ".repeat(4).trim();

test("send from / (the new conversation): the composer clears at once, the planning row, then a streaming reply", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Cap send");
  await page.goto(`/?agent=${agentId}`);
  const input = composer(page);
  // the agent is picked (the composer's placeholder names it)
  await expect(input).toHaveAttribute("aria-placeholder", /^[^—]+$/);
  await input.fill(`slow:200:${LONG}`);
  await input.press("Enter");
  // the composer is empty within 100 ms, long before the create answers
  await expect(input).toHaveText("", { timeout: 100 });
  // the planning row (the process block's live tail, §6.16.8a) shows before the first token
  const line = page.locator('[data-part="rail-planning"]');
  await expect(line).toBeVisible();
  await expect(page.locator('[data-part="lake"], [data-part="lake-mascot"]')).toHaveCount(0);
  await expect(replies(page)).toHaveCount(0);
  // the reply streams: at least two growth steps before it is whole
  const lengths = new Set<number>();
  await expect
    .poll(
      async () => {
        const text =
          (await replies(page)
            .last()
            .textContent({ timeout: 50 })
            .catch(() => "")) ?? "";
        if (text !== "" && text.trim() !== LONG) lengths.add(text.length);
        return text.trim() === LONG;
      },
      { intervals: [50], timeout: 30_000 },
    )
    .toBe(true);
  expect(lengths.size).toBeGreaterThanOrEqual(2);
  await expect(line).toHaveCount(0);
  await expect(page).toHaveURL(/\/chat\/[^/?#]+(#.*)?$/);
});

test("a lost acknowledgement reconciles once and a rejected draft remains editable", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Cap recovery");
  await page.goto(`/?agent=${agentId}`);
  const input = composer(page);
  await expect(input).toHaveAttribute("aria-placeholder", /^[^—]+$/);
  await input.fill("echo:begin");
  await input.press("Enter");
  await expect(replies(page).last()).toHaveText("begin");
  const thread = page.url();
  const attempts: string[] = [];
  await page.route("**/conversations/*/messages", async (route) => {
    attempts.push(route.request().postDataJSON().clientMessageId);
    if (attempts.length === 1) {
      // Only the response is lost. The real kernel wrote the message.
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort("connectionreset");
      return;
    }
    // Break the second request before the kernel validates it. Forward the real rejection.
    const response = await route.fetch({
      postData: { ...route.request().postDataJSON(), clientMessageId: "" },
    });
    expect(response.status()).toBe(400);
    await route.fulfill({ response });
  });
  const lost = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/messages"));
  await input.fill("echo:once");
  await input.press("Enter");
  await lost;
  await expect(replies(page).last()).toHaveText("once");
  await expect(users(page).filter({ hasText: "echo:once" })).toHaveCount(1);
  await expect(input).toHaveText("");
  await input.fill("echo:rejected");
  await input.press("Enter");
  await expect.poll(() => attempts.length).toBe(2);
  await expect(input).toHaveText("echo:rejected");
  await expect(users(page).filter({ hasText: "echo:rejected" })).toHaveCount(0);
  expect(attempts).toHaveLength(2);
  expect(new Set(attempts).size).toBe(2);
  await expect(page).toHaveURL(thread);
  await page.reload();
  await expect(users(page)).toHaveCount(2);
  await expect(users(page).last()).toHaveText("echo:once");
});

test("an interrupted submission keeps its identity separate from later typing", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Cap retry");
  await page.goto(`/?agent=${agentId}`);
  const input = composer(page);
  await expect(input).toHaveAttribute("aria-placeholder", /^[^—]+$/);
  await input.fill("echo:ready");
  await input.press("Enter");
  await expect(replies(page).last()).toHaveText("ready");
  const attempts: string[] = [];
  await page.route("**/conversations/*/messages", async (route) => {
    attempts.push(route.request().postDataJSON().clientMessageId);
    if (attempts.length === 1) await route.abort("internetdisconnected");
    else await route.continue();
  });
  await input.fill("echo:recover");
  await input.press("Enter");
  const pending = page.locator("[data-pending]").filter({ hasText: zh.chat.deliveryUnknown });
  await expect(pending).toBeVisible();
  await input.fill("another thought");
  await pending.getByRole("button", { name: zh.common.retry }).click();
  await expect(replies(page).last()).toHaveText("recover");
  await expect(pending).toHaveCount(0);
  await expect(input).toHaveText("another thought");
  await expect(users(page)).toHaveCount(2);
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toBeTruthy();
  expect(attempts[1]).toBe(attempts[0]);
});

async function expectReadingAxis(page: Page) {
  await expect
    .poll(() =>
      page.locator(".cb-conv-center").evaluate((el) => {
        const history = el.querySelector('[data-part="thread"]')?.getBoundingClientRect();
        const editor = el.querySelector('[data-part="composer"]')?.getBoundingClientRect();
        const scroll = el.querySelector(".cb-conv-scroll");
        if (!history || !editor || !scroll) return null;
        return [
          Math.round(history.left - editor.left),
          Math.round(history.right - editor.right),
          Math.max(0, history.width - 720),
          scroll.scrollWidth - scroll.clientWidth,
        ];
      }),
    )
    .toEqual([0, 0, 0, 0]);
}

test("catalog: history and editor share both edges as the file workspace resizes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 820 });
  await page.goto("/dev/ui/templates/conversation?state=flow");
  await expect(page.locator("[data-prompt-key]").first()).toBeAttached();
  await page.evaluate(() => document.fonts.ready);
  await expectReadingAxis(page);
  await page
    .locator('[data-part="title-bar"]')
    .getByRole("button", { name: "文件", exact: true })
    .click();
  const panel = page.locator('[data-part="panel-slot"]');
  const handle = panel.getByRole("separator");
  await expect(handle).toBeVisible();
  await expectReadingAxis(page);
  for (const [key, width] of [
    ["Home", 360],
    ["ArrowLeft", 376],
    ["End", 864],
  ] as const) {
    await handle.press(key);
    await expect(handle).toHaveAttribute("aria-valuenow", String(width));
    await expectReadingAxis(page);
  }
  await panel.getByRole("button", { name: designZh("overlay.close") }).click();
  await expect(panel).toHaveCount(0);
  await expectReadingAxis(page);
});

test.describe("compact reading", () => {
  test.use({ hasTouch: true, reducedMotion: "reduce" });
  test("returning from properties keeps the title clear of the navigation button", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 610 });
    await signIn(page);
    const agent = await createAgent(page, await currentOrg(page), "Reading");
    await page.goto(`/?agent=${agent}`);
    await composer(page).fill("echo:Reading");
    await page.locator('[data-part="send"]').tap();
    await expect(replies(page).last()).toContainText("Reading");
    const more = page.locator('[data-part="title-overflow"] button');
    await more.tap();
    await page.getByRole("menuitem", { name: designZh("titlebar.properties") }).tap();
    const back = page.locator('[data-lead="back"] button');
    await expect(back).toBeVisible();
    // Observe the first frame with the drawer restored. A settled screenshot misses the overlap.
    const frames = await page.evaluateHandle(() => {
      const gaps: number[] = [];
      function measure() {
        const lead = document.querySelector('[data-lead="menu"] button');
        const title = document.querySelector(".cb-title-bar .cb-title-btn");
        if (lead && title && title.getBoundingClientRect().width > 0)
          gaps.push(title.getBoundingClientRect().left - lead.getBoundingClientRect().right);
        if (gaps.length < 3) requestAnimationFrame(measure);
      }
      requestAnimationFrame(measure);
      return gaps;
    });
    await back.tap();
    await expect(more).toBeFocused();
    await expect.poll(() => frames.evaluate((gaps) => gaps.length)).toBe(3);
    expect(Math.min(...(await frames.jsonValue()))).toBeGreaterThanOrEqual(0);
  });

  test("catalog: tapping a file returns focus to that card, even without pointer focus", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 740 });
    await page.goto("/dev/ui/templates/conversation?state=thread");
    await expect(page.locator(".cb-conv-page")).toHaveAttribute("data-right", "none");
    const card = page.locator('[data-part="thread"] [data-part="file-card"]');
    await card.tap();
    await expect(page.locator('[data-part="pushed"] [data-part="right-panel"]')).toBeFocused();
    await page.locator('[data-lead="back"] button').tap();
    await expect(card).toBeFocused();
  });

  test("catalog: Back returns from session information to the same prompt and menu", async ({
    page,
  }) => {
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 610 });
      await page.goto("/dev/ui/templates/conversation?state=flow");
      await expect(page.locator("[data-prompt-key]").first()).toBeAttached();
      await page.evaluate(() => document.fonts.ready);
      const scroll = page.locator(".cb-conv-scroll");
      const more = page.locator('[data-part="title-overflow"] button');
      await expectReadingAxis(page);
      await scroll.evaluate((el) => {
        el.scrollTop = -120;
      });
      await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBe(-120);
      await more.tap();
      await page.getByRole("menuitem", { name: designZh("titlebar.properties") }).tap();
      await expect(page.locator('[data-part="pushed"] [data-part="properties"]')).toBeFocused();
      const back = page
        .locator('[data-lead="back"]')
        .getByRole("button", { name: designZh("shell.back") });
      await expect(back).toBeInViewport({ ratio: 1 });
      await back.tap();
      await expect(more).toBeFocused();
      await expect(page.locator('[data-part="pushed"]')).toHaveCount(0);
      expect(await scroll.evaluate((el) => el.scrollTop)).toBe(-120);
    }
  });
});
