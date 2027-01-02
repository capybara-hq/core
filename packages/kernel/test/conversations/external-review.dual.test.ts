import { randomUUID } from "node:crypto";
import {
  type ConversationTarget,
  externalReviewDigest,
  type TargetOption,
} from "@capybara-hq/plugin-sdk";
import {
  openSse,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import { AnswerRecovery } from "../../src/conversations/external/answer-recovery.js";
import {
  EXTERNAL_CALLS_QUEUE,
  type ExternalCallJobData,
  TARGET_POINT,
} from "../../src/conversations/external/external-calls.js";
import { ExternalConversationsService } from "../../src/conversations/external/external-conversations.service.js";
import {
  dispatchTargetCall,
  handleDeliveryError,
  prepareDelivery,
} from "../../src/conversations/external/service/delivery.js";
import { holdUnsentAnswerTx } from "../../src/conversations/external/service/delivery-local.js";
import { wakeDeviceSends } from "../../src/conversations/external/service/send-wake.js";
import { LocalAdmissions } from "../../src/device-access/local-admissions.js";
import { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import { ExtensionPointServing } from "../../src/extensions/point-serving.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import {
  runOutsideTransaction,
  TransactionHost,
} from "../../src/infra/database/transaction-host.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { PUSH_QUEUE } from "../../src/push/jobs.js";
import { PushProviderHost } from "../../src/push/provider-host.js";
import { asUser, cookieJar } from "../helpers/http.js";
import {
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { localLaunch, serveLocal } from "./action-fixture.js";

let pg: TestContainer, redis: TestContainer, a: TestKernel, b: TestKernel, db: KernelDb;
let owner: Req, second: Req, orgId: string, accountId: string;
const jar = cookieJar();
const logs: string[] = [];
const logger = createLogger("debug", {
  write: (line) => {
    logs.push(String(line));
  },
});
const marker = "private-suffix-2410";
const text = `edit\r\n${"x".repeat(60000)}${marker}`;
const digest = externalReviewDigest(text);
const review = {
  complete: true,
  text,
  digest,
  reason: null,
  missing: [] as string[],
  scopes: { once: "once", turn: "turn", session: "session" },
};
const option = (id: string, decision: NonNullable<TargetOption["answer"]>["decision"]) => ({
  id,
  answer: { decision },
  label: { en: id, zh: id },
});
const negative = [option("no", "deny"), option("quit", "cancel")];
const options = [
  option("once", "allow"),
  option("turn", "allow"),
  option("session", "allow-session"),
  ...negative,
];
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const cfg = runConfig(
    { pg: pg.url, redis: redis.url },
    { roles: ["api"], db: { rls: "enforce" } },
  );
  // Hold only the queues inspected below. The API replicas otherwise race the outbox relay.
  const overrides = [
    {
      provide: OUTBOX_DISPATCH_FAILS,
      useValue: (queue: string) => [PUSH_QUEUE, EXTERNAL_CALLS_QUEUE].includes(queue),
    },
  ] as const;
  a = await startKernel(cfg, { logger, overrides });
  b = await startKernel(cfg, { logger, overrides });
  vi.spyOn(a.app.get(PushProviderHost), "any").mockResolvedValue(true);
  db = a.app.get(KernelDb);
  const accounts = a.app.get(AccountsService);
  accountId = (await accounts.createLocal({ login: "owner", displayName: "Owner", password: PW }))
    .id;
  owner = asUser(a.http, jar);
  expect(
    (
      await owner({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { login: "owner", password: PW },
      })
    ).statusCode,
  ).toBe(200);
  second = await session(b, "owner");
  orgId = await createOrgWithProviders(a, owner);
  for (const role of ["member", "admin"] as const) {
    const user = await accounts.createLocal({ login: role, displayName: role, password: PW });
    await withOrgScope(orgId, () =>
      db.insertInto("memberships").values({ org_id: orgId, account_id: user.id, role }).execute(),
    );
  }
  for (const k of [a, b]) {
    serveLocal(k, orgId);
    for (const points of [k.app.get(ExtensionPointDefaults), k.app.get(ExtensionPointServing)]) {
      const serves = points.serves.bind(points);
      vi.spyOn(points, "serves").mockImplementation(
        async (o: string, p: string, n: string) =>
          (o === orgId && p === TARGET_POINT && n === "local-agents") || serves(o, p, n),
      );
    }
  }
});
afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await Promise.all([pg?.stop(), redis?.stop()]);
});

async function fixture() {
  const host = await localLaunch(db, orgId, accountId);
  const { id, treeId, turnId } = host;
  const base = `/api/v1/orgs/${orgId}/conversations/${id}`;
  const append = (events: unknown[]) =>
    a.app
      .get(ExternalConversationsService)
      .appendExternal(
        "local-agents",
        { orgId, conversationId: id, events: JSON.parse(JSON.stringify(events)) },
        () => {},
      );
  const ask = (requestId: string, changes: Record<string, unknown> = {}) =>
    append([
      {
        type: "external_request",
        payload: { requestId, treeId, turnId, title: "Request", options, review, ...changes },
      },
    ]);
  const answer = (
    requestId: string,
    optionId: string,
    extra: Record<string, unknown> = {},
    send = owner,
  ) =>
    send({
      method: "POST",
      url: `${base}/external-requests/${requestId}`,
      payload: { optionId, ...extra },
    });
  const page = (query: string, read = owner) =>
    read({ method: "GET", url: `${base}/events?${query}` });
  const row = (requestId: string) =>
    db
      .selectFrom("device_host_decisions")
      .selectAll()
      .where("conversation_id", "=", id)
      .where("request_id", "=", requestId)
      .executeTakeFirstOrThrow();
  const expire = async (requestId: string) =>
    db
      .updateTable("device_host_decisions")
      .set({ expires_at: new Date(0) })
      .where("conversation_id", "=", id)
      .where("request_id", "=", requestId)
      .execute();
  return { ...host, base, append, ask, answer, page, row, expire };
}

