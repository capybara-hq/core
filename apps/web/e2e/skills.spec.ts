import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import {
  composer,
  designZh,
  expectToolStatus,
  newAgent,
  openAgentSection,
  saveSection,
  startChat,
  toolStep,
} from "./support/chat";
import { hydrated } from "./support/nav";
import { signIn } from "./support/sign-in";

/** 界面文案取自 zh 文案文件，避免与实现重复硬编码。 */
const zh = JSON.parse(
  readFileSync(new URL("../messages/zh.json", import.meta.url), "utf8"),
) as typeof import("../messages/zh.json");

/** 内核要求非安全方法带的 CSRF 头。 */
const CSRF = { "X-Capybara-Csrf": "1" };
/**
 * A titled subsection of the agent page's skills card (org skills / written by the agent):
 * the region holding its level-3 heading, not the card around it (which has the level-2 heading).
 */
const skillsRegion = (page: Page, title: string) =>
  page
    .getByRole("region")
    .filter({ has: page.getByRole("heading", { level: 3, name: title, exact: true }) })
    .filter({ hasNot: page.getByRole("heading", { level: 2 }) });
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

async function currentOrg(page: Page): Promise<string> {
  let orgId: string | null = null;
  await expect
    .poll(async () => {
      const me = await page.request.get("/api/v1/me");
      orgId = me.ok() ? ((await me.json()) as { currentOrgId: string | null }).currentOrgId : null;
      return orgId;
    })
    .not.toBeNull();
  return orgId as unknown as string;
}

