import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONVERSATION_TARGET_EXTENSION_POINT,
  type ConversationTarget,
  EXTERNAL_EVENT_LIMITS,
  ExtensionPermissionError,
  type ExternalEvent,
  externalReviewDigest,
} from "@capybara-hq/plugin-sdk";
import {
  fakeExtensionEntry,
  openSse,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type FakeTargetCall,
  fakeTargetCalls,
  fakeTargetConversations,
  setFakeTargetDevices,
  setFakeTargetFail,
  setFakeTargetHold,
  setFakeTargetOnCall,
} from "../../../testing/fixtures/extensions/fake-conversation-target/src/index.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { externalTurnEvent } from "../../src/conversations/events/external.js";
import * as actionReader from "../../src/conversations/external/external-actions.js";
import {
  EXTERNAL_CALLS_QUEUE,
  TARGET_POINT,
} from "../../src/conversations/external/external-calls.js";
import {
  ExternalCallsProcessor,
  ExternalCallsSweepJob,
} from "../../src/conversations/external/external-calls.processor.js";
import {
  ExternalConversationsService,
  projectTargetModes,
} from "../../src/conversations/external/external-conversations.service.js";
import { withMirrorScope } from "../../src/conversations/external/mirror-scope.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { personOf } from "../../src/device-access/person-handles.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { narrowEntryOf } from "../../src/sandbox/device-call-authority.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { drainOutbox } from "../helpers/outbox.js";
import {
  createOrgWithProviders,
  enableExtensions,
  gate,
  observeFixtureGrants,
  PW,
  type Req,
  runConfig,
  session,
  setFixtureExtensionEnabled,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";
import { seedDevice } from "../helpers/sandbox.js";

/**
 * External conversations (local agents spec Part 2): one api + worker kernel with the
 * `fake-conversation-target` extension (an echo target). The first message creates the
 * conversation and owes `start`; later messages, answers, stops and deletions owe their calls
 * through the outbox (`cap-external-calls`); the target mirrors through `ctx.conversations`.
 */

const EXT = "fake-conversation-target";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;

/** Listeners on a processor's stop signal (plan 2.7a-4: a call follows it only while it runs). */
const stopListeners = (cls: abstract new (...a: never[]) => unknown) =>
  getEventListeners(
    (k.app.get(cls) as unknown as { stopping: AbortController }).stopping.signal,
    "abort",
  ).length;
let owner: Req;
/** A member of `orgId` too, with an org of their own. */
let other: Req;
let ownerCookie: () => string;
let ownerId: string;
/** The other member's account. */
let otherId: string;
let orgId: string;
/** Another org where the extension is on too (the other person's). */
let otherOrgId: string;
/** The `OUTBOX_DISPATCH_FAILS` seam: while true, nothing owed on the external queue is added. */
let hold = false;
/** The fake device provider's root directory. */
let root: string | undefined;
/** The owner's default device in `orgId`. */
let device: string;

const DEVICE_FAKE = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);

/** A device of the target's list. */
const onDevice = (deviceId: string, ready: boolean | null = true) => ({
  deviceId,
  ready,
  models: [],
  efforts: [],
  modes: [],
  defaults: {},
});

// The epoch poll starts lease revalidation in the background. Join the target's
// check before a direct mirror call captures a signal that a settle deadline can fence.
async function confirmTargetGrant() {
  expect(
    await k.app
      .get(ExtensionHost)
      .checkRevisionKey(EXT, `provides:${CONVERSATION_TARGET_EXTENSION_POINT}`),
  ).toBe(true);
}

async function setTargetEnabled(enabled: boolean) {
  await setFixtureExtensionEnabled(k, raw, orgId, EXT, enabled);
  // The switch helper refreshes on enable. A disabled call also checks the
  // revision grant before reporting that the target is off in this org.
  if (!enabled) await observeFixtureGrants(k);
  await confirmTargetGrant();
}

async function seedTargetDevice(accountId: string) {
  const id = await seedDevice(raw, orgId, accountId);
  // seedDevice also enables the device provider, which can advance the shared grant epoch.
  await observeFixtureGrants(k);
  await confirmTargetGrant();
  return id;
}

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  root = await mkdtemp(join(tmpdir(), "cap-external-"));
  const base = runConfig(
    { pg: pgc.url, redis: rd.url },
    {
      roles: ["api", "worker"],
      http: { publicUrl: "https://cap.example" },
      extensionConfig: { "device-fake": { root } },
    },
  );
  k = await startKernel(
    { ...base, extensions: [...base.extensions, DEVICE_FAKE, fakeExtensionEntry(EXT)] },
    {
      overrides: [
        {
          provide: OUTBOX_DISPATCH_FAILS,
          useValue: (queue: string) => hold && queue === EXTERNAL_CALLS_QUEUE,
        },
      ],
    },
  );
  const accounts = accountsFor(db);
  ownerId = (await accounts.createLocal({ login: "owner", password: PW, displayName: "O" })).id;
  otherId = (await accounts.createLocal({ login: "other", password: PW, displayName: "X" })).id;
  const jar = cookieJar();
  owner = asUser(k.http, jar);
  const login = await owner({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login: "owner", password: PW },
  });
  expect(login.statusCode).toBe(200);
  ownerCookie = () => jar.header() as string;
  orgId = await createOrgWithProviders(k, owner);
  await testMembers(db).add(orgId, otherId, "member", ownerId);
  other = await session(k, "other");
  otherOrgId = await createOrgWithProviders(k, other, "Other");
  await enableExtensions(raw, orgId, EXT);
  await enableExtensions(raw, otherOrgId, EXT);
  // the owner's default device (on the fake device provider), the one the echo target lists
  device = await withOrgScope(orgId, () =>
    k.app.get(ConversationDevices).forNew(orgId, ownerId, {}),
  ).then((id) => id as string);
  setFakeTargetDevices([onDevice(device)]);
  // Serving can precede the replica observing the fixture grants. If the epoch changes
  // during the first mirror write, its fence rejects the write and the worker retries start.
  await observeFixtureGrants(k);
  await confirmTargetGrant();
  const points = k.app.get(ExtensionPointDefaults);
  await waitFor(
    () => withOrgScope(orgId, () => points.serves(orgId, TARGET_POINT, EXT)),
    30_000,
    "the target serves",
  );
});

afterEach(async () => {
  hold = false;
  setFakeTargetOnCall(undefined);
  setFakeTargetDevices([onDevice(device)]);
  setFakeTargetFail(undefined);
  await setTargetEnabled(true);
});

afterAll(async () => {
  await k?.close();
  if (root) await rm(root, { recursive: true, force: true });
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const errCode = (r: { json(): unknown }) => (r.json() as { error?: { code?: string } }).error?.code;
const callsOf = (conversationId: string, method?: FakeTargetCall["method"]) =>
  fakeTargetCalls().filter(
    (c) =>
      c.args.conversationId === conversationId && (method === undefined || c.method === method),
  );

interface ConversationOut {
  id: string;
  kind: string;
  agentId: string | null;
  title: string | null;
  external: { extension: string; targetKey: string; label: string; state: string } | null;
  lastSeq: number;
}

/** A first message to the echo target; returns the response. */
const firstMessage = (text: string, extra: Record<string, unknown> = {}) =>
  owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations/first-message`,
    payload: {
      deviceId: device,
      target: { extension: EXT, targetKey: "echo" },
      message: { text, clientMessageId: randomUUID(), locale: "en" },
      ...extra,
    },
  });

/** A new external conversation; waits for its start to be echoed unless deliveries are held. */
async function startConversation(text = "hello"): Promise<string> {
  const r = await firstMessage(text);
  expect(r.statusCode, r.body).toBe(201);
  const id = (r.json() as { conversation: ConversationOut }).conversation.id;
  if (!hold) await waitFor(async () => (await echoes(id)).length >= 1, 30_000, "the start echoed");
  return id;
}

const eventsOf = (conversationId: string) =>
  db
    .selectFrom("conversation_events")
    .select(["seq", "type", "payload"])
    .where("conversation_id", "=", conversationId)
    .orderBy("seq")
    .execute();

/** The conversation's delivery cursor (`external_delivered_seq`). */
const deliveredSeq = async (conversationId: string) =>
  (
    await db
      .selectFrom("conversations")
      .select("external_delivered_seq")
      .where("id", "=", conversationId)
      .executeTakeFirstOrThrow()
  ).external_delivered_seq;

const echoes = async (conversationId: string) =>
  (await eventsOf(conversationId))
    .filter((e) => e.type === "external_message")
    .map((e) => (e.payload as { text: string }).text);

const owedRows = (conversationId: string) =>
  asPlatform("test: read the owed external calls", () =>
    db
      .selectFrom("outbox")
      .select(["queue", "job_name", "job_id", "data", "org_id"])
      .where("queue", "=", EXTERNAL_CALLS_QUEUE)
      .where("job_id", "like", `%-${conversationId}-%`)
      .orderBy("job_id")
      .execute(),
  );

/** Lets the held calls go: the owed rows due now, then a relay pass until none is left. */
async function release(): Promise<void> {
  hold = false;
  await asPlatform("test: make the held calls due", () =>
    k.app.get(TransactionHost).run(() =>
      db
        .updateTable("outbox")
        .set({ next_attempt_at: sql<Date>`now()` as unknown as Date })
        .where("queue", "=", EXTERNAL_CALLS_QUEUE)
        .execute(),
    ),
  );
  await drainOutbox(k.app, { queue: EXTERNAL_CALLS_QUEUE });
}

const send = (conversationId: string, payload: Record<string, unknown>) =>
  owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations/${conversationId}/messages`,
    payload,
  });

