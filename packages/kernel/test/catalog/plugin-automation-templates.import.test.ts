import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginReview } from "../../src/catalog/plugin-import.js";
import { type OrgEnv, resetOrgCatalog, startOrgEnv } from "./org-env.js";
import { bundlePlugin } from "./packages.js";

/**
 * Plugin automation templates (spec 2026-12-18 §4.1-§4.2): the kernel reads and cross-checks
 * `automations/*.json` on import, lists them in the review (and its hash) and stores them on the
 * catalog version.
 */

let env: OrgEnv;

beforeAll(async () => {
  env = await startOrgEnv();
});

afterAll(async () => {
  await env?.stop();
});

beforeEach(async () => {
  await resetOrgCatalog(env);
});

const AGENT = "---\nname: reviewer\ndescription: Reviews work.\n---\nReview.\n";
const automation = (o: Record<string, unknown> = {}) =>
  JSON.stringify({
    name: "hourly-review",
    title: "Hourly review",
    description: "Reviews every hour.",
    agent: "reviewer",
    prompt: "Review the last hour.",
    trigger: { kind: "cron", expr: "7 * * * *" },
    mode: "new",
    grants: [],
    ...o,
  });

const plugin = (version: string, auto: string) =>
  bundlePlugin({
    name: "ops",
    version,
    files: { "agents/reviewer.md": AGENT, "automations/hourly-review.json": auto },
  });

async function prepare(bytes: Uint8Array) {
  return env.root({
    method: "POST",
    url: "/api/v1/admin/catalog/import/file",
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.from(bytes),
  });
}

describe("plugin automation templates: import", () => {
  it("lists templates in the review and stores them on the version", async () => {
    const r = await prepare(await plugin("1.0.0", automation()));
    expect(r.statusCode, r.body).toBe(200);
    const { stagingId, review } = r.json() as { stagingId: string; review: PluginReview };
    expect(review.automationTemplates).toEqual([
      expect.objectContaining({
        name: "hourly-review",
        path: "automations/hourly-review.json",
        hash: expect.stringMatching(/^sha256-[0-9a-f]{64}$/),
      }),
    ]);
    const c = await env.root({
      method: "POST",
      url: `/api/v1/admin/catalog/imports/${stagingId}/confirm`,
      payload: { reviewHash: review.reviewHash },
    });
    expect(c.statusCode, c.body).toBe(201);
    const row = await env.db
      .selectFrom("catalog_item_versions")
      .select("automation_templates")
      .where("item_id", "=", c.json().item.id)
      .executeTakeFirstOrThrow();
    expect(row.automation_templates).toEqual([
      {
        template: expect.objectContaining({ name: "hourly-review", agent: "reviewer" }),
        hash: review.automationTemplates?.[0]?.hash,
      },
    ]);
  });

  it("a different template prompt gives a different review hash", async () => {
    const a = (await prepare(await plugin("1.0.0", automation()))).json().review as PluginReview;
    await resetOrgCatalog(env);
    const b = (await prepare(await plugin("1.0.0", automation({ prompt: "Other." })))).json()
      .review as PluginReview;
    expect(b.reviewHash).not.toBe(a.reviewHash);
  });

  it("refuses a template on an event type the plugin does not declare", async () => {
    const r = await prepare(
      await plugin(
        "1.0.0",
        automation({ trigger: { kind: "event", types: ["x.happened"] }, mode: "subject" }),
      ),
    );
    expect(r.statusCode).toBe(422);
    expect(r.body).toContain("event type x.happened is not declared in permissions.triggers.emit");
  });

  it("refuses a template naming an agent the plugin does not bundle", async () => {
    const r = await prepare(await plugin("1.0.0", automation({ agent: "nobody" })));
    expect(r.statusCode).toBe(422);
    expect(r.body).toContain("agent nobody is not an agent template of this plugin");
  });

  it("refuses a template granting a connector the plugin does not bundle", async () => {
    const r = await prepare(
      await plugin("1.0.0", automation({ grants: [{ toolKey: "t", connector: "other" }] })),
    );
    expect(r.statusCode).toBe(422);
    expect(r.body).toContain("connector other is not a connector template of this plugin");
  });

  it("refuses an invalid template file with its path", async () => {
    const r = await prepare(await plugin("1.0.0", "{"));
    expect(r.statusCode).toBe(422);
    expect(r.body).toContain("automations/hourly-review.json: ");
  });
});
