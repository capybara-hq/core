import { expect, type Page, test } from "@playwright/test";
import {
  animationsDone,
  CSRF,
  composer,
  conversationIdOf,
  createAgent,
  createMcpConnector,
  currentOrg,
  designZh,
  eventsOf,
  expectToolStatus,
  openProcessBlocks,
  replies,
  send,
  toolStep,
  users,
  zh,
} from "./support/chat";
import { signIn } from "./support/sign-in";

/**
 * The anti-goal capabilities of the conversation page (UI refresh spec §2): everything the old page
 * could do still works on the new one. One test per capability group, each with its own agent.
 */

const LONG = "Capybaras are the largest living rodents and very calm swimmers. ".repeat(4).trim();

async function newChat(page: Page, agentId: string) {
  await page.goto(`/?agent=${agentId}`);
  await expect(page.locator('[data-template="ConversationPage"]')).toBeVisible();
  // The agent is picked once the agents list loaded (the composer's placeholder names it).
  await expect(composer(page)).toHaveAttribute("aria-placeholder", /^[^—]+$/);
}

// exact: a stopped run's row is named "… 已停止 …" too
const stopButton = (page: Page) =>
  page.getByRole("button", { name: designZh("composer.stop"), exact: true });
// the page's run state live region (visually hidden, polite)
const runStatus = (page: Page) =>
  page.locator('[data-part="conv-main"] [role="status"][data-part="run-announce"]');

test("a new conversation is created on the first send only; the title is generated; rename", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Cap first send");
  await newChat(page, agentId);
  await expect(composer(page)).toHaveAttribute(
    "aria-placeholder",
    zh.chat.newPlaceholder.replace("{agent}", "Cap first send"),
  );
  // Nothing exists before the first send.
  const before = await page.request.get(`/api/v1/orgs/${orgId}/conversations?agentId=${agentId}`);
  expect(((await before.json()) as { conversations: unknown[] }).conversations).toHaveLength(0);

  await send(page, "echo:hello capybara");
  await expect(replies(page).last()).toHaveText(/hello capybara/);
  const id = conversationIdOf(page);
  const sidebar = page.getByRole("region", { name: "会话" });
  // The title is generated after the first run (model-fake answers "You said: …").
  const title = page.locator('[data-part="title-bar"] [data-part="title"]');
  await expect(title).not.toHaveAttribute("data-untitled", "true", { timeout: 60_000 });
  await expect(sidebar.locator(`a[href$="/chat/${id}"]`)).not.toContainText(
    designZh("sidebar.untitled"),
  );

  // Rename from the title menu: the title bar and the sidebar follow.
  await title.click();
  await page.getByRole("menuitem", { name: zh.chat.rename }).click();
  const dialog = page.getByRole("dialog", { name: designZh("rename.title") });
  await dialog.getByRole("textbox").fill("Quarterly numbers");
  await dialog.getByRole("button", { name: designZh("rename.save") }).click();
  await expect(title).toHaveText("Quarterly numbers");
  await expect(sidebar.locator(`a[href$="/chat/${id}"]`)).toContainText("Quarterly numbers");
});

