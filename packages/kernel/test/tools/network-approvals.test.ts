import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { assistantIdemKey } from "../../src/runtime/model-call.js";
import { Waits } from "../../src/runtime/waits.js";
import { instanceLimitsJson } from "../../src/sandbox/modes.js";
import { NetworkGrants } from "../../src/sandbox/network-grants.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import {
  type ApprovalRecord,
  ApprovalsService,
  NETWORK_ASK_CANCELLED_NOTE,
  type NetworkAskInput,
} from "../../src/tools/approvals.service.js";
import {
  deviceAskTerms,
  onListNote,
  planNetworkAsk,
  settledNetworkNotes,
  withNetworkNotes,
} from "../../src/tools/network-asks.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createAgent,
  createConv,
  createOrgWithProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

/** Public decisions remain readable and deniable. Only private requests are live. */
let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let k: TestKernel;
let ownerId: string;
let orgId: string;
let owner: Req;
let sandboxRoot: string;

beforeAll(async () => {
  sandboxRoot = await mkdtemp(join(tmpdir(), "cap-network-approvals-"));
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  redis = new Redis(rd.url);
  // no worker: a resumed run is enqueued and stays queued
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "gateway"],
        extensions: [
          MODEL_FAKE,
          fileURLToPath(new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url)),
        ],
        extensionConfig: { "device-fake": { root: sandboxRoot, limitsApplyAt: "fileSystem" } },
        devices: {
          network: { mode: "allowlist", hosts: ["a.dev", "b.dev"] },
          dialIn: { reconnectGraceSeconds: 2, leaseTtlMs: 6000 },
        },
      },
    ),
  );
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  // Seed the stored restriction before creating devices. Exercise the settings API separately
  // so a failed settings write cannot skip all of the decision tests.
  const seeded = await sql<{ settings: unknown }>`UPDATE capybara.orgs
    SET settings = COALESCE(settings, '{}'::jsonb) || '{"deviceNetwork":{"hosts":["a.dev"]}}'::jsonb
    WHERE id = ${orgId} RETURNING settings`.execute(raw);
  expect(seeded.rows[0]?.settings).toMatchObject({
    deviceDefaultProvider: "device-fake",
    deviceNetwork: { hosts: ["a.dev"] },
  });
  k.app.get(DeviceProviders).register({
    plugin: "@owner-private",
    version: "1",
    impl: {
      list: async () => [],
      declarations: {
        owner: true,
        outsideSandbox: false,
        privateHosts: true,
        hostServices: false,
        egressAllowlist: false,
      },
    } as unknown as DeviceProvider,
  });
});

afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (sandboxRoot) await rm(sandboxRoot, { recursive: true, force: true });
});

const approvals = () => k.app.get(ApprovalsService);

/** A member with a session, a device of their own and a conversation. */
interface Setup {
  accountId: string;
  req: Req;
  deviceId: string;
  conversationId: string;
  runId: string;
}

let s: Setup;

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
  const device = { deviceId };
  const agentId = await createAgent(req, orgId);
  const conversationId = await createConv(req, orgId, agentId);
  const runId = await run(conversationId, accountId);
  s = { accountId, req, ...device, conversationId, runId };
});

/** A waiting run of `conversationId` started by `accountId`. */
async function run(conversationId: string, accountId: string, budgetRunId: string | null = null) {
  const id = randomUUID();
  await sql`INSERT INTO capybara.runs (id, conversation_id, status, agent_version,
      trigger_account_id, trigger_seq, budget_run_id, waiting_since)
    VALUES (${id}, ${conversationId}, 'waiting', 1, ${accountId}, 0, ${budgetRunId}, now())`.execute(
    raw,
  );
  return id;
}

const KEPT = { content: "curl: (56) CONNECT tunnel failed, response 403", isError: true };