// ---- 最小的 zip（stored，不压缩）：只用于构造测试技能包 ----

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const x of b) c = (CRC_TABLE[(c ^ x) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const fname = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(fname.length, 26);
    locals.push(local, fname, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // Unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(fname.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, fname);
    offset += 30 + fname.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

async function skillLibraryUploadInput(page: Page) {
  await page.goto("/skills");
  await expect(page.locator('[data-template="ListPage"]')).toBeVisible();
  // The server renders the upload button before React attaches its click handler.
  await hydrated(page);
  await page.getByRole("button", { name: zh.skills.upload.open }).first().click();
  const dialog = page.getByRole("dialog", { name: zh.skills.upload.title });
  await expect(dialog.getByText(zh.skills.upload.layoutHint)).toBeVisible();
  return dialog.locator('input[type="file"]');
}

const SKILL = "e2e-notes";

test("an admin uploads a skill package, on for a new agent by default; the Skill timeline names the skill and version", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);

  // Upload a zip with an outer folder, then find the new skill in the library.
  const uploadInput = await skillLibraryUploadInput(page);
  const zip = makeZip({
    "e2e-notes-main/SKILL.md": `---\nname: ${SKILL}\ndescription: Write notes in the house style.\n---\n# Notes\n\nUse short lines.\n`,
    "e2e-notes-main/ref/style.md": "short lines\n",
  });
  await uploadInput.setInputFiles({
    name: "e2e-notes-main.zip",
    mimeType: "application/zip",
    buffer: zip,
  });
  await expect(page.getByText(fill(zh.skills.upload.created, { name: SKILL }))).toBeVisible();
  const table = page.getByRole("list", { name: zh.skills.listLabel });
  await table.getByText(SKILL, { exact: true }).click();

  // 2. 详情：SKILL.md 正文按纯文本显示
  await expect(page).toHaveURL(/\/skills\/[^/]+$/);
  // scoped to the code block: a dev-mode error overlay carries a `pre` of its own
  await expect(page.getByRole("figure", { name: "SKILL.md" }).locator("pre")).toContainText(
    "# Notes",
  );

  // 3. A new agent has the org's skills on by default; unticking one writes disabledSkills,
  // ticking it again clears it
  await newAgent(page, "Skill agent");
  await openAgentSection(page, "skills");
  const group = skillsRegion(page, zh.agents.form.orgSkillsLabel);
  const box = group.getByRole("checkbox", { name: new RegExp(SKILL) });
  await expect(box).toBeChecked();
  await box.uncheck();
  await saveSection(page);

  type Listed = {
    agents: { id: string; definition: { name: string; disabledSkills?: unknown[] } }[];
  };
  const read = async () =>
    ((await (await page.request.get(`/api/v1/orgs/${orgId}/agents`)).json()) as Listed).agents.find(
      (a) => a.definition.name === "Skill agent",
    );
  const agent = await read();
  expect(agent?.definition.disabledSkills).toEqual([
    { kind: "skill", skillId: expect.any(String) },
  ]);
  // the agent page shows it off after a reload, and it goes back on
  await page.goto(`/agents/${agent?.id}?s=skills`);
  await page.reload();
  const again = skillsRegion(page, zh.agents.form.orgSkillsLabel).getByRole("checkbox", {
    name: new RegExp(SKILL),
  });
  await expect(again).not.toBeChecked();
  await again.check();
  await saveSection(page);
  await expect.poll(async () => (await read())?.definition.disabledSkills).toEqual([]);

  // 4. 对话：model-fake 按脚本调用 Skill，时间线显示工具给的中文摘要
  const conv = await page.request.post(`/api/v1/orgs/${orgId}/conversations`, {
    headers: CSRF,
    data: { agentId: agent?.id },
  });
  expect(conv.status(), await conv.text()).toBe(201);
  const convId = ((await conv.json()) as { conversation: { id: string } }).conversation.id;
  await page.goto(`/chat/${convId}`);
  const input = composer(page);
  await input.fill(`tool:Skill:${JSON.stringify({ skill: SKILL })}`);
  await input.press("Enter");
  await expectToolStatus(page, "Skill", "done");
  await expect(await toolStep(page, "Skill")).toContainText(`加载技能 ${SKILL}（版本 1）`);
});

test("the owner uploads a skill package on the agent page and shares it with the org", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const base = `/api/v1/orgs/${orgId}`;
  const created = await page.request.post(`${base}/agents`, {
    headers: CSRF,
    data: {
      definition: {
        name: "Skill owner",
        instructions: "Use skills.",
        model: { provider: "model-fake", model: "fake-1" },
      },
      visibility: "org",
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const agentId = ((await created.json()) as { agent: { id: string } }).agent.id;

  // 1. The owner uploads a zip in the agent's own skills region
  await page.goto(`/agents/${agentId}?s=skills`);
  const own = skillsRegion(page, zh.agents.form.ownSkillsLabel);
  await own.getByRole("button", { name: zh.agents.form.uploadSkill }).click();
  const zip = makeZip({
    "SKILL.md": "---\nname: team-glossary\ndescription: Use for team terms.\n---\n# Glossary\n",
    "terms.md": "capybara: the platform\n",
  });
  await page
    .getByRole("dialog")
    .locator('input[type="file"]')
    .setInputFiles({ name: "team-glossary.zip", mimeType: "application/zip", buffer: zip });
  await expect(
    page.getByText(fill(zh.agents.form.uploadSkillDialog.created, { name: "team-glossary" })),
  ).toBeVisible();
  const item = own.getByRole("listitem").filter({ hasText: "team-glossary" });
  await expect(item).toContainText("v1");

  // 2. Share it: a confirm dialog, then it is an org skill (the owner here is an org admin)
  await item
    .getByRole("button", {
      name: fill(zh.agents.form.shareOwnSkillLabel, { name: "team-glossary" }),
    })
    .click();
  await page.getByRole("dialog").getByRole("button", { name: zh.agents.form.shareConfirm }).click();
  await expect(
    page.getByText(fill(zh.agents.form.ownSkillShared, { name: "team-glossary" })),
  ).toBeVisible();
  // it stays in the agent's own skills, marked shared, with no share or delete
  await expect(item).toContainText(zh.agents.form.sharedWithOrg);
  await expect(item.getByRole("button")).toHaveCount(0);
  await page.goto("/skills");
  await expect(page.getByText("team-glossary").first()).toBeVisible();
});

/** Uploads a one-skill zip through the skill library page; returns the skill's id. */
async function uploadSkill(
  page: Page,
  orgId: string,
  name: string,
  md: string,
  extraFiles: Record<string, string> = {},
): Promise<string> {
  const uploadInput = await skillLibraryUploadInput(page);
  await uploadInput.setInputFiles({
    name: `${name}.zip`,
    mimeType: "application/zip",
    buffer: makeZip({ [`${name}/SKILL.md`]: md, ...extraFiles }),
  });
  await expect(page.getByText(fill(zh.skills.upload.created, { name }))).toBeVisible();
  const list = (await (await page.request.get(`/api/v1/orgs/${orgId}/skills`)).json()) as {
    skills: { id: string; name: string }[];
  };
  const id = list.skills.find((s) => s.name === name)?.id;
  expect(id).toBeDefined();
  return id as string;
}

test("phase D: invoke skills from the / menu and typed, send one while running, run a forked one; a manual skill is in the menu, not the model's catalog", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  // on for every agent by default
  await uploadSkill(
    page,
    orgId,
    "e2e-fix-issue",
    "---\nname: e2e-fix-issue\ndescription: Fix a GitHub issue.\nargument-hint: '[issue-number]'\n---\nFix GitHub issue $ARGUMENTS.\n",
  );
  await uploadSkill(
    page,
    orgId,
    "e2e-manual-check",
    "---\nname: e2e-manual-check\ndescription: Run the manual checks.\ndisable-model-invocation: true\n---\nRun the manual checks.\n",
  );
  await uploadSkill(
    page,
    orgId,
    "e2e-review",
    "---\nname: e2e-review\ndescription: Review in a sub-agent.\ncontext: fork\n---\nReview $ARGUMENTS.\n",
  );
  const created = await page.request.post(`/api/v1/orgs/${orgId}/agents`, {
    headers: CSRF,
    data: {
      definition: {
        name: "Skill invoker",
        instructions: "Help.",
        model: { provider: "model-fake", model: "fake-1" },
      },
      visibility: "private",
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  await startChat(page, "Skill invoker");
  const input = composer(page);
  // finished replies only (a streaming draft is a prose entry too)
  const answered = page.locator('[data-entry="prose"]:not([data-streaming="true"])');
  const bubble = (skill: string) =>
    page
      .locator('[data-entry="user"]')
      .filter({ has: page.locator('[data-part="bubble-skill"]', { hasText: skill }) });

  // 1. the / menu: skills first, tagged; filter, pick, the chip, the arguments
  await input.press("/");
  // the composer menu: the editor is its combobox, what follows the trigger its query
  const menu = page.getByRole("listbox");
  await expect(menu.getByRole("option", { name: /^e2e-fix-issue/ })).toBeVisible();
  await expect(menu.getByRole("option", { name: /^e2e-manual-check/ })).toContainText(
    zh.chat.skillTag.manual,
  );
  await expect(menu.getByRole("option", { name: /^e2e-review/ })).toContainText(
    zh.chat.skillTag.fork,
  );
  await input.pressSequentially("fix-iss");
  await expect(menu.getByRole("option")).toHaveCount(1);
  await menu.getByRole("option", { name: /^e2e-fix-issue/ }).click();
  // the pick is an inline skill token in the editor
  await expect(
    input.getByRole("img", {
      name: designZh("composer.token.skill").replace("{name}", "/e2e-fix-issue"),
      exact: true,
    }),
  ).toBeVisible();
  // the skill's argument hint follows the lone token and describes the text box
  await expect(input).toHaveAccessibleDescription("[issue-number]");
  // typed after the token (a fill would replace the whole draft, the token with it)
  await input.pressSequentially("123");
  await input.press("Enter");
  await expect(page).toHaveURL(/\/chat\/[^/?#]+(#.*)?$/);
  const first = bubble("/e2e-fix-issue");
  await expect(first.locator('[data-part="bubble"]')).toHaveText("/e2e-fix-issue123");
  await first.getByRole("button", { name: zh.chat.skillInstructions }).click();
  await expect(first).toContainText("Fix GitHub issue 123.");
  await expect(first).toContainText('<skill_invocation name="e2e-fix-issue" version="1">');
  await expect(answered).toHaveCount(1, { timeout: 60_000 });

  // 2. typed /name args, no menu: the manual-only skill
  await input.fill("/e2e-manual-check now");
  await input.press("Enter");
  await expect(bubble("/e2e-manual-check").locator('[data-part="bubble"]')).toHaveText(
    "/e2e-manual-checknow",
  );
  await expect(answered).toHaveCount(2, { timeout: 60_000 });
  const convId = new URL(page.url()).pathname.split("/").at(-1) as string;
  const events = (
    (await (
      await page.request.get(`/api/v1/orgs/${orgId}/conversations/${convId}/events?limit=500`)
    ).json()) as {
      events: {
        type: string;
        payload: { skills?: { name: string }[]; skill?: { name: string } };
      }[];
    }
  ).events;
  // the model's catalog lists the model-invocable skills only
  const catalog = events.find((e) => e.type === "skills_catalog");
  const names = (catalog?.payload.skills ?? []).map((s) => s.name);
  expect(names).toContain("e2e-fix-issue");
  expect(names).toContain("e2e-review");
  expect(names).not.toContain("e2e-manual-check");
  expect(events.filter((e) => e.type === "user_message").map((e) => e.payload.skill?.name)).toEqual(
    ["e2e-fix-issue", "e2e-manual-check"],
  );

  // 3. sent while running: an interjection whose pending bubble carries the chip, then taken in
  const long = Array.from({ length: 60 }, (_, i) => `w${i}`).join(" ");
  await input.fill(`slow:300:${long}`);
  await input.press("Enter");
  // the send has landed (the composer is clear) and the reply streams
  await expect(page.locator('[data-entry="user"]').filter({ hasText: "slow:300:" })).toBeVisible();
  await expect(input).toHaveText("");
  await expect(page.locator('[data-entry="prose"][data-streaming="true"]')).toBeVisible();
  // while the run goes, ↵ sends an interjection (run input spec D1): logged at once, pending
  // (待处理) until a step takes it in; nothing is queued
  await input.fill("/e2e-fix-issue 9");
  await input.press("Enter");
  const sent = bubble("/e2e-fix-issue").last();
  await expect(sent.locator('[data-part="bubble"]')).toHaveText("/e2e-fix-issue9");
  await expect(page.locator("[data-leftover]")).toHaveCount(0);
  await expect(sent).not.toContainText(zh.chat.interjectionPending, { timeout: 60_000 });
  await expect(answered).toHaveCount(4, { timeout: 60_000 });

  // 4. a forked skill: its one foreground sub-agent as a step of a process block under the bubble,
  // the report, then the reply
  await input.fill("/e2e-review src");
  await input.press("Enter");
  await expect(bubble("/e2e-review").locator('[data-part="bubble"]')).toHaveText("/e2e-reviewsrc");
  const report = page.locator('[data-entry="skill-report"]');
  await expect(report).toHaveCount(1, { timeout: 60_000 });
  // Open the report once the run has settled: while the reply streams, the thread follows the
  // bottom, so each wrapped line moves the report up and a click whose press and release straddle
  // that move lands on another element and leaves the report closed.
  await expect(answered).toHaveCount(5, { timeout: 60_000 });
  await expect(page.locator('[data-cap-part="shell"]')).toHaveAttribute(
    "data-cap-state",
    /(^| )run=idle( |$)/,
  );
  // the block before the report (closed once the report came) holds the sub-agent's line
  const fork = page.locator('[data-entry="process"]:has(+ [data-entry="skill-report"])');
  await fork.locator('[data-part="process-head"] button[aria-expanded="false"]').click();
  await expect(fork.locator('[data-part="process-rail"]')).toContainText(zh.chat.process.subagent);
  await expect(fork.locator('[data-part="process-rail"]')).toContainText("e2e-review");
  await report.getByRole("button", { name: zh.chat.skillReport }).click();
  await expect(report).toContainText('Report from the sub-agent that ran the skill "e2e-review"');
  const kinds = await page
    .locator("[data-entry]")
    .evaluateAll((els) => els.map((e) => e.getAttribute("data-entry")));
  const at = kinds.lastIndexOf("skill-report");
  expect(kinds.slice(at - 2, at + 1)).toEqual(["user", "process", "skill-report"]);
});

test.describe("skill files on touch screens", () => {
  test.use({ hasTouch: true });

  test("a skill's code preview has height on a narrow screen", async ({ page }) => {
    await signIn(page);
    const name = `preview-${randomUUID()}`;
    const id = await uploadSkill(
      page,
      await currentOrg(page),
      name,
      `---\nname: ${name}\ndescription: Read a TypeScript example.\n---\n# Example\n`,
      { [`${name}/ref/sample.ts`]: "export const answer = 42;\n" },
    );

    await page.setViewportSize({ width: 320, height: 760 });
    await page.goto(`/skills/${id}?tab=files&file=ref%2Fsample.ts`);
    await hydrated(page);
    const code = 'iframe[data-part="embed-frame"][src="/plugin-ui/file-preview/code"]';
    await expect(page.frameLocator(code).locator('[data-state="ready"]')).toBeAttached();
    await expect
      .poll(() => page.locator(code).evaluate((el) => el.getBoundingClientRect().height))
      .toBeGreaterThanOrEqual(240);

    const pane = page.locator('[data-part="file-preview-pane"]');
    const track = pane.getByRole("radiogroup");
    await expect(track).toHaveCSS("height", "28px");
    const selected = track.getByRole("radio", { checked: true });
    await expect(selected).toHaveCSS("height", "44px");
    const download = pane.getByRole("button");
    await expect(download).toBeVisible();
    const center = (el: Element) => {
      const rect = el.getBoundingClientRect();
      return rect.top + rect.height / 2;
    };
    expect(await download.evaluate(center)).toBeCloseTo(await track.evaluate(center), 0);
  });
});