describe("targets and the first message", () => {
  it("lists the fake target", async () => {
    const r = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/conversation-targets` });
    expect(r.statusCode, r.body).toBe(200);
    const { targets } = r.json() as {
      targets: { extension: string; label: string; target: { key: string; label: unknown } }[];
    };
    expect(targets).toEqual([
      expect.objectContaining({
        extension: EXT,
        label: expect.any(String),
        target: {
          key: "echo",
          icon: null,
          label: { zh: "回声", en: "Echo" },
          devices: [onDevice(device)],
        },
      }),
    ]);
    expect(fakeTargetCalls().at(-1)).toEqual({
      method: "targets",
      args: { orgId, accountId: ownerId },
    });
  });

  it("projects mode policy only for matching managed launches and disables unavailable switches", () => {
    const modes = ["read-only", "default", "full-access"].map((id) => ({
      id,
      label: { zh: id, en: id },
      launch: { agent: "codex" as const, mode: id as "read-only" | "default" | "full-access" },
    }));
    const target = {
      key: "codex",
      label: { zh: "Codex", en: "Codex" },
      devices: [{ ...onDevice(device), modes }],
    } as const;
    const project = (restarting = false) =>
      projectTargetModes(
        { ...target, devices: [...target.devices] },
        new Set(restarting ? [device] : []),
      ).devices[0]?.modes;
    expect(project()).toMatchObject(
      ["read-only", "edits", "full"].map((tier) => ({
        policy: { tier, requiresOwnerReview: tier === "full", canSwitch: true, restarts: true },
      })),
    );
    expect(project(true)?.[0]?.policy?.canSwitch).toBe(false);
  });

  it("projects a recognized launch from a different provider without relying on target or option IDs", async () => {
    const plain = { id: "custom", label: { zh: "自定义", en: "Custom" } };
    const managed = {
      id: "native",
      label: { zh: "完全访问", en: "Full access" },
      launch: { agent: "codex", mode: "full-access" } as const,
    };
    setFakeTargetDevices([{ ...onDevice(device), modes: [plain, managed] }]);
    const r = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/conversation-targets` });
    expect(r.statusCode, r.body).toBe(200);
    const provider = r.json().targets[0];
    expect(provider.extension).not.toBe("local-agents");
    expect(provider.target.devices[0].modes).toEqual([
      plain,
      {
        ...managed,
        policy: { tier: "full", requiresOwnerReview: true, canSwitch: true, restarts: true },
      },
    ]);
  });

  it("passes through a target's ordinary modes without launch metadata", async () => {
    const modes = [{ id: "plan", label: { zh: "普通", en: "Ordinary" } }];
    const options = { ...onDevice(device), modes };
    setFakeTargetDevices([options]);
    const r = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/conversation-targets` });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().targets[0].target.devices[0]).toEqual(options);
  });

  it("lists modes with valid launch metadata and rejects malformed metadata", async () => {
    const mode = {
      id: "plan",
      label: { zh: "计划", en: "Plan" },
      launch: { agent: "claude", mode: "plan" } as const,
    };
    const options = { ...onDevice(device), modes: [mode] };
    setFakeTargetDevices([options]);
    const url = `/api/v1/orgs/${orgId}/conversation-targets`;
    const valid = await owner({ method: "GET", url });
    expect(valid.statusCode, valid.body).toBe(200);
    expect(valid.json().targets[0].target.devices[0].modes).toEqual([
      {
        ...mode,
        policy: { tier: "read-only", requiresOwnerReview: false, canSwitch: true, restarts: true },
      },
    ]);

    for (const launch of [
      { scope: { roots: [1.5] }, text: "allow_plan" },
      { scope: { roots: ["/"] }, text: "Allow plan" },
    ]) {
      setFakeTargetDevices([{ ...options, modes: [{ ...mode, launch: launch as never }] }]);
      const invalid = await owner({ method: "GET", url });
      expect(invalid.statusCode, invalid.body).toBe(200);
      expect(invalid.json().targets).toEqual([]);
    }
  });

  it("creates an external conversation from the first message and the target echoes", async () => {
    const listening = stopListeners(ExternalCallsProcessor);
    setFakeTargetDevices([
      {
        ...onDevice(device),
        models: [{ id: "m1", label: { zh: "M1", en: "M1" } }],
        modes: [{ id: "plan", label: { zh: "Plan", en: "Plan" } }],
      },
    ]);
    const clientMessageId = randomUUID();
    const body = {
      deviceId: device,
      target: { extension: EXT, targetKey: "echo" },
      model: "m1",
      mode: "plan",
      message: { text: "  hello there  ", clientMessageId, locale: "zh" },
    };
    const url = `/api/v1/orgs/${orgId}/conversations/first-message`;
    const r = await owner({ method: "POST", url, payload: body });
    expect(r.statusCode, r.body).toBe(201);
    const out = r.json() as {
      conversation: ConversationOut;
      event: { seq: number; type: string; payload: Record<string, unknown> };
    };
    const id = out.conversation.id;
    expect(out.conversation).toMatchObject({
      entry: "target",
      kind: "external",
      agentId: null,
      title: "hello there",
      external: { extension: EXT, targetKey: "echo", label: "回声", state: "idle" },
    });
    expect(out.event).toMatchObject({
      seq: 1,
      type: "external_user_message",
      payload: { text: "  hello there  ", interrupt: false, deliverySeq: 1, clientMessageId },
    });
    await waitFor(async () => (await echoes(id)).length === 1, 30_000, "the echo");
    expect(await echoes(id)).toEqual(["echo:   hello there  "]);
    expect((await eventsOf(id)).map((e) => e.type)).toEqual([
      "external_user_message",
      "external_message",
      "external_turn",
    ]);
    const [start] = callsOf(id, "start");
    expect(start?.args).toEqual({
      orgId,
      accountId: ownerId,
      conversationId: id,
      deviceId: device,
      targetKey: "echo",
      project: null,
      model: "m1",
      mode: "plan",
      text: "  hello there  ",
      messageId: out.event.payload.messageId,
    });
    // the cursor moves once the start call returned
    const row = await waitFor(async () => {
      const r = await db
        .selectFrom("conversations")
        .select(["title_source", "external_delivered_seq", "agent_id"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      return r.external_delivered_seq === "1" ? r : null;
    });
    expect(row).toEqual({ title_source: "generated", external_delivered_seq: "1", agent_id: null });
    expect(callsOf(id, "start")).toHaveLength(1);

    // a retry of the same first message answers with the same conversation and starts nothing
    const again = await owner({ method: "POST", url, payload: body });
    expect(again.statusCode, again.body).toBe(200);
    expect((again.json() as { conversation: ConversationOut }).conversation.id).toBe(id);
    for (const change of [
      { deviceId: randomUUID() },
      { mode: "different" },
      { message: { ...body.message, text: "changed" } },
    ]) {
      const conflict = await owner({ method: "POST", url, payload: { ...body, ...change } });
      expect(conflict.statusCode, conflict.body).toBe(409);
    }
    expect(callsOf(id, "start")).toHaveLength(1);

    // the conversation reads back through the messages route's answer and the view
    const unknownTarget = await firstMessage("x", {
      target: { extension: EXT, targetKey: "nope" },
    });
    expect(unknownTarget.statusCode).toBe(409);
    expect(errCode(unknownTarget)).toBe("conversation.target_unavailable");
    await vi.waitFor(() => expect(stopListeners(ExternalCallsProcessor)).toBe(listening));
  });

  it("start options must be ones the target offers on the conversation's device", async () => {
    const second = await seedTargetDevice(ownerId);
    setFakeTargetDevices([
      {
        ...onDevice(device),
        models: [{ id: "m1", label: { zh: "M1", en: "M1" } }],
        efforts: ["high"],
        modes: [{ id: "plan", label: { zh: "Plan", en: "Plan" } }],
      },
      { ...onDevice(second), models: [{ id: "m2", label: { zh: "M2", en: "M2" } }] },
    ]);
    const fits = await firstMessage("fits", { model: "m1", effort: "high", mode: "plan" });
    expect(fits.statusCode, fits.body).toBe(201);
    const detail = (created: typeof fits) => {
      const id = (created.json() as { conversation: ConversationOut }).conversation.id;
      return `/api/v1/orgs/${orgId}/conversations/${id}`;
    };
    const url = detail(fits);
    const read = await owner({ method: "GET", url });
    expect(read.statusCode, read.body).toBe(200);
    const external = read.json().conversation.external;
    expect(external).toMatchObject({ model: "m1", effort: "high" });
    expect(external).not.toHaveProperty("options");
    expect(external).not.toHaveProperty("launch");
    expect((await other({ method: "GET", url })).statusCode).toBe(404);
    // m2 is offered only on the other device; the default device is the one bound
    const otherDevice = await firstMessage("elsewhere", { model: "m2" });
    expect(otherDevice.statusCode).toBe(400);
    expect(errCode(otherDevice)).toBe("conversation.target_fields");
    const crafted = await firstMessage("crafted", { effort: "max", mode: "yolo" });
    expect(crafted.statusCode).toBe(400);
    expect(crafted.json()).toMatchObject({
      error: {
        code: "conversation.target_fields",
        details: [{ path: ["effort"] }, { path: ["mode"] }],
      },
    });
    // chosen with its device, m2 fits
    const chosen = await firstMessage("there", { model: "m2", deviceId: second });
    expect(chosen.statusCode, chosen.body).toBe(201);
    const onSecond = await owner({ method: "GET", url: detail(chosen) });
    expect(onSecond.json().conversation.external).toMatchObject({ model: "m2" });
    expect(onSecond.json().conversation.external).not.toHaveProperty("effort");
  });

  it("checks effort against the explicit or default model before starting", async () => {
    const label = { zh: "M", en: "M" };
    const models = [
      { id: "limited", label, efforts: ["vendor-id"] },
      { id: "off", label, efforts: [] },
      { id: "legacy", label },
    ];
    setFakeTargetDevices([
      { ...onDevice(device), models, efforts: ["high"], defaults: { model: "limited" } },
    ]);
    for (const choice of [
      { effort: "high" },
      { model: "limited", effort: "high" },
      { model: "off", effort: "high" },
      { model: "legacy", effort: "vendor-id" },
    ]) {
      const result = await firstMessage("invalid effort", choice);
      expect(result.statusCode, result.body).toBe(400);
      expect(result.json()).toMatchObject({
        error: { code: "conversation.target_fields", details: [{ path: ["effort"] }] },
      });
    }
    for (const choice of [
      { effort: "vendor-id" },
      { model: "legacy", effort: "high" },
      { model: "off" },
    ]) {
      const result = await firstMessage("allowed", choice);
      expect(result.statusCode, result.body).toBe(201);
    }
  });

  it("a message over the external text limit is refused with 400, never stored", async () => {
    const tooLong = "字".repeat(Math.floor(EXTERNAL_EVENT_LIMITS.textBytes / 3) + 1);
    const first = await firstMessage(tooLong);
    expect(first.statusCode).toBe(400);
    expect(first.json()).toMatchObject({
      error: { code: "validation_failed", details: [{ path: ["text"] }] },
    });
    const id = await startConversation("short first");
    const later = await send(id, { text: tooLong });
    expect(later.statusCode).toBe(400);
    expect(errCode(later)).toBe("validation_failed");
    expect(
      (await eventsOf(id))
        .filter((e) => e.type === "external_user_message")
        .map((e) => Number(e.seq)),
    ).toEqual([1]);
    // exactly at the limit fits
    const fits = await send(id, { text: "a".repeat(EXTERNAL_EVENT_LIMITS.textBytes) });
    expect(fits.statusCode, fits.body).toBe(202);
  });

  it("first message refuses permission with a target and target fields with an agent", async () => {
    const url = `/api/v1/orgs/${orgId}/conversations/first-message`;
    const withPermission = await firstMessage("hi", { permission: { profile: "approve-for-me" } });
    expect(withPermission.statusCode).toBe(400);
    expect(errCode(withPermission)).toBe("conversation.target_fields");
    const withFiles = await firstMessage("hi", {
      message: { text: "hi", clientMessageId: randomUUID(), files: [randomUUID()] },
    });
    expect(withFiles.statusCode).toBe(400);
    expect(errCode(withFiles)).toBe("conversation.target_fields");
    const agentWithMode = await owner({
      method: "POST",
      url,
      payload: {
        agentId: "some-agent",
        permission: { profile: "approve-for-me" },
        mode: "plan",
        message: { text: "hi", clientMessageId: randomUUID() },
      },
    });
    expect(agentWithMode.statusCode).toBe(400);
    expect(errCode(agentWithMode)).toBe("conversation.target_fields");
    const both = await owner({
      method: "POST",
      url,
      payload: {
        agentId: "some-agent",
        target: { extension: EXT, targetKey: "echo" },
        message: { text: "hi", clientMessageId: randomUUID() },
      },
    });
    expect(both.statusCode).toBe(400);
    expect(errCode(both)).toBe("validation_failed");
  });

  it("a start owed before a crash is delivered once", async () => {
    hold = true;
    const id = await startConversation("owed");
    // owed in the transaction that wrote the conversation; nothing reached the target yet
    expect(await owedRows(id)).toEqual([
      {
        queue: EXTERNAL_CALLS_QUEUE,
        job_name: "external-start",
        job_id: `ext-start-${id}-1`,
        data: { orgId, conversationId: id, call: "start", seq: 1 },
        org_id: orgId,
      },
    ]);
    expect(callsOf(id)).toEqual([]);
    await release();
    await waitFor(async () => (await echoes(id)).length === 1, 30_000, "the start delivered");
    // a second relay pass owes nothing more
    await drainOutbox(k.app, { queue: EXTERNAL_CALLS_QUEUE });
    expect(callsOf(id, "start")).toHaveLength(1);
    expect(await echoes(id)).toEqual(["echo: owed"]);
  });

  it("a target call's person handle is refused after the call settles", async () => {
    const seen: {
      method: FakeTargetCall["method"];
      conversationId: unknown;
      person: unknown;
      live: ReturnType<typeof personOf>;
    }[] = [];
    setFakeTargetOnCall((method, args) => {
      seen.push({
        method,
        conversationId: args.conversationId,
        person: args.person,
        live: personOf(args.person),
      });
    });
    const id = await startConversation("handle");
    // the call settled once the cursor moved past its message
    await waitFor(async () => (await deliveredSeq(id)) === "1", 30_000, "the start settled");
    const start = seen.find((s) => s.method === "start" && s.conversationId === id);
    // The start handle belongs to the owner and is bound to the conversation's device.
    expect(start?.live).toEqual({
      orgId,
      accountId: ownerId,
      deviceId: device,
      invocation: { conversationId: id, call: "start", messageId: expect.any(String) },
      authority: expect.anything(),
    });
    // the job acts on the device as the owner only through the conversation target entry
    expect(narrowEntryOf(start?.live?.authority)?.entry).toBe("conversationTarget");
    expect(personOf(start?.person)).toBeNull();
    // Deliver a device-bound call after resetting the probe, before the targets call is recorded.
    hold = true;
    const queued = await send(id, { text: "queued", clientMessageId: randomUUID() });
    expect(queued.statusCode, queued.body).toBe(202);
    seen.length = 0;
    await release();
    await waitFor(async () => (await deliveredSeq(id)) === "2");
    const sent = seen.find((s) => s.method === "send" && s.conversationId === id);
    expect(sent?.live).toEqual({
      orgId,
      accountId: ownerId,
      deviceId: device,
      invocation: { conversationId: id, call: "send", messageId: expect.any(String) },
      authority: expect.anything(),
    });

    expect(personOf(sent?.person)).toBeNull();
    const listed = await owner({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversation-targets`,
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const targets = seen.find((s) => s.method === "targets");
    // the targets route's own person, minted for this request
    expect(targets?.live).toEqual({ orgId, accountId: ownerId, authority: expect.anything() });
    expect(narrowEntryOf(targets?.live?.authority)).toBeUndefined();
    expect(personOf(targets?.person)).toBeNull();
  });
});