test("↵ and ⌘↵ / Ctrl+↵ while running send interjections (no queue), placed where taken in, stop", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Cap interject");
  const queuePosts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/queue(\/|$)/.test(new URL(r.url()).pathname))
      queuePosts.push(r.url());
  });
  await newChat(page, agentId);
  await send(page, `slow:500:${LONG}`);
  await expect(page.locator('[data-entry="prose"][data-streaming="true"]')).toBeVisible();
  // the hint says a message reaches the agent at its next step (run input spec §4)
  await expect(composer(page)).toHaveAttribute("aria-placeholder", zh.chat.runningHint);
  // ↵ sends now: in the log at once, pending (待处理) at the bottom until a step takes it in
  await composer(page).fill("echo:now");
  await composer(page).press("Enter");
  await expect(users(page).filter({ hasText: "echo:now" })).toHaveCount(1);
  const now = page.locator('[data-entry="user"]').filter({ hasText: "echo:now" });
  await expect(now).toContainText(zh.chat.interjectionPending);
  // ⌘↵ / Ctrl+↵ sends exactly like ↵ (D2)
  await composer(page).fill("echo:again");
  await composer(page).press("ControlOrMeta+Enter");
  await expect(users(page).filter({ hasText: "echo:again" })).toHaveCount(1);
  // no queue: no leftover bubbles, no queue call
  await expect(page.locator("[data-leftover]")).toHaveCount(0);
  // taken in after the streaming reply: both below it, answered by the step that took them in
  await expect(replies(page).filter({ hasText: /^again$/ })).toHaveCount(1, { timeout: 60_000 });
  await expect(now).not.toContainText(zh.chat.interjectionPending);
  const order = await page
    .locator('[data-entry="user"], [data-entry="prose"]')
    .evaluateAll((els) =>
      els.map((el) =>
        el.getAttribute("data-entry") === "user"
          ? `user:${el.querySelector('[data-part="bubble"]')?.textContent}`
          : `assistant:${el.querySelector('[data-part="prose"]')?.textContent?.trim()}`,
      ),
    );
  expect(order.indexOf(`assistant:${LONG}`)).toBeGreaterThan(0);
  expect(order.indexOf("user:echo:now")).toBeGreaterThan(order.indexOf(`assistant:${LONG}`));
  expect(order.indexOf("user:echo:again")).toBeGreaterThan(order.indexOf("user:echo:now"));
  expect(order.at(-1)).toBe("assistant:again");
  expect(queuePosts).toEqual([]);

  // Stop while running: the stopped run row names who stopped.
  await send(page, `slow:300:${LONG}`);
  await expect(page.locator('[data-entry="prose"][data-streaming="true"]')).toBeVisible();
  await stopButton(page).click();
  await expect(page.locator('[data-run-status="stopped"]')).toHaveCount(1);
  await expect(stopButton(page)).toHaveCount(0);
  await expect(runStatus(page)).toContainText(zh.chat.status.stopped);
});

test("approvals: once / this conversation / always; deny with a reason; stop while waiting", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  await createMcpConnector(page, orgId, "Cap Fixture", "capfix");
  // the connector's tools are on by default (tools default-on)
  const agentId = await createAgent(page, orgId, "Cap approvals");
  const approval = page.locator('[data-role="approval"]');
  const ask = async (id: string) => {
    await send(page, `tool:mcp__capfix__delete_item:{"id":"${id}"}`);
  };

  // Approve for this conversation: the next call in it asks no more.
  await newChat(page, agentId);
  await ask("x1");
  await expect(approval).toHaveCount(1);
  await expect(approval.locator('[data-part="tool-key"]')).toHaveText("mcp__capfix__delete_item");
  await expect(approval.getByText("x1")).toBeVisible();
  await expect(runStatus(page)).toContainText(zh.chat.status.waiting);
  for (const s of ["hitl.approve", "hitl.approveSession", "hitl.approveAlways"]) {
    await expect(approval.getByRole("button", { name: designZh(s), exact: true })).toBeVisible();
  }
  await approval.getByRole("button", { name: designZh("hitl.approveSession") }).click();
  await expect(replies(page).last()).toHaveText(/deleted x1/);
  // the decided card is a rail step of the (finished, closed) process block
  await openProcessBlocks(page);
  await expect(approval.getByText(/批准了/)).toBeVisible();
  await ask("x2");
  await expect(replies(page).last()).toHaveText(/deleted x2/);
  // x2 asked no more: x1's decided card is the conversation's only approval
  await openProcessBlocks(page);
  await expect(approval).toHaveCount(1);

  // Deny with a reason: the model sees it; the row fails.
  await newChat(page, agentId);
  await ask("x3");
  await approval.getByRole("button", { name: designZh("hitl.denyEllipsis") }).click();
  await approval.getByRole("textbox", { name: designZh("hitl.denyReason") }).fill("not today");
  await approval.getByRole("button", { name: designZh("hitl.deny"), exact: true }).click();
  await expectToolStatus(page, "mcp__capfix__delete_item", "failed");
  // the model got the reason: model-fake answers a tool result with its text
  await expect(replies(page).last()).toContainText("Reason: not today");
  await openProcessBlocks(page);
  await expect(approval.getByText(/「not today」/)).toBeVisible();

  // Stop while waiting for an approval.
  await newChat(page, agentId);
  await ask("x4");
  await expect(
    approval.getByRole("button", { name: designZh("hitl.approve"), exact: true }),
  ).toBeVisible();
  await stopButton(page).click();
  await expect(page.locator('[data-run-status="stopped"]')).toHaveCount(1);
  await expect(
    approval.getByRole("button", { name: designZh("hitl.approve"), exact: true }),
  ).toHaveCount(0);

  // Always approve: a new conversation with this agent asks no more.
  await newChat(page, agentId);
  await ask("x5");
  await approval.getByRole("button", { name: designZh("hitl.approveAlways") }).click();
  await expect(replies(page).last()).toHaveText(/deleted x5/);
  await newChat(page, agentId);
  await ask("x6");
  await expect(replies(page).last()).toHaveText(/deleted x6/);
  await expect(approval).toHaveCount(0);
});

