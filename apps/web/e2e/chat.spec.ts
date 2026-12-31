import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import type { ConversationGroupsPage } from "../src/lib/conversations";
import {
  animationsDone,
  composer,
  createAgent,
  currentOrg,
  designZh,
  eventsOf,
  expectToolStatus,
  interject,
  openAgentSection,
  openConversation,
  replies,
  saveSection,
  send,
  startChat,
  toolStep,
  zh,
} from "./support/chat";
import { hydrated } from "./support/nav";
import { selectOption } from "./support/select";
import { signIn } from "./support/sign-in";

const LONG_TEXT = "Capybaras are the largest living rodents and very calm swimmers. "
  .repeat(4)
  .trim();
const SECOND_TEXT = "first answer arrives slowly";

/**
 * The test toolkit's media samples, loaded from source by path (the way global-setup loads the fake
 * servers), so the e2e needs no package dependency for them.
 */
const mediaSamples = fileURLToPath(
  new URL("../../../packages/testing/src/media-samples.ts", import.meta.url),
);

/** A 32 × 32 solid red PNG (one of the samples the fake object store serves back). */
async function solidPng(): Promise<Buffer> {
  const { solidPngBase64 } = (await import(mediaSamples)) as {
    solidPngBase64: (rgb: [number, number, number], size?: number) => string;
  };
  return Buffer.from(solidPngBase64([255, 0, 0], 32), "base64");
}

/** Assistant prose (`data-streaming` on its entry while it streams). */
const assistants = replies;
// exact: a stopped run's row is named "… 已停止 …" too
const stopButton = (page: Page) =>
  page.getByRole("button", { name: designZh("composer.stop"), exact: true });