it("keeps both history directions, Platform, PAT, inbox, push jobs, logs and SSE replay summary-only", () =>
  withOrgScope(orgId, async () => {
    const { id, base, ask, page, answer, who } = await fixture();
    for (let i = 0; i < 10; i++) await ask(`ask${i}`);
    const url = "after=0&limit=1";
    const start = performance.now();
    const list = await page("after=0&limit=10");
    const mid = performance.now();
    const open = await page(url);
    console.info(
      "10 x 60k / open ms",
      mid - start,
      performance.now() - mid,
      "bytes",
      list.body.length,
      open.body.length,
    );
    expect(list.statusCode).toBe(200);
    expect(list.json().events).toHaveLength(10);
    for (const r of [list, await page("before=end&limit=10"), await page("limit=1")]) {
      expect(r.body).not.toContain(marker);
      expect(r.json().events[0].payload.review.digest).toBe(digest);
    }
    for (const role of ["member", "admin"]) {
      const res = await page(url, await session(b, role));
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain(marker);
    }
    const { token } = await b.app.get(ApiTokenService).createPersonal(accountId, { name: "read" });
    const pat = await b.http.inject({
      method: "GET",
      url: `${base}/events?${url}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(pat.statusCode).toBe(200);
    expect(pat.body).not.toContain(marker);
    const op = a.app.get(PlatformOperations).get("conversations.events");
    const data = await op?.run({ conversationId: id, after: 0, limit: 1 }, {
      orgId,
      actorAccountId: accountId,
    } as never);
    expect(JSON.stringify(data)).toContain(digest);
    expect(JSON.stringify(data)).not.toContain(marker);
    const inbox = await db
      .selectFrom("inbox_items")
      .selectAll()
      .where("link", "like", `/chat/${id}%`)
      .execute();
    expect(inbox).toHaveLength(10);
    expect(JSON.stringify(inbox)).not.toContain("Request");
    expect(inbox.map((i) => i.link)).toContain(`/chat/${id}?seq=1&requestId=ask0`);
    const jobs = await db.selectFrom("outbox").selectAll().where("org_id", "=", orgId).execute();
    expect(jobs.filter((j) => j.queue === PUSH_QUEUE)).toHaveLength(10);
    expect(JSON.stringify([inbox, jobs, logs])).not.toContain(marker);
    const sse = await openSse(`http://127.0.0.1:${a.port}${base}/stream`, {
      cookie: jar.header() as string,
    });
    try {
      expect(sse.status).toBe(200);
      await sse.until(
        (m) => m.filter((x) => x.event === "event").length >= 10,
        10000,
        "review replay",
      );
      expect(JSON.stringify(sse.messages)).toContain(digest);
      expect(JSON.stringify(sse.messages)).not.toContain(marker);
    } finally {
      sse.close();
    }
    expect(open.headers["cache-control"]).toContain("no-store");
    expect(open.json().events[0].payload.review).toEqual(review);
    expect((await answer("ask0", "no")).statusCode).toBe(202);
    expect((await page(url)).body).not.toContain(marker);
    await db
      .updateTable("device_machines")
      .set({ revoked_at: new Date() })
      .where("account_id", "=", accountId)
      .where("device_id", "=", who.deviceId)
      .execute();
    const revoked = await page("after=1&limit=1");
    expect(revoked.statusCode).toBe(200);
    expect(revoked.body).not.toContain(marker);
    expect((await answer("ask1", "once", { digest })).statusCode).toBe(409);
    expect((await answer("ask1", "no")).statusCode).toBe(202);
  }));

it("rejects forged claims, absent proof, changed bytes and expanded scopes under lock", () =>
  withOrgScope(orgId, async () => {
    const { id, ask, page, answer, row } = await fixture();
    await ask("ask", { review: { ...review, missing: ["cwd", "future_key"] } });
    for (const field of ["review", "text", "label", "missing", "scopes", "scope", "expiresAt"]) {
      expect((await answer("ask", "once", { digest, [field]: "fake" })).statusCode).toBe(400);
    }
    for (const [id, proof] of [
      ["once", {}],
      ["once", { digest: "a".repeat(64) }],
      ["turn", { digest }],
      ["session", { digest }],
    ] as const)
      expect((await answer("ask", id, proof)).statusCode).toBe(409);
    expect((await page("after=0&limit=1")).json().events[0].payload.options).toEqual([
      options[0],
      ...negative,
    ]);
    expect((await answer("ask", "once", { digest })).statusCode).toBe(202);
    const saved = await row("ask");
    expect(saved.decision).toMatchObject({ digest, expiresAt: saved.expires_at?.getTime() });
    expect(JSON.stringify(saved)).not.toContain(marker);
    for (const key of ["text", "digest", "missing", "options", "treeId"]) {
      await ask(key);
      const more = [...options, ...Array.from({ length: 4 }, (_, i) => option(`deny${i}`, "deny"))];
      const change = {
        treeId: randomUUID(),
        text: `${text}!`,
        digest: "0".repeat(64),
        missing: null,
        options: more,
      }[key];
      const path = key === "options" || key === "treeId" ? [key] : ["review", key];
      await sql`update capybara.conversation_events set payload=jsonb_set(payload,${path}::text[],${JSON.stringify(change)}::jsonb)
 where org_id=${orgId} and conversation_id=${id} and idem_key=${`external-request:${key}`}`.execute(
        db.db,
      );
      expect((await answer(key, "once", { digest })).statusCode).toBe(409);
      if (key !== "treeId") expect((await answer(key, "no")).statusCode).toBe(202);
    }
  }));