function inputFor(over: Partial<NetworkAskInput> = {}): NetworkAskInput {
  return {
    orgId,
    conversationId: s.conversationId,
    runId: s.runId,
    step: 1,
    toolKey: "Bash",
    callId: `c-${randomUUID().slice(0, 8)}`,
    requestedFor: s.accountId,
    detail: {
      deviceId: s.deviceId,
      hosts: [
        { host: "files.slack.com", port: 443 },
        { host: "api.github.com", port: 443 },
      ],
      command: "curl https://files.slack.com/x",
      description: "Download the file",
      appliesAt: "next-command",
      result: KEPT,
    },
    scopes: ["once"],
    ...over,
  };
}

// Reproduce an already recorded public ask through the transactional history writer.
// Live requests below always exercise the public entry point.
function historicalAsk(over: Partial<NetworkAskInput> = {}): Promise<ApprovalRecord> {
  return withOrgScope(
    over.orgId ?? orgId,
    async () => (await approvals()["requestNetworkIn"](inputFor(over))).record,
  );
}

const ask = (over: Partial<NetworkAskInput> = {}) =>
  withOrgScope(over.orgId ?? orgId, () => approvals().requestNetwork(inputFor(over)));

const decide = (id: string, payload: Record<string, unknown>, req: Req = s.req) =>
  req({ method: "POST", url: `/api/v1/orgs/${orgId}/approvals/${id}/decision`, payload });

const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], type: T) =>
  evs.filter((e): e is Extract<ConversationEvent, { type: T }> => e.type === type);

const row = (id: string) =>
  db.selectFrom("approvals").selectAll().where("id", "=", id).executeTakeFirstOrThrow();

const runStatus = async (runId: string) =>
  (await db.selectFrom("runs").select("status").where("id", "=", runId).executeTakeFirstOrThrow())
    .status;

const networkAudits = (deviceId: string) =>
  db
    .selectFrom("audit_events")
    .select(["action", "actor_account_id", "detail"])
    .where("target", "=", deviceId)
    .where("action", "in", [
      "device.policy_changed",
      "device.network_allowed",
      "device.network_denied",
    ])
    .orderBy("id")
    .execute();

const execGrants = (runId: string, deviceId: string) =>
  withOrgScope(orgId, () => k.app.get(NetworkGrants).forExec({ orgId, runId, deviceId }));