test("questions with options and Other; URL elicitation; a connect card", async ({
  page,
  context,
}) => {
  // While window.__holdRunEnd is set, terminal run events from the stream are dropped.
  await page.addInitScript(() => {
    const add = EventSource.prototype.addEventListener;
    EventSource.prototype.addEventListener = function (
      this: EventSource,
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (type !== "event" || typeof listener !== "function") {
        return add.call(this, type, listener, options);
      }
      const wrapped = (e: Event) => {
        const hold = (window as unknown as { __holdRunEnd?: boolean }).__holdRunEnd;
        if (hold) {
          const t = (JSON.parse((e as MessageEvent).data) as { type?: string }).type;
          if (t === "run_finished" || t === "run_failed" || t === "run_aborted") return;
        }
        listener.call(this, e);
      };
      return add.call(this, type, wrapped, options);
    } as typeof EventSource.prototype.addEventListener;
  });
  await signIn(page);
  const orgId = await currentOrg(page);
  await createMcpConnector(page, orgId, "Cap Verify", "capver");
  // A personal-credential connector: created with the creator's token, which is then removed, so
  // the person has not connected it.
  const personal = await createMcpConnector(
    page,
    orgId,
    "Cap Personal",
    "cappers",
    { type: "bearer", ownership: "personal" },
    { token: "t0k" },
  );
  const forget = await page.request.delete(
    `/api/v1/orgs/${orgId}/connectors/${personal}/credentials/me`,
    { headers: CSRF },
  );
  expect(forget.ok(), await forget.text()).toBe(true);
  // both connectors' tools are on by default (tools default-on)
  const agentId = await createAgent(page, orgId, "Cap questions");
  await newChat(page, agentId);
  const question = page.locator('[data-role="question"]');
  const askUser = {
    questions: [
      {
        question: "Which environment?",
        header: "Env",
        multiSelect: false,
        options: [
          { label: "staging", description: "the test one" },
          { label: "prod", description: "the live one" },
        ],
      },
    ],
  };
  await send(page, `tool:AskUserQuestion:${JSON.stringify(askUser)}`);
  await expect(question.getByText("Which environment?")).toBeVisible();
  await question.getByRole("radio", { name: designZh("hitl.other") }).click();
  await question.getByRole("textbox").fill("qa");
  await question.getByRole("button", { name: designZh("hitl.answer") }).click();
  await expect(replies(page).last()).toHaveText(/qa/);
  // the answered card is a rail step of the (finished, closed) process block: it shows only
  // between the answer and the run's end, which model-fake reaches within milliseconds
  await openProcessBlocks(page);
  await expect(question.getByText("qa")).toBeVisible();

  // URL elicitation: the full address, opened in a new window, then "I'm done".
  await send(page, "tool:mcp__capver__verify:{}");
  const url = "https://example.com/verify?token=e2e";
  await expect(question.last().getByRole("link", { name: url })).toBeVisible();
  const popup = context.waitForEvent("page");
  await question
    .last()
    .getByRole("link", { name: designZh("hitl.openLink") })
    .click();
  await (await popup).close();
  // The kernel's URL form asks the person to confirm they finished on the page.
  await question.last().getByRole("switch").click();
  await question
    .last()
    .getByRole("button", { name: designZh("hitl.answer") })
    .click();
  await expect(replies(page).last()).toHaveText(/verify accept/);

  // A connector with personal credentials the person has not given: the connect card. Connect is
  // offered only while the run goes on, and model-fake ends the run within milliseconds, so the
  // page is kept from seeing the run's end (its terminal event is held back) while the test clicks.
  await page.evaluate(() => {
    (window as unknown as { __holdRunEnd: boolean }).__holdRunEnd = true;
  });
  await send(page, "tool:mcp__cappers__verify:{}");
  const connect = page.locator('[data-role="connect"]');
  await expect(connect).toBeVisible();
  await connect.getByRole("button", { name: designZh("hitl.connect") }).click();
  await expect(page).toHaveURL(new RegExp(`/account/connections#connector-${personal}$`));
});