describe("later calls", () => {
  it("three quick sends reach the target in order, once each", async () => {
    const id = await startConversation("first");
    hold = true;
    for (const text of ["a", "b", "c"]) {
      const clientMessageId = randomUUID();
      const r = await send(id, { text, clientMessageId });
      expect(r.statusCode, r.body).toBe(202);
      expect(r.json().event.payload.clientMessageId).toBe(clientMessageId);
      const repeated = await send(id, { text, clientMessageId });
      expect(repeated.json().event).toEqual(r.json().event);
    }
    const sends = (await eventsOf(id)).filter((e) => e.type === "external_user_message");
    expect(sends.map((e) => (e.payload as { deliverySeq: number }).deliverySeq)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(callsOf(id, "send")).toEqual([]);
    await release();
    await waitFor(async () => callsOf(id, "send").length >= 3, 30_000, "three sends");
    await waitFor(async () => (await echoes(id)).length === 4, 30_000, "four echoes");
    expect(callsOf(id, "send").map((c) => c.args.text)).toEqual(["a", "b", "c"]);
    for (const call of callsOf(id, "send")) expect(call.args).not.toHaveProperty("clientMessageId");
    await waitFor(async () => (await deliveredSeq(id)) === "4", 30_000, "the cursor at 4");

    // only text: other message fields are refused, and interrupt is for external conversations
    const withModel = await send(id, { text: "x", effort: "high" });
    expect(withModel.statusCode).toBe(400);
    expect(errCode(withModel)).toBe("conversation.external_fields");
    const guarded = await send(id, { text: "local only", expectedLocalModeRevision: 1 });
    expect(guarded.statusCode, guarded.body).toBe(409);
    const interrupt = await send(id, { text: "stop that", interrupt: true });
    expect(interrupt.statusCode, interrupt.body).toBe(202);
    await waitFor(async () => callsOf(id, "send").length === 4, 30_000, "the interrupt");
    expect(callsOf(id, "send").at(-1)?.args).toMatchObject({ text: "stop that", interrupt: true });
  });

  it("a send that fails on its last attempt is dropped with a failed turn; the next one goes", async () => {
    const id = await startConversation("flaky");
    hold = true;
    for (const text of ["x", "y"]) expect((await send(id, { text })).statusCode).toBe(202);
    setFakeTargetFail({ send: "the agent crashed" });
    try {
      // the job's last attempt (the worker's, with the retries spent)
      await withOrgScope(orgId, () =>
        k.app
          .get(ExternalConversationsService)
          .deliver(
            { orgId, conversationId: id, call: "send", seq: 2 },
            true,
            new AbortController().signal,
          ),
      );
    } finally {
      setFakeTargetFail(undefined);
    }
    const turns = (await eventsOf(id)).filter((e) => e.type === "external_turn");
    expect(turns.at(-1)?.payload).toEqual({
      state: "failed",
      code: "target_unavailable",
    });
    // the cursor moved past the dropped message and the next one is owed again
    expect(await deliveredSeq(id)).toBe("2");
    expect((await owedRows(id)).map((o) => o.job_id)).toContain(`ext-send-${id}-3-next`);
    await release();
    await waitFor(async () => (await echoes(id)).includes("echo: y"), 30_000, "the next send");
    expect(callsOf(id, "send").map((c) => c.args.text)).toEqual(["x", "y"]);
  });

  it("mirrors bound context twice to the owner without exposing private reply evidence", async () => {
    const id = await startConversation("context");
    const first = (await eventsOf(id)).find((e) => e.type === "external_user_message");
    if (!first) throw new Error("Missing admission");
    const { messageId: turnId } = first.payload as { messageId: string };
    const treeId = "tree";
    const bound = { treeId, turnId };
    const ended = { state: "ended" as const, ...bound };
    const zero = { used: 0, total: 100 };
    const over = { used: 105, total: 100 };
    const failed = { ...bound, state: "failed" as const, code: "start_failed" as const };
    const unbound = { state: "ended" as const, treeId };
    const append = (events: ExternalEvent[]) =>
      withOrgScope(orgId, () =>
        fakeTargetConversations().appendExternal({ orgId, conversationId: id, events }),
      );
    const completed = { ...ended, contextWindow: zero };
    const proof = { completedReply: { messageIds: ["private-reply-id"] } };
    const turn: ExternalEvent = { type: "external_turn", payload: { ...completed, ...proof } };
    await append([turn]);
    await append([turn]);
    await append([
      { type: "external_turn", payload: { ...ended, contextWindow: { ...over, extra: "drop" } } },
      { type: "external_turn", payload: { ...failed, contextWindow: over } },
      { type: "external_turn", payload: { ...unbound, contextWindow: over } },
    ] as unknown as ExternalEvent[]);
    const url = `/api/v1/orgs/${orgId}/conversations/${id}/events`;
    expect((await other({ method: "GET", url })).statusCode).toBe(404);
    const replay = await owner({ method: "GET", url });
    expect(replay.statusCode, replay.body).toBe(200);
    const { events } = replay.json() as { events: { type: string; payload: unknown }[] };
    for (const rows of [await eventsOf(id), events]) {
      expect(rows.filter((e) => e.type === "external_turn").map((e) => e.payload)).toStrictEqual([
        { state: "ended" },
        completed,
        completed,
        { ...ended, contextWindow: over },
        failed,
        unbound,
      ]);
    }
  });

  it("keeps permission closure and terminal delivery when optional context is malformed", async () => {
    const id = await startConversation("close without usage");
    const ids = { treeId: "tree", turnId: "turn" };
    const requestId = "pending";
    await withOrgScope(orgId, () =>
      fakeTargetConversations().appendExternal({
        orgId,
        conversationId: id,
        events: [
          {
            type: "external_request",
            payload: {
              ...ids,
              requestId,
              title: "Continue?",
              options: [{ id: "yes", label: { zh: "是", en: "Yes" } }],
            },
          },
          { type: "external_request_closed", payload: { requestId, reason: "turn_ended" } },
          {
            type: "external_turn",
            payload: { ...ids, state: "ended", contextWindow: { used: 1, total: 0 } },
          },
        ],
      }),
    );
    expect((await eventsOf(id)).slice(-2).map((e) => e.payload)).toStrictEqual([
      { requestId, reason: "turn_ended" },
      { ...ids, state: "ended" },
    ]);
    const late = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${id}/external-requests/${requestId}`,
      payload: { optionId: "yes" },
    });
    expect(errCode(late)).toBe("conversation.request_closed");
  });

  it("reads historical context through the events API without changing stored turns", async () => {
    const id = await startConversation("history");
    const ended = { state: "ended", treeId: "tree", turnId: "turn" };
    const failed = { ...ended, state: "failed", code: "start_failed", diagnostic: "Unavailable" };
    const unbound = { state: "ended", turnId: "turn" };
    const valid = { used: 7, total: 8 };
    const stored = [
      { ...ended, contextWindow: { ...valid, extra: "drop" } },
      { ...ended, contextWindow: { ...valid, used: "7" } },
      { ...failed, contextWindow: valid },
      { ...unbound, contextWindow: valid },
    ];
    // Seed the serialized rows directly to exercise reads independently of today's writer.
    await sql`INSERT INTO capybara.conversation_events (conversation_id, org_id, seq, type, payload)
      SELECT ${id}, ${orgId}, c.last_seq + n, 'external_turn', item
      FROM capybara.conversations c,
        jsonb_array_elements(${JSON.stringify(stored)}::jsonb) WITH ORDINALITY AS t(item, n)
      WHERE c.id = ${id}`.execute(db);
    const url = `/api/v1/orgs/${orgId}/conversations/${id}/events`;
    const replay = await owner({ method: "GET", url });
    expect(replay.statusCode, replay.body).toBe(200);
    const { events } = replay.json() as { events: { payload: unknown }[] };
    expect(events.slice(-stored.length).map((event) => event.payload)).toStrictEqual([
      { ...ended, contextWindow: valid },
      ended,
      failed,
      unbound,
    ]);
    expect((await eventsOf(id)).slice(-stored.length).map((event) => event.payload)).toStrictEqual(
      stored,
    );
  });

  it("decodes older and malformed stored terminals without inventing a context reading", () => {
    const decode = (payload: unknown) =>
      externalTurnEvent.parse({ type: "external_turn", payload }).payload;
    const ended = { state: "ended", treeId: "tree", turnId: "turn" };
    const valid = { used: 42, total: 40 };
    expect(decode({ ...ended, contextWindow: { ...valid, extra: true } })).toStrictEqual({
      ...ended,
      contextWindow: valid,
    });
    for (const payload of [
      { ...ended, state: "failed", code: "start_failed" },
      { state: "ended", treeId: "tree" },
      { state: "ended", turnId: "turn" },
    ]) {
      expect(decode({ ...payload, contextWindow: valid })).toStrictEqual(payload);
    }
    expect(decode(ended)).toStrictEqual(ended);
    for (const contextWindow of [
      null,
      [],
      "42",
      { used: 0 },
      Object.create(valid),
      { ...valid, used: "42" },
      { ...valid, used: -1 },
      { ...valid, used: 1.5 },
      { ...valid, total: 0 },
      { ...valid, total: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(decode({ ...ended, contextWindow })).toStrictEqual(ended);
    }
  });

  it("replays the original request purpose only to its owner after duplicate delivery", async () => {
    const id = await startConversation("classify requests");
    const request = (requestId: string, purpose?: "question" | "approval") => ({
      type: "external_request" as const,
      payload: {
        treeId: "tree",
        turnId: "turn",
        requestId,
        ...(purpose && { purpose }),
        title: "Continue?",
        options: [
          { id: "no", label: { en: "No", zh: "否" }, answer: { decision: "deny" as const } },
        ],
      },
    });
    const append = (events: ExternalEvent[]) =>
      withOrgScope(orgId, () =>
        fakeTargetConversations().appendExternal({ orgId, conversationId: id, events }),
      );
    const requests = [request("a", "approval"), request("q", "question"), request("legacy")];
    const invalid = { ...request("bad").payload, purpose: "allow" };
    await expect(
      append([request("partial"), { type: "external_request", payload: invalid } as never]),
    ).rejects.toMatchObject({ code: "invalid_args" });
    await append(requests);
    await append([request("a", "question"), request("legacy", "approval")]);
    const url = `/api/v1/orgs/${orgId}/conversations/${id}/events`;
    expect((await other({ method: "GET", url })).statusCode).toBe(404);
    const replay = await owner({ method: "GET", url });
    expect(replay.statusCode, replay.body).toBe(200);
    const { events } = replay.json() as { events: { type: string; payload: unknown }[] };
    for (const rows of [await eventsOf(id), events]) {
      const stored = rows.filter((e) => e.type === "external_request").map((e) => e.payload);
      expect(stored).toStrictEqual(requests.map((e) => e.payload));
    }
  });

  it("collapses a thousand unloaded requests at the same location before returning to the kernel", async () => {
    const tag = randomUUID();
    const latest = randomUUID();
    const target = JSON.stringify({ extension: EXT, targetKey: "echo", label: "Echo" });
    await sql`WITH seeded AS (
      INSERT INTO capybara.conversations
        (id, org_id, account_id, kind, source, title, external, updated_at)
      SELECT CASE WHEN n=0 THEN ${latest} ELSE gen_random_uuid()::text END,
        ${orgId}, ${ownerId}, 'external', 'web', ${tag}, ${target}::jsonb, now() - n * interval '1 second'
      FROM generate_series(0, 1000) AS n RETURNING id, org_id
    )
    INSERT INTO capybara.conversation_events (conversation_id, org_id, seq, type, idem_key, payload)
      SELECT id, org_id, 1, 'external_request', 'external-request:q',
        jsonb_build_object('requestId', 'q', 'purpose',
          CASE WHEN id=${latest} THEN 'question' ELSE 'approval' END)
      FROM seeded`.execute(db);
    const read = vi.spyOn(actionReader, "externalActions");
    try {
      const result = await owner({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/conversations/groups?q=${tag}&perGroup=1`,
      });
      expect(result.statusCode, result.body).toBe(200);
      const { groups } = result.json() as { groups: { key: string }[] };
      expect(groups).toMatchObject([
        {
          total: 1001,
          pendingActions: ["approval", "question"],
          conversations: [{ id: latest, pendingActions: ["question"] }],
        },
      ]);
      expect(read).toHaveBeenCalledTimes(1);
      const rows = await read.mock.results[0]?.value;
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          { group_key: groups[0]?.key, display_id: null, action: "approval" },
          { group_key: groups[0]?.key, display_id: latest, action: "question" },
        ]),
      );
    } finally {
      read.mockRestore();
      await db
        .updateTable("conversations")
        .set({ deleted_at: new Date() })
        .where("title", "=", tag)
        .execute();
    }
  });

  it("only shows open external categories to the session owner and refreshes on answer and close", async () => {
    const id = await startConversation("external categories");
    const request = (requestId: string, purpose?: "question" | "approval"): ExternalEvent => ({
      type: "external_request",
      payload: {
        treeId: "tree",
        turnId: "turn",
        requestId,
        ...(purpose && { purpose }),
        title: "Secret approval prompt",
        options: [{ id: "yes", label: { zh: "是", en: "Yes" } }],
      },
    });
    const append = (events: ExternalEvent[]) =>
      withOrgScope(orgId, () =>
        fakeTargetConversations().appendExternal({ orgId, conversationId: id, events }),
      );
    await append([request("legacy"), request("q", "question"), request("a", "approval")]);
    const tag = randomUUID();
    await db.updateTable("conversations").set({ title: tag }).where("id", "=", id).execute();
    const path = `/api/v1/orgs/${orgId}/conversations`;
    const url = `${path}/groups?q=${tag}`;
    const read = async () => {
      const r = await owner({ method: "GET", url });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.body).not.toContain("Secret approval prompt");
      return r.json() as { groups: { key: string; conversations: { id: string }[] }[] };
    };
    const initial = await read();
    const pendingActions = ["approval", "question", "unknown"];
    expect(initial.groups).toMatchObject([
      { pendingActions, conversations: [{ id, pendingActions }] },
    ]);
    const { token } = await apiTokensFor(db).createPersonal(ownerId, { name: "list" });
    const res = await k.http.inject({
      method: "GET",
      url,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toContain(id);
    expect(res.body).not.toContain("pendingActions");
    expect((await other({ method: "GET", url })).json()).toMatchObject({ groups: [] });
    const answer = await owner({
      method: "POST",
      url: `${path}/${id}/external-requests/a`,
      payload: { optionId: "yes" },
    });
    expect(answer.statusCode, answer.body).toBe(202);
    expect((await read()).groups).toMatchObject([{ pendingActions: ["question", "unknown"] }]);
    await append(
      ["legacy", "q"].map((requestId) => ({
        type: "external_request_closed",
        payload: { requestId, reason: "cancelled" },
      })),
    );
    const resolved = await read();
    expect(resolved.groups).toMatchObject([{ conversations: [{ id }] }]);
    expect(JSON.stringify(resolved)).not.toContain("pendingActions");
  });

  it.each([true, false])(
    "keeps generic approval details, inbox and answers with review=%s",
    async (hasReview) => {
      const id = await startConversation();
      const options = (["allow", "choice", "deny"] as const).map((decision) => ({
        id: decision,
        answer: { decision },
        label: { zh: decision, en: decision },
      }));
      const detail = "Generic prompt";
      const title = "Choose";
      const requestId = randomUUID();
      await withOrgScope(orgId, () =>
        fakeTargetConversations().appendExternal({
          orgId,
          conversationId: id,
          events: [
            {
              type: "external_request",
              payload: {
                treeId: "t",
                turnId: "u",
                purpose: "approval",
                title,
                detail,
                options,
                requestId,
                ...(hasReview && {
                  review: {
                    complete: true,
                    text: "private",
                    digest: externalReviewDigest("private"),
                    missing: [],
                    reason: null,
                    scopes: { allow: "once" },
                  },
                }),
              },
            },
          ],
        }),
      );
      const seq = Number((await eventsOf(id)).find((e) => e.type === "external_request")?.seq);
      const base = `/api/v1/orgs/${orgId}/conversations/${id}`;
      for (const suffix of ["", "&limit=1"]) {
        const result = await owner({
          method: "GET",
          url: `${base}/events?after=${seq - 1}${suffix}`,
        });
        expect(result.json().events[0].payload).toMatchObject({ options, detail, title });
        expect(result.body).not.toContain("private");
      }
      expect(
        await db
          .selectFrom("inbox_items")
          .selectAll()
          .where("link", "=", `/chat/${id}`)
          .executeTakeFirst(),
      ).toMatchObject({ title, body: detail });
      expect(
        (
          await owner({
            method: "POST",
            url: `${base}/external-requests/${requestId}`,
            payload: { optionId: "allow" },
          })
        ).statusCode,
      ).toBe(202);
      await waitFor(
        async () => (await echoes(id)).includes("answered allow"),
        30000,
        "the generic answer",
      );
      expect(callsOf(id, "answer")).toHaveLength(1);
    },
  );

  it("answer is accepted once and reaches the target", async () => {
    const id = await startConversation("ask me");
    await withOrgScope(orgId, () =>
      fakeTargetConversations().appendExternal({
        orgId,
        conversationId: id,
        events: [
          {
            type: "external_request",
            payload: {
              treeId: "tree",
              turnId: "turn",
              requestId: "req-1",
              purpose: "question",
              title: "Run the tests?",
              options: [
                { id: "yes", label: { zh: "是", en: "Yes" } },
                { id: "no", label: { zh: "否", en: "No" } },
              ],
            },
          },
        ],
      }),
    );
    const url = (requestId: string) =>
      `/api/v1/orgs/${orgId}/conversations/${id}/external-requests/${encodeURIComponent(requestId)}`;
    const { token } = await apiTokensFor(db).createPersonal(ownerId, { name: "external-test" });
    const payload = { optionId: "yes" };
    const denied = await k.http.inject({
      method: "POST",
      url: url("req-1"),
      headers: { authorization: `Bearer ${token}` },
      payload,
    });
    expect(denied.statusCode, denied.body).toBe(403);
    expect((await other({ method: "POST", url: url("req-1"), payload })).statusCode).toBe(404);
    expect(
      (
        await owner({
          method: "POST",
          url: url("req-1"),
          payload: { ...payload, decision: "allow" },
        })
      ).statusCode,
    ).toBe(400);
    expect(callsOf(id, "answer")).toHaveLength(0);
    const pat = await apiTokensFor(db).createPersonal(ownerId, { name: "cli" });
    const mode = {
      deviceId: device,
      agent: "claude",
      mode: "auto",
      root: "/work",
      expectedRevision: 0,
    };
    for (const [path, payload] of [
      [url("req-1"), { optionId: "yes" }],
      [url("req-1"), { optionId: "no" }],
      [`/api/v1/orgs/${orgId}/conversations/${id}/local-mode`, mode],
    ] as const) {
      const result = await k.http.inject({
        method: "POST",
        url: path,
        payload,
        headers: { authorization: `Bearer ${pat.token}`, "x-capybara-csrf": "1" },
      });
      expect(result.statusCode, result.body).toBe(403);
      expect(errCode(result)).toBe("auth.session_required");
    }
    const service = k.app.get(ExternalConversationsService);
    await withOrgScope(orgId, async () => {
      await expect(
        service.answer(orgId, id, ownerId as never, "req-1", "yes"),
      ).rejects.toMatchObject({ code: "auth.session_required" });
      await expect(
        service.changeLocalMode(orgId, id, ownerId as never, mode),
      ).rejects.toMatchObject({ code: "auth.session_required" });
      await expect(service.denyFromCard(orgId, id, otherId, "req-1", "no")).rejects.toMatchObject({
        code: "conversation.not_found",
      });
      // This target has no kernel-verified local denial. A negative label conveys no authority.
      await expect(service.denyFromCard(orgId, id, ownerId, "req-1", "no")).rejects.toMatchObject({
        code: "conversation.request_closed",
      });
    });
    const unknown = await owner({
      method: "POST",
      url: url("req-2"),
      payload: { optionId: "yes" },
    });
    expect(unknown.statusCode).toBe(404);
    expect(errCode(unknown)).toBe("conversation.request_not_found");
    const badOption = await owner({
      method: "POST",
      url: url("req-1"),
      payload: { optionId: "x" },
    });
    expect(badOption.statusCode).toBe(400);
    const first = await owner({ method: "POST", url: url("req-1"), payload: { optionId: "yes" } });
    expect(first.statusCode, first.body).toBe(202);
    expect((first.json() as { event: { type: string; payload: unknown } }).event).toMatchObject({
      type: "external_request_answered",
      payload: { requestId: "req-1", optionId: "yes", byAccountId: ownerId },
    });
    const second = await owner({ method: "POST", url: url("req-1"), payload: { optionId: "no" } });
    expect(second.statusCode).toBe(409);
    expect(errCode(second)).toBe("conversation.request_answered");
    await waitFor(async () => (await echoes(id)).includes("answered yes"), 30_000, "the answer");
    expect(callsOf(id, "answer").map((c) => c.args)).toEqual([
      {
        orgId,
        accountId: ownerId,
        conversationId: id,
        deviceId: device,
        requestId: "req-1",
        optionId: "yes",
      },
    ]);
    const answered = (await eventsOf(id)).filter((e) => e.type === "external_request_answered");
    expect(answered).toHaveLength(1);
  });

  it("a request the target closes refuses answers; closing an unknown or answered one is a no-op", async () => {
    const id = await startConversation("ask and stop");
    const request = (requestId: string): ExternalEvent => ({
      type: "external_request",
      payload: {
        treeId: "tree",
        turnId: "turn",
        requestId,
        title: "Run the tests?",
        options: [{ id: "yes", label: { zh: "是", en: "Yes" } }],
      },
    });
    const closed = (
      requestId: string,
      reason: "cancelled" | "expired" | "superseded" = "cancelled",
    ): ExternalEvent => ({ type: "external_request_closed", payload: { requestId, reason } });
    const append = (events: ExternalEvent[]) =>
      withOrgScope(orgId, () =>
        fakeTargetConversations().appendExternal({ orgId, conversationId: id, events }),
      );
    await append([request("req-a"), request("req-b")]);
    const url = (requestId: string) =>
      `/api/v1/orgs/${orgId}/conversations/${id}/external-requests/${requestId}`;
    const answeredB = await owner({
      method: "POST",
      url: url("req-b"),
      payload: { optionId: "yes" },
    });
    expect(answeredB.statusCode, answeredB.body).toBe(202);
    // req-a closed (twice: idempotent), req-b already answered, req-z never asked
    await append([closed("req-a"), closed("req-a", "expired"), closed("req-b"), closed("req-z")]);
    // a request asked and closed in the same batch is closed too
    await append([request("req-c"), closed("req-c", "superseded")]);
    const closedEvents = (await eventsOf(id))
      .filter((e) => e.type === "external_request_closed")
      .map((e) => e.payload);
    expect(closedEvents).toEqual([
      { requestId: "req-a", reason: "cancelled" },
      { requestId: "req-c", reason: "superseded" },
    ]);
    for (const requestId of ["req-a", "req-c"]) {
      const late = await owner({
        method: "POST",
        url: url(requestId),
        payload: { optionId: "yes" },
      });
      expect(late.statusCode).toBe(409);
      expect(errCode(late)).toBe("conversation.request_closed");
    }
    const unknown = await owner({
      method: "POST",
      url: url("req-z"),
      payload: { optionId: "yes" },
    });
    expect(errCode(unknown)).toBe("conversation.request_not_found");
    await waitFor(async () => (await echoes(id)).includes("answered yes"), 30_000, "the answer");
    expect(callsOf(id, "answer").map((c) => (c.args as { requestId: string }).requestId)).toEqual([
      "req-b",
    ]);
  });

  it("requeues a busy stop for the next turn of a non-local target", async () => {
    const id = await startConversation();
    const target = await withOrgScope(orgId, () =>
      k.app.get(ExtensionPointDefaults).providerOf<ConversationTarget>(orgId, TARGET_POINT, EXT),
    );
    if (!target) throw Error("Missing target");
    const held = gate();
    const original = target.impl.stop.bind(target.impl);
    const spy = vi.spyOn(target.impl, "stop").mockImplementationOnce(async (args) => {
      await original(args);
      await held.promise;
    });
    const stop = async () => {
      const r = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/${id}/abort`,
      });
      expect(r.statusCode, r.body).toBe(202);
    };
    try {
      await stop();
      await waitFor(async () => callsOf(id, "stop").length === 1);
      expect((await send(id, { text: "next" })).statusCode).toBe(202);
      await waitFor(async () => (await echoes(id)).length === 2);
      hold = true;
      await stop();
      const [owed] = await owedRows(id);
      if (!owed) throw Error("Missing second stop");
      await release();
      const queue = k.app.get<Queue>(getQueueToken(EXTERNAL_CALLS_QUEUE));
      await waitFor(async () => (await queue.getJob(owed.job_id))?.isDelayed());
      expect(callsOf(id, "stop")).toHaveLength(1);
      held.open();
      await waitFor(async () => callsOf(id, "stop").length === 2);
    } finally {
      held.open();
      spy.mockRestore();
    }
  });

  it("abort owes stop", async () => {
    const id = await startConversation("long task");
    hold = true;
    const r = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${id}/abort`,
    });
    expect(r.statusCode, r.body).toBe(202);
    expect(r.json()).toEqual({ runId: null });
    const owed = await owedRows(id);
    expect(owed.map((o) => o.job_name)).toEqual(["external-stop"]);
    expect(owed[0]?.job_id).toMatch(new RegExp(`^ext-stop-${id}-\\d+$`));
    await release();
    await waitFor(async () => callsOf(id, "stop").length === 1, 30_000, "the stop");
    expect(callsOf(id, "stop")[0]?.args).toEqual({
      orgId,
      accountId: ownerId,
      conversationId: id,
      deviceId: device,
    });
  });

  it("delete owes deleted", async () => {
    const id = await startConversation("to delete");
    hold = true;
    const r = await owner({ method: "DELETE", url: `/api/v1/orgs/${orgId}/conversations/${id}` });
    expect(r.statusCode, r.body).toBe(204);
    const owed = await owedRows(id);
    expect(owed.map((o) => o.job_name)).toEqual(["external-deleted"]);
    expect(owed[0]).toMatchObject({
      job_id: expect.stringMatching(new RegExp(`^ext-deleted-${id}-\\d+$`)),
      data: { orgId, conversationId: id, call: "deleted" },
      org_id: orgId,
    });
    await release();
    await waitFor(async () => callsOf(id, "deleted").length === 1, 30_000, "the deleted call");
    // a message to a deleted conversation is refused
    const after = await send(id, { text: "still there?" });
    expect(after.statusCode).toBe(404);
  });

  it("a disabled target refuses sends with conversation.target_unavailable and owes nothing", async () => {
    const id = await startConversation("soon off");
    const before = (await eventsOf(id)).length;
    await setTargetEnabled(false);
    const r = await send(id, { text: "anyone?" });
    expect(r.statusCode).toBe(409);
    expect(errCode(r)).toBe("conversation.target_unavailable");
    expect((await eventsOf(id)).length).toBe(before);
    expect(await owedRows(id)).toEqual([]);
    const created = await firstMessage("new one");
    expect(created.statusCode).toBe(409);
    expect(errCode(created)).toBe("conversation.target_unavailable");
  });
});

