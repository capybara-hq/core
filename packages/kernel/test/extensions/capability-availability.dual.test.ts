import { createDualReplicaHarness, fakeExtensionEntry, type Harness } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { accountsFor } from "../helpers/identity.js";
import { PW } from "../helpers/runs.js";
import { openSse } from "../helpers/sse.js";

let harness: Harness;
let raw: ReturnType<typeof createDb>;
let cookie = "";

async function at(replica: 0 | 1, method: string, path: string, body?: Record<string, unknown>) {
  const response = await harness.requestTo(replica, path, {
    method,
    headers: {
      "x-capybara-csrf": "1",
      cookie,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(response.replica).toBe(replica);
  return response;
}

beforeAll(async () => {
  harness = await createDualReplicaHarness({
    config: { db: { rls: "enforce" } },
    roles: [["api"], ["api", "worker"]],
    extensions: [fakeExtensionEntry("fake-context")],
  });
  raw = createDb(harness.dbUrl, 1);
  await accountsFor(kernelDb(raw)).createLocal({
    login: "policy-owner",
    password: PW,
    displayName: "Policy Owner",
  });
  const login = await at(0, "POST", "/api/v1/auth/login", { login: "policy-owner", password: PW });
  expect(login.status).toBe(200);
  cookie = login.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
});

afterAll(async () => {
  await raw?.destroy();
  await harness?.stop();
});

it("refetches a committed change on replica B after the worker delivers the owed invalidation", async () => {
  const created = await at(0, "POST", "/api/v1/orgs", { name: "Policy Org" });
  expect(created.status).toBe(201);
  const { org } = (await created.json()) as { org: { id: string } };
  const prefix = `/api/v1/orgs/${org.id}`;
  const enabled = await at(0, "PUT", `${prefix}/extensions/fake-context`, { enabled: true });
  expect(enabled.status).toBe(200);
  const path = `${prefix}/capability-availability/context`;
  const before = await at(1, "GET", path);
  expect(before.status).toBe(200);
  expect(await before.json()).toEqual({
    providers: [{ point: "context", extension: "fake-context", enabled: true, effective: true }],
  });

  const otherResponse = await at(0, "POST", "/api/v1/orgs", { name: "Other Policy Org" });
  expect(otherResponse.status).toBe(201);
  const { org: otherOrg } = (await otherResponse.json()) as { org: { id: string } };

  const stream = await openSse(`http://127.0.0.1:${harness.replicas[1].port}${prefix}/me/stream`, {
    cookie,
  });
  try {
    expect(stream.status).toBe(200);
    const offset = stream.messages.length;
    const changed = await at(0, "PUT", `${path}/fake-context`, { enabled: false });
    expect(changed.status).toBe(200);
    await stream.until(
      (messages) =>
        messages
          .slice(offset)
          .some((m) => m.event === "hint" && m.data === '{"kind":"capabilities"}'),
      10_000,
      "capability invalidation from the committed outbox job",
    );
    const after = await at(1, "GET", path);
    expect(after.status).toBe(200);
    expect(await after.json()).toEqual({
      providers: [
        { point: "context", extension: "fake-context", enabled: false, effective: false },
      ],
    });
    await raw.transaction().execute(async (tx) => {
      await sql`SET LOCAL ROLE capybara_runtime`.execute(tx);
      await sql`SELECT set_config('capybara.rls', 'enforce', true),
        set_config('capybara.scope', 'org', true),
        set_config('capybara.org_id', ${otherOrg.id}, true)`.execute(tx);
      const rows = await kernelDb(tx)
        .selectFrom("org_capability_denials")
        .select("extension")
        .where("org_id", "=", org.id)
        .execute();
      expect(rows).toEqual([]);
      await expect(
        kernelDb(tx)
          .insertInto("org_capability_denials")
          .values({ org_id: org.id, point: "web-fetch", extension: "foreign-write" })
          .execute(),
      ).rejects.toMatchObject({ code: "42501" });
    });
  } finally {
    stream.close();
  }
});
