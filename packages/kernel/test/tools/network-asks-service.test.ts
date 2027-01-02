import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { UNKNOWN_RESULT_TEXT } from "../../src/runtime/context/pairing.js";
import { ExecutionRevoked } from "../../src/runtime/run-execution.js";
import { DeviceServices } from "../../src/sandbox/device-services.js";
import { CommandReviewService } from "../../src/sandbox/review/review.service.js";
import { addressLayerNote, deniedNote, onListNote } from "../../src/tools/network-asks.js";
import { ToolPipeline, type ToolStepContext } from "../../src/tools/pipeline.js";
import { QuestionsService } from "../../src/tools/questions.service.js";
import {
  fakeDeviceAccessCalls,
  setFakeDeviceAccessBeforeReport,
} from "../fixtures/extensions/fake-device-access/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createAgent,
  createConv,
  createOrgWithProviders,
  enableExtensions,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitForTerminal,
} from "../helpers/runs.js";

/** Public policy refusals from ctx.deviceAccess.reportBlockedHosts never authorize a retry. */
const FAKE_DEVICE_ACCESS = fileURLToPath(
  new URL("../fixtures/extensions/fake-device-access/index.ts", import.meta.url),
);
const NAVIGATE = "plugin__fake-device-access__navigate";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let ownerId: string;
let owner: Req;
let orgId: string;
let sandboxRoot: string;

beforeAll(async () => {
  sandboxRoot = await mkdtemp(join(tmpdir(), "cap-network-asks-service-"));
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        devices: {
          network: { mode: "allowlist", hosts: ["a.dev", "example.org", "cdn.example.org"] },
        },
        extensions: [
          MODEL_FAKE,
          fileURLToPath(new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url)),
          FAKE_DEVICE_ACCESS,
        ],
        extensionConfig: { "device-fake": { root: sandboxRoot } },
      },
    ),
  );
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await enableExtensions(raw, orgId, "fake-device-access");
  // Seed the stored restriction before creating devices. Exercise the settings API separately
  // so a failed settings write cannot skip all of the decision tests.
  const seeded = await sql<{ settings: unknown }>`UPDATE capybara.orgs
    SET settings = COALESCE(settings, '{}'::jsonb) || '{"deviceNetwork":{"hosts":["a.dev"]}}'::jsonb
    WHERE id = ${orgId} RETURNING settings`.execute(raw);
  expect(seeded.rows[0]?.settings).toMatchObject({
    deviceDefaultProvider: "device-fake",
    deviceNetwork: { hosts: ["a.dev"] },
  });
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (sandboxRoot) await rm(sandboxRoot, { recursive: true, force: true });
});

interface Setup {
  accountId: string;
  req: Req;
  deviceId: string;
  conversationId: string;
}

let s: Setup;

/**
 * A member with a session and a conversation on an instance restricted to a.dev.
 */
beforeEach(async () => {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const accountId = (
    await accountsFor(db).createLocal({ login, password: PW, displayName: `Dev ${login}` })
  ).id;
  await testMembers(db).add(orgId, accountId, "member", ownerId);
  const req = await session(k, login);
  const deviceId = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: accountId,
      name: "Box",
      provider: "device-fake",
    })
    .execute();
  const agentId = await createAgent(req, orgId);
  const conversationId = await createConv(req, orgId, agentId);
  await db
    .updateTable("conversations")
    .set({ device_policy: "auto", device_id: deviceId })
    .where("id", "=", conversationId)
    .execute();
  s = { accountId, req, deviceId, conversationId };
});

/**
 * The model calls `navigate` once, its service refused `blocked` (and `blockedAgain` on a re-run);
 * with `service` it first starts and asks the echo service.
 */
type Refused = string | { host: string; layer: string };
const navigate = (blocked: Refused[], blockedAgain?: Refused[], service = false) =>
  postMessage(
    s.req,
    orgId,
    s.conversationId,
    `tool:${NAVIGATE}:${JSON.stringify({
      url: "https://example.org/",
      blocked,
      ...(blockedAgain !== undefined && { blockedAgain }),
      ...(service && { service }),
    })}`,
  );

const networkAsks = () =>
  db
    .selectFrom("approvals")
    .select(["id", "status", "tool_key", "scopes", "detail", "requested_for"])
    .where("conversation_id", "=", s.conversationId)
    .where("kind", "=", "network")
    .execute();

const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], type: T) =>
  evs.filter((e): e is Extract<ConversationEvent, { type: T }> => e.type === type);