it("retains legacy denial and expired cancellation without accepting a grant or leaking detail", () =>
  withOrgScope(orgId, async () => {
    const { ask, page, answer, expire, append, id } = await fixture();
    await ask("old", { review: undefined, detail: marker });
    expect((await answer("old", "once", { digest })).statusCode).toBe(409);
    expect((await page("after=0&limit=1")).json().events[0].payload.options).toEqual(negative);
    expect((await page("after=0")).body).not.toContain(marker);
    expect(
      JSON.stringify(
        await db
          .selectFrom("inbox_items")
          .selectAll()
          .where("link", "like", `/chat/${id}%`)
          .execute(),
      ),
    ).not.toContain(marker);
    expect((await answer("old", "no")).statusCode).toBe(202);
    await ask("expired");
    await expire("expired");
    expect((await page("after=2&limit=1")).body).not.toContain(marker);
    expect((await answer("expired", "turn", { digest })).json().error.code).toBe(
      "conversation.allow_unavailable",
    );
    expect((await answer("expired", "quit", { digest: "broken" })).statusCode).toBe(202);
    await ask("only-broad", {
      options: options.slice(1),
      review: { ...review, scopes: { turn: "turn", session: "session" }, missing: ["target"] },
    });
    expect((await page("after=4&limit=1")).json().events[0].payload.options).toEqual(negative);
    await ask("failed", {
      options: negative,
      review: {
        complete: false,
        text: null,
        reason: "too_large",
        missing: [],
        scopes: {},
        digest: null,
      },
    });
    expect((await answer("failed", "once", { digest })).statusCode).toBe(400);
    expect((await answer("failed", "quit")).statusCode).toBe(202);
    const payload = { noticeId: randomUUID(), code: "approval_unavailable" };
    await expect(
      append([{ type: "external_notice", payload: { ...payload, args: marker } }]),
    ).rejects.toThrow();
    await append([{ type: "external_notice", payload }]);
    expect((await page("before=end")).json().events.at(-1).payload).toEqual(payload);
  }));

it.each(["turn", "no", "expired"])(
  "resolves once and claims one dispatch across replicas against %s",
  (rival) =>
    withOrgScope(orgId, async () => {
      const { id, ask, answer, row, expire, who, bindingId, placement_id } = await fixture();
      const requestId = randomUUID();
      await ask(requestId);
      if (rival === "expired") await expire(requestId);
      const responses = await Promise.all([
        answer(requestId, "once", { digest }),
        answer(
          requestId,
          rival === "expired" ? "quit" : rival,
          rival === "turn" ? { digest } : {},
          second,
        ),
      ]);
      expect(responses.map((r) => r.statusCode).sort()).toEqual([202, 409]);
      const events = await db
        .selectFrom("conversation_events")
        .selectAll()
        .where("conversation_id", "=", id)
        .where("type", "=", "external_request_answered")
        .execute();
      expect(events).toHaveLength(1);
      const jobs = await db
        .selectFrom("outbox")
        .select("data")
        .where("job_name", "=", "external-answer")
        .where(sql<string>`data->>'conversationId'`, "=", id)
        .execute();
      expect(jobs).toHaveLength(1);
      const job = jobs[0]?.data as unknown as ExternalCallJobData;
      const saved = await row(requestId);
      const positive = job.optionId === "once" || job.optionId === "turn";
      const evidence = positive ? { digest, expiresAt: saved.expires_at?.getTime() } : {};
      expect(job.decisionId).toBe(saved.id);
      expect(saved.decision).toMatchObject({ ...evidence, optionId: job.optionId });
      if (positive) {
        const setDecision = async (value: unknown) =>
          db
            .updateTable("device_host_decisions")
            .set({ decision: JSON.stringify(value) })
            .where("id", "=", saved.id)
            .execute();
        for (const patch of [{ digest: undefined }, { expiresAt: 1 }]) {
          await setDecision({ ...(saved.decision as object), ...patch });
          expect((await prepareDelivery(db, logger, job)).kind).toBe("done");
        }
        await setDecision(saved.decision);
      }
      const plan = await prepareDelivery(db, logger, job);
      if (plan.kind !== "call") throw Error("Missing delivery");
      const send = vi.fn(async () => {});
      await dispatchTargetCall(
        db,
        a.app.get(KernelConfigService),
        {
          extension: "local-agents",
          config: {},
          impl: { answer: send } as unknown as ConversationTarget,
        },
        job,
        plan.plan,
        null,
        new AbortController().signal,
      );
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ ...evidence, requestId, optionId: job.optionId }),
      );
      const body = {
        op: "answer",
        conversationId: id,
        requestId,
        optionId: job.optionId,
        ...evidence,
      };
      const user = { ...who, call: null };
      const service = "local-agents.agents";
      await db
        .updateTable("device_work_bindings")
        .set({
          required_scope: JSON.stringify({
            initiator: "person",
            agent: "claude",
            mode: "manual",
            root: `~/.capybara/workspace/${who.deviceId}`,
          }),
        })
        .where("id", "=", bindingId)
        .execute();
      const admit = (kernel: TestKernel, extra: Record<string, unknown> = {}) =>
        kernel.app
          .get(LocalAdmissions)
          .prepare(
            user,
            service,
            placement_id,
            who.deviceId,
            Buffer.from(JSON.stringify({ ...body, ...extra })),
            { call: "answer", conversationId: id, decisionId: saved.id },
          );
      if (positive) {
        for (const extra of [
          { digest: "0".repeat(64) },
          { digest: undefined },
          { expiresAt: Date.now() + 500000 },
          { expiresAt: undefined },
        ]) {
          await expect(admit(a, extra)).rejects.toMatchObject({
            code: "conversation.request_closed",
          });
        }
      }
      const attempts = await Promise.allSettled([admit(a), admit(b)]);
      expect(attempts.filter((v) => v.status === "fulfilled")).toHaveLength(1);
      expect((await prepareDelivery(db, logger, job)).kind).toBe("done");
      const won = attempts.find((v) => v.status === "fulfilled")?.value;
      if (!won) throw Error("missing admission");
      const check = () =>
        a.app
          .get(TransactionHost)
          .run(() => a.app.get(LocalAdmissions).validate(user, service, placement_id, won));
      await check();
      if (positive) {
        const proof = won.proof;
        won.proof = { ...proof, digest: "b".repeat(64) };
        await expect(check()).rejects.toMatchObject({ code: "conversation.request_closed" });
        won.proof = { ...proof, expiresAt: 1 };
        await expect(check()).rejects.toMatchObject({ code: "conversation.request_closed" });
        won.proof = { ...proof };
        // The gate can still cross the deadline while waiting on the active turn.
        const deadline = proof?.expiresAt;
        if (deadline === undefined) throw Error("Missing deadline");
        const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
        try {
          await expect(check()).resolves.toBeUndefined();
        } finally {
          clock.mockRestore();
        }
        await expire(requestId);
        await expect(check()).rejects.toMatchObject({ code: "conversation.request_closed" });
      }
    }),
);