describe("requestNetwork", () => {
  it.each(["once", "always"] as const)(
    "rejects new public %s requests before writing an ask",
    async (scope) => {
      await expect(ask({ scopes: [scope] })).rejects.toMatchObject({ code: "conflict" });
      expect(ofType(await eventsOf(db, s.conversationId), "approval_requested")).toEqual([]);
      expect(
        await db.selectFrom("approvals").select("id").where("run_id", "=", s.runId).execute(),
      ).toEqual([]);
    },
  );

  it("decodes a historical pending public request with its original hosts and result", async () => {
    const a = await historicalAsk();
    expect(a).toMatchObject({
      kind: "network",
      status: "pending",
      toolKey: "Bash",
      attempt: 1,
      requestedFor: s.accountId,
      approverRole: null,
      scopes: ["once"],
      detail: { deviceId: s.deviceId, result: KEPT },
    });
    const [requested] = ofType(await eventsOf(db, s.conversationId), "approval_requested");
    expect(requested?.payload).toEqual({
      step: 1,
      callId: a.callId,
      approvalId: a.id,
      toolKey: "Bash",
      expiresAt: a.expiresAt,
      network: { hosts: ["files.slack.com", "api.github.com"] },
      requestedFor: s.accountId,
      approverRole: null,
    });
    // expires like a tool approval (tools.approvalTimeoutHours, 24h by default)
    const hours = (new Date(a.expiresAt).getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
  });

  it("takes the attempt after the call's tool approvals; forCall sees only tool approvals; one ask per call", async () => {
    const callId = "c-shared";
    const tool = await withOrgScope(orgId, () =>
      approvals().request({
        orgId,
        conversationId: s.conversationId,
        runId: s.runId,
        step: 1,
        callId,
        toolKey: "Bash",
        specHash: "h",
        connectorId: null,
        input: { command: "curl x" },
        requestedFor: s.accountId,
        approverRole: null,
      }),
    );
    const toolForCall = () => withOrgScope(orgId, () => approvals().forCall(s.runId, callId));
    const net = await historicalAsk({ callId });
    expect(net.attempt).toBe(2);
    expect(await historicalAsk({ callId })).toMatchObject({ id: net.id });
    expect((await toolForCall())?.id).toBe(tool.id);
    expect((await withOrgScope(orgId, () => approvals().networkForCall(s.runId, callId)))?.id).toBe(
      net.id,
    );
    expect(
      await withOrgScope(orgId, () => approvals().networkForCall(s.runId, "c-none")),
    ).toBeNull();
    // deciding the network ask leaves the tool approval as it was
    expect((await decide(net.id, { decision: "deny" })).statusCode).toBe(200);
    expect((await toolForCall())?.status).toBe("pending");
  });

  async function createPrivateDevice() {
    const privateDeviceId = randomUUID();
    await db
      .insertInto("devices")
      .values({
        id: privateDeviceId,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: s.accountId,
        name: "Work MacBook",
        provider: "@owner-private",
        report: JSON.stringify({
          revision: "v1",
          description: { en: "Work MacBook" },
          home: "/home/owner",
          limits: [],
          reset: false,
        }),
      })
      .execute();
    await db
      .insertInto("device_machines")
      .values({
        id: randomUUID(),
        org_id: orgId,
        account_id: s.accountId,
        device_id: privateDeviceId,
        credential_hash: randomUUID(),
        os: "darwin",
        arch: "arm64",
        name: "Work MacBook",
        consent: JSON.stringify({
          epoch: randomUUID(),
          revision: 1,
          outsideSandbox: false,
          hostServices: false,
        }),
        consent_revision: 1,
      })
      .execute();

    return privateDeviceId;
  }

  it("measures escaped UTF-8 bytes and never keeps an incomplete command prefix", async () => {
    const deviceId = await createPrivateDevice();
    const limit = `😀${"\n".repeat(32766)}`;
    const request = (command: string) =>
      ask({
        detail: {
          class: "private",
          deviceId,
          hosts: [{ host: "db.internal:5432", port: 5432 }],
          command,
          description: null,
          appliesAt: "next-command",
          result: KEPT,
        },
      });
    const exact = await request(limit);
    expect(exact.detail).toMatchObject({
      command: limit,
      complete: true,
      reason: null,
      digest: createHash("sha256").update(limit).digest("hex"),
    });
    for (const [text, reason] of [
      [`${limit}x`, "too_large"],
      ["", "capture_failed"],
      [" \t\n\u0001\u200B\uFE0F", "capture_failed"],
      ["\ud800", "capture_failed"],
      ["a\0b", "capture_failed"],
    ] as const) {
      const failed = await request(text);
      expect(failed.detail).toMatchObject({ complete: false, reason });
      expect(failed.detail).not.toHaveProperty("digest");
      expect(failed.detail).not.toHaveProperty("command");
      expect(failed.detail?.result).toEqual(KEPT);
    }
  });

  it("accepts NUL in a private description without changing the reviewed command", async () => {
    const command = "curl db.internal:5432";
    const a = await ask({
      detail: {
        kind: "command",
        class: "private",
        deviceId: await createPrivateDevice(),
        hosts: [{ host: "db.internal:5432", port: 5432 }],
        command,
        description: "Fetch\0status",
        appliesAt: "next-command",
        result: KEPT,
      },
    });
    expect(await row(a.id)).toMatchObject({
      status: "pending",
      detail: {
        description: "Fetch\uFFFDstatus",
        command,
        complete: true,
        digest: createHash("sha256").update(command).digest("hex"),
      },
    });
  });

  it("cannot auto-approve a private command without an offered once scope", async () => {
    const a = await ask({
      scopes: ["always"],
      detail: {
        kind: "command",
        class: "private",
        deviceId: await createPrivateDevice(),
        hosts: [{ host: "db.internal:5432", port: 5432 }],
        command: "curl db.internal:5432",
        appliesAt: "next-command",
        result: KEPT,
      },
    });
    expect(a.detail).toMatchObject({ complete: true });
    const prompt = vi
      .spyOn(k.app.get(DevicesService), "needsOwnerDecision")
      .mockResolvedValue(false);
    try {
      await withOrgScope(orgId, () =>
        approvals().decidePrivateAskAutomatically(orgId, a.id, {
          approve: true,
          source: "full-access",
          reason: "test",
        }),
      );
      expect(await row(a.id)).toMatchObject({ status: "pending", scope: null, scopes: ["always"] });
      expect(await runStatus(s.runId)).toBe("waiting");
    } finally {
      prompt.mockRestore();
    }
  });

  it("verifies the stored private command before automatic approval even without an owner prompt", async () => {
    const deviceId = await createPrivateDevice();
    const a = await ask({
      detail: {
        kind: "command",
        class: "private",
        deviceId,
        hosts: [{ host: "db.internal:5432", port: 5432 }],
        command: "curl db.internal:5432",
        description: null,
        appliesAt: "next-command",
        result: KEPT,
      },
    });
    const auto = () =>
      withOrgScope(orgId, () =>
        approvals().decidePrivateAskAutomatically(orgId, a.id, {
          source: "full-access",
          approve: true,
          reason: "test",
        }),
      );
    const prompt = vi
      .spyOn(k.app.get(DevicesService), "needsOwnerDecision")
      .mockResolvedValue(false);
    try {
      for (const patch of [{ complete: false }, { command: "changed" }, { digest: null }]) {
        await sql`UPDATE capybara.approvals SET detail = ${JSON.stringify({ ...a.detail, ...patch })}::jsonb WHERE id = ${a.id}`.execute(
          raw,
        );
        await auto();
        expect((await row(a.id)).status).toBe("pending");
      }
      await sql`UPDATE capybara.approvals SET detail = ${JSON.stringify(a.detail)}::jsonb WHERE id = ${a.id}`.execute(
        raw,
      );
      await auto();
      expect((await row(a.id)).status).toBe("approved");
    } finally {
      prompt.mockRestore();
    }
  });

  it("includes the live device display name only for private network asks", async () => {
    const privateDeviceId = await createPrivateDevice();
    const privateAsk = await ask({
      toolKey: "browser_navigate",
      scopes: ["once", "always"],
      detail: {
        kind: "service",
        service: "browser",
        class: "private",
        deviceId: privateDeviceId,
        hosts: ["db.internal:5432"],
        attempt: 1,
        url: null,
        appliesAt: "next-command",
        result: KEPT,
      },
    });
    const namedRes = await s.req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/approvals/${privateAsk.id}`,
    });
    expect(namedRes.statusCode, namedRes.body).toBe(200);
    expect((namedRes.json() as { approval: { device: unknown } }).approval.device).toEqual({
      id: privateDeviceId,
      name: "Work MacBook",
    });

    await db
      .updateTable("devices")
      .set({ name: null })
      .where("id", "=", privateDeviceId)
      .where("org_id", "=", orgId)
      .execute();
    const defaultRes = await s.req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/approvals/${privateAsk.id}`,
    });
    expect(defaultRes.statusCode, defaultRes.body).toBe(200);
    expect((defaultRes.json() as { approval: { device: unknown } }).approval.device).toEqual({
      id: privateDeviceId,
      name: null,
    });

    await db
      .updateTable("devices")
      .set({ deleted_at: new Date() })
      .where("id", "=", privateDeviceId)
      .where("org_id", "=", orgId)
      .execute();
    const deletedRes = await s.req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/approvals/${privateAsk.id}`,
    });
    expect(deletedRes.statusCode, deletedRes.body).toBe(200);
    expect((deletedRes.json() as { approval: { device: unknown } }).approval.device).toBeNull();

    // An ordinary (non-private) network ask does not expose device metadata.
    const ordinaryAsk = await historicalAsk();
    const ordinaryRes = await s.req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/approvals/${ordinaryAsk.id}`,
    });
    expect(ordinaryRes.statusCode, ordinaryRes.body).toBe(200);
    expect((ordinaryRes.json() as { approval: { device: unknown } }).approval.device).toBeNull();
  });
});

