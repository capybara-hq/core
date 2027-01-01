import { expect, test } from "@playwright/test";
import { CSRF, composer, createAgent, currentOrg, replies, users, zh } from "./support/chat";
import { signIn } from "./support/sign-in";

/** The zap button's and its menu's accessible name in zh (the design package's own copy). */
const QUICK_ACTIONS = "常用任务";

/**
 * The new conversation page (agent profile design §4): the greeting, the selected agent's quick
 * actions (the composer's zap menu, spec §6.16.27) filling the composer, and the first send from
 * there (model-fake echoes).
 */

test("the new conversation page greets, a quick action fills the composer, and the send works", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Cap quick");
  // the quick actions are profile data, saved like the agent page saves them
  const read = await page.request.get(`/api/v1/orgs/${orgId}/agents/${agentId}`);
  expect(read.ok(), await read.text()).toBe(true);
  const { agent } = (await read.json()) as { agent: { profile: { updatedAt: string } } };
  const saved = await page.request.patch(`/api/v1/orgs/${orgId}/agents/${agentId}/profile`, {
    headers: CSRF,
    data: {
      quickActions: [{ title: "Say hello", body: "echo:hello from a quick action" }],
      expectedUpdatedAt: agent.profile.updatedAt,
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const me = (await (await page.request.get("/api/v1/me")).json()) as {
    account: { displayName: string };
  };

  await page.goto(`/?agent=${agentId}`);
  // one line of the time-of-day sets, with the person's name where the line has one
  const lines = Object.entries(zh.chat.greeting)
    .filter(([k]) => k !== "sub")
    .flatMap(([, v]) => v as string[])
    .map((l) => l.replace("{name}", me.account.displayName));
  // the heading's name is the whole line (the typed copy is hidden from assistive tech)
  const greeting = page.locator('[data-part="new-conversation-body"] h2 .cb-sr-only');
  await expect
    .poll(async () => lines.includes(((await greeting.textContent()) ?? "").trim()))
    .toBe(true);
  await expect(page.getByText(zh.chat.greeting.sub)).toBeVisible();

  const lake = page.locator('[data-part="lake"]');
  const mascot = page.locator('[data-part="lake-mascot"]');
  await expect(lake).toBeVisible();
  await expect(mascot).toBeVisible();
  const input = composer(page);
  await expect(input).toHaveAttribute(
    "aria-placeholder",
    zh.chat.newPlaceholder.replace("{agent}", "Cap quick"),
  );
  await input.fill("draft text");
  // the quick actions are a zap button in the composer's control row (design i18n "quick.label")
  await page.getByRole("button", { name: QUICK_ACTIONS }).click();
  await page.getByRole("menuitem", { name: "Say hello" }).click();
  await expect(input).toHaveText("echo:hello from a quick action");
  await expect(input).toBeFocused();

  await input.press("Enter");
  await expect(users(page).filter({ hasText: "hello from a quick action" }).first()).toBeVisible();
  await expect(lake).toHaveCount(0);
  await expect(mascot).toHaveCount(0);
  await expect(page).toHaveURL(/\/chat\/[^/?#]+(#.*)?$/);
  await expect(replies(page).last()).toHaveText(/hello from a quick action/, { timeout: 30_000 });
});

test("the old /chat redirects permanently to /, the new conversation, keeping its query", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Cap moved");
  // maintainer decision 2026-11-07: the new conversation is the home at `/`
  const res = await page.request.get(`/chat?agent=${agentId}`, { maxRedirects: 0 });
  expect(res.status()).toBe(308);
  expect(new URL(res.headers().location ?? "", page.url()).pathname).toBe("/");
  expect(new URL(res.headers().location ?? "", page.url()).search).toBe(`?agent=${agentId}`);
  await page.goto(`/chat?agent=${agentId}`);
  await expect(page).toHaveURL(new RegExp(`^https?://[^/]+/\\?agent=${agentId}$`));
  await expect(page.locator('[data-template="ConversationPage"]')).toBeVisible();
  await expect(composer(page)).toBeVisible();
});

test.describe("compact new conversation", () => {
  test.use({ hasTouch: true, reducedMotion: "reduce" });

  test("catalog: a single unbroken agent name wraps within the greeting", async ({ page }) => {
    await page.goto("/dev/ui/templates/conversation?state=new-single");
    const sub = page.locator(".cb-greeting-sub");
    await expect(sub).toContainText("AgentName".repeat(7));
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 746 });
      await expect.poll(() => sub.evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0);
    }
  });

  test("catalog: long agent rows keep the moon clear of the greeting", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 746 });
    await page.goto("/dev/ui/templates/conversation?state=new-long");
    const greeting = page.locator(".cb-greeting");
    await expect(greeting).toContainText("Alexander Wilson");
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 746 });
      const chips = await page
        .locator(".cb-agent-row .cb-agent-chip")
        .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON()));
      const names = page.locator(".cb-agent-row .cb-agent-chip-name");
      await expect(names.first()).toContainText("Research Assistant");
      expect(
        await names.evaluateAll((nodes) =>
          nodes.every(
            (node) =>
              node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight,
          ),
        ),
      ).toBe(true);
      expect(chips.length).toBeGreaterThan(2);
      for (const [index, chip] of chips.entries()) {
        expect(chip.left).toBe(chips[index % 2].left);
        expect(chip.top).toBe(chips[index - (index % 2)].top);
        expect(chip.width).toBeCloseTo(chips[0].width, 0);
        expect(chip.height).toBeGreaterThanOrEqual(44);
        expect(chip.right).toBeLessThanOrEqual(width);
      }
      expect(chips[1].left).toBeGreaterThan(chips[0].right);
      // Both columns can use the tray width without covering the mascot.
      const tray = await page.locator('[data-part="new-composer"]').boundingBox();
      const mascot = await page.locator(".cb-lake-mascot").boundingBox();
      if (!tray || !mascot) throw new Error("Missing tray or mascot");
      expect(chips[1].right).toBeCloseTo(tray.x + tray.width, 0);
      expect(chips.every((chip) => chip.bottom <= mascot.y)).toBe(true);
    }
    const moon = page.locator(".cb-lake-moon");
    await expect(moon).toBeAttached();
    await expect
      .poll(() =>
        moon.evaluate(
          (e) =>
            e.getBoundingClientRect().bottom <=
            (document.querySelector(".cb-greeting")?.getBoundingClientRect().top ?? 0),
        ),
      )
      .toBe(true);
    await page.locator(".cb-composer-input").focus();
    await page.setViewportSize({ width: 390, height: 340 });
    await expect(moon).toBeHidden();
    await page.setViewportSize({ width: 390, height: 990 });
    await expect(moon).toBeVisible();
  });

  test("catalog: lake stays behind the tray and a short viewport keeps send reachable", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/dev/ui/templates/conversation?state=new");
    const lake = page.locator('[data-part="lake"]');
    const mascot = page.locator('[data-part="lake-mascot"]');
    const send = page.locator('[data-part="new-composer"] [data-part="send"]');
    await expect(lake).toBeVisible();
    await expect(lake).toHaveCSS("pointer-events", "none");
    await expect(lake).toHaveCSS("animation-name", "none");
    await expect(mascot).toHaveCSS("pointer-events", "none");
    await page.evaluate(() => document.fonts.ready);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(send).toBeInViewport({ ratio: 1 });
      const placement = await mascot.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const tray = el.parentElement
          ?.querySelector('[data-part="composer"]')
          ?.getBoundingClientRect();
        const row = document.querySelector(".cb-agent-row")?.getBoundingClientRect();
        if (!tray || !row) throw new Error("Missing new conversation group");
        return (
          r.left > tray.left &&
          r.right <= tray.right &&
          Math.abs(r.bottom - tray.top) <= 2 &&
          r.top >= row.top
        );
      });
      expect(placement).toBe(true);
      // An on-screen keyboard can leave less height than the centered group needs.
      const input = page.locator(".cb-composer-input");
      await input.focus();
      await page.setViewportSize({ width, height: 340 });
      await expect(input).toBeFocused();
      await expect(send).toBeInViewport({ ratio: 1 });
      const scroll = page.locator(".cb-conv-scroll");
      await expect.poll(() => scroll.evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0);
      await input.blur();
      await scroll.evaluate((e) => {
        e.scrollTop = 0;
      });
      await expect(page.locator('[data-part="greeting"]')).toBeInViewport({ ratio: 1 });
    }
  });
});