describe("delivery reliability", () => {
  const external = () => k.app.get(ExternalConversationsService);
  const deliver = (data: Record<string, unknown>, last = false) =>
    withOrgScope(orgId, () =>
      external().deliver(
        { orgId, ...data } as Parameters<ExternalConversationsService["deliver"]>[0],
        last,
        new AbortController().signal,
      ),
    );
  const stateOf = async (id: string) =>
    (
      await db
        .selectFrom("conversations")
        .select("external_state")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).external_state;
  /** Forgets the owed calls of `id` (a job lost with its row). */
  const loseOwed = (id: string) =>
    asPlatform("test: lose the owed calls", () =>
      k.app
        .get(TransactionHost)
        .run(() =>
          db
            .deleteFrom("outbox")
            .where("queue", "=", EXTERNAL_CALLS_QUEUE)
            .where("job_id", "like", `%-${id}-%`)
            .execute(),
        ),
    );

  it("a dropped start ends the conversation: no later send reaches the target and sends are refused", async () => {
    hold = true;
    const id = await startConversation("never starts");
    // a message written while the start was still owed
    expect((await send(id, { text: "queued" })).statusCode).toBe(202);
    setFakeTargetFail({ start: "the agent is not installed" });
    await deliver({ conversationId: id, call: "start", seq: 1 }, true);
    setFakeTargetFail(undefined);
    const turn = (await eventsOf(id)).filter((e) => e.type === "external_turn").at(-1);
    expect(turn?.payload).toEqual({
      state: "failed",
      code: "start_failed",
    });
    expect(await stateOf(id)).toBe("ended");
    expect(await deliveredSeq(id)).toBe("-1");
    // the target cannot bring a dropped start back
    await withOrgScope(orgId, () =>
      fakeTargetConversations().setExternalState({ orgId, conversationId: id, state: "idle" }),
    );
    expect(await stateOf(id)).toBe("ended");
    const refused = await send(id, { text: "hello?" });
    expect(refused.statusCode).toBe(409);
    expect(errCode(refused)).toBe("conversation.external_ended");
    // the owed send of the queued message never reaches the session
    await release();
    await deliver({ conversationId: id, call: "send", seq: 2 });
    expect(callsOf(id, "send")).toEqual([]);
    // nor does the stall sweep owe it
    await sql`UPDATE capybara.conversation_events SET created_at = now() - interval '5 minutes'
      WHERE conversation_id = ${id}`.execute(raw);
    await withOrgScope(orgId, () => k.app.get(ExternalCallsSweepJob).runOnce());
    expect(await owedRows(id)).toEqual([]);
  });

  async function queueAfterEarlyEnd() {
    hold = true;
    const id = await startConversation("ends early");
    await withOrgScope(orgId, () =>
      fakeTargetConversations().setExternalState({ orgId, conversationId: id, state: "ended" }),
    );
    expect(await stateOf(id)).toBe("ended");
    expect(await deliveredSeq(id)).toBe("0");
    // the person's next message is taken, and both are delivered in order
    const next = await send(id, { text: "still there?" });
    expect(next.statusCode, next.body).toBe(202);
    return id;
  }

  it("a target's own ended during the start is not a dropped start", async () => {
    const id = await queueAfterEarlyEnd();
    // Settle the restored fixture grant before either job can enter the target.
    await setTargetEnabled(false);
    await setTargetEnabled(true);
    await release();
    await waitFor(async () => (await deliveredSeq(id)) === "2", 30_000, "both delivered");
    expect(await echoes(id)).toEqual(["echo: ends early", "echo: still there?"]);
    expect(callsOf(id, "start")).toHaveLength(1);
    expect(callsOf(id, "send").map((c) => c.args.text)).toEqual(["still there?"]);
  });

  it("retries a grant-fenced send with the same messageId and a single echo", async () => {
    const id = await queueAfterEarlyEnd();
    // Refuse the first send's idle update after its echo commits. Inject the fence error
    // directly so the retry does not depend on the grant poll racing lease revalidation.
    const service = external();
    const setState = service.setExternalState.bind(service);
    const spy = vi
      .spyOn(service, "setExternalState")
      .mockImplementation(async (ext, args, fence) => {
        if (
          args.conversationId === id &&
          args.state === "idle" &&
          callsOf(id, "send").length === 1
        ) {
          throw new ExtensionPermissionError(ext, TARGET_POINT, "The grant is unconfirmed");
        }
        return setState(ext, args, fence);
      });
    try {
      await release();
      await waitFor(async () => (await deliveredSeq(id)) === "2", 30_000, "both delivered");
    } finally {
      spy.mockRestore();
    }
    expect(await echoes(id)).toEqual(["echo: ends early", "echo: still there?"]);
    expect(callsOf(id, "start")).toHaveLength(1);
    const sends = callsOf(id, "send");
    expect(sends).toHaveLength(2);
    expect(sends[0]?.args.messageId).toEqual(expect.any(String));
    expect(sends[1]?.args.messageId).toBe(sends[0]?.args.messageId);
  });

  it("a delivery that finds the conversation's lock held ends without a call; the holder owes the tail", async () => {
    // Finish the start's lock release and tail check before queuing the send.
    hold = true;
    const id = await startConversation("busy");
    await loseOwed(id);
    await deliver({ conversationId: id, call: "start", seq: 1 });
    expect(await echoes(id)).toEqual(["echo: busy"]);
    expect((await send(id, { text: "after the lock" })).statusCode).toBe(202);
    await loseOwed(id);
    const lock = await k.app.get(LockService).acquire(`external-calls-${id}`, { ttlMs: 30_000 });
    expect(lock).toBeDefined();
    try {
      // resolves (no attempt spent) and calls nothing
      await deliver({ conversationId: id, call: "send", seq: 2 });
      expect(callsOf(id, "send")).toEqual([]);
    } finally {
      await lock?.release();
    }
    // a delivery that holds the lock (here a repeat of the start) looks again after releasing it
    await deliver({ conversationId: id, call: "start", seq: 1 });
    expect((await owedRows(id)).map((o) => o.job_id)).toEqual([`ext-send-${id}-2-tail`]);
    await release();
    await waitFor(async () => callsOf(id, "send").length === 1, 30_000, "the tail delivered");
    expect(callsOf(id, "send")[0]?.args.text).toBe("after the lock");
  });

  it("a start that answers after tools.timeoutMs is not aborted", async () => {
    // a short tools.timeoutMs stands in for a provider waiting 90 s on the owner's dialog
    const toolsTimeoutMs = 200;
    const realGet = KernelConfigService.prototype.get;
    const config = vi.spyOn(KernelConfigService.prototype, "get").mockImplementation(function (
      this: KernelConfigService,
    ) {
      const c = realGet.call(this);
      return { ...c, tools: { ...c.tools, timeoutMs: toolsTimeoutMs } };
    });
    let release: () => void = () => {};
    setFakeTargetHold(
      "start",
      new Promise<void>((r) => {
        release = r;
      }),
    );
    let started: { at: number; signal: AbortSignal } | undefined;
    setFakeTargetOnCall((method, args) => {
      if (method === "start") started = { at: Date.now(), signal: args.signal as AbortSignal };
    });
    try {
      const r = await firstMessage("slow start");
      expect(r.statusCode, r.body).toBe(201);
      const id = (r.json() as { conversation: ConversationOut }).conversation.id;
      const call = await waitFor(async () => started, 30_000, "the start called");
      // well past tools.timeoutMs, the provider's call still runs
      await waitFor(
        async () => Date.now() - call.at > toolsTimeoutMs * 3,
        30_000,
        "past tools.timeoutMs",
      );
      expect(call.signal.aborted).toBe(false);
      release();
      await waitFor(async () => (await echoes(id)).length === 1, 30_000, "the start delivered");
      expect(callsOf(id, "start")).toHaveLength(1);
    } finally {
      release();
      setFakeTargetHold("start", undefined);
      config.mockRestore();
    }
  });

  it("the stall sweep owes again a delivery whose job was lost", async () => {
    hold = true;
    const id = await startConversation("lost start");
    await loseOwed(id);
    // fresh messages are not stalled yet
    await withOrgScope(orgId, () => k.app.get(ExternalCallsSweepJob).runOnce());
    expect(await owedRows(id)).toEqual([]);
    await sql`UPDATE capybara.conversation_events SET created_at = now() - interval '6 minutes'
      WHERE conversation_id = ${id}`.execute(raw);
    // Freeze Date.now for the two sweeps so their job IDs use the same deduplication window.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      await withOrgScope(orgId, () => k.app.get(ExternalCallsSweepJob).runOnce());
      const owed = await owedRows(id);
      expect(owed.map((o) => o.job_id)).toEqual([
        expect.stringMatching(new RegExp(`^ext-start-${id}-1-stall\\d+$`)),
      ]);
      expect(owed[0]?.data).toEqual({ orgId, conversationId: id, call: "start", seq: 1 });
      await withOrgScope(orgId, () => k.app.get(ExternalCallsSweepJob).runOnce());
      expect(await owedRows(id)).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
    await release();
    await waitFor(async () => (await echoes(id)).length === 1, 30_000, "the start delivered");
    expect(callsOf(id, "start")).toHaveLength(1);
  });

  it("keeps unpicked legacy targets automatic but requires a pick for selected", async () => {
    const second = await seedTargetDevice(ownerId);
    setFakeTargetDevices([onDevice(second), onDevice(device)]);
    const missing = await firstMessage("selected", {
      deviceId: undefined,
      devicePolicy: "selected",
    });
    expect(errCode(missing)).toBe("conversation.target_device");
    const legacy = await firstMessage("legacy default", { deviceId: undefined });
    expect(legacy.statusCode, legacy.body).toBe(201);
    expect(legacy.json().conversation).toMatchObject({ deviceId: device, devicePolicy: "auto" });
    setFakeTargetDevices([onDevice(second)]);
    const fallback = await firstMessage("legacy ready", { deviceId: undefined });
    expect(fallback.statusCode, fallback.body).toBe(201);
    expect(fallback.json().conversation.deviceId).toBe(second);
  });

  it("the device is one the target lists", async () => {
    const second = await seedTargetDevice(ownerId);
    const deviceOf = async (r: { json(): unknown }) =>
      (r.json() as { conversation: { deviceId: string | null } }).conversation.deviceId;
    // An explicit pick must match the target listing.
    setFakeTargetDevices([onDevice(second, null)]);
    const firstReady = await firstMessage("on the second", { deviceId: second });
    expect(firstReady.statusCode, firstReady.body).toBe(201);
    expect(await deviceOf(firstReady)).toBe(second);
    // Offline selections fail even when another device is ready.
    setFakeTargetDevices([onDevice(second), onDevice(device, false)]);
    const kept = await firstMessage("on the default");
    expect(errCode(kept)).toBe("conversation.target_device");
    // only a device that is not ready: refused
    setFakeTargetDevices([onDevice(second, false)]);
    const notReady = await firstMessage("nowhere");
    expect(notReady.statusCode).toBe(409);
    expect(errCode(notReady)).toBe("conversation.target_device");
    // no device at all: refused
    setFakeTargetDevices([]);
    const none = await firstMessage("nowhere");
    expect(errCode(none)).toBe("conversation.target_device");
    // a chosen device the target does not list: refused
    setFakeTargetDevices([onDevice(device)]);
    const chosen = await firstMessage("there", { deviceId: second });
    expect(chosen.statusCode).toBe(409);
    expect(errCode(chosen)).toBe("conversation.target_device");
  });

  it("choosing a target never makes a default device", async () => {
    const defaults = () =>
      db
        .selectFrom("devices")
        .select("id")
        .where("org_id", "=", orgId)
        .where("owner_account_id", "=", otherId)
        .where("is_default", "=", true)
        .execute();
    expect(await defaults()).toEqual([]);
    // the other member has no default device; the target lists none: refused, nothing made
    setFakeTargetDevices([]);
    const firstOf = (text: string, deviceId?: string) =>
      other({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/first-message`,
        payload: {
          deviceId,
          target: { extension: EXT, targetKey: "echo" },
          message: { text, clientMessageId: randomUUID(), locale: "en" },
        },
      });
    const none = await firstOf("nowhere");
    expect(errCode(none)).toBe("conversation.target_device");
    expect(await defaults()).toEqual([]);
    // the target lists one of their devices: that one is bound, still no default made
    const theirs = await seedTargetDevice(otherId);
    setFakeTargetDevices([onDevice(theirs)]);
    const r = await firstOf("on theirs", theirs);
    expect(r.statusCode, r.body).toBe(201);
    expect((r.json() as { conversation: { deviceId: string } }).conversation.deviceId).toBe(theirs);
    expect(await defaults()).toEqual([]);
  });
});

describe("the mirror", () => {
  it("rolls back both mirror transactions when the post-write fence fails", async () => {
    const conversationId = await startConversation("post-write fence");
    // The fake target can still set idle after its echo. Snapshot only after it returns.
    await waitFor(
      async () => (await deliveredSeq(conversationId)) === "1",
      30_000,
      "start settled",
    );
    const service = k.app.get(ExternalConversationsService);
    const before = await eventsOf(conversationId);
    const state = () =>
      withOrgScope(orgId, () =>
        db
          .selectFrom("conversations")
          .select("external_state")
          .where("id", "=", conversationId)
          .executeTakeFirstOrThrow(),
      );
    const original = await state();
    const failAt = (n: number) => () => {
      if (--n === 0) throw new Error("post-write withdrawal");
    };
    await expect(
      withOrgScope(orgId, () =>
        service.appendExternal(
          EXT,
          {
            orgId,
            conversationId,
            events: [
              {
                type: "external_message",
                payload: { messageId: "rollback", role: "assistant", text: "withdrawn" },
              },
            ],
          },
          failAt(3),
        ),
      ),
    ).rejects.toThrow("post-write withdrawal");
    expect(await eventsOf(conversationId)).toEqual(before);
    await expect(
      withOrgScope(orgId, () =>
        service.setExternalState(
          EXT,
          { orgId, conversationId, state: original.external_state === "ended" ? "idle" : "ended" },
          failAt(2),
        ),
      ),
    ).rejects.toThrow("post-write withdrawal");
    expect(await state()).toEqual(original);
  });

  it("binds every mirror write to the authenticated owner and device, including empty batches", async () => {
    const conversationId = await startConversation("scoped mirror");
    const ctx = fakeTargetConversations();
    const args = { orgId, conversationId };
    const scope = {
      ...args,
      extension: EXT,
      accountId: ownerId,
      deviceId: device,
      signal: new AbortController().signal,
      check: () => {},
    };
    for (const wrong of [
      { accountId: otherId },
      { deviceId: randomUUID() },
      { conversationId: randomUUID() },
    ]) {
      await withMirrorScope({ ...scope, ...wrong }, async () => {
        await expect(ctx.appendExternal({ ...args, events: [] })).rejects.toMatchObject({
          code: "invalid_args",
        });
        await expect(ctx.setExternalState({ ...args, state: "ended" })).rejects.toMatchObject({
          code: "invalid_args",
        });
        await expect(
          ctx.streamExternalText({ ...args, messageId: "m", text: "x" }),
        ).rejects.toMatchObject({ code: "invalid_args" });
      });
    }
    await withMirrorScope(scope, () => ctx.appendExternal({ ...args, events: [] }));
  });

  it("appendExternal refuses another extension's conversation and another org's", async () => {
    const id = await startConversation("mine");
    const ctx = fakeTargetConversations();
    const event = {
      type: "external_message" as const,
      payload: { messageId: "m-x", role: "assistant" as const, text: "sneaky" },
    };
    // another extension's external conversation in the same org
    const foreign = randomUUID();
    await withOrgScope(orgId, () =>
      db
        .insertInto("conversations")
        .values({
          id: foreign,
          org_id: orgId,
          kind: "external",
          agent_id: null,
          account_id: ownerId,
          source: "web",
          external: JSON.stringify({ extension: "another-target", targetKey: "x", label: "X" }),
        })
        .execute(),
    );
    await expect(
      withOrgScope(orgId, () =>
        ctx.appendExternal({ orgId, conversationId: foreign, events: [event] }),
      ),
    ).rejects.toMatchObject({ name: "CtxReadError", code: "invalid_args" });
    // its own conversation named under another org (where it is on too)
    await expect(
      withOrgScope(otherOrgId, () =>
        ctx.appendExternal({ orgId: otherOrgId, conversationId: id, events: [event] }),
      ),
    ).rejects.toMatchObject({ name: "CtxReadError", code: "invalid_args" });
    // an org where it is off
    await setTargetEnabled(false);
    await expect(
      withOrgScope(orgId, () => ctx.appendExternal({ orgId, conversationId: id, events: [event] })),
    ).rejects.toMatchObject({ name: "CtxReadError", code: "org_disabled" });
    await setTargetEnabled(true);
    // A previous epoch's settle deadline can fire after the call captures its
    // authority signal but before the restored lease finishes confirming.
    const malformed = withOrgScope(orgId, () =>
      ctx.appendExternal({
        orgId,
        conversationId: id,
        events: [{ type: "external_message", payload: { messageId: "", role: "assistant" } }],
      } as never),
    );
    k.app.get(ExtensionHost)["revisionLeases"].fenceStale();
    await expect(malformed).rejects.toMatchObject({ code: "invalid_args" });
    expect(await echoes(foreign)).toEqual([]);
    expect(await echoes(id)).toEqual(["echo: mine"]);
    // the same event twice is written once (idempotent by its id)
    await withOrgScope(orgId, () =>
      ctx.appendExternal({ orgId, conversationId: id, events: [event, event] }),
    );
    // Deliver the delayed switch poll just before the final grant fence. The duplicate
    // skips the counter update, so no intervening query can mask the epoch change.
    const log = k.app.get(EventLog);
    const appendReport = log.appendInReport.bind(log);
    const poll = vi.spyOn(log, "appendInReport").mockImplementationOnce(async (...args) => {
      const report = await appendReport(...args);
      await observeFixtureGrants(k);
      return report;
    });
    try {
      await withOrgScope(orgId, () =>
        ctx.appendExternal({ orgId, conversationId: id, events: [event] }),
      );
      expect(poll).toHaveBeenCalledOnce();
    } finally {
      poll.mockRestore();
    }
    expect(await echoes(id)).toEqual(["echo: mine", "sneaky"]);
  });

  it("rejects failed writes without a code before appending any event in the batch", async () => {
    const id = await startConversation("strict failures");
    const ctx = fakeTargetConversations();
    for (const payload of [{ state: "failed" }, { state: "failed", error: "legacy" }]) {
      await expect(
        withOrgScope(orgId, () =>
          ctx.appendExternal({
            orgId,
            conversationId: id,
            events: [
              {
                type: "external_notice",
                payload: { noticeId: "must-not-land", code: "version_unknown" },
              },
              { type: "external_turn", payload },
            ],
          } as never),
        ),
      ).rejects.toMatchObject({ name: "CtxReadError", code: "invalid_args" });
    }
    expect(
      (await eventsOf(id)).filter(
        (e) =>
          e.type === "external_notice" ||
          (e.type === "external_turn" && (e.payload as { state: string }).state === "failed"),
      ),
    ).toEqual([]);
  });

  it("stores redacted failure details and warns only with code and size when dropping an oversized diagnostic", async () => {
    const id = await startConversation("failure");
    const ctx = fakeTargetConversations();
    const logger = k.app.get(ExternalConversationsService)["log"];
    const secret = "fixture-only-secret";
    logger.addOrgSecrets([secret]);
    logger.addSecrets(["zz99"]);
    const warn = vi.spyOn(logger, "warn");
    const payload = { state: "failed", code: "network" } as const;
    const details = [
      `Vendor ${secret} Bearer hidden-value`,
      `private-body${"界".repeat(342)}`,
      `${"x".repeat(1018)} zz99`,
      `${"x".repeat(1018)} sk-a`,
    ];
    try {
      await withOrgScope(orgId, () =>
        ctx.appendExternal({
          orgId,
          conversationId: id,
          events: details.map((diagnostic) => ({
            type: "external_turn",
            payload: { ...payload, diagnostic },
          })),
        }),
      );
      const turns = (await eventsOf(id)).filter(
        (e) => e.type === "external_turn" && (e.payload as { code?: string }).code === "network",
      );
      expect(turns.map((e) => e.payload)).toEqual([
        { ...payload, diagnostic: "Vendor [REDACTED] Bearer [REDACTED]" },
        payload,
        payload,
        payload,
      ]);
      expect(warn.mock.calls.filter(([msg]) => msg === "external turn diagnostic omitted")).toEqual(
        details
          .slice(1)
          .map((d) => [
            "external turn diagnostic omitted",
            { code: "network", bytes: Buffer.byteLength(d) },
          ]),
      );
      for (const text of [secret, "private-body", "hidden-value", "zz99", "sk-a"])
        expect(JSON.stringify(warn.mock.calls)).not.toContain(text);
    } finally {
      warn.mockRestore();
    }
  });
  it("stores a retried external notice once without opening a request", async () => {
    const id = await startConversation("notice");
    const ctx = fakeTargetConversations();
    const notice = {
      type: "external_notice",
      payload: { noticeId: "n1", code: "mode_change_required" },
    } as const;
    for (let i = 0; i < 2; i++)
      await withOrgScope(orgId, () =>
        ctx.appendExternal({ orgId, conversationId: id, events: [notice] }),
      );
    expect(
      (await eventsOf(id)).filter(
        (e) => e.type === "external_notice" || e.type === "external_request",
      ),
    ).toMatchObject([notice]);
  });

  it("pauses mirroring once per UTC day, preserves retries and closes, then resumes", async () => {
    const id = await startConversation("quota");
    const ctx = fakeTargetConversations();
    const append = (messageId: string) =>
      withOrgScope(orgId, () =>
        ctx.appendExternal({
          orgId,
          conversationId: id,
          events: [
            { type: "external_message", payload: { messageId, role: "assistant", text: "quota" } },
          ],
        }),
      );
    const send = (events: ExternalEvent[]) =>
      withOrgScope(orgId, () => ctx.appendExternal({ orgId, conversationId: id, events }));
    await send([
      {
        type: "external_request",
        payload: {
          treeId: "tree",
          turnId: "turn",
          requestId: "pending",
          title: "Continue?",
          options: [{ id: "yes", label: { en: "Yes", zh: "是" } }],
        },
      },
    ]);
    await append("kept");
    const bucket = () =>
      db.updateTable("conversations").where("org_id", "=", orgId).where("id", "=", id);
    await bucket().set({ external_event_count: 4_000_000 }).execute();
    await append("kept");
    for (const message of ["refused", "again"])
      await expect(append(message)).rejects.toMatchObject({ code: "external_event_limit" });
    await expect(
      send([
        { type: "external_request_closed", payload: { requestId: "pending", reason: "cancelled" } },
        { type: "external_turn", payload: { state: "failed", code: "other" } },
      ]),
    ).rejects.toMatchObject({ code: "external_event_limit" });
    const log = await eventsOf(id);
    expect(log.filter((e) => e.type === "external_request_closed")).toHaveLength(1);
    expect(
      log.filter(
        (e) =>
          e.type === "external_activity" &&
          (e.payload as { title: string }).title.startsWith("Mirroring paused"),
      ),
    ).toHaveLength(1);
    expect(
      log.some(
        (e) =>
          e.type === "external_message" &&
          (e.payload as { messageId: string }).messageId === "refused",
      ),
    ).toBe(false);
    await bucket().set({ external_event_day: 0 }).execute();
    await append("refused");
    expect(
      (await eventsOf(id)).some(
        (e) =>
          e.type === "external_message" &&
          (e.payload as { messageId: string }).messageId === "refused",
      ),
    ).toBe(true);
  });

  it("appendExternal stores known fields only and enforces the event limits", async () => {
    const id = await startConversation("limits");
    const ctx = fakeTargetConversations();
    const append = (events: unknown[]) =>
      withOrgScope(orgId, () => ctx.appendExternal({ orgId, conversationId: id, events } as never));
    const msg = (messageId: string, extra: Record<string, unknown> = {}) => ({
      type: "external_message",
      payload: { messageId, role: "assistant", text: "kept", ...extra },
      ...extra,
    });
    await append([msg("m-extra", { blob: "x".repeat(10_000), html: "<b>" })]);
    const stored = (await eventsOf(id)).find(
      (e) => (e.payload as { messageId?: string }).messageId === "m-extra",
    );
    expect(stored?.payload).toEqual({ messageId: "m-extra", role: "assistant", text: "kept" });
    const request = (requestId: string, options: number, optionId = "o") => ({
      type: "external_request",
      payload: {
        treeId: "tree",
        turnId: "turn",
        requestId,
        title: "Pick",
        options: Array.from({ length: options }, (_, i) => ({
          id: `${optionId}${i}`,
          label: { zh: "x", en: "x", extra: "dropped" },
        })),
      },
    });
    const refused = (events: unknown[], field: RegExp) =>
      expect(append(events)).rejects.toMatchObject({ code: "invalid_args", message: field });
    // ids: 128 characters of [A-Za-z0-9_-]
    await append([msg("a".repeat(EXTERNAL_EVENT_LIMITS.idChars))]);
    await refused(
      [msg("a".repeat(EXTERNAL_EVENT_LIMITS.idChars + 1))],
      /messageId must be 1 to 128/,
    );
    await refused([msg("a:b")], /messageId/);
    // options: at most 8, ids of at most 64 characters
    await append([request("r8", EXTERNAL_EVENT_LIMITS.options)]);
    await refused([request("r9", EXTERNAL_EVENT_LIMITS.options + 1)], /more than 8 items/);
    await append([request("r64", 1, "o".repeat(EXTERNAL_EVENT_LIMITS.optionIdChars - 1))]);
    await refused(
      [request("r65", 1, "o".repeat(EXTERNAL_EVENT_LIMITS.optionIdChars))],
      /options\[0\]\.id/,
    );
    const r8 = (await eventsOf(id)).find(
      (e) => (e.payload as { requestId?: string }).requestId === "r8",
    );
    expect(
      (r8?.payload as { options: { label: unknown }[] } | undefined)?.options[0]?.label,
    ).toEqual({
      zh: "x",
      en: "x",
    });
    // one event: 128 KiB of JSON (quotes cost two bytes each)
    const sized = (size: number, messageId: string) => {
      const base = msg(messageId);
      base.payload.text = "";
      const room =
        size - Buffer.byteLength(JSON.stringify({ type: base.type, payload: base.payload }));
      base.payload.text = '"'.repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
      return { type: base.type, payload: base.payload };
    };
    await append([sized(EXTERNAL_EVENT_LIMITS.eventBytes, "big")]);
    await refused([sized(EXTERNAL_EVENT_LIMITS.eventBytes + 1, "bigger")], /over 131072/);
    // one call: 1 MiB of JSON
    const call = (last: number) => [
      ...Array.from({ length: 16 }, (_, i) => sized(65_000, `c${i}-${last}`)),
      sized(last, `c16-${last}`),
    ];
    const atLimit = EXTERNAL_EVENT_LIMITS.callBytes - 2 - 16 - 16 * 65_000;
    await append(call(atLimit));
    await refused(call(atLimit + 1), /over 1048576 per call/);
    // the kernel's own log schema refuses what the SDK parser would (no parser in front)
    await expect(
      withOrgScope(orgId, () =>
        k.app.get(EventLog).append(id, [
          {
            type: "external_message",
            payload: { messageId: "a".repeat(129), role: "assistant", text: "x" },
          },
        ]),
      ),
    ).rejects.toThrow();
  });

  it("another member cannot reach the owner's external conversation", async () => {
    const id = await startConversation("private");
    const base = `/api/v1/orgs/${orgId}/conversations/${id}`;
    for (const [method, url, payload] of [
      ["POST", `${base}/messages`, { text: "hi" }],
      ["POST", `${base}/abort`, undefined],
      ["POST", `${base}/external-requests/r1`, { optionId: "yes" }],
      ["DELETE", base, undefined],
    ] as const) {
      const r = await other({ method, url, ...(payload !== undefined && { payload }) });
      expect(r.statusCode, `${method} ${url}`).toBe(404);
      expect(errCode(r)).toBe("conversation.not_found");
    }
    expect(callsOf(id).map((c) => c.method)).toEqual(["start"]);
  });

  it("streamExternalText reaches the SSE stream as external_draft and is not stored", async () => {
    const id = await startConversation("stream me");
    const sse = await openSse(
      `http://127.0.0.1:${k.port}/api/v1/orgs/${orgId}/conversations/${id}/stream`,
      { cookie: ownerCookie() },
    );
    try {
      expect(sse.status).toBe(200);
      const before = await eventsOf(id);
      await sse.until((m) => m.some((x) => x.event === "event"), 10_000, "the catch-up");
      await fakeTargetConversations().streamExternalText({
        orgId,
        conversationId: id,
        messageId: "draft-1",
        text: "partial answ",
      });
      await sse.until(
        (m) => m.some((x) => x.event === "external_draft"),
        10_000,
        "the external draft",
      );
      const frame = sse.messages.find((x) => x.event === "external_draft");
      expect(JSON.parse(frame?.data as string)).toEqual({
        messageId: "draft-1",
        text: "partial answ",
      });
      expect(await eventsOf(id)).toEqual(before);
    } finally {
      sse.close();
    }
  });
});

it("pauses new local-agent bindings and lets the owner's existing conversation continue and mirror", async () => {
  await accountsFor(db).createLocal({
    login: "target-platform-admin",
    password: PW,
    displayName: "Platform Admin",
    superAdmin: true,
  });
  const admin = await session(k, "target-platform-admin");
  const setAvailable = async (enabled: boolean) => {
    const res = await admin({
      method: "PUT",
      url: `/api/v1/admin/capability-availability/conversation-target/${EXT}`,
      payload: { enabled },
    });
    expect(res.statusCode, res.body).toBe(200);
  };
  const id = await startConversation();
  hold = true;
  const waiting = await startConversation("bound before the pause");
  const path = `/api/v1/orgs/${orgId}/conversation-targets`;
  await setAvailable(false);
  try {
    const policy = await admin({
      method: "GET",
      url: "/api/v1/admin/capability-availability/conversation-target",
    });
    expect(policy.statusCode, policy.body).toBe(200);
    expect(policy.json().providers).toContainEqual({
      point: "conversation-target",
      extension: EXT,
      enabled: false,
      effective: false,
    });
    const targets = await owner({ method: "GET", url: path });
    expect(targets.json()).toEqual({ targets: [] });
    expect(errCode(await firstMessage("new binding"))).toBe("conversation.target_unavailable");
    await release();
    await waitFor(
      async () => (await echoes(waiting)).includes("echo: bound before the pause"),
      30_000,
      "the pending start of an existing binding is delivered",
    );
    const existing = await send(id, { text: "finish from this binding" });
    expect(existing.statusCode, existing.body).toBe(202);
    await waitFor(
      async () => (await echoes(id)).includes("echo: finish from this binding"),
      30_000,
      "a bound target echoes while new bindings are paused",
    );
  } finally {
    await setAvailable(true);
  }
  const restored = await owner({ method: "GET", url: path });
  expect(restored.json()).toMatchObject({ targets: [expect.objectContaining({ extension: EXT })] });
});
