import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { createAgent } from "./support/chat";
import { hydrated } from "./support/nav";
import { signIn } from "./support/sign-in";

/**
 * "Ask to turn on" from the model picker (org-usable spec "Members and guests"): a member sees a
 * model the org turned off as an unavailable row, asks for it, sees the pending state; an org admin
 * approves it in the inbox in another browser context; the member's picker, still open, offers the
 * model without a reopen or a reload (the account invalidation stream's `requests` and
 * `capabilities` hints, spec 2026-12-04 §8).
 */

const zh = JSON.parse(
  readFileSync(new URL("../messages/zh.json", import.meta.url), "utf8"),
) as typeof import("../messages/zh.json");

const CSRF = { "X-Capybara-Csrf": "1" };
/** The model the org turns off (the e2e model-fake lists fake-1 and fake-2). */
const MODEL = "fake-2";

const currentOrg = async (page: Page): Promise<string> => {
  const me = await page.request.get("/api/v1/me");
  return ((await me.json()) as { currentOrgId: string }).currentOrgId;
};

/** Opens the composer's model picker (its button reads "<pickModel>: <model> · <effort>"). */
async function openModelPicker(page: Page) {
  await page
    .getByRole("button", { name: new RegExp(`^${zh.chat.pickModel}: `) })
    .first()
    .click();
  return page.getByRole("menu");
}

test("member asks to turn on an off model -> the admin approves in the inbox -> the member's picker offers it", async ({
  page,
  browser,
}) => {
  const run = Date.now().toString(36);
  await signIn(page);
  const orgId = await currentOrg(page);
  const off = await page.request.patch(`/api/v1/orgs/${orgId}/models/model-fake/disabled`, {
    headers: CSRF,
    data: { disable: [MODEL], enable: [] },
  });
  expect(off.status(), await off.text()).toBe(200);

  try {
    const invite = await page.request.post(`/api/v1/orgs/${orgId}/invitations`, {
      headers: CSRF,
      data: { role: "member", expiresInHours: 24 },
    });
    expect(invite.status(), await invite.text()).toBe(201);
    const { token } = (await invite.json()) as { token: string };
    const other = await browser.newContext({
      baseURL: process.env.CAPYBARA_E2E_BASE_URL as string,
    });
    try {
      const accept = await other.request.post(`/api/v1/invitations/${token}/accept`, {
        headers: CSRF,
        data: {
          login: `ask-member-${run}`,
          password: "member-password-123",
          displayName: `Ask ${run}`,
        },
      });
      expect(accept.status(), await accept.text()).toBeLessThan(300);
      const member = await other.newPage();
      await createAgent(member, orgId, `Ask agent ${run}`);

      // 1. the member's picker: the off model is a row with its status and the ask, never a choice
      await member.goto("/");
      await hydrated(member);
      let menu = await openModelPicker(member);
      await expect(menu.getByRole("menuitemradio", { name: MODEL })).toHaveCount(0);
      // named by what it does, like the phone sheet's button
      const row = menu.getByRole("menuitem", { name: `${zh.enableAsk.ask} · ${MODEL}` });
      await expect(row).toContainText(zh.enableAsk.off);
      await expect(row).toContainText(zh.enableAsk.ask);
      await row.click();
      await expect(member.getByText(zh.enableAsk.pending).first()).toBeVisible();

      // 2. opened again: the request is with the admins, the row has no ask; the picker stays open
      menu = await openModelPicker(member);
      const sent = menu.getByRole("menuitem", { name: `${MODEL} · ${zh.enableAsk.pending}` });
      await expect(sent).toContainText(zh.enableAsk.pending);
      await expect(sent).toHaveAttribute("data-disabled", "");

      // 3. the admin approves the request from the inbox
      await page.goto("/inbox");
      const list = page.getByRole("list", { name: zh.inbox.listLabel });
      await list.getByText(MODEL).first().click();
      await page.getByRole("button", { name: zh.catalog.inbox.approve, exact: true }).click();
      await expect(list.getByText(MODEL)).toHaveCount(0);

      // 4. the member's open picker updates live: the model is a choice now, with no reopen and no
      // reload (the models read has no poll, so only the stream's hint refreshes it in time)
      await expect(menu.getByRole("menuitemradio", { name: MODEL })).toBeVisible();
      await expect(menu.getByRole("menuitem", { name: new RegExp(MODEL) })).toHaveCount(0);
    } finally {
      await other.close();
    }
  } finally {
    // the approval turned it on; make sure it is on for the other specs either way
    await page.request.patch(`/api/v1/orgs/${orgId}/models/model-fake/disabled`, {
      headers: CSRF,
      data: { disable: [], enable: [MODEL] },
    });
  }
});