test("new chat keeps More on the selected agent's line as the window resizes", async ({ page }) => {
  await page.goto("/dev/ui/templates/conversation?state=new-long");
  const row = page.locator(".cb-agent-row");
  const more = row.locator('[data-part="agent-more"]');
  const selected = row.locator('[aria-pressed="true"]');
  await expect(more).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  let wideCount = 0;
  for (const width of [1440, 840, 600, 390, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(selected).toBeVisible();
    const chips = row.locator('[data-part="agent-chip"]');
    if (width === 390) {
      await expect(chips).toHaveCount(5);
      continue;
    }
    await expect
      .poll(() =>
        row.evaluate(
          (el, { width, wideCount }) => {
            const buttons = Array.from(el.querySelectorAll("button"));
            const count = buttons.length - 1;
            if (count < 1 || count >= 5 || !buttons.at(-1)?.textContent?.endsWith(`+${6 - count}`))
              return false;
            if (width === 600 && count >= wideCount) return false;
            if (width === 1440 && (wideCount ? count !== wideCount : count < 2)) return false;
            const boxes = buttons.map((b) => b.getBoundingClientRect());
            const end =
              el.getBoundingClientRect().right - parseFloat(getComputedStyle(el).paddingRight);
            return boxes.every((b) => b.top === boxes[0]?.top && b.right <= end + 0.5);
          },
          { width, wideCount },
        ),
      )
      .toBe(true);
    if (width === 1440) wideCount = await chips.count();
  }
  await more.press("Enter");
  const search = page.getByRole("combobox");
  await expect(search).toBeFocused();
  await search.press("Escape");
  await expect(more).toBeFocused();
});
