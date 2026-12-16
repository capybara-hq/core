import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type OrgEnv, startOrgEnv } from "./org-env.js";

let env: OrgEnv;
beforeAll(async () => {
  env = await startOrgEnv();
});
afterAll(async () => {
  await env?.stop();
});

async function snapshot() {
  const { db, orgId } = env;
  return {
    settings: await db
      .selectFrom("orgs")
      .select("settings")
      .where("id", "=", orgId)
      .executeTakeFirstOrThrow(),
    requests: await db
      .selectFrom("catalog_requests")
      .selectAll()
      .where("org_id", "=", orgId)
      .orderBy("id")
      .execute(),
    audits: await db
      .selectFrom("audit_events")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("action", "in", [
        "catalog.requested",
        "catalog.request_decided",
        "org.settings_updated",
      ])
      .orderBy("id")
      .execute(),
  };
}

it("retired host requests cannot be filed, decided or dismissed", async () => {
  const base = `/api/v1/orgs/${env.orgId}/catalog-requests`;
  const before = await snapshot();
  const filed = await env.mem({
    method: "POST",
    url: `${base}/network`,
    payload: { hosts: ["files.example.com"] },
  });
  expect(filed.statusCode).toBe(404);
  const id = randomUUID();
  for (const res of [
    await env.boss({ method: "POST", url: `${base}/${id}/decide`, payload: { approve: true } }),
    await env.boss({ method: "POST", url: `${base}/${id}/decide`, payload: { approve: false } }),
    await env.mem({ method: "POST", url: `${base}/${id}/dismiss` }),
  ]) {
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json().error.code).toBe("catalog.request_not_found");
  }
  expect(await snapshot()).toEqual(before);
});
