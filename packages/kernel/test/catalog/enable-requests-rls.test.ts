import { randomUUID } from "node:crypto";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KERNEL_FIXTURE_TRUST } from "../../src/app.js";
import { cancelPendingRequests } from "../../src/catalog/request-rules.js";
import { writeScope } from "../../src/catalog/scope-writer.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { acctTopic, type Hint, type HintKind } from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { createLogger } from "../../src/log.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { PW, type Req, session, startKernel, type TestKernel } from "../helpers/runs.js";
import { openSse, type SseClient, type SseMessage } from "../helpers/sse.js";

/** These direct calls publish no invalidation hints. */
const NO_HINTS = { publishAfterCommit: () => undefined };

// Point-of-use enable requests under db.rls=enforce: the kernel serves as the restricted runtime
// login (prepareRlsTestDb), so every org-scoped read and write is filtered by the policies. The
// fixture rows are seeded through an admin pool that bypasses them.

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
// biome-ignore lint/suspicious/noExplicitAny: raw pools carry no schema types
let raw: Kysely<any>;
const ORG_A = "enable-rls-a";
const ORG_B = "enable-rls-b";
/** Org A's owner (decides) and member (asks); org B's owner and member. */
let alice: Req;
let carol: Req;
let bob: Req;
let dave: Req;
let carolId: string;
let daveId: string;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 2);
  const config = KernelConfigSchema.parse({
    db: { url: pgc.url, poolMax: 5 },
    redis: { url: rd.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
    marketplaces: { official: { enabled: false } },
    http: { port: 0, publicUrl: "https://cap.example" },
    extensions: [MODEL_FAKE],
    extensionPermissions: { autoApprove: true },
  });
  // the extension's dedicated login under split roles, as prepareRlsTestConfig registers it
  await registerTestExtensionNames(
    await ExtensionHost.declaredNames(config.extensions, { [KERNEL_FIXTURE_TRUST]: true }),
  );
  const db = await prepareRlsTestDb(config.db, async () => {
    const accounts = accountsFor(kernelDb(raw));
    const make = async (login: string) =>
      (await accounts.createLocal({ login, password: PW, displayName: login })).id;
    const [aliceId, carolAccount, bobId, daveAccount] = [
      await make("alice"),
      await make("carol"),
      await make("bob"),
      await make("dave"),
    ];
    carolId = carolAccount;
    daveId = daveAccount;
    await sql`insert into capybara.orgs (id, slug, name) values
      (${ORG_A}, 'enable-rls-a', 'A'), (${ORG_B}, 'enable-rls-b', 'B')`.execute(raw);
    await sql`insert into capybara.memberships (org_id, account_id, role) values
      (${ORG_A}, ${aliceId}, 'owner'), (${ORG_A}, ${carolId}, 'member'),
      (${ORG_B}, ${bobId}, 'owner'), (${ORG_B}, ${daveId}, 'member')`.execute(raw);
    // the model provider is on in both orgs
    await sql`insert into capybara.component_org_switches (kind, component_id, org_id, enabled)
      values ('extension', 'model-fake', ${ORG_A}, true),
             ('extension', 'model-fake', ${ORG_B}, true)`.execute(raw);
  });
  expect(db.rls).toBe("enforce");
  k = await startKernel({ ...config, db }, { logger: createLogger("error", { write: () => {} }) });
  alice = await session(k, "alice");
  carol = await session(k, "carol");
  bob = await session(k, "bob");
  dave = await session(k, "dave");
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const MODEL = '["model-fake","fake-1"]';

const statusOf = async (id: string) =>
  (
    await sql<{
      status: string;
    }>`select status from capybara.catalog_requests where id = ${id}`.execute(raw)
  ).rows[0]?.status;

/** Seeds a catalog item and one pending enable request of `orgId` for it (admin pool). */
async function seedRequest(
  orgId: string,
  item: { scope: string; owner?: string; shareable?: boolean },
): Promise<{ itemId: string; requestId: string }> {
  const itemId = randomUUID();
  const requestId = randomUUID();
  await sql`insert into capybara.catalog_items
      (id, name, publisher, description, latest_version, scope, owner_org_id, shareable)
    values (${itemId}, ${`plug-${itemId.slice(0, 8)}`}, 'p', 'd', '1.0.0', ${item.scope},
      ${item.owner ?? null}, ${item.shareable ?? false})`.execute(raw);
  const target = { kind: "plugin", id: itemId };
  await sql`insert into capybara.catalog_requests
      (id, org_id, item_id, kind, stage, detail, requested_by)
    values (${requestId}, ${orgId}, ${itemId}, 'enable', 'org',
      ${JSON.stringify({ target, subject: target, bundle: null })}::jsonb, ${carolId})`.execute(
    raw,
  );
  return { itemId, requestId };
}

/** `login`'s account invalidation stream of `orgId` (a fresh session). */
async function meStream(login: string, orgId: string): Promise<SseClient> {
  const jar = cookieJar();
  const res = await asUser(
    k.http,
    jar,
  )({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login, password: PW },
  });
  expect(res.statusCode).toBe(200);
  const s = await openSse(`http://127.0.0.1:${k.port}/api/v1/orgs/${orgId}/me/stream`, {
    cookie: jar.header() as string,
  });
  expect(s.status).toBe(200);
  return s;
}

