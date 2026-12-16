import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  CSRF,
  composer,
  conversationIdOf,
  createAgent,
  currentOrg,
  designZh,
  eventsOf,
  expectToolStatus,
  openProcessBlocks,
  replies,
  send,
  zh,
} from "./support/chat";
import { signIn } from "./support/sign-in";

/**
 * Conversation permission profiles (spec 2026-11-16-conversation-approval-profiles-design, "UI
 * outline"; API in the permission operation contract, "Root state, API, decisions and replay"),
 * through the composer against the real kernel on the `device-fake` cloud provider: the picker's
 * three rows, persistent selection, explicit Auto confirmation, cloud write scope,
 * one-time command approval and refusal without switching the selected profile.
 */

const p = zh.chat.permission;
const PROFILE = p.profile;

type Permissions = {
  profile: "request-approval" | "approve-for-me" | "full-access";
  revision: number;
  deviceId: string | null;
  consentScope: { deviceId: string; scopeRevision: string } | null;
  availability:
    | { state: "supported"; declarations: { owner: boolean } }
    | { state: "unsupported"; reason: string; cause: { kind: string } }
    | { state: "unprobed"; reason: string };
  outsideSandboxCeiling: boolean;
};

/** The owner's authoritative read of a conversation's permission state. */
async function permissionsOf(page: Page, orgId: string, convId: string): Promise<Permissions> {
  const r = await page.request.get(`/api/v1/orgs/${orgId}/conversations/${convId}/permissions`);
  expect(r.status(), await r.text()).toBe(200);
  return (await r.json()) as Permissions;
}

/** Creates a personal cloud device (the platform's sandbox provider, `device-fake`). */
async function createDevice(page: Page, orgId: string, name: string): Promise<string> {
  const r = await page.request.post(`/api/v1/orgs/${orgId}/devices`, {
    headers: CSRF,
    data: { name },
  });
  expect(r.status(), await r.text()).toBe(201);
  return ((await r.json()) as { device: { id: string } }).device.id;
}

async function deleteDevice(page: Page, orgId: string, id: string): Promise<void> {
  const r = await page.request.delete(`/api/v1/orgs/${orgId}/devices/${id}`, { headers: CSRF });
  expect([202, 404], await r.text()).toContain(r.status());
}

/**
 * Where the e2e kernel's `device-fake` keeps its root: global-setup configures it as
 * `<temp dir>/sandboxes` and writes the greeter package into the same temp dir, the only path
 * of that dir it exports.
 */
const sandboxRoot = (): string =>
  join(dirname(process.env.CAPYBARA_E2E_GREETER_TGZ as string), "sandboxes");

/** The new conversation with `agentId` picked, ready to send. */
async function newChat(page: Page, agentId: string): Promise<void> {
  await page.goto(`/?agent=${agentId}`);
  await expect(page.locator('[data-template="ConversationPage"]')).toBeVisible();
  await expect(composer(page)).toHaveAttribute("aria-placeholder", /^[^—]+$/);
}

/**
 * The composer's mode button, named "Permissions: <profile>" (in the zh copy).
 */
const permissionButton = (page: Page, profile?: string): Locator =>
  page.getByRole("button", {
    name: new RegExp(`^${p.label}: ${profile === undefined ? "" : `${profile}(:|$)`}`),
  });

/** The profile rows of the open mode menu. */
const profileRows = (page: Page): Locator =>
  page.locator('[role="menu"] [data-part="menu-item"][role="menuitemradio"]');

/** A row of the open mode menu (named by its label, then any unavailable tag). */
const row = (page: Page, profile: string): Locator =>
  profileRows(page).filter({ has: page.getByText(profile, { exact: true }) });

/** Picks `name` in the new conversation's device picker. */
async function pickDevice(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: new RegExp(`^${zh.chat.pickDevice}: `) }).click();
  await page.getByRole("menuitemradio", { name, exact: true }).click();
  await expect(
    page.getByRole("button", { name: `${zh.chat.pickDevice}: ${name}`, exact: true }),
  ).toBeVisible();
}