it("replaces a grant expiring during offline delivery with one denial", () =>
  withOrgScope(orgId, async () => {
    const { id, ask, answer, row } = await fixture();
    const requestId = randomUUID();
    await ask(requestId);
    expect((await answer(requestId, "once", { digest })).statusCode).toBe(202);
    const { id: decisionId } = await row(requestId);
    const job: ExternalCallJobData = {
      orgId,
      conversationId: id,
      call: "answer",
      requestId,
      optionId: "once",
      decisionId,
    };
    const ready = await prepareDelivery(db, logger, job);
    if (ready.kind !== "call") throw Error("Missing initial delivery");
    // Keep the signed-off deadline and the row consistent. The clock alone must block a retry.
    await sql`UPDATE capybara.device_host_decisions SET expires_at=to_timestamp(1),
      decision=jsonb_set(decision,'{expiresAt}','1000') WHERE org_id=${orgId} AND id=${decisionId}`.execute(
      db.db,
    );
    const add = vi.fn();
    const markDelivered = vi.fn();
    const dropAndNotify = vi.fn();
    const holdUnsentAnswer = vi.fn(() =>
      a.app
        .get(TransactionHost)
        .run(() => holdUnsentAnswerTx(db, { add }, job, a.app.get(EventLog))),
    );
    await handleDeliveryError(
      { db, log: logger, holdUnsentAnswer, markDelivered, dropAndNotify },
      job,
      ready.plan,
      new Error("offline"),
      true,
    );
    expect(holdUnsentAnswer).toHaveBeenCalledWith(job);
    expect(add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ data: expect.objectContaining({ optionId: "no" }) }),
    );
    expect(markDelivered).not.toHaveBeenCalled();
    expect(dropAndNotify).not.toHaveBeenCalled();
    expect((await prepareDelivery(db, logger, job)).kind).toBe("done");
    expect((await row(requestId)).dispatched_at).toBeNull();
  }));

it("skips the target when the grant expires after preflight", () =>
  withOrgScope(orgId, async () => {
    const { id, ask, answer, row } = await fixture();
    const requestId = randomUUID();
    await ask(requestId);
    expect((await answer(requestId, "once", { digest })).statusCode).toBe(202);
    const { id: decisionId } = await row(requestId);
    const job: ExternalCallJobData = {
      orgId,
      conversationId: id,
      call: "answer",
      requestId,
      optionId: "once",
      decisionId,
    };
    const ready = await prepareDelivery(db, logger, job);
    if (ready.kind !== "call" || !ready.plan.proof?.expiresAt)
      throw Error("Missing prepared grant");
    const send = vi.fn(async () => {});
    await sql`UPDATE capybara.device_host_decisions SET expires_at=to_timestamp(1) WHERE id=${decisionId}`.execute(
      db.db,
    );
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      await dispatchTargetCall(
        db,
        a.app.get(KernelConfigService),
        {
          extension: "local-agents",
          config: {},
          impl: { answer: send } as unknown as ConversationTarget,
        },
        job,
        ready.plan,
        null,
        new AbortController().signal,
      );
      expect(send).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  }));

it("keeps a mixed question readable and answerable", () =>
  withOrgScope(orgId, async () => {
    const { ask, page, answer } = await fixture();
    const choices = [option("blue", "choice"), ...negative];
    await ask("question", {
      purpose: "question",
      review: undefined,
      options: choices,
      detail: "Choose a colour",
    });
    for (const query of ["after=0", "after=0&limit=1"]) {
      expect((await page(query)).json().events[0].payload).toMatchObject({
        options: choices,
        detail: "Choose a colour",
      });
    }
    expect((await answer("question", "blue")).statusCode).toBe(202);
  }));

it.each([
  '{"destination":"projectSettings"}',
  "{}",
  '{"destination":"user","destination":"session"}',
])("refuses non-session changes %s", (change) =>
  withOrgScope(orgId, async () => {
    const { ask, page, answer } = await fixture();
    const body = `{"input":{"appliedSessionPermissions":[${change}]}}`;
    const proof = externalReviewDigest(body);
    await ask("permission", { review: { ...review, text: body, digest: proof } });
    expect((await answer("permission", "session", { digest: proof })).json().error?.code).toBe(
      "conversation.allow_unavailable",
    );
    expect((await page("after=0&limit=1")).json().events[0].payload.options).toEqual(
      options.filter((o) => o.id !== "session"),
    );
    expect((await answer("permission", "once", { digest: proof })).statusCode).toBe(202);
  }),
);