test("登录 → 新建 agent → 流式回复、停止、插话、刷新后历史完整", async ({ page }) => {
  // 1. 登录（初始化由 setup 项目完成）→ 选当前组织 → 新建 agent（model-fake / fake-1）
  await signIn(page);
  // the home is the new conversation
  await expect(page.locator('[data-template="ConversationPage"]')).toBeVisible();
  // a click before hydration is lost (the link is not wired yet)
  await hydrated(page);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: zh.nav.agents, exact: true })
    .click();
  await expect(page).toHaveURL(/\/agents$/);
  await expect(page.locator('[data-template="ListPage"]')).toBeVisible();
  await page.getByRole("link", { name: zh.agents.new }).click();

  await expect(page.locator('[data-template="FormPage"]')).toBeVisible();
  await page
    .getByRole("textbox", { name: zh.agents.form.nameLabel, exact: true })
    .fill("Echo agent");
  await selectOption(
    page.getByRole("combobox", { name: zh.agents.form.modelLabel, exact: true }),
    "model-fake/fake-1",
  );
  await page.getByRole("button", { name: zh.agents.form.submit }).click();
  // a new agent lands on its page's prompt section (agent profile design §2.4)
  await expect(page).toHaveURL(/\/agents\/[^/?#]+\?s=prompt$/);
  await expect(page.getByRole("heading", { name: "Echo agent" })).toBeVisible();
  await startChat(page, "Echo agent");
  // 2. echo → 页面出现回复（第一条消息才创建会话）
  await send(page, "echo:hello capybara");
  await expect(assistants(page).last()).toHaveText(/hello capybara/);
  await expect(stopButton(page)).toHaveCount(0);
  // The location owns the group. The active link identifies the agent in its description.
  const sidebarConversations = page.getByRole("region", { name: "会话" });
  const conversationId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
  const active = sidebarConversations.locator(`a[href$="/chat/${conversationId}"]`);
  await expect(active).toHaveAttribute("aria-current", "page");
  await expect(active).toHaveAccessibleDescription(/^Echo agent · /);
  const location = sidebarConversations.locator(".cb-sidebar-group").filter({
    has: page.locator(`a[href$="/chat/${conversationId}"]`),
  });
  const heading = location.locator('[data-part="group-label"]');
  await expect(heading).toBeVisible();
  const groups = await page.request.get(
    `/api/v1/orgs/${await currentOrg(page)}/conversations/groups`,
  );
  expect(groups.ok()).toBe(true);
  const { location: binding } =
    ((await groups.json()) as ConversationGroupsPage).groups.find((group) =>
      group.conversations.some((row) => row.id === conversationId),
    ) ?? {};
  if (binding?.kind !== "device") throw new Error("Expected the default device group");
  await expect(heading).toHaveAccessibleName(binding.deviceName ?? zh.devices.personal);

  // 3. slow 长文本：流式草稿逐步出现，运行中点「停止」→「已停止」，部分文本保留
  await send(page, `slow:300:${LONG_TEXT}`);
  const draft = page.locator('[data-entry="prose"][data-streaming="true"] [data-part="prose"]');
  await expect(draft).toHaveText(/.{8,}/);
  const early = (await draft.textContent()) ?? "";
  await expect(draft).not.toHaveText(early); // 继续增长：逐步出现
  // 运行中「发送」变成「停止」
  await stopButton(page).click();
  const stopped = page.locator('[data-run-status="stopped"]');
  await expect(stopped).toHaveCount(1);
  const partial = ((await assistants(page).last().textContent()) ?? "").trim();
  expect(partial.length).toBeGreaterThan(0);
  expect(partial.length).toBeLessThan(LONG_TEXT.length);
  expect(LONG_TEXT.startsWith(partial)).toBe(true);
  await expect(stopButton(page)).toHaveCount(0);

  // 4. slow 回复进行中插话（↵ 与 ⌘↵ 相同，没有队列）：两条都得到回复，插话排在它被接收的位置，
  // 即第一条回复之后（run input spec D4）
  await send(page, `slow:200:${SECOND_TEXT}`);
  // Interject only once the first step's model call has read the message: its reply is streaming
  // or already in. The streaming draft alone lives about a second (7 chunks, 200 ms apart) and a
  // busy CI browser can render the first reply only after it is complete (#616); either way the
  // interjection lands after the first reply, which is what the assertions below check.
  await expect(
    draft
      .or(assistants(page).filter({ hasText: SECOND_TEXT }))
      .filter({ hasText: /.+/ })
      .first(),
  ).toBeVisible();
  await expect(composer(page)).toBeEnabled();
  await interject(page, "echo:interject");
  await expect(assistants(page).filter({ hasText: SECOND_TEXT })).toHaveCount(1);
  await expect(assistants(page).filter({ hasText: /^.*interject$/ })).toHaveCount(1);
  await expect(stopButton(page)).toHaveCount(0);
  await expect(page.locator('[data-streaming="true"]')).toHaveCount(0);

  const snapshot = async () =>
    page
      .locator('[data-entry="user"], [data-entry="prose"]')
      .evaluateAll((els) =>
        els.map((el) =>
          el.getAttribute("data-entry") === "user"
            ? `user:${el.querySelector('[data-part="bubble"]')?.textContent}`
            : `assistant:${el.querySelector('[data-part="prose"]')?.textContent?.trim()}`,
        ),
      );
  const before = await snapshot();
  const firstIdx = before.indexOf(`assistant:${SECOND_TEXT}`);
  const interjectIdx = before.indexOf("assistant:interject");
  expect(firstIdx).toBeGreaterThanOrEqual(0);
  expect(interjectIdx).toBeGreaterThan(firstIdx);

  // 5. 刷新 → 历史完整（含「已停止」分隔线）
  await page.reload();
  await expect(assistants(page)).toHaveCount(
    before.filter((s) => s.startsWith("assistant:")).length,
  );
  expect(await snapshot()).toEqual(before);
  await expect(stopped).toHaveCount(1);
  expect(before).toEqual([
    "user:echo:hello capybara",
    "assistant:hello capybara",
    `user:slow:300:${LONG_TEXT}`,
    `assistant:${partial}`,
    `user:slow:200:${SECOND_TEXT}`,
    `assistant:${SECOND_TEXT}`,
    "user:echo:interject",
    "assistant:interject",
  ]);

  // 6. 按模型声明设置参数（agent 页面的「模型」分组）：model-fake.style = shout → 回复为大写
  await page.goto("/agents");
  await page.getByRole("link", { name: zh.agents.new }).click();
  await page
    .getByRole("textbox", { name: zh.agents.form.nameLabel, exact: true })
    .fill("Shout agent");
  await selectOption(
    page.getByRole("combobox", { name: zh.agents.form.modelLabel, exact: true }),
    "model-fake/fake-1",
  );
  await page.getByRole("button", { name: zh.agents.form.submit }).click();
  await expect(page).toHaveURL(/\/agents\/[^/?#]+\?s=prompt$/);
  await openAgentSection(page, "model");
  const params = page.getByRole("region", { name: zh.agents.form.modelParamsTitle, exact: true });
  // 文案来自插件声明（zh）
  await selectOption(params.getByRole("combobox", { name: "回复风格" }), "shout");
  await saveSection(page);
  await startChat(page, "Shout agent");
  await send(page, "echo:quiet please");
  await expect(assistants(page).last()).toHaveText("QUIET PLEASE");

  // 7. 未匹配的路径：HTTP 404，App Shell 内的 StatusPage 404
  const missing = await page.goto("/nope");
  expect(missing?.status()).toBe(404);
  await expect(page.locator('[data-template="StatusPage"][data-kind="404"]')).toBeVisible();
  await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible();
  // the status title (h2), not the page header's h1 of the same text
  await expect(
    page
      .locator('[data-template="StatusPage"]')
      .getByRole("heading", { level: 2, name: zh.notFound.title }),
  ).toBeVisible();

  // 8. A missing object (a conversation that does not exist) is the not-found state inside the
  //    App Shell with HTTP 200 (web query cache spec §3.3); only an unknown route is a 404
  const gone = await page.goto("/chat/00000000-0000-4000-8000-000000000000");
  expect(gone?.status()).toBe(200);
  await expect(page.locator('[data-template="StatusPage"][data-kind="404"]')).toBeVisible();
  await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible();
});

async function runBash(page: Page, command: string, description: string, turn: number) {
  await send(page, `tool:Bash:${JSON.stringify({ command, description })}`);
  // The previous turn's completed call can still be the latest while this one starts.
  await expect(assistants(page)).toHaveCount(turn);
  await expectToolStatus(page, "Bash", "done");
  const group = await toolStep(page, "Bash");
  const line = group.getByRole("button", { name: new RegExp(description) });
  if ((await line.getAttribute("aria-expanded")) === "false") await line.press("Enter");
  await animationsDone(group);
  return group;
}

// A new conversation can reuse an existing device. These seq fixtures always start at 1,
// so the event (including an archive preview) must start with the numbers or a startup notice.
function sequencePrefix(raw: string): string {
  if (raw.startsWith("1\n2\n3\n")) return "";
  const match = /^(Device started [^\n]+working directory is [^\n]+\n\n)1\n2\n3\n/.exec(raw);
  if (!match?.[1]) throw new Error("Unexpected sequence prefix");
  return match[1];
}

test("Bash folds only the body and copies the original result", async ({ page }) => {
  await signIn(page);
  const org = await currentOrg(page);
  const agent = await createAgent(page, org, "Bash previews");
  const id = await openConversation(page, org, agent);
  let copied = "";
  await page.exposeFunction("captureOutput", (text: string) => {
    copied = text;
  });
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: Reflect.get(window, "captureOutput") },
    });
  });
  const body = Array.from({ length: 100 }, (_, i) => i + 1).join("\n");
  for (const turn of [1, 2]) {
    const group = await runBash(page, "seq 1 100", `Count on turn ${turn}`, turn);
    const output = group.locator('[data-part="tool-output"]');
    const fold = output.getByRole("button");
    await expect(fold).toHaveAccessibleName(designZh("tool.showLines").replace("{n}", "94"));
    expect(await fold.evaluate((el) => el.previousSibling?.textContent)).toBe("1\n2\n3");
    expect(await fold.evaluate((el) => el.nextSibling?.textContent)).toBe("98\n99\n100");
    await expect(group.locator('[data-part="tool-exit"]')).toHaveText(
      designZh("tool.exitCode").replace("{code}", "0"),
    );
    const events = await eventsOf(page, org, id);
    const raw = events.filter((e) => e.type === "tool_result").at(-1)?.payload.content;
    if (typeof raw !== "string") throw new Error("Missing Bash result");
    const prefix = sequencePrefix(raw);
    expect(raw).toBe(`${prefix}${body}\n[exit code: 0]`);
    if (prefix) {
      await expect(group.getByText(prefix.slice(0, -2), { exact: true })).toBeVisible();
    } else {
      await expect(group).not.toContainText("Device started");
    }
    copied = "";
    await group.getByRole("button", { name: designZh("tool.copyOutput") }).click();
    await expect.poll(() => copied).toBe(raw);
    await fold.press("Enter");
    await expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(await output.evaluate((el) => el.firstChild?.textContent)).toBe(body);
    await fold.press("Enter");
    await expect(fold).toHaveAttribute("aria-expanded", "false");
  }
  const group = await runBash(page, "echo '[exit code: 0]'", "Print a literal marker", 3);
  await expect(group.locator('[data-part="tool-output"]')).toHaveText("[exit code: 0]");
});