test("reconnect: a stream dropped mid-run reopens from the last seq; nothing arrives twice", async ({
  page,
}) => {
  // Keep each EventSource the page opens, so the test can drop the live one mid-run.
  await page.addInitScript(() => {
    const Native = window.EventSource;
    const all: EventSource[] = [];
    (window as unknown as { __streams: EventSource[] }).__streams = all;
    window.EventSource = class extends Native {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        all.push(this);
      }
    } as typeof EventSource;
  });
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Cap reconnect");
  await newChat(page, agentId);
  await send(page, "echo:first");
  await expect(replies(page).last()).toHaveText("first");
  const opened: string[] = [];
  page.on("request", (r) => {
    if (/\/conversations\/[^/]+\/stream\?/.test(r.url())) opened.push(r.url());
  });
  await send(page, `slow:120:${LONG}`);
  await expect(page.locator('[data-entry="prose"][data-streaming="true"]')).toBeVisible();
  // The next stream request is refused once (an expired session): the reopen fails, the page
  // refreshes the session and reopens again.
  let refused = 0;
  await page.route("**/conversations/*/stream?*", (route) => {
    if (refused === 0) {
      refused += 1;
      return route.fulfill({ status: 401, contentType: "application/json", body: "{}" });
    }
    return route.continue();
  });
  // Drop the live stream: closed, as when the browser gives up (CLOSED), so the page reopens it.
  await page.evaluate(() => {
    const es = (window as unknown as { __streams: EventSource[] }).__streams.at(-1);
    es?.close();
    es?.dispatchEvent(new Event("error"));
  });
  await expect(replies(page).last()).toHaveText(LONG, { timeout: 60_000 });
  expect(refused).toBe(1);
  // Both reopens resumed after the last seq the page had, not from the start.
  const reopens = opened.slice(-2).map((u) => Number(new URL(u).searchParams.get("after")));
  expect(reopens).toHaveLength(2);
  for (const after of reopens) expect(after).toBeGreaterThan(0);
  // Nothing twice: one reply per message, the streamed one complete once.
  await expect(replies(page)).toHaveCount(2);
  await expect(users(page)).toHaveCount(2);
  await send(page, "echo:after the gap");
  await expect(replies(page).last()).toHaveText("after the gap");
  await expect(replies(page)).toHaveCount(3);
});

test("a policy hook: a denied tool row names the extension; a denied run shows the notice", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const kernel = process.env.CAPYBARA_E2E_KERNEL_URL as string;
  const enable = (enabled: boolean) =>
    page.request.put(`/api/v1/orgs/${orgId}/extensions/hooks-probe`, {
      headers: CSRF,
      data: { enabled },
    });
  const probe = (cfg: Record<string, unknown>) =>
    page.request.post(`${kernel}/plugins/hooks-probe/config`, { data: { orgId, ...cfg } });
  expect((await enable(true)).status()).toBe(200);
  try {
    expect((await probe({ denyTools: ["plugin__hooks-probe__probe_echo"] })).ok()).toBe(true);
    // the enabled extension's tool is on by default (tools default-on)
    const agentId = await createAgent(page, orgId, "Cap hooks");
    await newChat(page, agentId);
    await send(page, 'tool:plugin__hooks-probe__probe_echo:{"text":"x"}');
    await expectToolStatus(page, "plugin__hooks-probe__probe_echo", "failed");
    await expect(await toolStep(page, "plugin__hooks-probe__probe_echo")).toContainText(
      "hooks-probe",
    );

    expect((await probe({ denyModel: true })).ok()).toBe(true);
    await send(page, "echo:blocked");
    const notice = page.locator('[data-run-status="failed"]');
    await expect(notice).toContainText(
      zh.errors.run.hook_denied.replace("{plugin}", "hooks-probe"),
    );
  } finally {
    await probe({});
    await enable(false);
  }
});