it.each(["deny", "cancel", "none", "close", "claim"])(
  "settles expired answers across replicas with %s",
  (scenario) =>
    withOrgScope(orgId, async () => {
      const { id, ask, answer, row, page, append, expire, who, bindingId, placement_id } =
        await fixture();
      const requestId = randomUUID();
      const offered = negative.slice(scenario === "none" ? 2 : Number(scenario === "cancel"));
      await ask(requestId, {
        options: [options[2], ...offered],
        review: { ...review, scopes: { session: "session" } },
      });
      expect((await answer(requestId, "session", { digest })).statusCode).toBe(202);
      const saved = await row(requestId);
      const job: ExternalCallJobData = {
        orgId,
        conversationId: id,
        call: "answer",
        requestId,
        optionId: "session",
        decisionId: saved.id,
      };
      const deliver = (kernel: TestKernel) =>
        kernel.app.get(ExternalConversationsService).deliver(job, true, AbortSignal.timeout(10000));
      await expire(requestId);
      if (scenario === "claim") {
        await db
          .updateTable("device_work_bindings")
          .set({
            required_scope: JSON.stringify({
              initiator: "person",
              agent: "claude",
              mode: "manual",
              root: `~/.capybara/workspace/${who.deviceId}`,
            }),
          })
          .where("id", "=", bindingId)
          .execute();
        await Promise.all([
          deliver(b),
          expect(
            a.app.get(LocalAdmissions).prepare(
              { ...who, call: null },
              "local-agents.agents",
              placement_id,
              who.deviceId,
              Buffer.from(
                JSON.stringify({
                  op: "answer",
                  conversationId: id,
                  requestId,
                  optionId: "session",
                  digest,
                  expiresAt: saved.expires_at?.getTime(),
                }),
              ),
              { call: "answer", conversationId: id, decisionId: saved.id },
            ),
          ).rejects.toMatchObject({ code: "conversation.request_closed" }),
        ]);
      } else if (scenario === "close") {
        await Promise.all([
          deliver(b),
          append([
            { type: "external_request_closed", payload: { requestId, reason: "cancelled" } },
          ]),
        ]);
      } else await Promise.all([deliver(a), deliver(b)]);
      await deliver(a);
      const final = await row(requestId);
      expect(final.dispatched_at).toBeNull();
      const events = (await page("after=0")).json().events;
      const notices = events.filter((e: { type: string }) => e.type === "external_notice");
      const jobs = await db
        .selectFrom("outbox")
        .selectAll()
        .where("job_name", "=", "external-answer")
        .where(sql<string>`data->>'conversationId'`, "=", id)
        .execute();
      if (scenario === "close") {
        expect(final.closed_at).toBeTruthy();
        expect(notices.length).toBeLessThanOrEqual(1);
        expect(jobs).toHaveLength(1 + notices.length);
        return;
      }
      expect(notices).toHaveLength(1);
      expect(notices[0].payload).toMatchObject({
        requestId,
        code: "allow_expired",
      });
      expect(final.decision).toMatchObject({
        original: { optionId: "session", actor: accountId, decision: "allow-session" },
        reason: "expired",
      });
      expect(jobs).toHaveLength(scenario === "none" ? 1 : 2);
      if (scenario === "none") expect(final.closed_at).toBeTruthy();
      else {
        expect(final.decision).toMatchObject({
          decision: offered[0]?.answer.decision,
          optionId: offered[0]?.id,
        });
        expect(
          (
            await prepareDelivery(
              db,
              logger,
              jobs.find((j) => j.job_id.endsWith("-expired"))
                ?.data as unknown as ExternalCallJobData,
            )
          ).kind,
        ).toBe("call");
      }
    }),
);

it("backs off expired denials without exhausting them and keeps a single retry after reconnect", () =>
  withOrgScope(orgId, async () => {
    const { id, ask, expire, answer, row } = await fixture();
    await ask("retry");
    await expire("retry");
    expect((await answer("retry", "no")).statusCode).toBe(202);
    const job: ExternalCallJobData = {
      orgId,
      conversationId: id,
      call: "answer",
      requestId: "retry",
      optionId: "no",
      decisionId: (await row("retry")).id,
    };
    const add = vi.fn();
    const hold = (d: ExternalCallJobData) =>
      a.app.get(TransactionHost).run(() => holdUnsentAnswerTx(db, { add }, d, a.app.get(EventLog)));
    for (let i = 0; i < 12; i++) {
      const now = async () =>
        (
          await sql<{ now: Date }>`select clock_timestamp() as now`.execute(db.db)
        ).rows[0]?.now.getTime() ?? 0;
      const before = await now();
      // Compare the backoff against a shared clock sample. The worker and
      // Postgres may have different wall clocks even on a local container.
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(before);
      expect(await hold({ ...job, answerAttempt: i })).toBe(true);
      const delay = Math.min(1000 * 2 ** i, 300000);
      const time = add.mock.lastCall?.[0].runAt.getTime();
      expect(time).toBe(before + delay);
      expect(time).toBeGreaterThanOrEqual(before + delay);
      expect(time).toBeLessThanOrEqual((await now()) + delay);
    }
    expect(await hold({ ...job, answerWake: true })).toBe(true);
    expect(await hold({ ...job, answerAttempt: 12 })).toBe(false);
    expect(add).toHaveBeenCalledTimes(13);
  }));