test("Bash retains the partial copy warning and retries the full archive", async ({ page }) => {
  await signIn(page);
  const org = await currentOrg(page);
  const agent = await createAgent(page, org, "Bash archive");
  const id = await openConversation(page, org, agent);
  const group = await runBash(page, "seq 1 60000", "Count to 60000", 1);
  await expect(group.getByRole("button", { name: designZh("tool.copyPartial") })).toBeVisible();
  // A 404 avoids automatic retries. Leave the separate size request (?limit=1) alone.
  await page.route(
    /\/outputs\/[^/?]+$/,
    (route) => route.fulfill({ status: 404, json: { code: "conversation.output_not_found" } }),
    { times: 1 },
  );
  await group.getByRole("button", { name: designZh("tool.viewAll") }).click();
  const panel = page.getByRole("complementary", { name: zh.chat.fullOutput });
  await panel.getByRole("button", { name: designZh("conv.retry") }).click();
  const text = panel.locator('[data-part="preview-text"]');
  await expect(text).toBeVisible();
  const body = Array.from({ length: 60000 }, (_, i) => i + 1).join("\n");
  const events = await eventsOf(page, org, id);
  const raw = events.find((e) => e.type === "tool_result")?.payload.content;
  if (typeof raw !== "string") throw new Error("Missing archive preview");
  expect(await text.textContent()).toBe(`${sequencePrefix(raw)}${body}\n[exit code: 0]`);
  await expect(panel.locator('[data-part="preview-note"]')).toHaveCount(0);
});