test("keyboard expansion of long tool output keeps the start readable and collapse reachable", async ({
  page,
}) => {
  await signIn(page);
  const agentId = await createAgent(page, await currentOrg(page), "Keyboard output");
  await page.setViewportSize({ width: 320, height: 844 });
  await newChat(page, agentId);
  await send(
    page,
    `tool:Bash:${JSON.stringify({ command: "seq 1 100", description: "Count to 100" })}`,
  );
  await expectToolStatus(page, "Bash", "done");
  const group = await toolStep(page, "Bash");
  const command = group.getByRole("button", { name: /Count to 100/ });
  if ((await command.getAttribute("aria-expanded")) === "false") await command.press("Enter");
  await animationsDone(group);
  const output = group.locator('[data-part="tool-output"]');
  const fold = output.getByRole("button");
  await fold.press("Enter");
  await expect(output).toBeFocused();
  await expect(output).toBeInViewport();
  await expect(output).toHaveJSProperty("scrollTop", 0);
  await expect
    .poll(() =>
      output.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return document.elementFromPoint(box.left + box.width / 2, box.top + 8) === el;
      }),
    )
    .toBe(true);
  await page.keyboard.press("PageDown");
  await expect.poll(() => output.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press("Tab");
  await expect(fold).toBeFocused();
  await expect(fold).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(fold).toBeFocused();
  await expect(fold).toBeInViewport();
});

test("View all of an archived output; a model switch is logged and used", async ({ page }) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Cap output");
  await newChat(page, agentId);
  await send(
    page,
    `tool:Bash:${JSON.stringify({ command: "seq 1 60000", description: "Count to 60000" })}`,
  );
  await expectToolStatus(page, "Bash", "done");
  const group = await toolStep(page, "Bash");
  await group.getByRole("button", { name: /Count to 60000/ }).click();
  // The detail grows in under `overflow: hidden`: a click on View all before that ends landed on
  // the output text the clipping box's scroll reset moved under the pointer (#638).
  await animationsDone(group);
  await group.getByRole("button", { name: designZh("tool.viewAll") }).click();
  const panel = page.getByRole("complementary", { name: zh.chat.fullOutput });
  await expect(panel.getByText(/^59999$/m)).toBeVisible();
  await expect(page).toHaveURL(/#output=/);

  // Switch to fake-2 in the composer: logged with the next message and used by its run.
  await page.getByRole("button", { name: new RegExp(`^${zh.chat.pickModel}`) }).click();
  await page.getByRole("menuitemradio", { name: /fake-2/ }).click();
  await send(page, "echo:on the other model");
  await expect(replies(page).last()).toHaveText("on the other model");
  const events = await eventsOf(page, orgId, conversationIdOf(page));
  const switched = events.filter((e) => e.type === "model_switched");
  expect(switched).toHaveLength(1);
  expect(switched[0]?.payload).toMatchObject({
    model: { provider: "model-fake", model: "fake-2" },
  });
  const runs = events.filter((e) => e.type === "run_started");
  expect(runs.at(-1)?.payload).toMatchObject({ model: { model: "fake-2" } });
});