describe("decide", () => {
  it("rejects a pending public once decision without changing the run, events or grants", async () => {
    const a = await historicalAsk();
    const before = await row(a.id);
    const res = await decide(a.id, { decision: "approve", scope: "once" });
    expect(res.statusCode, res.body).toBe(409);
    expect(errCode(res)).toBe("conflict");
    expect(await row(a.id)).toEqual(before);
    expect(await execGrants(s.runId, s.deviceId)).toBeUndefined();
    expect(ofType(await eventsOf(db, s.conversationId), "approval_decided")).toEqual([]);
    expect(await networkAudits(s.deviceId)).toEqual([]);
    expect(await db.selectFrom("tool_grants").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("conversation_tool_grants").selectAll().execute()).toEqual([]);
    expect(await runStatus(s.runId)).toBe("waiting");
  });

  it("deny: a reason, device.network_denied, nothing granted, the hosts refused in the run", async () => {
    const a = await historicalAsk();
    const res = await decide(a.id, { decision: "deny", reason: "Not this one" });
    expect(res.statusCode, res.body).toBe(200);
    expect(await execGrants(s.runId, s.deviceId)).toBeUndefined();
    const state = await withOrgScope(orgId, () => k.app.get(NetworkGrants).runState(s.runId));
    expect([...state.refused].sort()).toEqual(["api.github.com", "files.slack.com"]);
    const audits = await networkAudits(s.deviceId);
    expect(audits).toEqual([
      {
        action: "device.network_denied",
        actor_account_id: s.accountId,
        detail: expect.objectContaining({
          hosts: ["files.slack.com", "api.github.com"],
          outcome: "denied",
          scope: null,
          reason: "Not this one",
        }),
      },
    ]);
  });
});