test("image viewer: a thumbnail click opens it in the page and Escape returns the focus", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Zoom agent");
  await openConversation(page, orgId, agentId);
  // Upload a PNG and send it: the kernel logs the attachment block (name and size)
  const png = await solidPng();
  await page.locator('input[type="file"]').setInputFiles({
    name: "zoom.png",
    mimeType: "image/png",
    buffer: png,
  });
  const strip = page.getByRole("group", { name: zh.chat.files });
  await expect(strip.getByRole("progressbar")).toHaveCount(0);
  await composer(page).fill("media:");
  await composer(page).press("Enter");

  const user = page.locator('[data-entry="user"]').filter({ hasText: "media:" });
  const thumb = user.getByRole("button", { name: "zoom.png" });
  await expect(thumb.locator("img")).toBeVisible();
  await thumb.click();

  // The viewer: a dialog named by the image (loaded through the download 302), its size, the
  // download and open-in-new-tab actions; no new tab opens by itself.
  const dialog = page.getByRole("dialog", { name: "zoom.png" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/^\d+(\.\d+)? (B|KB|MB)$/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: designZh("files.download") })).toBeVisible();
  await expect(dialog.getByRole("button", { name: designZh("viewer.openInNewTab") })).toBeVisible();
  await expect
    .poll(() =>
      dialog.locator("img").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth),
    )
    .toBe(32);

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(thumb).toBeFocused();
});