async function readyAnswer(optionId = "no") {
  const f = await fixture();
  const { who, turnId, id, placement_id } = f;
  await db
    .updateTable("device_work_bindings")
    .set({
      required_scope: JSON.stringify({
        initiator: "person",
        agent: "claude",
        mode: "manual",
        root: `~/.capybara/workspace/${who.deviceId}`,
      }),
    })
    .where("id", "=", f.bindingId)
    .execute();
  const log = a.app.get(EventLog);
  await log.append(id, [
    {
      type: "external_user_message",
      payload: { messageId: turnId, text: "test", interrupt: false, deliverySeq: 1 },
    },
  ]);
  const requestId = randomUUID();
  await f.ask(requestId);
  expect(
    (await f.answer(requestId, optionId, optionId === "once" ? { digest } : {})).statusCode,
  ).toBe(202);
  const row = () => f.row(requestId);
  const saved = await row();
  const job: ExternalCallJobData = {
    orgId,
    conversationId: id,
    decisionId: saved.id,
    requestId,
    optionId,
    call: "answer",
  };
  const claim = async (option = optionId) => {
    const p = await a.app.get(LocalAdmissions).prepare(
      { ...who, call: null },
      "local-agents.agents",
      placement_id,
      who.deviceId,
      Buffer.from(
        JSON.stringify({
          op: "answer",
          requestId,
          conversationId: id,
          optionId: option,
          ...(option === "once" && { digest, expiresAt: saved.expires_at?.getTime() }),
        }),
      ),
      { call: "answer", conversationId: id, decisionId: saved.id },
    );
    if (!p) throw Error("No admission");
    return p;
  };
  const hold = (d = job, k = a) =>
    k.app
      .get(TransactionHost)
      .run(() =>
        holdUnsentAnswerTx(k.app.get(KernelDb), k.app.get(OutboxService), d, k.app.get(EventLog)),
      );
  const notices = async () =>
    (await log.readAfter(id, 0)).filter((e) => e.type === "external_notice").map((e) => e.payload);
  const stop = (click: number, pending = false) =>
    db
      .insertInto("local_stop_intents")
      .values({
        org_id: orgId,
        conversation_id: id,
        message_seq: "1",
        click_seq: String(click),
        pending_enrollment: pending ? "waiting" : null,
        undispatched: false,
      })
      .execute();
  const wake = async () => {
    const add = vi.fn();
    await wakeDeviceSends(db, { add }, orgId, who.deviceId, "ready");
    return add.mock.calls.filter(([j]) => j.name === "external-answer");
  };
  const jobs = () =>
    db
      .selectFrom("outbox")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("job_name", "=", "external-answer")
      .where(sql<string>`data->>'decisionId'`, "=", saved.id)
      .execute();
  const age = (minutes: number) =>
    sql`UPDATE capybara.device_host_decisions SET dispatched_at=clock_timestamp()-${minutes}*interval '1 minute' WHERE id=${saved.id} AND org_id=${orgId}`.execute(
      db.db,
    );
  return {
    id,
    row,
    job,
    claim,
    hold,
    notices,
    stop,
    wake,
    jobs,
    age,
    who,
    placement_id,
    bindingId: f.bindingId,
    expire: () => f.expire(requestId),
  };
}
const sweep = (k: TestKernel) => k.app.get(ExternalConversationsService).resumeStalled();
const bytes = (reply: unknown) => Buffer.from(JSON.stringify(reply));
it.each([
  ["accepted", { ok: true }, "accepted"],
  ["duplicate", { ok: true, code: "already_handled" }, "already_handled"],
  ["failed", { ok: false, error: "failed" }, "uncertain"],
  ["unknown", { ok: false, code: "uncertain", error: "unknown" }, "uncertain"],
  [
    "sealed",
    { ok: false, code: "service_restarting", reason: "placement_sealed", error: "sealed" },
    "uncertain",
  ],
  [
    "pending",
    { ok: false, code: "service_restarting", reason: "reconciliation_pending", error: "busy" },
    "uncertain",
  ],
  ["gone", { ok: false, code: "tree_gone", error: "gone" }, "tree_gone"],
] as const)("records the answer receipt once for %s", (_label, reply, receipt) =>
  withOrgScope(orgId, async () => {
    const f = await readyAnswer();
    const p = await f.claim();
    await Promise.all([a, b].map((k) => k.app.get(LocalAdmissions).finish(p, bytes(reply))));
    expect((await f.row()).decision).toMatchObject({ receipt });
    expect((await f.row()).dispatched_at).toBeTruthy();
    expect(await f.notices()).toEqual(
      receipt === "uncertain" ? [expect.objectContaining({ code: "answer_uncertain" })] : [],
    );
    if (receipt === "tree_gone") expect((await f.row()).closed_at).toBeTruthy();
    expect(await f.wake()).toHaveLength(0);
  }),
);

it("sweeps a crashed grant once across replicas, preserving historical and in-flight claims", () =>
  withOrgScope(orgId, async () => {
    const f = await readyAnswer("once"),
      legacy = await readyAnswer();
    const p = await f.claim();
    await legacy.claim();
    await sql`UPDATE capybara.device_host_decisions SET decision=decision-'receipt' WHERE org_id=${orgId} AND id=${legacy.job.decisionId}`.execute(
      db.db,
    );
    await legacy.age(60);
    await f.age(11);
    await sweep(a);
    expect(await f.notices()).toEqual([]);
    await f.age(16);
    await Promise.all([sweep(a), sweep(b)]);
    await a.app.get(LocalAdmissions).finish(p, bytes({ ok: true }));
    await b.app.get(LocalAdmissions).finish(p, undefined, true);
    expect(await f.notices()).toEqual([expect.objectContaining({ code: "answer_uncertain" })]);
    expect((await f.row()).decision).toMatchObject({ receipt: "uncertain" });
    expect((await f.row()).dispatched_at).toBeTruthy();
    expect((await prepareDelivery(db, logger, f.job)).kind).toBe("done");
    expect(await legacy.notices()).toEqual([]);
  }));

it("serializes a real confirmation racing the answer sweep", () =>
  withOrgScope(orgId, async () => {
    const f = await readyAnswer("once");
    const p = await f.claim();
    expect((await f.row()).decision).toMatchObject({ receipt: "pending" });
    await f.age(16);
    await Promise.all([sweep(b), a.app.get(LocalAdmissions).finish(p, bytes({ ok: true }))]);
    const { receipt } = (await f.row()).decision as { receipt: string };
    expect(["accepted", "uncertain"]).toContain(receipt);
    expect(await f.notices()).toHaveLength(receipt === "accepted" ? 0 : 1);
  }));