const hostRefusal = (deviceId: string) =>
  withOrgScope(orgId, () => k.app.get(SandboxService).hostRefusal({ orgId, deviceId }));

const oldAddition = (over: Partial<NetworkAskInput> = {}) =>
  historicalAsk({
    detail: {
      deviceId: s.deviceId,
      hosts: [{ host: "b.dev", port: 443 }],
      command: "curl b.dev",
      description: null,
      appliesAt: "next-use",
      result: KEPT,
    },
    scopes: ["always"],
    ...over,
  });

/** The kept result the resumed run writes for the decided ask (the pipeline's settle note). */
const keptResultOf = async (a: ApprovalRecord) =>
  withNetworkNotes(
    KEPT.content,
    settledNetworkNotes(
      (await withOrgScope(orgId, () =>
        approvals().get(orgId, a.id, s.accountId),
      )) as unknown as ApprovalRecord,
      24,
    ) ?? [],
  );

const errCode = (res: { json(): unknown }) =>
  (res.json() as { error: { code: string } }).error.code;

describe("public policy on an ownerless instance", () => {
  const limits = () =>
    withOrgScope(orgId, () =>
      k.app.get(SandboxService).limitsState({ orgId, deviceId: s.deviceId }),
    );

  it("offers no additions inside or beyond the platform list and preserves next-use guidance", async () => {
    const terms = deviceAskTerms(await hostRefusal(s.deviceId));
    for (const hosts of [["a.dev"], ["b.dev"], ["x.dev"], ["b.dev", "x.dev"]])
      expect(terms.offer(hosts)).toBeNull();
    for (const host of ["b.dev", "x.dev"])
      expect(terms.refusal(host)).toContain(
        "Ask an administrator to review the public network policy",
      );
    const plan = planNetworkAsk(
      [{ host: "a.dev", port: 443, layer: "device" }],
      await withOrgScope(orgId, () => k.app.get(NetworkGrants).runState(s.runId, s.deviceId)),
      { unattended: null, ...terms },
    );
    expect(plan.ask).toEqual([]);
    expect(plan.notes).toEqual([onListNote(["a.dev"], "next-use")]);
  });

  it("keeps an old addition readable without applying it or granting it again", async () => {
    const a = await oldAddition();
    await sql`UPDATE capybara.approvals SET status='approved', scope='always', decided_by=${s.accountId},
      decided_at=now(), detail=detail || '{"outcome":"always","grantedHosts":["b.dev"]}'::jsonb WHERE id=${a.id}`.execute(
      raw,
    );
    const before = await row(a.id);
    expect(before.detail).toMatchObject({
      appliesAt: "next-use",
      outcome: "always",
      grantedHosts: ["b.dev"],
      result: KEPT,
    });
    expect(await keptResultOf(a)).toBe(
      `${KEPT.content}\n\n[network] The earlier approval for b.dev grants no access now. Current public network policy determines access.`,
    );
    expect(await row(a.id)).toEqual(before);
    expect(await execGrants(s.runId, s.deviceId)).toBeUndefined();
    expect((await limits()).effective.network.hosts).toEqual(["a.dev"]);
  });

  it("keeps the old scope and session checks and refuses a stale addition before a device write", async () => {
    const { effective } = await limits();
    await sql`INSERT INTO capybara.device_instances (device_id,org_id,provider,status,handle,fs_status,fs_handle,instance_limits)
      VALUES (${s.deviceId},${orgId},'device-fake','suspended','{"id":"fake-i"}'::jsonb,'ready','{"id":"fs-i"}'::jsonb,
      ${instanceLimitsJson(effective, undefined, undefined, 0)}::jsonb)`.execute(raw);
    const a = await oldAddition();
    expect(a.scopes).toEqual(["always"]);
    expect(a.detail).toMatchObject({ appliesAt: "next-use" });
    for (const payload of [{ decision: "approve", scope: "once" }, { decision: "approve" }]) {
      const res = await decide(a.id, payload);
      expect(res.statusCode).toBe(409);
      expect(errCode(res)).toBe("approval.scope_not_allowed");
    }
    await expect(
      withOrgScope(orgId, () =>
        approvals().decide(orgId, a.id, s.accountId as never, {
          decision: "approve",
          scope: "always",
        }),
      ),
    ).rejects.toMatchObject({ code: "auth.session_required" });
    const res = await decide(a.id, { decision: "approve", scope: "always" });
    expect(res.statusCode, res.body).toBe(409);
    expect(errCode(res)).toBe("conflict");
    expect((await row(a.id)).status).toBe("pending");
    expect(await execGrants(s.runId, s.deviceId)).toBeUndefined();
    expect(await networkAudits(s.deviceId)).toEqual([]);
    expect(await limits()).toMatchObject({
      applied: effective,
      effective: { network: { hosts: ["a.dev"] } },
      pendingNextUse: false,
      pendingFilesReset: false,
    });
  });

  it("rejects a stale sub-agent addition without resetting Full consent on the root", async () => {
    const consent = { deviceId: s.deviceId, scopeRevision: "test" };
    await sql`UPDATE capybara.conversations SET device_policy='auto',device_id=${s.deviceId},permission_profile='full-access',
      permission_consent=${JSON.stringify(consent)}::jsonb WHERE id=${s.conversationId}`.execute(
      raw,
    );
    const child = await subagentConversation();
    const a = await oldAddition({
      conversationId: child,
      runId: await run(child, s.accountId, s.runId),
    });
    const res = await decide(a.id, { decision: "approve", scope: "always" });
    expect(res.statusCode, res.body).toBe(409);
    expect(errCode(res)).toBe("conflict");
    expect((await row(a.id)).status).toBe("pending");
    expect(
      await db
        .selectFrom("conversations")
        .select(["permission_profile", "permission_consent"])
        .where("id", "=", s.conversationId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ permission_profile: "full-access", permission_consent: consent });
    expect((await limits()).effective.network.hosts).toEqual(["a.dev"]);
  });
});