test("a failed compaction leaves the usage panel and retry action in place", async ({ page }) => {
  await signIn(page);
  const org = await currentOrg(page);
  const agent = await createAgent(page, org, "Compaction retry");
  const id = await openConversation(page, org, agent);
  await send(page, "echo:check usage");
  await expect(page.locator('[data-run-status="ok"] [data-part="run-row"]')).toBeVisible();
  await page.route(`**/api/v1/orgs/${org}/conversations/${id}/compact`, (route) =>
    route.abort("failed"),
  );
  await page.locator(".cb-composer-usage").press("Enter");
  const panel = page.locator('[data-part="composer-usage-details"]');
  const action = panel.getByRole("button", { name: designZh("composer.compactNow") });
  await expect(action).toBeInViewport();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const geometry = () =>
    panel.evaluate((el) => {
      const button = el.querySelector("button");
      if (!button) throw new Error("Missing compaction action");
      const rect = el.getBoundingClientRect();
      return {
        x: rect.x,
        y: rect.y,
        height: rect.height,
        actionTop: button.getBoundingClientRect().top,
      };
    });
  const before = await geometry();
  await action.press("Enter");
  await expect(panel.getByRole("alert")).toHaveText(designZh("composer.compactFailed"));
  await expect(action).toBeFocused();
  expect(await geometry()).toEqual(before);
});

test.describe("touch compaction", () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 540 }, reducedMotion: "reduce" });

  test("the dense action keeps a full touch target above and below its visible border", async ({
    page,
  }) => {
    await signIn(page);
    const org = await currentOrg(page);
    const agent = await createAgent(page, org, "Touch compaction");
    const id = await openConversation(page, org, agent);
    await composer(page).fill("echo:usage check");
    await page.getByRole("button", { name: designZh("composer.send"), exact: true }).tap();
    await expect(page.locator('[data-run-status="ok"] [data-part="run-row"]')).toBeVisible();
    await page.route(`**/api/v1/orgs/${org}/conversations/${id}/compact`, (route) =>
      route.abort("failed"),
    );
    // Let model-fake's suggestion add its row before Playwright measures the tap coordinates.
    await expect(page.locator('[data-part="composer-suggestion-use"]')).toBeVisible();
    await page.locator(".cb-composer-usage").tap();
    const panel = page.locator('[data-part="composer-usage-details"]');
    const action = panel.getByRole("button", { name: designZh("composer.compactNow") });
    await expect(action).toBeInViewport({ ratio: 1 });
    await expect(action).toHaveCSS("height", "32px");
    await expect
      .poll(() =>
        action.evaluate((el) => {
          const box = el.getBoundingClientRect();
          return [-21, 21].every((offset) =>
            el.contains(
              document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2 + offset),
            ),
          );
        }),
      )
      .toBe(true);
    const box = await action.boundingBox();
    if (!box) throw new Error("Missing compaction action");
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2 + 21);
    await expect(panel.getByRole("alert")).toHaveText(designZh("composer.compactFailed"));
    await expect(action).toBeEnabled();
  });
});

test("completed reply shares a stable footer with its usage popover", async ({ page, context }) => {
  await signIn(page);
  const org = await currentOrg(page);
  const agent = await createAgent(page, org, "Reply footer");
  await openConversation(page, org, agent);
  await send(page, "echo:hello footer");
  const reply = page.locator('[data-part="reply"]');
  const actions = reply.locator('[data-part="reply-actions"]');
  const copy = actions.locator('[data-part="reply-copy"]');
  const run = page.locator('[data-run-status="ok"] [data-part="run-row"]');
  await expect(run).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await expect(actions).toHaveCSS("opacity", "0");
  const before = await run.boundingBox();
  await reply.hover();
  await expect(actions).toHaveCSS("opacity", "1");
  const row = await run.boundingBox();
  const button = await copy.boundingBox();
  const time = await actions.locator("time").boundingBox();
  if (!row || !button || !time) throw new Error("Missing reply footer");
  expect(row).toEqual(before);
  expect(row.y + row.height / 2).toBeCloseTo(button.y + button.height / 2, 0);
  expect(row.x + row.width).toBeLessThanOrEqual(time.x);
  expect(button.x - time.x - time.width).toBeCloseTo(4, 0);
  await context.grantPermissions(["clipboard-write"], { origin: new URL(page.url()).origin });
  const usage = run.getByRole("button");
  await usage.click();
  const detail = page.locator('[data-part="run-usage"]');
  await expect(detail).toBeVisible();
  await expect(usage).toHaveAttribute("aria-expanded", "true");
  expect(await run.boundingBox()).toEqual(before);
  await page.keyboard.press("Escape");
  await expect(detail).toHaveCount(0);
  await expect(usage).toBeFocused();
  await copy.hover();
  await expect(actions).toHaveCSS("opacity", "1");
  await copy.click();
  await expect(copy).toHaveAccessibleName(designZh("copy.copied"));
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect
      .poll(async () => {
        const clock = await actions.locator("time").boundingBox();
        const target = await usage.boundingBox();
        const summary = await run.boundingBox();
        const action = await copy.boundingBox();
        if (!clock || !target || !summary || !action) return false;
        return (
          action.height === button.height &&
          target.height === row.height &&
          Math.abs(target.y + target.height / 2 - action.y - action.height / 2) < 1 &&
          summary.x + summary.width <= clock.x
        );
      })
      .toBe(true);
    await usage.click();
    await expect(detail).toBeInViewport({ ratio: 1 });
    await expect(usage).toHaveCSS("height", "28px");
    await expect(usage).toHaveAttribute("data-state", "open");
    await usage.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
    });
    await expect(usage).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    expect(await usage.evaluate((el) => getComputedStyle(el, "::after").height)).toBe("22px");
    await page.keyboard.press("Escape");
    await expect(usage).toBeFocused();
  }
});