test.describe("permission profiles", () => {
  const devices: { orgId: string; id: string }[] = [];

  test.afterEach(async ({ page }) => {
    for (const d of devices.splice(0)) await deleteDevice(page, d.orgId, d.id);
  });

  test("the picker: three neutral rows, 帮我批准 by default; a change persists; Auto needs its confirmation", async ({
    page,
  }) => {
    await signIn(page);
    const orgId = await currentOrg(page);
    const agentId = await createAgent(page, orgId, "Profiles agent");
    const deviceName = "Profiles device";
    devices.push({ orgId, id: await createDevice(page, orgId, deviceName) });

    // 1. The new conversation: Approve for me is the default, three rows in order with an explanation
    // each, only the selected one checked, all in the same neutral treatment.
    await newChat(page, agentId);
    await pickDevice(page, deviceName);
    await permissionButton(page, PROFILE.approveForMe).click();
    // the head hints the Shift+Tab shortcut
    const shortcut = page.getByRole("menu").locator('[data-part="menu-hint"]');
    await expect(shortcut.getByText(p.modeSwitch, { exact: true })).toBeVisible();
    await expect(shortcut.locator("kbd")).toHaveText(["⇧", "Tab"]);
    const rows = profileRows(page);
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toHaveAccessibleName(PROFILE.requestApproval);
    await expect(rows.nth(1)).toHaveAccessibleName(PROFILE.approveForMe);
    await expect(rows.nth(2)).toHaveAccessibleName(PROFILE.fullAccess);
    await expect(rows.nth(0)).toHaveAccessibleDescription(p.description.requestApproval);
    await expect(rows.nth(1)).toHaveAccessibleDescription(p.description.approveForMe);
    await expect(rows.nth(2)).toHaveAccessibleDescription(p.description.fullAccess);
    for (const [i, checked] of [false, true, false].entries()) {
      await expect(rows.nth(i)).toHaveAttribute("aria-checked", String(checked));
      await expect(rows.nth(i).locator('[data-icon="check"]')).toHaveCount(checked ? 1 : 0);
      await expect(rows.nth(i)).toBeEnabled();
      // no row has a tone of its own (Auto has no accent)
      await expect(rows.nth(i)).not.toHaveAttribute("data-tone", /.+/);
    }
    const colors = await rows.evaluateAll((els) =>
      els.map((el) => {
        const text = el.querySelector(".cb-cmenu-text");
        const icon = el.querySelector('[data-part="icon"]');
        return [
          text ? getComputedStyle(text).color : "",
          icon ? getComputedStyle(icon).color : "",
        ].join("|");
      }),
    );
    expect(new Set(colors).size, colors.join(", ")).toBe(1);

    // 2. Auto only through its confirmation, naming the device and what it is not;
    // canceling keeps Approve for me.
    const fullTitle = new RegExp(`^${p.full.title.replace("{device}", deviceName)}$`);
    await row(page, PROFILE.fullAccess).click();
    let dialog = page.getByRole("dialog", { name: fullTitle });
    await expect(dialog).toBeVisible();
    // the shorter body: commands stay in the sandbox (whether it names running outside the
    // sandbox depends on the device)
    const [bodyStart, bodyEnd] = p.full.body.split("{outside}") as [string, string];
    await expect(dialog).toContainText(bodyStart);
    await expect(dialog).toContainText(bodyEnd);
    await expect(dialog.getByText(p.full.limits, { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: p.full.cancel, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(permissionButton(page, PROFILE.approveForMe)).toBeVisible();

    // Shift+Tab in the composer moves to the next profile: Auto, through its confirmation
    await composer(page).focus();
    await page.keyboard.press("Shift+Tab");
    dialog = page.getByRole("dialog", { name: fullTitle });
    await dialog.getByRole("button", { name: p.full.confirm, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(permissionButton(page, PROFILE.fullAccess)).toBeVisible();

    // The first message carries the consent for the device and scope on display.
    await send(page, "echo:full access");
    await expect(replies(page).last()).toHaveText("full access");
    const fullConv = conversationIdOf(page);
    const full = await permissionsOf(page, orgId, fullConv);
    expect(full.profile).toBe("full-access");
    expect(full.deviceId).toBe(devices[0]?.id);
    expect(full.consentScope?.deviceId).toBe(devices[0]?.id);

    // 3. An existing conversation started on Approve for me: choosing Request approval is saved (a new
    // revision, an event in the log) and read back after a reload.
    await newChat(page, agentId);
    await pickDevice(page, deviceName);
    await expect(permissionButton(page, PROFILE.approveForMe)).toBeVisible();
    await send(page, "echo:first");
    await expect(replies(page).last()).toHaveText("first");
    const convId = conversationIdOf(page);
    const before = await permissionsOf(page, orgId, convId);
    expect(before.profile).toBe("approve-for-me");

    await permissionButton(page, PROFILE.approveForMe).click();
    await expect(row(page, PROFILE.approveForMe)).toHaveAttribute("aria-checked", "true");
    await row(page, PROFILE.requestApproval).click();
    await expect(page.getByText(p.changed)).toBeVisible();
    await expect(permissionButton(page, PROFILE.requestApproval)).toBeVisible();
    const after = await permissionsOf(page, orgId, convId);
    expect(after.profile).toBe("request-approval");
    expect(after.revision).toBe(before.revision + 1);
    const changed = (await eventsOf(page, orgId, convId)).filter(
      (e) => e.type === "permission_profile_changed",
    );
    expect(changed.at(-1)?.payload).toMatchObject({ newProfile: "request-approval" });

    await page.reload();
    await expect(page.locator('[data-template="ConversationPage"]')).toBeVisible();
    await expect(permissionButton(page, PROFILE.requestApproval)).toBeVisible();
    await permissionButton(page, PROFILE.requestApproval).click();
    await expect(row(page, PROFILE.requestApproval)).toHaveAttribute("aria-checked", "true");
    await expect(row(page, PROFILE.approveForMe)).toHaveAttribute("aria-checked", "false");
    await page.keyboard.press("Escape");
  });

  test("请求批准 allows instance writes and waits for approval before a protected command", async ({
    page,
  }) => {
    await signIn(page);
    const orgId = await currentOrg(page);
    const agentId = await createAgent(page, orgId, "Approval agent");
    const deviceName = "Approval device";
    devices.push({ orgId, id: await createDevice(page, orgId, deviceName) });

    await newChat(page, agentId);
    await pickDevice(page, deviceName);
    await permissionButton(page, PROFILE.approveForMe).click();
    await row(page, PROFILE.requestApproval).click();
    await expect(permissionButton(page, PROFILE.requestApproval)).toBeVisible();

    const target = "/tmp/capybara-e2e-note.txt";
    await send(page, `tool:Write:${JSON.stringify({ file_path: target, content: "x" })}`);
    const convId = conversationIdOf(page);
    expect((await permissionsOf(page, orgId, convId)).profile).toBe("request-approval");

    // A cloud device grants writes across its instance, including its temporary directory.
    await expectToolStatus(page, "Write", "done");
    await expect(replies(page).last()).toContainText(`Created ${target} (1 bytes).`);
    const approval = page.locator('[data-role="approval"]');
    await expect(approval).toHaveCount(0);

    // Target the local directory only. A protected branch requires an explicit decision.
    const command = "git push --dry-run . main || echo local-check-complete";
    await send(
      page,
      `tool:Bash:${JSON.stringify({ command, description: "Check a protected branch" })}`,
    );
    await expect(approval).toHaveCount(1);
    const card = approval.getByRole("group", { name: designZh("hitl.command.title") });
    await expect(card).toBeVisible();
    await expect(card.getByText(command).first()).toBeVisible();
    await expectToolStatus(page, "Bash", "pending");
    await card
      .getByRole("button", { name: designZh("hitl.command.allowOnce"), exact: true })
      .click();
    await expectToolStatus(page, "Bash", "done");
    await expect(replies(page).last()).toContainText("local-check-complete");
    // the decided card is a rail step of the (finished, closed) process block
    await openProcessBlocks(page);
    await expect(approval.getByText(designZh("hitl.command.allowedOnce"))).toBeVisible();
  });

  test("a cloud provider refusing the configured network never falls back to 自动模式", async ({
    page,
  }) => {
    await signIn(page);
    const orgId = await currentOrg(page);
    const agentId = await createAgent(page, orgId, "Unrestricted agent");
    const deviceName = "Unrestricted device";
    // device-fake reads this control at create, before it can start any command.
    const refusal = join(sandboxRoot(), "refuse-open-egress");
    const settings = "/api/v1/admin/settings";
    const before = await page.request.get(settings);
    expect(before.status()).toBe(200);
    const original = (await before.json()).devicesNetwork.mode;
    expect(original).toBe("allowlist");
    const setMode = async (mode: "open" | "allowlist") => {
      const saved = await page.request.put(settings, {
        headers: CSRF,
        data: { devicesNetwork: { mode } },
      });
      expect(saved.status()).toBe(200);
      expect((await saved.json()).devicesNetwork.mode).toBe(mode);
    };
    try {
      await setMode("open");
      await writeFile(refusal, "");
      const deviceId = await createDevice(page, orgId, deviceName);
      devices.push({ orgId, id: deviceId });

      // Profiles are available from declarations, without a runtime probe.
      await newChat(page, agentId);
      await pickDevice(page, deviceName);
      await permissionButton(page, PROFILE.approveForMe).click();
      await expect(row(page, PROFILE.requestApproval)).toBeEnabled();
      await expect(page.getByText("Checked when this device starts")).toHaveCount(0);
      await expect(page.getByText(p.notice.runtime)).toHaveCount(0);
      await row(page, PROFILE.requestApproval).click();
      await expect(permissionButton(page, PROFILE.requestApproval)).toBeVisible();

      await send(
        page,
        `tool:Bash:${JSON.stringify({ command: "echo ran", description: "Try the device" })}`,
      );
      const convId = conversationIdOf(page);
      await expectToolStatus(page, "Bash", "failed");
      await expect(replies(page).last()).toContainText(
        "The provider refused open public network access, so nothing ran.",
      );
      await expect(replies(page).last()).not.toHaveText(/\bran\s*$/);
      const view = await permissionsOf(page, orgId, convId);
      expect(view.profile).toBe("request-approval");
      expect(view.availability).toMatchObject({
        state: "supported",
        declarations: { owner: false },
      });
      expect(view.availability).not.toHaveProperty("report");

      await page.reload();
      await expect(page.locator('[data-template="ConversationPage"]')).toBeVisible();
      await permissionButton(page, PROFILE.requestApproval).click();
      await expect(page.getByText(p.notice.runtime)).toHaveCount(0);
      for (const profile of [PROFILE.requestApproval, PROFILE.approveForMe, PROFILE.fullAccess]) {
        await expect(row(page, profile)).toBeEnabled();
      }
      await expect(row(page, PROFILE.requestApproval)).toHaveAttribute("aria-checked", "true");
      await expect(row(page, PROFILE.fullAccess)).toHaveAttribute("aria-checked", "false");
      await page.keyboard.press("Escape");
      await expect(permissionButton(page, PROFILE.requestApproval)).toBeVisible();

      // A new conversation on that device keeps every profile
      // selectable; the default stays Approve for me (selected), never switched to Auto.
      await newChat(page, agentId);
      await pickDevice(page, deviceName);
      await permissionButton(page, PROFILE.approveForMe).click();
      await expect(page.getByText(p.notice.runtime)).toHaveCount(0);
      for (const profile of [PROFILE.requestApproval, PROFILE.approveForMe, PROFILE.fullAccess]) {
        await expect(row(page, profile)).toBeEnabled();
      }
      await expect(row(page, PROFILE.approveForMe)).toHaveAttribute("aria-checked", "true");
      await expect(row(page, PROFILE.fullAccess)).toHaveAttribute("aria-checked", "false");
      await page.keyboard.press("Escape");
      await expect(permissionButton(page, PROFILE.approveForMe)).toBeVisible();
    } finally {
      try {
        await rm(refusal, { force: true });
      } finally {
        await setMode(original);
      }
    }
  });
});