it.each(["once", "no", "quit"])(
  "releases only a proven unsent %s with a durable retry and fences stale settlement",
  (option) =>
    withOrgScope(orgId, async () => {
      const f = await readyAnswer(option);
      const p = await f.claim();
      await a.app.get(LocalAdmissions).finish(p, undefined, true);
      expect((await f.row()).dispatched_at).toBeNull();
      expect(await f.jobs()).toHaveLength(2);
      await f.hold();
      const next = await f.claim();
      await a.app.get(LocalAdmissions).finish(p, undefined, true);
      expect((await f.row()).dispatched_at).toBeTruthy();
      await b.app.get(LocalAdmissions).finish(next, bytes({ ok: true }));
      expect(await f.notices()).toEqual([]);
      expect(await f.jobs()).toHaveLength(2);
    }),
);

it.each(["later", "pending", "earlier"])(
  "compares expired grants with a %s stop in the same turn",
  (scenario) =>
    withOrgScope(orgId, async () => {
      const f = await readyAnswer("once");
      await f.stop(scenario === "later" ? 3 : 1, scenario === "pending");
      await f.expire();
      await f.hold();
      expect((await f.row()).decision).toMatchObject({ original: { optionId: "once" } });
      if (scenario !== "earlier") {
        expect((await f.row()).closed_at).toBeTruthy();
        expect(await f.jobs()).toHaveLength(1);
        expect(await f.notices()).toEqual([expect.objectContaining({ code: "allow_expired" })]);
        return;
      }
      expect(await f.wake()).toHaveLength(1);
      expect((await prepareDelivery(db, logger, { ...f.job, optionId: "no" })).kind).toBe("call");
      expect(await f.notices()).toEqual([
        { code: "allow_expired", requestId: f.job.requestId, noticeId: f.job.decisionId },
      ]);
      await b.app.get(LocalAdmissions).finish(await f.claim("no"), bytes({ ok: true }));
      expect((await f.notices()).at(-1)).toEqual({
        code: "allow_declined",
        requestId: f.job.requestId,
        noticeId: f.job.decisionId,
      });
    }),
);

it.each(["archived", "deleted", "stopped", "user"])(
  "filters ready wakes for %s requests",
  (scenario) =>
    withOrgScope(orgId, async () => {
      const f = await readyAnswer(scenario === "user" ? "no" : "once");
      await f.expire();
      if (scenario !== "user") await f.hold();
      if (scenario === "archived" || scenario === "deleted")
        await db
          .updateTable("conversations")
          .set(scenario === "archived" ? { archived_at: new Date() } : { deleted_at: new Date() })
          .where("id", "=", f.id)
          .execute();
      else await f.stop(3);
      expect(await f.wake()).toHaveLength(scenario === "user" ? 1 : 0);
    }),
);

it("coalesces failed ready wakes until the scheduled retry is due", () =>
  withOrgScope(orgId, async () => {
    const f = await readyAnswer("quit");
    await f.hold();
    const wake = { ...f.job, answerWake: true as const };
    await Promise.all([f.hold(wake), f.hold(wake, b)]);
    expect(await f.jobs()).toHaveLength(2);
    expect((await f.row()).decision).toMatchObject({ retry: 1 });
    await sql`UPDATE capybara.device_host_decisions SET decision=jsonb_set(decision,'{retryAt}','0') WHERE org_id=${orgId} AND id=${f.job.decisionId}`.execute(
      db.db,
    );
    await Promise.all([f.hold(wake, b), f.hold({ ...f.job, answerAttempt: 1 })]);
    expect(await f.jobs()).toHaveLength(3);
  }));

it("keeps a minimum delay when the web worker clock is ahead of Postgres", () =>
  withOrgScope(orgId, async () => {
    const f = await readyAnswer("once");
    const ahead = Date.now() + 100000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(ahead);
    try {
      await f.hold();
    } finally {
      clock.mockRestore();
    }
    const scheduled = (await f.jobs()).find((j) => j.job_id.endsWith("-held-1"));
    expect(scheduled?.run_at?.getTime()).toBeGreaterThanOrEqual(ahead + 100);
  }));

it.each(["automatic", "closed", "deleted", "gone", "swept", "late"])(
  "keeps only the durable expiry fact or silently settles a closed answer (%s)",
  (scenario) =>
    withOrgScope(orgId, async () => {
      const automatic = !["deleted", "closed"].includes(scenario);
      const f = await readyAnswer(automatic ? "once" : "no");
      if (automatic) {
        await f.expire();
        await f.hold();
      }
      const p = await f.claim("no");
      if (scenario === "deleted")
        await sql`UPDATE capybara.conversations SET deleted_at=now() WHERE id=${f.id} AND org_id=${orgId}`.execute(
          db.db,
        );
      if (scenario === "closed" || scenario === "late")
        await sql`UPDATE capybara.device_host_decisions SET closed_at=now() WHERE id=${p.id} AND org_id=${orgId}`.execute(
          db.db,
        );
      if (["deleted", "closed", "swept"].includes(scenario)) {
        await f.age(20);
        await Promise.all([sweep(a), sweep(b)]);
      } else if (scenario === "gone")
        await a.app
          .get(LocalAdmissions)
          .finish(p, bytes({ ok: false, code: "tree_gone", error: "gone" }));
      else
        await a.app
          .get(LocalAdmissions)
          .finish(p, scenario === "late" ? bytes({ ok: true }) : undefined);
      const row = await f.row();
      expect(row.dispatched_at).toBeTruthy();
      expect(row.decision).toMatchObject({
        receipt:
          ({ gone: "tree_gone", late: "accepted" } as Record<string, string>)[scenario] ??
          "uncertain",
      });
      expect(await f.notices()).toEqual(
        automatic
          ? [{ noticeId: f.job.decisionId, requestId: f.job.requestId, code: "allow_expired" }]
          : [],
      );
    }),
);