for (const touch of [false, true]) {
  test.describe(touch ? "touch" : "mouse", () => {
    test.use({ hasTouch: touch });
    test("a virtualized process keeps its left hover inset on the reading axis", async ({
      page,
    }) => {
      await signIn(page);
      const org = await currentOrg(page);
      const agent = await createAgent(page, org, "Process inset");
      await openConversation(page, org, agent);
      if (touch) {
        await composer(page).fill("tool:TaskList:{}");
        await page.locator('[data-part="send"]').tap();
      } else {
        await send(page, "tool:TaskList:{}");
      }
      const entry = page.locator('[data-entry="process"]');
      await expect(entry).toHaveCSS("content-visibility", "auto");
      const head = entry.locator(".cb-process-head button.cb-tool-line");
      await expect(head).toBeVisible();
      await head.hover({ position: { x: 2, y: 12 } });
      await expect
        .poll(() =>
          head.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(r.left + 2, r.top + 12));
          }),
        )
        .toBe(true);
      if (!touch) {
        const highlight = await head.evaluate((el) => {
          const style = getComputedStyle(el, "::before");
          return {
            inset: [style.marginInlineStart, style.marginInlineEnd],
            color: style.backgroundColor,
          };
        });
        expect(highlight.inset).toEqual(["4px", "4px"]);
        expect(highlight.color).not.toBe("rgba(0, 0, 0, 0)");
        await expect(head).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      }
      const chips = head.locator(".cb-process-chips");
      const before = await chips.boundingBox();
      await head.click();
      expect(await chips.boundingBox()).toEqual(before);

      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator(".cb-shell")).toHaveAttribute(
        "data-cap-state",
        /(?:^|\s)size=compact(?:\s|$)/,
      );
      const step = entry.locator(".cb-rail-body button.cb-tool-line").first();
      await expect(step).toBeVisible();
      const usage = page.locator("button.cb-run-total").last();
      await expect(usage).toHaveCSS("height", touch ? "44px" : "28px");
      await expect(head).toHaveCSS("height", touch ? "44px" : "28px");
      // A resize can shift the entire process between separate Playwright reads.
      const { icon, line, parent } = await entry.evaluate((root) => {
        function center(selector: string) {
          const rect = root.querySelector(selector)?.getBoundingClientRect();
          if (!rect?.width || !rect.height) throw new Error(`Missing geometry for ${selector}`);
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
        return {
          icon: center('[data-part="rail-gutter"]'),
          line: center(".cb-rail-body button.cb-tool-line"),
          parent: center(".cb-process-head button.cb-tool-line .cb-process-chips .cb-process-chip"),
        };
      });
      expect(icon.y).toBeCloseTo(line.y, 0);
      expect(icon.x).toBeCloseTo(parent.x, 0);
      if (touch) {
        expect(await head.evaluate((el) => getComputedStyle(el, "::after").height)).toBe("34px");
      } else {
        await head.focus();
        await page.keyboard.press("Enter");
        await expect(head).toHaveCSS("outline-offset", "-1px");
      }
    });
  });
}