/** A sub-agent's conversation under the setup's conversation. */
async function subagentConversation(): Promise<string> {
  const id = randomUUID();
  await sql`INSERT INTO capybara.conversations
      (id, org_id, agent_id, account_id, kind, parent_conversation_id)
    SELECT ${id}, org_id, agent_id, account_id, 'subagent', id
      FROM capybara.conversations WHERE id = ${s.conversationId}`.execute(raw);
  return id;
}

describe("settling without a decision", () => {
  it("a reply by the run's starter skips the asks here and in a sub-agent's conversation; the runs resume", async () => {
    const here = await historicalAsk();
    // a sub-agent's conversation and run (its trigger account is the person's, as dispatched)
    const childConv = await subagentConversation();
    const childRun = await run(childConv, s.accountId, s.runId);
    const child = await historicalAsk({ conversationId: childConv, runId: childRun });
    // another person's run in a sub-agent's conversation is not theirs to skip
    const strangerConv = await subagentConversation();
    const strangerRun = await run(strangerConv, ownerId);
    const stranger = await historicalAsk({ conversationId: strangerConv, runId: strangerRun });

    await postMessage(s.req, orgId, s.conversationId, "never mind, use the cache");

    for (const [id, conv] of [
      [here.id, s.conversationId],
      [child.id, childConv],
    ] as const) {
      expect((await row(id)).status).toBe("skipped");
      const decided = ofType(await eventsOf(db, conv), "approval_decided").find(
        (e) => e.payload.approvalId === id,
      );
      expect(decided?.payload).toEqual({
        approvalId: id,
        callId: expect.any(String),
        decision: "skipped",
        byAccountId: s.accountId,
      });
    }
    expect((await row(stranger.id)).status).toBe("pending");
    await waitFor(async () => (await runStatus(s.runId)) === "queued", 10_000, "run resumed");
    await waitFor(async () => (await runStatus(childRun)) === "queued", 10_000, "child resumed");
    // a skipped host is not asked again in the run tree
    const state = await withOrgScope(orgId, () => k.app.get(NetworkGrants).runState(s.runId));
    expect(state.refused.has("files.slack.com")).toBe(true);
    // a skipped ask is no longer decidable
    const late = await decide(here.id, { decision: "approve" });
    expect(late.statusCode).toBe(409);
  });

  it("expiry: the wait timeout expires the ask like a tool approval", async () => {
    const a = await historicalAsk();
    await sql`UPDATE capybara.approvals SET expires_at = now() - interval '1 second'
      WHERE id = ${a.id}`.execute(raw);
    await withOrgScope(orgId, () => k.app.get(Waits).expire("approval", a.id));
    expect((await row(a.id)).status).toBe("expired");
    const decided = ofType(await eventsOf(db, s.conversationId), "approval_decided");
    expect(decided.map((e) => e.payload.decision)).toEqual(["expired"]);
    const late = await decide(a.id, { decision: "approve" });
    expect(late.statusCode).toBe(409);
  });

  it("abort: the call's result is the kept command result plus the cancelled note", async () => {
    const callId = "c-abort";
    await withOrgScope(orgId, () =>
      k.app.get(EventLog).append(s.conversationId, [
        {
          type: "assistant_message",
          runId: s.runId,
          idemKey: assistantIdemKey(s.runId, 1),
          payload: {
            step: 1,
            content: [
              { type: "tool_call", id: callId, name: "Bash", input: { command: "curl x" } },
            ],
            stopReason: "tool_use",
          },
        },
      ]),
    );
    const a = await historicalAsk({ callId });
    expect(
      await withOrgScope(orgId, () =>
        k.app.get(Waits).abortWaiting(s.conversationId, s.runId, s.accountId),
      ),
    ).toBe(true);
    expect((await row(a.id)).status).toBe("cancelled");
    const [result] = ofType(await eventsOf(db, s.conversationId), "tool_result");
    expect(result?.payload).toMatchObject({
      callId,
      toolKey: "Bash",
      content: `${KEPT.content}\n\n${NETWORK_ASK_CANCELLED_NOTE}`,
      isError: true,
    });
  });
});

it("accepts the organization host list through the settings API", async () => {
  const otherOrg = await createOrgWithProviders(k, owner, "Network settings");
  const hosts = ["a.dev", "b.dev"];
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