it("recovers other answers beyond a failed first page and retries the bad row later", () =>
  withOrgScope(orgId, async () => {
    const bad = await readyAnswer(),
      good = await readyAnswer();
    await bad.claim();
    await bad.age(60);
    await good.claim();
    await good.age(20);
    const events = a.app.get(EventLog);
    const append = events.appendInReport.bind(events);
    const spy = vi.spyOn(events, "appendInReport").mockImplementation((id, items, ...args) => {
      if (id === bad.id) throw Error("failed notice");
      return append(id, items, ...args);
    });
    try {
      await a.app.get(AnswerRecovery).sweep(undefined, 1);
      expect((await bad.row()).decision).toMatchObject({ receipt: "pending" });
      expect((await good.row()).decision).toMatchObject({ receipt: "uncertain" });
      expect(logs.some((line) => line.includes(bad.id) && line.includes("answer recovery"))).toBe(
        true,
      );
    } finally {
      spy.mockRestore();
    }
    await sweep(b);
    expect(await bad.notices()).toHaveLength(1);
  }));

it("still re-owes stalled messages after sweep failure and propagates only cancellation", () =>
  withOrgScope(orgId, async () => {
    const f = await readyAnswer();
    await sql`UPDATE capybara.conversation_events SET created_at=now()-interval '30 minutes' WHERE org_id=${orgId} AND conversation_id=${f.id} AND type='external_user_message'`.execute(
      db.db,
    );
    await sql`UPDATE capybara.conversations SET external_delivered_seq=0 WHERE org_id=${orgId} AND id=${f.id}`.execute(
      db.db,
    );
    const spy = vi
      .spyOn(a.app.get(AnswerRecovery), "sweep")
      .mockRejectedValue(Error("scan failed"));
    const svc = a.app.get(ExternalConversationsService);
    try {
      expect(await svc.resumeStalled()).toBeGreaterThan(0);
      expect(logs.some((line) => line.includes("answer sweep"))).toBe(true);
      const reason = Error("abort recovery");
      await expect(svc.resumeStalled(AbortSignal.abort(reason))).rejects.toBe(reason);
    } finally {
      spy.mockRestore();
    }
  }));

it("uses the retry duration even when the worker clock trails Postgres", () =>
  withOrgScope(orgId, async () => {
    const f = await readyAnswer();
    const behind = Date.now() - 120000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(behind);
    try {
      await f.hold();
    } finally {
      clock.mockRestore();
    }
    const timer = (await f.jobs()).find((j) => j.job_id.endsWith("-held-1"));
    expect(timer?.run_at?.getTime()).toBe(behind + 1000);
  }));

it("keeps a due timer alive while a wake still holds the dispatch", () =>
  withOrgScope(orgId, async () => {
    const f = await readyAnswer();
    await f.hold();
    const p = await f.claim();
    await sql`UPDATE capybara.device_host_decisions SET decision=jsonb_set(decision,'{retryAt}','0') WHERE org_id=${orgId} AND id=${p.id}`.execute(
      db.db,
    );
    const timer = { ...f.job, answerAttempt: 1 };
    const start = Date.now();
    const wait = await b.app
      .get(ExternalConversationsService)
      .deliver(timer, true, AbortSignal.timeout(10000));
    expect(wait).toMatchObject({ delayUntil: expect.any(Number) });
    expect((wait as { delayUntil: number }).delayUntil).toBeGreaterThanOrEqual(start + 100);
    await a.app.get(LocalAdmissions).finish(p, undefined, true);
    expect(await f.jobs()).toHaveLength(3);
  }));

it.each(["finish", "sweep"])("locks the conversation for update before %s appends", (kind) =>
  withOrgScope(orgId, async () => {
    const f = await readyAnswer();
    const p = await f.claim();
    const events = a.app.get(EventLog);
    const append = events.appendInReport.bind(events);
    let locked = false;
    const spy = vi.spyOn(events, "appendInReport").mockImplementationOnce(async (...args) => {
      locked = await runOutsideTransaction(() =>
        sql`SELECT id FROM capybara.conversations WHERE org_id=${orgId} AND id=${f.id} FOR KEY SHARE NOWAIT`
          .execute(b.app.get(KernelDb).db)
          .then(
            () => false,
            (e) => e.code === "55P03",
          ),
      );
      return append(...args);
    });
    try {
      if (kind === "sweep") {
        await f.age(20);
        await sweep(a);
      } else await a.app.get(LocalAdmissions).finish(p);
      expect(locked).toBe(true);
    } finally {
      spy.mockRestore();
    }
  }),
);

it("validates the conversation before locking the binding against tree cleanup", () =>
  withOrgScope(orgId, async () => {
    const f = await readyAnswer();
    const p = await f.claim();
    let validation: Promise<void> | undefined;
    try {
      await a.app.get(TransactionHost).run(async () => {
        const holder = await sql<{
          pid: number;
        }>`SELECT pg_backend_pid() AS pid FROM capybara.conversations WHERE org_id=${orgId} AND id=${f.id} FOR UPDATE`.execute(
          db.db,
        );
        validation = runOutsideTransaction(() =>
          b.app
            .get(TransactionHost)
            .run(() =>
              b.app
                .get(LocalAdmissions)
                .validate({ ...f.who, call: null }, "local-agents.agents", f.placement_id, p),
            ),
        );
        await vi.waitFor(async () => {
          const blocked =
            await sql`SELECT 1 FROM pg_stat_activity WHERE ${holder.rows[0]?.pid} = ANY(pg_blocking_pids(pid))`.execute(
              db.db,
            );
          expect(blocked.rows.length).toBeGreaterThan(0);
        });
        await sql`SELECT id FROM capybara.device_work_bindings WHERE org_id=${orgId} AND id=${f.bindingId} FOR UPDATE NOWAIT`.execute(
          db.db,
        );
      });
    } finally {
      await validation;
    }
  }));