const results = async () =>
  ofType(await eventsOf(db, s.conversationId), "tool_result").map((e) => e.payload);

/** The invocations of the conversation's navigate calls so far (one logical call each key). */
const invocations = async () => {
  const keys = new Set(fakeDeviceAccessCalls());
  const counts = [...keys].map((key) => fakeDeviceAccessCalls().filter((x) => x === key).length);
  return { keys: keys.size, counts };
};

describe("network asks for extension service calls", () => {
  beforeEach(() => {
    fakeDeviceAccessCalls().splice(0);
  });

  it.each([
    ["approved", "next-command", 1, "none"],
    ["approved", "next-command", 2, "none"],
    ["approved", "next-command", 2, "answered"],
    ["approved", "next-command", 3, "answered"],
    ["approved", "next-command", 2, "woken"],
    ["approved", "next-command", 3, "woken"],
    ["approved", "next-command", 2, "expired"],
    ["approved", "next-command", 3, "expired"],
    ["approved", "next-use", 1, "none"],
    ["denied", "next-use", 1, "none"],
  ] as const)(
    "recovers a historical %s service call (%s, %i started, input %s)",
    async (status, appliesAt, attempts, input) => {
      const hasInput = input !== "none";
      const shouldResume = hasInput && attempts === 2;
      const log = k.app.get(EventLog);
      const lookup = vi.spyOn(log, "findByIdem");
      const pipeline = k.app.get(ToolPipeline) as unknown as {
        networkBlocked: (
          ctx: ToolStepContext,
          callId: string,
          key: string,
          input: unknown,
          report: unknown,
          pre: unknown,
          audit: unknown,
          result: { content: string; isError: boolean },
        ) => Promise<unknown>;
      };
      const id = randomUUID();
      const hosts = ["example.org"];
      const approved = status === "approved";
      const original = "Could not load https://example.org/.";
      // Interrupt after the real started event and service response. Restore the historical
      // decision in the database before the next worker claim sees that attempt.
      const cut = vi
        .spyOn(pipeline, "networkBlocked")
        .mockImplementationOnce(async (ctx, callId, key, _input, _report, _pre, _audit, result) => {
          await db
            .insertInto("approvals")
            .values({
              id,
              org_id: orgId,
              conversation_id: s.conversationId,
              run_id: ctx.runId,
              call_id: callId,
              kind: "network",
              tool_key: key,
              spec_hash: "network",
              connector_id: null,
              requested_for: s.accountId,
              approver_role: null,
              status,
              scopes: ["always"],
              scope: approved ? "always" : null,
              decided_by: s.accountId,
              decided_at: new Date(),
              expires_at: new Date(Date.now() + 86400000),
              detail: JSON.stringify({
                kind: "service",
                service: "fake-device-access",
                attempt: 1,
                deviceId: s.deviceId,
                hosts,
                appliesAt,
                url: "https://example.org/",
                result: { content: result.content, isError: result.isError },
                outcome: approved ? "always" : "denied",
                grantedHosts: approved ? hosts : [],
              }),
            })
            .execute();
          if (attempts >= 2) {
            // An older worker already started the approved retry.
            const [first] = ofType(await eventsOf(db, s.conversationId), "tool_call_started");
            if (!first || first.payload.callId !== callId) throw new Error("Missing first attempt");
            const start = (n: number) =>
              log.append(s.conversationId, [
                {
                  type: "tool_call_started",
                  runId: ctx.runId,
                  idemKey: `tool_started:${ctx.runId}:${callId}:${n}`,
                  payload: first.payload,
                },
              ]);
            await start(2);
            if (hasInput) {
              const questions = k.app.get(QuestionsService);
              const question = await questions.ask({
                orgId,
                conversationId: s.conversationId,
                runId: ctx.runId,
                step: ctx.step,
                callId,
                attempt: 2,
                toolKey: key,
                state: null,
                ...(input === "woken" && {
                  watch: {
                    deadlineMs: 60000,
                    accountId: s.accountId,
                    facts: {
                      role: ctx.role,
                      rootConversationId: s.conversationId,
                      unattended: false,
                    },
                  },
                }),
                form: {
                  title: "Finish in the browser",
                  fields: [
                    { key: "done", label: "Done", schema: { type: "boolean" }, required: true },
                  ],
                },
              });
              if (input === "answered") {
                await questions.answer(question.id, s.accountId, { done: true }, orgId);
              } else if (input === "woken") {
                await questions.wake(question.id);
              } else {
                await db
                  .updateTable("questions")
                  .set({ expires_at: sql<Date>`now() - interval '1 second'` })
                  .where("org_id", "=", orgId)
                  .where("id", "=", question.id)
                  .executeTakeFirstOrThrow();
                await questions.expire(question.id);
              }
              if (attempts === 3) await start(3);
            }
          }
          throw new ExecutionRevoked();
        });
      try {
        await navigate(hosts, ["evil.dev"]);
        const terminal = await waitForTerminal(db, s.conversationId, 1, 30000);
        expect(terminal[0]?.type).toBe("run_finished");
        expect(cut).toHaveBeenCalledOnce();
        const events = await eventsOf(db, s.conversationId);
        const started = ofType(events, "tool_call_started");
        expect(started).toHaveLength(shouldResume ? 3 : attempts);
        const callId = started[0]?.payload.callId;
        expect(await invocations()).toEqual({ keys: 1, counts: [shouldResume ? 2 : 1] });
        expect(await networkAsks()).toMatchObject([
          {
            id,
            status,
            detail: { attempt: 1, appliesAt, result: { content: original, isError: false } },
          },
        ]);
        const audits = await db
          .selectFrom("audit_events")
          .select("detail")
          .where("action", "=", "tool.called")
          .where("target", "=", s.conversationId)
          .execute();
        if (hasInput) {
          expect(ofType(events, "question_answered")).toMatchObject([
            {
              payload: {
                callId,
                outcome: input,
                answer: input === "answered" ? { done: true } : null,
              },
            },
          ]);
          if (input === "woken")
            expect(ofType(events, "question_asked")).toMatchObject([{ payload: { watch: true } }]);
          expect(lookup).toHaveBeenCalledWith(
            s.conversationId,
            `tool_started:${started[0]?.runId}:${callId}:3`,
          );
          if (shouldResume) {
            expect(await results()).toMatchObject([
              {
                callId,
                toolKey: NAVIGATE,
                content: input === "answered" ? "done: true" : "done: null",
                isError: false,
              },
            ]);
            expect(audits.map((a) => a.detail)).toMatchObject([
              { callId, toolKey: NAVIGATE, durationMs: expect.any(Number), isError: false },
            ]);
            return;
          }
        }
        if (attempts >= 2) {
          expect(started[1]?.payload).toEqual(started[0]?.payload);
          expect(await results()).toMatchObject([
            { callId, toolKey: NAVIGATE, content: UNKNOWN_RESULT_TEXT, isError: true },
          ]);
          expect(audits.map((a) => a.detail)).toMatchObject([
            { callId, toolKey: NAVIGATE, durationMs: null, isError: true },
          ]);
          return;
        }
        // The fixture interrupted before the first audit. Recovery must not invent a retry.
        expect(audits).toEqual([]);
        const note = approved
          ? "[network] The earlier approval for example.org grants no access now. Current public network policy determines access."
          : deniedNote(hosts);
        expect(await results()).toMatchObject([
          { callId, toolKey: NAVIGATE, content: `${original}\n\n${note}`, isError: false },
        ]);
      } finally {
        cut.mockRestore();
        lookup.mockRestore();
      }
    },
  );

  it.each([
    ["organization", "example.org"],
    ["platform", "evil.dev"],
  ])("reports a %s restriction without an ask, widening or retry", async (_, host) => {
    await navigate([host]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const events = await eventsOf(db, s.conversationId);
    expect(ofType(events, "network_blocked")).toHaveLength(1);
    expect(ofType(events, "approval_requested")).toEqual([]);
    expect(await networkAsks()).toEqual([]);
    expect(ofType(events, "run_finished")).toHaveLength(1);
    expect(await invocations()).toEqual({ keys: 1, counts: [1] });
    const [r, ...rest] = await results();
    expect(rest).toEqual([]);
    expect(r).toMatchObject({ toolKey: NAVIGATE, isError: false });
    expect(r?.content).toContain("Could not load https://example.org/.");
    expect(r?.content).toContain(
      `${host} was blocked by this device's network policy and cannot be allowed from this conversation`,
    );
    expect(r?.content).toContain("Ask an administrator to review the public network policy");
    expect(r?.content).not.toContain("added");
    expect(
      (
        await db
          .selectFrom("orgs")
          .select("settings")
          .where("id", "=", orgId)
          .executeTakeFirstOrThrow()
      ).settings,
    ).toMatchObject({ deviceNetwork: { hosts: ["a.dev"] } });
  });

  it("a host the service saw refused for its address gets the private-address note, never an ask", async () => {
    // the name resolves on the device to a private address (an /etc/hosts entry, a VPN): the
    // platform would allow the name, but no host grant reaches a closed address
    await navigate([{ host: "example.org", layer: "address" }]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    expect(await networkAsks()).toEqual([]);
    expect(await invocations()).toEqual({ keys: 1, counts: [1] });
    const [r] = await results();
    expect(r?.content).toContain("Could not load https://example.org/.");
    expect(r?.content).toContain(addressLayerNote(["example.org"]));
    expect(r?.content).not.toContain("organization admin");
  });

  it("a service cannot make an IP literal grantable: a device-layer literal is still an address", async () => {
    await navigate([{ host: "10.8.0.1", layer: "device" }]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    expect(await networkAsks()).toEqual([]);
    const [r] = await results();
    expect(r?.content).toContain(addressLayerNote(["10.8.0.1"]));
  });

  it.each(["cdn.example.org", "evil.dev"])(
    "never repeats the call or attributes a later refusal of %s to it",
    async (later) => {
      await navigate(["example.org"], [later]);
      await waitForTerminal(db, s.conversationId, 1, 20_000);
      expect(await invocations()).toEqual({ keys: 1, counts: [1] });
      expect(await networkAsks()).toEqual([]);
      const [r] = await results();
      expect(r?.content).toContain("Could not load https://example.org/.");
      expect(r?.content).toContain("example.org was blocked");
      expect(r?.content).not.toContain(later);
      expect(r?.content).not.toContain("already asked for network access");
    },
  );

  it("reports an allowed host awaiting installation without offering a grant", async () => {
    await navigate(["a.dev"]);
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    expect(await networkAsks()).toEqual([]);
    expect(await invocations()).toEqual({ keys: 1, counts: [1] });
    const [r] = await results();
    expect(r?.content).toContain(onListNote(["a.dev"], "next-use"));
  });

  it("a report about a device the conversation no longer works in is ignored: no ask, no note", async () => {
    // the launch passes the review (its classification is the review's own tests' concern)
    const review = vi
      .spyOn(k.app.get(CommandReviewService), "review")
      .mockResolvedValue({ decision: "allow", by: "rule", reason: "test", rule: null });
    // the conversation moves to another device of its owner after the service calls resolved it
    const other = randomUUID();
    await db
      .insertInto("devices")
      .values({
        id: other,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: s.accountId,
        name: "Other",
        provider: "device-fake",
      })
      .execute();
    setFakeDeviceAccessBeforeReport(async () => {
      await db
        .updateTable("conversations")
        .set({ device_policy: "auto", device_id: other })
        .where("id", "=", s.conversationId)
        .execute();
    });
    try {
      await navigate(["example.org"], undefined, true);
      await waitForTerminal(db, s.conversationId, 1, 20_000);
    } finally {
      setFakeDeviceAccessBeforeReport(undefined);
      review.mockRestore();
      // no service process outlives the test
      await withOrgScope(orgId, () =>
        k.app.get(DeviceServices).stop(
          {
            orgId,
            deviceId: s.deviceId,
            holderConversationId: s.conversationId,
            actor: { accountId: s.accountId, conversationId: s.conversationId },
          },
          "fake-device-access.echo",
          AbortSignal.timeout(30_000),
        ),
      );
    }
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    expect(await networkAsks()).toEqual([]);
    expect(ofType(await eventsOf(db, s.conversationId), "network_blocked")).toEqual([]);
    const [r] = await results();
    expect(r?.content).toBe("Could not load https://example.org/.");
  });
});

it("accepts the organization host list through the settings API", async () => {
  const otherOrg = await createOrgWithProviders(k, owner, "Network settings");
  const hosts = ["a.dev", "example.org", "cdn.example.org"];
  const url = `/api/v1/orgs/${otherOrg}/settings`;
  const res = await owner({ method: "PATCH", url, payload: { deviceNetwork: { hosts } } });
  expect(res.statusCode, res.body).toBe(200);
  const read = await owner({ method: "GET", url });
  expect(read.statusCode, read.body).toBe(200);
  expect(read.json()).toMatchObject({
    settings: { deviceNetwork: { hosts: [...hosts].sort() }, deviceDefaultProvider: "device-fake" },
    effectiveNetwork: { mode: "allowlist", hosts: [...hosts].sort() },
  });
});