const hintsOf = (msgs: SseMessage[]): HintKind[] =>
  msgs.filter((m) => m.event === "hint").map((m) => (JSON.parse(m.data as string) as Hint).kind);

describe("enable requests under db.rls=enforce", () => {
  it("a member asks and the org admin decides in their own org; the model picker projects it", async () => {
    const off = await alice({
      method: "PATCH",
      url: `/api/v1/orgs/${ORG_A}/models/model-fake/disabled`,
      payload: { disable: ["fake-1"] },
    });
    expect(off.statusCode, off.body).toBe(200);
    const picker = async () => {
      const r = await carol({ method: "GET", url: `/api/v1/orgs/${ORG_A}/models` });
      expect(r.statusCode, r.body).toBe(200);
      return (
        r.json() as {
          providers: {
            provider: string;
            models: { id: string }[];
            requestableModels: { id: string; pendingRequestId: string | null }[];
          }[];
        }
      ).providers.find((p) => p.provider === "model-fake");
    };
    expect((await picker())?.requestableModels).toEqual([
      expect.objectContaining({ id: "fake-1", pendingRequestId: null }),
    ]);
    const asked = await carol({
      method: "POST",
      url: `/api/v1/orgs/${ORG_A}/catalog-requests/enable`,
      payload: { subject: { kind: "model", id: MODEL } },
    });
    expect(asked.statusCode, asked.body).toBe(201);
    const id = asked.json().request.id as string;
    expect((await picker())?.requestableModels[0]?.pendingRequestId).toBe(id);
    const inbox = await alice({ method: "GET", url: `/api/v1/orgs/${ORG_A}/inbox` });
    expect(
      (inbox.json() as { items: { type: string; id: string }[] }).items
        .filter((i) => i.type === "catalog_request")
        .map((i) => i.id),
    ).toEqual([id]);
    const ok = await alice({
      method: "POST",
      url: `/api/v1/orgs/${ORG_A}/catalog-requests/${id}/decide`,
      payload: { approve: true },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ notice: null, request: { status: "approved" } });
    const after = await picker();
    expect(after?.models.map((m) => m.id)).toContain("fake-1");
    expect(after?.requestableModels).toEqual([]);
    const notices = await carol({ method: "GET", url: `/api/v1/orgs/${ORG_A}/inbox` });
    expect(
      (notices.json() as { items: { type: string; id: string }[] }).items
        .filter((i) => i.type === "catalog_request_decided")
        .map((i) => i.id),
    ).toEqual([id]);
  });

  it("a member of org B cannot read or affect org A's request", async () => {
    const { requestId } = await seedRequest(ORG_A, { scope: "optional" });
    // not a member of A: the org routes do not exist for them
    expect(
      (
        await dave({
          method: "POST",
          url: `/api/v1/orgs/${ORG_A}/catalog-requests/enable`,
          payload: { subject: { kind: "model", id: MODEL } },
        })
      ).statusCode,
    ).toBe(404);
    expect((await dave({ method: "GET", url: `/api/v1/orgs/${ORG_A}/inbox` })).statusCode).toBe(
      404,
    );
    // org B's owner cannot decide or dismiss it through org B
    for (const path of ["decide", "dismiss"]) {
      const r = await bob({
        method: "POST",
        url: `/api/v1/orgs/${ORG_B}/catalog-requests/${requestId}/${path}`,
        payload: path === "decide" ? { approve: true } : {},
      });
      expect(r.statusCode, r.body).toBe(404);
    }
    const bInbox = await bob({ method: "GET", url: `/api/v1/orgs/${ORG_B}/inbox` });
    expect((bInbox.json() as { items: { id: string }[] }).items.map((i) => i.id)).not.toContain(
      requestId,
    );
    // and the runtime login scoped to org B sees no row of it
    const kdb = k.app.get(KernelDb).db;
    const seen = await withOrgScope(ORG_B, () =>
      kdb.selectFrom("catalog_requests").select("id").where("id", "=", requestId).execute(),
    );
    expect(seen).toEqual([]);
    expect(await statusOf(requestId)).toBe("pending");
  });

  it("an owner org's delete of its plugin cancels another org's pending request", async () => {
    const { itemId, requestId } = await seedRequest(ORG_B, {
      scope: "all",
      owner: ORG_A,
      shareable: true,
    });
    const kdb = k.app.get(KernelDb).db;
    // the owner's scope alone does not see org B's row: the cancellation is deployment-wide
    const ownerView = await withOrgScope(ORG_A, () =>
      kdb.selectFrom("catalog_requests").select("id").where("id", "=", requestId).execute(),
    );
    expect(ownerView).toEqual([]);
    const n = await withOrgScope(ORG_A, () =>
      cancelPendingRequests(kdb, NO_HINTS, { itemId }, null, "item_removed"),
    );
    expect(n).toBe(1);
    expect(await statusOf(requestId)).toBe("cancelled");
  });

  it("a platform scope change reconciles every org's pending requests", async () => {
    const { itemId, requestId } = await seedRequest(ORG_B, { scope: "optional" });
    const kept = await seedRequest(ORG_A, { scope: "optional" });
    await sql`update capybara.catalog_items set shown_to_others = false where id = ${itemId}`.execute(
      raw,
    );
    const kdb = k.app.get(KernelDb).db;
    // named for org A only: org B can no longer see the plugin
    await asPlatform("test a platform scope change", () =>
      writeScope(kdb, NO_HINTS, { kind: "plugin", id: itemId, scope: "named", orgs: [ORG_A] }),
    );
    expect(await statusOf(requestId)).toBe("cancelled");
    expect(await statusOf(kept.requestId)).toBe("pending");
  });
  it("a second asker follows the pending request and gets it redacted", async () => {
    const { itemId, requestId } = await seedRequest(ORG_A, { scope: "optional" });
    // org A's owner asks for the same plugin: the member's request comes back, without their name
    const dup = await alice({
      method: "POST",
      url: `/api/v1/orgs/${ORG_A}/catalog-requests/enable`,
      payload: { subject: { kind: "plugin", id: itemId } },
    });
    expect(dup.statusCode, dup.body).toBe(200);
    expect(dup.json().request).toMatchObject({
      id: requestId,
      requestedBy: null,
      requestedByName: null,
    });
    const detail = (
      await sql<{
        detail: { followers?: { accountId: string }[] };
      }>`select detail from capybara.catalog_requests where id = ${requestId}`.execute(raw)
    ).rows[0]?.detail;
    expect(detail?.followers?.map((f) => f.accountId)).toHaveLength(1);
  });

  it("a rejection reaches the member, who dismisses it in their own org", async () => {
    const off = await alice({
      method: "PATCH",
      url: `/api/v1/orgs/${ORG_A}/models/model-fake/disabled`,
      payload: { disable: ["fake-1"] },
    });
    expect(off.statusCode, off.body).toBe(200);
    const asked = await carol({
      method: "POST",
      url: `/api/v1/orgs/${ORG_A}/catalog-requests/enable`,
      payload: { subject: { kind: "model", id: MODEL } },
    });
    expect(asked.statusCode, asked.body).toBe(201);
    const id = asked.json().request.id as string;
    const no = await alice({
      method: "POST",
      url: `/api/v1/orgs/${ORG_A}/catalog-requests/${id}/decide`,
      payload: { approve: false, reason: "not now" },
    });
    expect(no.statusCode, no.body).toBe(200);
    expect(no.json().request).toMatchObject({ status: "rejected", reason: "not now" });
    const dismissed = await carol({
      method: "POST",
      url: `/api/v1/orgs/${ORG_A}/catalog-requests/${id}/dismiss`,
    });
    expect(dismissed.statusCode, dismissed.body).toBe(204);
    // org B's member cannot dismiss it through org B either
    const cross = await dave({
      method: "POST",
      url: `/api/v1/orgs/${ORG_B}/catalog-requests/${id}/dismiss`,
    });
    expect(cross.statusCode, cross.body).toBe(404);
  });

  it("an admin's decision publishes requests to the requester's stream, not another org's", async () => {
    const { requestId } = await seedRequest(ORG_A, { scope: "optional" });
    const requester = await meStream("carol", ORG_A);
    const elsewhere = await meStream("dave", ORG_B);
    try {
      const r = await alice({
        method: "POST",
        url: `/api/v1/orgs/${ORG_A}/catalog-requests/${requestId}/decide`,
        payload: { approve: false },
      });
      expect(r.statusCode, r.body).toBe(200);
      await requester.until((m) => hintsOf(m).length >= 1, 5_000, "the requests hint");
      expect(hintsOf(requester.messages)).toEqual(["requests"]);
      // a sentinel on dave's own topic arrives alone: nothing for org A reached org B's member
      await k.app.get(InvalidationHints).publish([acctTopic(daveId)], { kind: "capabilities" });
      await elsewhere.until((m) => hintsOf(m).length >= 1, 5_000, "the sentinel");
      expect(hintsOf(elsewhere.messages)).toEqual(["capabilities"]);
    } finally {
      requester.close();
      elsewhere.close();
    }
  });
});