test("the shared picker gates a local mode change on owner review and restart (local projection fixture)", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Cap session mode");
  await newChat(page, agentId);
  const picker = page.locator('[data-part="composer"] [data-part="mode-button"]');
  await expect(picker).toHaveCount(1);
  await picker.click();
  await expect(page.getByRole("menuitemradio").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toBeFocused();

  // Core's browser stack has no local agent. Keep the real first send and stream,
  // but project a local session and intercept its switch without touching a device.
  const deviceId = "12345678-1234-1234-1234-123456789012";
  const prefix = `**/api/v1/orgs/${orgId}`;
  const recorded = "只读会话（本地开发工作区）";
  const writable = "允许写入本地开发工作区和可选目录";
  const modes = ["read-only", "full-access"].map((id, index) => ({
    id,
    label: { en: id, zh: index ? writable : recorded },
    launch: { agent: "codex", mode: id },
    policy: {
      tier: index ? "full" : "read-only",
      canSwitch: index === 1,
      requiresOwnerReview: index === 1,
      restarts: true,
    },
  }));
  const target = {
    key: "codex",
    label: { zh: "Codex", en: "Codex" },
    icon: null,
    devices: [
      { deviceId, ready: true, models: [], efforts: [], modes, defaults: { mode: "full-access" } },
    ],
  };
  await page.route(`${prefix}/conversation-targets`, (route) =>
    route.fulfill({ json: { targets: [{ extension: "local-agents", target }] } }),
  );
  const attempts: unknown[] = [];
  await page.route(`${prefix}/conversations/*/local-mode`, async (route) => {
    attempts.push(route.request().postDataJSON());
    await route.fulfill({ status: 409, json: { error: { code: "conflict", message: "pending" } } });
  });
  await page.route(`${prefix}/conversations/*`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    if (body.conversation?.id) {
      if (body.event?.type === "user_message") {
        const { seq } = body.event;
        body.event = {
          ...body.event,
          type: "external_user_message",
          payload: {
            text: route.request().postDataJSON().message.text,
            messageId: "mode-fixture",
            deliverySeq: 1,
            interrupt: false,
          },
        };
        body.events = body.events.map((event: { seq: number }) =>
          event.seq === seq ? body.event : event,
        );
      }
      body.conversation = {
        ...body.conversation,
        kind: "external",
        deviceId,
        agentId: null,
        project: null,
        external: {
          extension: "local-agents",
          targetKey: "codex",
          label: "Codex",
          icon: null,
          state: "idle",
          mode: "read-only",
          modeRevision: 3,
        },
      };
    }
    await route.fulfill({ response, json: body });
  });
  await send(page, "echo:mode");
  await expect(picker).toHaveAccessibleName(`模式: ${recorded}`);
  await expect(page.getByRole("button", { name: zh.owner.switchMode })).toHaveCount(0);
  async function expectRecordedMode() {
    const current = page.getByRole("menuitemradio", { checked: true });
    await expect(current).toBeDisabled();
    await expect(current).toHaveAccessibleName(`${recorded} ${zh.owner.modeUnavailableTag}`);
    await expect(current).toHaveAccessibleDescription(zh.chat.modeTier["read-only"]);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    for (const part of [
      current.getByText(recorded, { exact: true }),
      current.getByText(zh.owner.modeUnavailableTag, { exact: true }),
      current.getByText(zh.chat.modeTier["read-only"], { exact: true }),
      page.getByRole("menuitemradio", { checked: false }).getByText(writable, { exact: true }),
    ]) {
      await expect(part).toBeInViewport();
      const overflow = await part.evaluate((el) => {
        const row = el.closest('[role="menuitemradio"]')?.getBoundingClientRect();
        if (!row) throw new Error("Missing mode row");
        const box = el.getBoundingClientRect();
        return Math.max(
          el.scrollWidth - el.clientWidth,
          row.left - box.left,
          box.right - row.right,
        );
      });
      expect(overflow).toBeLessThanOrEqual(1);
    }
  }

  await picker.click();
  await expectRecordedMode();
  await expect(page.getByText(zh.chat.modeTier.full, { exact: true })).toBeVisible();
  await page.getByText(writable, { exact: true }).click();
  const review = page.getByRole("dialog");
  await expect(review).toContainText(zh.owner.restartSession);
  await expect(review).toContainText(zh.owner.yolo);
  await page.keyboard.press("Escape");
  await expect(review).toHaveCount(0);
  expect(attempts).toEqual([]);
  await picker.click();
  await page.getByText(writable, { exact: true }).click();
  await review.getByRole("button", { name: zh.owner.confirm }).click();
  await expect(page.getByText(zh.owner.waiting)).toBeVisible();
  expect(attempts).toEqual([
    {
      deviceId,
      agent: "codex",
      mode: "full-access",
      root: `~/.capybara/workspace/${deviceId}`,
      expectedRevision: 3,
    },
  ]);
  await expect(picker).toHaveAccessibleName(`模式: ${recorded}`);

  await page.setViewportSize({ width: 320, height: 560 });
  await expect(page.locator(".cb-shell")).toHaveAttribute("data-cap-state", /\bsize=compact\b/);
  await picker.click();
  await expectRecordedMode();
});
