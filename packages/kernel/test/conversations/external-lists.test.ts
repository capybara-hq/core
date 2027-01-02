import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ConversationTarget, ExternalEvent } from "@capybara-hq/plugin-sdk";
import {
  fakeExtensionEntry,
  openSse,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  fakeTargetCalls,
  fakeTargetConversations,
  setFakeTargetDevices,
} from "../../../testing/fixtures/extensions/fake-conversation-target/src/index.js";
import { ConversationAccess } from "../../src/conversations/access.js";
import { ConversationLocations } from "../../src/conversations/conversation-locations.js";
import { ConversationsService } from "../../src/conversations/conversations.service.js";
import {
  EXTERNAL_CALLS_QUEUE,
  TARGET_POINT,
} from "../../src/conversations/external/external-calls.js";
import { TargetIcons } from "../../src/conversations/external/target-icons.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { DeviceProjectFilesService } from "../../src/devices/device-project-files.service.js";
import { DeviceProjectsService } from "../../src/devices/device-projects.service.js";
import { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import { InboxItemsService } from "../../src/inbox/inbox-items.service.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { nextStepFor, toToolError } from "../../src/platform/errors.js";
import type { OperationContext } from "../../src/platform/operation.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { SkillInvoker } from "../../src/skills/invoke.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import {
  createAgent,
  createConv,
  createOrgWithProviders,
  enableExtensions,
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

/**
 * External conversations in the lists, reads, search, groups, `@` references, archive, the
 * Platform tool, retention and the inbox (local agents spec Part 2, call 8): one api kernel with
 * the `fake-conversation-target` extension. Nothing owed on the external queue is dispatched (the
 * `OUTBOX_DISPATCH_FAILS` seam), so the target's mirror is written by the test alone.
 */

const EXT = "fake-conversation-target";
const DEVICE_FAKE = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let owner: Req;
let other: Req;
let ownerCookie: () => string;
let device: string;
let ownerId: string;
let otherId: string;
let orgId: string;
let agentId: string;
let root: string | undefined;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  root = await mkdtemp(join(tmpdir(), "cap-external-lists-"));
  const base = runConfig(
    { pg: pgc.url, redis: rd.url },
    { roles: ["api"], extensionConfig: { "device-fake": { root, list: true } } },
  );
  k = await startKernel(
    { ...base, extensions: [...base.extensions, DEVICE_FAKE, fakeExtensionEntry(EXT)] },
    {
      overrides: [
        {
          provide: OUTBOX_DISPATCH_FAILS,
          useValue: (queue: string) => queue === EXTERNAL_CALLS_QUEUE,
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
  await enableExtensions(raw, orgId, EXT);
  agentId = await createAgent(owner, orgId);
  device = await withOrgScope(orgId, () =>
    k.app.get(ConversationDevices).forNew(orgId, ownerId, {}),
  ).then((id) => id as string);
  setFakeTargetDevices([
    { deviceId: device, ready: true, models: [], efforts: [], modes: [], defaults: {} },
  ]);
  // The target can serve before this replica observes the fixture's committed grants.
  await observeFixtureGrants(k);
  const points = k.app.get(ExtensionPointDefaults);
  await waitFor(
    () => withOrgScope(orgId, () => points.serves(orgId, TARGET_POINT, EXT)),
    30_000,
    "the target serves",
  );
});

afterEach(async () => {
  await setFixtureExtensionEnabled(k, raw, orgId, EXT, true);
});

afterAll(async () => {
  await k?.close();
  if (root) await rm(root, { recursive: true, force: true });
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const errCode = (r: { json(): unknown }) => (r.json() as { error?: { code?: string } }).error?.code;

interface ConversationOut {
  id: string;
  kind: string;
  agentId: string | null;
  title: string | null;
  archivedAt: string | null;
  external: { extension: string; targetKey: string; label: string; state: string } | null;
}
type Row = ConversationOut & { agent: { id: string } | null };
interface GroupOut {
  next: string | null;
  key: string;
  conversations: Row[];
  more: boolean;
}

/** A new external conversation of the owner with the echo target, titled by its first prompt. */
async function external(text: string, deviceId = device): Promise<string> {
  const r = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations/first-message`,
    payload: {
      deviceId,
      target: { extension: EXT, targetKey: "echo" },
      message: { text, clientMessageId: randomUUID(), locale: "en" },
    },
  });
  expect(r.statusCode, r.body).toBe(201);
  return (r.json() as { conversation: ConversationOut }).conversation.id;
}

/** A chat conversation of the owner with the agent, titled `title`. */
async function chat(title: string): Promise<string> {
  const id = await createConv(owner, orgId, agentId);
  await db
    .updateTable("conversations")
    .set({ title, device_policy: "selected", device_id: device })
    .where("id", "=", id)
    .execute();
  return id;
}

const list = async (req: Req, query = "") => {
  const r = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations${query}` });
  expect(r.statusCode, r.body).toBe(200);
  return (r.json() as { conversations: Row[] }).conversations;
};

const groups = async (req: Req, query = "") => {
  const r = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations/groups${query}` });
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { groups: GroupOut[]; next: string | null; archivedCount: number };
};

/** The target's own mirror (`ctx.conversations.appendExternal`) in the org's scope. */
const mirror = (conversationId: string, events: ExternalEvent[]) =>
  withOrgScope(orgId, () =>
    fakeTargetConversations().appendExternal({ orgId, conversationId, events }),
  );

const op = (id: string) => {
  const o = k.app.get(PlatformOperations).get(id);
  if (o === null) throw new Error(`no operation ${id}`);
  return o;
};
const ctx = (): OperationContext => ({
  orgId,
  actorAccountId: ownerId,
  agentId,
  conversationId: randomUUID(),
  runId: randomUUID(),
  signal: new AbortController().signal,
});
const runOp = (id: string, input: unknown) => {
  const o = op(id);
  const c = ctx();
  return withOrgScope(orgId, () => o.run(o.input.parse(input), c)).catch((e: unknown) => {
    throw toToolError(e, (code) => nextStepFor(o.errors, code, "member"));
  });
};
const precheckOp = (id: string, input: unknown) => {
  const o = op(id);
  const c = ctx();
  return withOrgScope(orgId, () => o.precheck?.(o.input.parse(input), c));
};

const owedNames = (conversationId: string) =>
  asPlatform("test: read the owed external calls", () =>
    db
      .selectFrom("outbox")
      .select("job_name")
      .where("queue", "=", EXTERNAL_CALLS_QUEUE)
      .where("job_id", "like", `%-${conversationId}-%`)
      .orderBy("job_id")
      .execute(),
  ).then((rows) => rows.map((r) => r.job_name));

describe("lists, reads and search", () => {
  it("lists, groups and searches external conversations for their owner only", async () => {
    const ext = await external("Deploy the docs site");
    const plain = await chat("Weekly report");

    const rows = await list(owner);
    const extRow = rows.find((r) => r.id === ext);
    expect(extRow).toMatchObject({
      kind: "external",
      agentId: null,
      agent: null,
      title: "Deploy the docs site",
      external: { extension: EXT, targetKey: "echo", label: "Echo", state: "idle" },
    });
    expect(rows.find((r) => r.id === plain)).toMatchObject({
      kind: "chat",
      agentId,
      agent: { id: agentId },
      external: null,
    });
    // title search covers external titles
    expect((await list(owner, "?q=docs%20site")).map((r) => r.id)).toEqual([ext]);
    // The target and agent filters remain independent of working location.
    expect((await list(owner, `?target=${EXT}/echo`)).map((r) => r.id)).toContain(ext);
    expect((await list(owner, `?target=${EXT}/echo`)).every((r) => r.kind === "external")).toBe(
      true,
    );
    expect((await list(owner, `?agentId=${agentId}`)).map((r) => r.id)).not.toContain(ext);

    const g = await groups(owner);
    expect(g.groups).toMatchObject([
      {
        location: { kind: "device", deviceId: device },
        total: 2,
        conversations: [
          { id: plain, agent: { id: agentId } },
          { id: ext, agent: null, external: { extension: EXT, targetKey: "echo", label: "Echo" } },
        ],
      },
    ]);
    const searched = await groups(owner, "?q=docs%20site");
    expect(searched.groups).toMatchObject([
      { key: g.groups[0]?.key, total: 1, conversations: [{ id: ext }] },
    ]);
    expect(
      (
        await list(
          owner,
          `?locationKey=${g.groups[0]?.key}&after=${(await groups(owner, "?perGroup=1")).groups[0]?.next}`,
        )
      ).map((c) => c.id),
    ).toEqual([ext]);

    // the owner reads it, its log and its stream
    const read = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations/${ext}` });
    expect(read.statusCode, read.body).toBe(200);
    expect((read.json() as { conversation: ConversationOut }).conversation).toMatchObject({
      id: ext,
      kind: "external",
    });
    const events = await owner({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversations/${ext}/events`,
    });
    expect(events.statusCode, events.body).toBe(200);
    expect(
      await withOrgScope(orgId, () =>
        k.app.get(ConversationAccess).isAccessible(orgId, ext, ownerId),
      ),
    ).toBe(true);

    // another member of the org sees none of it
    expect((await list(other)).map((r) => r.id)).not.toContain(ext);
    expect((await groups(other)).groups).toEqual([]);
  });

  it("hides them while the target is disabled and shows them again after", async () => {
    const ext = await external("Rotate the keys");
    const sibling = await chat("Rotate the docs");
    const prior = (await groups(owner, "?q=Rotate&perGroup=1")).groups[0];
    const key = prior?.key ?? "";
    const locationRef = { locationKey: key, conversationId: ext };
    const draft = await owner({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversation-location?${new URLSearchParams(locationRef)}`,
    });
    expect(draft.json()).toEqual({ deviceId: device, project: null });
    await setFixtureExtensionEnabled(k, raw, orgId, EXT, false);
    const history = await owner({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversations?limit=1&withFacets=true`,
    });
    expect(history.json().facets).toMatchObject([{ kind: "agent", agent: { id: agentId } }]);
    const denied = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/first-message`,
      payload: {
        locationRef,
        agentId,
        deviceId: device,
        permission: { profile: "request-approval" },
        message: { text: "revoked", clientMessageId: randomUUID() },
      },
    });
    expect(denied.statusCode, denied.body).toBe(409);
    expect(errCode(denied)).toBe("conflict");
    expect((await list(owner)).map((r) => r.id)).not.toContain(ext);
    expect((await list(owner, "?q=Rotate")).map((r) => r.id)).toEqual([sibling]);
    expect((await groups(owner, "?q=Rotate")).groups).toMatchObject([
      { key, total: 1, conversations: [{ id: sibling }] },
    ]);
    expect(await list(owner, `?locationKey=${key}&after=${prior?.next}&q=Rotate`)).toEqual([]);
    const read = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations/${ext}` });
    expect(read.statusCode).toBe(404);
    expect(errCode(read)).toBe("conversation.not_found");
    expect(
      await withOrgScope(orgId, () =>
        k.app.get(ConversationAccess).isAccessible(orgId, ext, ownerId),
      ),
    ).toBe(false);
    const stream = await openSse(
      `http://127.0.0.1:${k.port}/api/v1/orgs/${orgId}/conversations/${ext}/stream`,
      { cookie: ownerCookie() },
    );
    expect(stream.status).toBe(404);
    stream.close();

    await setFixtureExtensionEnabled(k, raw, orgId, EXT, true);
    expect((await list(owner)).map((r) => r.id)).toContain(ext);
    expect((await groups(owner, "?q=Rotate")).groups).toMatchObject([{ key, total: 2 }]);
    const again = await owner({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversations/${ext}`,
    });
    expect(again.statusCode).toBe(200);
  });

  it("lists, groups, the state filter and the Platform tool follow the target's reported state", async () => {
    const ext = await external("Watch the build");
    const setState = (state: "running" | "waiting" | "idle" | "ended") =>
      withOrgScope(orgId, () =>
        fakeTargetConversations().setExternalState({ orgId, conversationId: ext, state }),
      );
    const activityOf = async () =>
      ((await list(owner)).find((r) => r.id === ext) as { activity?: string | null } | undefined)
        ?.activity ?? null;
    const grouped = async (query = "") =>
      (await groups(owner, query)).groups
        .flatMap((g) => g.conversations)
        .find((c) => c.id === ext) as { activity?: string | null } | undefined;
    const platformState = async () =>
      (
        (await runOp("conversations.list", { q: "Watch the build" })) as {
          conversations: { id: string; state: string }[];
        }
      ).conversations.find((c) => c.id === ext)?.state;

    await setState("waiting");
    expect(await activityOf()).toBe("waiting");
    expect((await grouped())?.activity).toBe("waiting");
    expect((await list(owner, "?state=waiting")).map((r) => r.id)).toContain(ext);
    expect((await list(owner, "?state=running")).map((r) => r.id)).not.toContain(ext);
    expect((await grouped("?state=waiting"))?.activity).toBe("waiting");
    expect(await platformState()).toBe("waiting");

    await setState("running");
    expect(await activityOf()).toBe("running");
    expect((await list(owner, "?state=running")).map((r) => r.id)).toContain(ext);
    expect(await platformState()).toBe("running");

    // idle and ended are no activity
    await setState("ended");
    expect(await activityOf()).toBeNull();
    expect((await list(owner, "?state=running")).map((r) => r.id)).not.toContain(ext);
    expect(await platformState()).toBe("idle");
  });

  it("another member gets not_found", async () => {
    const ext = await external("Only mine");
    const base = `/api/v1/orgs/${orgId}/conversations/${ext}`;
    for (const [method, url, payload] of [
      ["GET", base, undefined],
      ["GET", `${base}/events`, undefined],
      ["GET", `${base}/usage`, undefined],
      ["PATCH", base, { title: "Taken" }],
      ["PATCH", base, { archived: true }],
    ] as const) {
      const r = await other({ method, url, ...(payload !== undefined && { payload }) });
      expect(r.statusCode, `${method} ${url}`).toBe(404);
      expect(errCode(r)).toBe("conversation.not_found");
    }
    expect(
      await withOrgScope(orgId, () =>
        k.app.get(ConversationAccess).isAccessible(orgId, ext, otherId),
      ),
    ).toBe(false);
    const otherJar = cookieJar();
    const otherReq = asUser(k.http, otherJar);
    await otherReq({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { login: "other", password: PW },
    });
    const stream = await openSse(`http://127.0.0.1:${k.port}${base}/stream`, {
      cookie: otherJar.header() as string,
    });
    expect(stream.status).toBe(404);
    stream.close();
    const title = await db
      .selectFrom("conversations")
      .select(["title", "archived_at"])
      .where("id", "=", ext)
      .executeTakeFirstOrThrow();
    expect(title).toEqual({ title: "Only mine", archived_at: null });
  });
});

describe("references, archive and the Platform tool", () => {
  it("an @ mention of an external conversation copies its last turns", async () => {
    const ext = await external("Fix the flaky upload test");
    await mirror(ext, [
      {
        type: "external_message",
        payload: { messageId: "m-1", role: "assistant", text: "The wait was too short." },
      },
      {
        type: "external_activity",
        payload: { activityId: "a-1", title: "Edit upload.test.ts", status: "done" },
      },
    ]);
    const conv = await chat("Triage");
    const r = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
      payload: { text: "see ￼", tokens: [{ type: "conversation", id: ext }] },
    });
    expect(r.statusCode, r.body).toBe(202);
    const msg = await db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", conv)
      .where("type", "=", "user_message")
      .executeTakeFirstOrThrow();
    const p = msg.payload as {
      content: { type: string; text?: string }[];
      conversationRefs?: { id: string; source: string }[];
    };
    const block = p.content[1]?.text ?? "";
    expect(block).toContain(`(id ${ext}; another conversation of this person, with the agent Echo`);
    expect(block).toContain("User: Fix the flaky upload test\nAgent: The wait was too short.");
    expect(block).not.toContain("Edit upload.test.ts");
    expect(p.conversationRefs).toMatchObject([{ id: ext, source: "excerpt" }]);
  });

  it("an external conversation whose target is off cannot be referenced", async () => {
    const ext = await external("Not now");
    const conv = await chat("Elsewhere");
    await setFixtureExtensionEnabled(k, raw, orgId, EXT, false);
    const r = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
      payload: { text: "￼", tokens: [{ type: "conversation", id: ext }] },
    });
    expect(r.statusCode).toBe(422);
    expect(errCode(r)).toBe("conversation.reference_unavailable");
  });

  it("archive and unarchive an external conversation", async () => {
    const ext = await external("Archive me");
    const patch = (payload: Record<string, unknown>) =>
      owner({ method: "PATCH", url: `/api/v1/orgs/${orgId}/conversations/${ext}`, payload });
    const renamed = await patch({ title: "Renamed local session" });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect((renamed.json() as { conversation: ConversationOut }).conversation.title).toBe(
      "Renamed local session",
    );
    const archived = await patch({ archived: true });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(
      (archived.json() as { conversation: ConversationOut }).conversation.archivedAt,
    ).not.toBeNull();
    expect((await list(owner)).map((r) => r.id)).not.toContain(ext);
    expect((await list(owner, "?archived=1")).map((r) => r.id)).toContain(ext);
    expect((await groups(owner)).archivedCount).toBeGreaterThanOrEqual(1);
    const unarchived = await patch({ archived: false });
    expect(unarchived.statusCode, unarchived.body).toBe(200);
    expect((await list(owner)).map((r) => r.id)).toContain(ext);
  });

  it("the Platform tool lists, renames, archives and stops an external conversation", async () => {
    const ext = await external("Platform reach");
    const out = (await runOp("conversations.list", { q: "Platform reach" })) as {
      conversations: {
        id: string;
        kind: string;
        agentId: string | null;
        agent: unknown;
        target: unknown;
      }[];
    };
    expect(out.conversations).toEqual([
      expect.objectContaining({
        id: ext,
        kind: "external",
        agentId: null,
        agent: null,
        target: { extension: EXT, targetKey: "echo", label: "Echo" },
      }),
    ]);
    const filtered = (await runOp("conversations.list", { target: `${EXT}/echo` })) as {
      conversations: { id: string }[];
    };
    expect(filtered.conversations.map((c) => c.id)).toContain(ext);
    for (const id of ["conversations.rename", "conversations.archive", "conversations.abort"]) {
      const input =
        id === "conversations.rename"
          ? { conversationId: ext, title: "Via the tool" }
          : { conversationId: ext };
      expect(await precheckOp(id, input), id).toMatchObject({ ok: true });
    }
    await runOp("conversations.rename", { conversationId: ext, title: "Via the tool" });
    await runOp("conversations.archive", { conversationId: ext });
    await runOp("conversations.unarchive", { conversationId: ext });
    const read = (await runOp("conversations.get", { conversationId: ext })) as {
      conversation: ConversationOut;
    };
    expect(read.conversation).toMatchObject({ title: "Via the tool", archivedAt: null });
    expect(await runOp("conversations.abort", { conversationId: ext })).toEqual({
      stopped: true,
      runId: null,
    });
    expect(await owedNames(ext)).toContain("external-stop");
    // Capybara's run controls do not apply to it
    await expect(runOp("conversations.compact", { conversationId: ext })).rejects.toThrow(
      /^conversation\.external_read_only: /,
    );
    const queued = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${ext}/compact`,
      payload: {},
    });
    expect(queued.statusCode).toBe(409);
    expect(errCode(queued)).toBe("conversation.external_read_only");
    // and the tool deletes it, owing the target's deleted call
    expect(await precheckOp("conversations.delete", { conversationId: ext })).toMatchObject({
      ok: true,
    });
    expect(await runOp("conversations.delete", { conversationId: ext })).toEqual({
      deleted: true,
      conversationId: ext,
    });
    expect(await owedNames(ext)).toContain("external-deleted");
  });
});

describe("retention and deletion", () => {
  it("retention expires an external conversation as a chat and owes its deleted call", async () => {
    const ext = await external("Old session");
    const candidate = { accountId: ownerId, deviceId: device, turnId: "turn", modeId: "mode" };
    await sql`UPDATE capybara.conversations SET local_title_candidate=${JSON.stringify(candidate)}::jsonb,
      updated_at = now() - interval '60 days'
      WHERE id = ${ext}`.execute(raw);
    await sql`UPDATE capybara.conversation_events SET created_at = now() - interval '60 days'
      WHERE conversation_id = ${ext}`.execute(raw);
    await sql`UPDATE capybara.orgs SET settings = settings || ${JSON.stringify({
      retention: { conversationDays: 30 },
    })}::jsonb WHERE id = ${orgId}`.execute(raw);
    try {
      const expired = await withOrgScope(orgId, () =>
        k.app.get(ConversationsService).expireForRetention(orgId, ext, new Date()),
      );
      expect(expired).toBe(true);
    } finally {
      await sql`UPDATE capybara.orgs SET settings = settings - 'retention'
        WHERE id = ${orgId}`.execute(raw);
    }
    const row = await db
      .selectFrom("conversations")
      .select(["deleted_at", "local_title_candidate"])
      .where("id", "=", ext)
      .executeTakeFirstOrThrow();
    expect(row.deleted_at).not.toBeNull();
    expect(row.local_title_candidate).toBeNull();
    expect(await owedNames(ext)).toContain("external-deleted");
    expect((await list(owner)).map((r) => r.id)).not.toContain(ext);
  });
});

describe("the inbox", () => {
  const openItems = () =>
    withOrgScope(orgId, () => k.app.get(InboxItemsService).listOpen(orgId, ownerId));

  it("a request posts a personal inbox item to the owner, resolved by the answer", async () => {
    const ext = await external("Ask before pushing");
    const request: ExternalEvent = {
      type: "external_request",
      payload: {
        treeId: "tree-1",
        turnId: "turn-1",
        requestId: "push-1",
        title: "Push to origin?",
        detail: "git push origin main",
        options: [
          { id: "allow", label: { zh: "允许", en: "Allow" } },
          { id: "deny", label: { zh: "拒绝", en: "Deny" } },
        ],
      },
    };
    // Reproduce a previous test switching the target off and back on. Deliver the
    // next grant poll after the inbox write, just before the mirror's final fence.
    await setFixtureExtensionEnabled(k, raw, orgId, EXT, false);
    await setFixtureExtensionEnabled(k, raw, orgId, EXT, true);
    const inbox = k.app.get(InboxItemsService);
    const post = inbox.post.bind(inbox);
    const poll = vi.spyOn(inbox, "post").mockImplementationOnce(async (...args) => {
      const item = await post(...args);
      await observeFixtureGrants(k);
      return item;
    });
    try {
      await mirror(ext, [request]);
      expect(poll).toHaveBeenCalledOnce();
    } finally {
      poll.mockRestore();
    }
    // a repeated append of the same request posts nothing more
    await mirror(ext, [request]);
    const items = (await openItems()).filter((i) => i.kind === "external_request");
    expect(items).toEqual([
      expect.objectContaining({
        source: "kernel",
        plugin: null,
        title: "Push to origin?",
        body: "git push origin main",
        link: `/chat/${ext}`,
        actions: [],
      }),
    ]);
    const answered = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${ext}/external-requests/push-1`,
      payload: { optionId: "allow" },
    });
    expect(answered.statusCode, answered.body).toBe(202);
    expect((await openItems()).filter((i) => i.kind === "external_request")).toEqual([]);
    const otherItems = await withOrgScope(orgId, () =>
      k.app.get(InboxItemsService).listOpen(orgId, otherId),
    );
    expect(otherItems).toEqual([]);
  });

  it("a long emoji-heavy request is cut to the inbox limits and still posted", async () => {
    const ext = await external("Emoji request");
    // 3000 astral characters: 6000 UTF-16 units, cut to the inbox's 2000 without a broken pair
    const detail = "🚀".repeat(3000);
    const title = `${"x".repeat(198)}😀`;
    await mirror(ext, [
      {
        type: "external_request",
        payload: {
          treeId: "tree-1",
          turnId: "turn-1",
          requestId: "emoji-1",
          title,
          detail,
          options: [{ id: "ok", label: { zh: "好", en: "OK" } }],
        },
      },
    ]);
    const [item] = (await openItems()).filter(
      (i) => i.kind === "external_request" && i.link === `/chat/${ext}`,
    );
    expect(item).toBeDefined();
    const body = item?.body as string;
    expect(body.length).toBeLessThanOrEqual(2000);
    expect(body).toBe("🚀".repeat(1000));
    expect(item?.title).toBe(title);
  });

  it("a request the target closes leaves the owner's inbox", async () => {
    const ext = await external("Close a pending request");
    await mirror(ext, [
      {
        type: "external_request",
        payload: {
          treeId: "tree-1",
          turnId: "turn-1",
          requestId: "stale-1",
          title: "Allow mkdir?",
          options: [{ id: "allow", label: { zh: "允许", en: "Allow" } }],
        },
      },
    ]);
    const mine = async () =>
      (await openItems()).filter((i) => i.kind === "external_request" && i.link === `/chat/${ext}`);
    expect(await mine()).toHaveLength(1);
    await mirror(ext, [
      { type: "external_request_closed", payload: { requestId: "stale-1", reason: "cancelled" } },
    ]);
    expect(await mine()).toEqual([]);
  });

  it("deleting the conversation resolves its open request items", async () => {
    const ext = await external("Delete with a pending request");
    await mirror(ext, [
      {
        type: "external_request",
        payload: {
          treeId: "tree-1",
          turnId: "turn-1",
          requestId: "pending-1",
          title: "Run the migration?",
          options: [{ id: "yes", label: { zh: "是", en: "Yes" } }],
        },
      },
    ]);
    const mine = async () =>
      (await openItems()).filter((i) => i.kind === "external_request" && i.link === `/chat/${ext}`);
    expect(await mine()).toHaveLength(1);
    const r = await owner({ method: "DELETE", url: `/api/v1/orgs/${orgId}/conversations/${ext}` });
    expect(r.statusCode, r.body).toBe(204);
    expect(await mine()).toEqual([]);
  });
});

it("keeps target devices separate through search, both cursors and loss of a target", async () => {
  const made = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/devices`,
    payload: { name: "Studio" },
  });
  expect(made.statusCode, made.body).toBe(201);
  const second = (made.json() as { device: { id: string } }).device.id;
  const option = (deviceId: string) => ({
    deviceId,
    ready: true,
    models: [],
    efforts: [],
    modes: [],
    defaults: {},
  });
  setFakeTargetDevices([option(device), option(second)]);
  try {
    const firstId = await external("split-device old", second);
    const otherId = await external("split-device other", device);
    const lastId = await external("split-device new", second);
    const facets = async () => {
      const res = await owner({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/conversations?limit=1&withFacets=true`,
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().facets.filter((f: { kind: string }) => f.kind === "target");
    };
    expect(await facets()).toMatchObject([
      {
        extension: EXT,
        targetKey: "echo",
        deviceId: second,
        deviceName: "Studio",
        deviceAvailable: true,
      },
      { extension: EXT, targetKey: "echo", deviceId: device },
    ]);
    const filter = "?q=split-device&perGroup=1&limit=1";
    const first = await groups(owner, filter);
    expect(first.groups).toMatchObject([
      {
        location: { deviceId: second, deviceName: "Studio" },
        canNew: true,
        more: true,
        conversations: [{ id: lastId }],
      },
    ]);
    expect(
      (await groups(owner, `${filter}&after=${encodeURIComponent(first.next ?? "")}`)).groups,
    ).toMatchObject([{ location: { deviceId: device }, conversations: [{ id: otherId }] }]);
    expect(
      (await list(owner, `?target=${EXT}/echo&deviceId=${second}&after=${lastId}`)).map(
        (r) => r.id,
      ),
    ).toEqual([firstId]);
    expect((await groups(other, filter)).groups).toEqual([]);
    setFakeTargetDevices([option(device)]);
    expect((await groups(owner, filter)).groups[0]).toMatchObject({
      location: { deviceName: "Studio" },
      canNew: true,
    });
  } finally {
    setFakeTargetDevices([option(device)]);
  }
});

/** Seed a historical binding without making the production project columns mutable. */
async function seedProjectSnapshot(id: string, name: string, path: string) {
  await sql`UPDATE capybara.conversations SET project_name = ${name}, project_path = ${path}
    WHERE id = ${id}`.execute(db);
}

it("resolves only the exact owner-visible binding behind the selected location", async () => {
  const old = await chat("location-alias old");
  const recent = await chat("location-alias current");
  const path = "/workspace/team";
  for (const [name, id] of [
    ["alpha", old],
    ["beta", recent],
  ] as const) {
    await db
      .insertInto("device_projects")
      .values({ device_id: device, name, path, created_by: ownerId, confirmed_at: new Date() })
      .execute();
    await seedProjectSnapshot(id, name, path);
  }
  const group = (await groups(owner, "?q=location-alias")).groups[0];
  expect(group).toMatchObject({
    total: 2,
    canNew: true,
    location: { kind: "project", project: { name: "beta", path } },
  });
  const key = group?.key ?? "";
  const resolve = (id?: string, accountId = ownerId, locationKey = key) =>
    withOrgScope(orgId, () =>
      k.app.get(ConversationLocations).resolveLocation(orgId, accountId, locationKey, id),
    );
  expect(await resolve()).toEqual({ deviceId: device, project: { name: "beta", path } });
  expect(await resolve(old)).toEqual({ deviceId: device, project: { name: "alpha", path } });
  await db
    .updateTable("devices")
    .set({
      report: JSON.stringify({
        revision: "new-home",
        description: { en: "New home" },
        limits: [],
        reset: false,
        home: `${path}/me`,
      }),
    })
    .where("id", "=", device)
    .execute();
  expect(await resolve(old)).toBeNull();
  expect((await groups(owner, "?q=location-alias")).groups[0]).toMatchObject({ canNew: false });
  await db.updateTable("devices").set({ report: null }).where("id", "=", device).execute();
  expect(await resolve(old, otherId)).toBeNull();
  expect(await resolve(old, ownerId, "0".repeat(64))).toBeNull();
  expect(await resolve(await chat("unrelated device-only"))).toBeNull();
  await db
    .updateTable("device_projects")
    .set({ path: "/replacement" })
    .where("device_id", "=", device)
    .where("name", "=", "alpha")
    .execute();
  expect(await resolve(old)).toBeNull();
  expect((await groups(owner, "?q=location-alias%20old")).groups).toMatchObject([
    { key, canNew: false },
  ]);
  await db
    .updateTable("conversations")
    .set({ deleted_at: new Date() })
    .where("id", "=", recent)
    .execute();
  expect(await resolve(recent)).toBeNull();
});

it("keeps the creation key across list, group and detail reads without matching old rows to live targets", async () => {
  const old = await external("An older conversation without a key");
  const { providers } = await withOrgScope(orgId, () =>
    k.app.get(ExtensionPointDefaults).providersFor<ConversationTarget>(orgId, TARGET_POINT),
  );
  const provider = providers.find((p) => p.extension === EXT);
  if (!provider) throw new Error("missing test provider");
  const original = provider.impl.targets.bind(provider.impl);
  const targets = vi
    .spyOn(provider.impl, "targets")
    .mockImplementation(async (args) =>
      (await original(args)).map((t) => ({ ...t, icon: "brand" })),
    );
  const icon = { light: "/test/brand" };
  const resolve = vi
    .spyOn(k.app.get(TargetIcons), "resolve")
    .mockImplementation(async (_org, _account, refs) =>
      refs.map((r) => (r?.iconKey === "brand" ? icon : null)),
    );
  try {
    const id = await external("New conversation with a key");
    const stored = await db
      .selectFrom("conversations")
      .select("external")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(stored.external).toMatchObject({ iconKey: "brand" });
    targets.mockClear();
    resolve.mockClear();
    const rows = await list(owner);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(rows.find((r) => r.id === id)?.external).toMatchObject({ icon });
    expect(rows.find((r) => r.id === old)?.external).toMatchObject({ icon: null });
    const read = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations/${id}` });
    expect(read.json()).toMatchObject({ conversation: { external: { icon } } });
    expect(targets).not.toHaveBeenCalled();
    const group = (await groups(owner)).groups.find((g) =>
      g.conversations.some((c) => c.id === id),
    );
    expect(group?.conversations.find((c) => c.id === id)?.external).toMatchObject({ icon });
    expect(group?.conversations.find((c) => c.id === old)?.external).toMatchObject({ icon: null });
    expect(targets).not.toHaveBeenCalled();
  } finally {
    resolve.mockRestore();
    targets.mockRestore();
  }
});

async function launchFixture(name: string) {
  const path = `/workspace/${name}`;
  const conversationId = await chat(name);
  await db
    .insertInto("device_projects")
    .values({
      device_id: device,
      name,
      path,
      created_by: ownerId,
      confirmed_at: new Date(),
    })
    .execute();
  await seedProjectSnapshot(conversationId, name, path);
  const locationKey = (await groups(owner, `?q=${name}`)).groups[0]?.key ?? "";
  const locationRef = { locationKey, conversationId };
  const replace = () =>
    db
      .updateTable("device_projects")
      .set({ path: `${path}-new` })
      .where("device_id", "=", device)
      .where("name", "=", name)
      .execute();
  return { locationRef, path, replace };
}

it("returns only the location for a valid draft in the owner's session", async () => {
  const { locationRef, path } = await launchFixture("launch-draft");
  const url = `/api/v1/orgs/${orgId}/conversation-location?${new URLSearchParams(locationRef)}`;
  const draft = await owner({ method: "GET", url });
  expect(draft.statusCode, draft.body).toBe(200);
  expect(draft.json()).toEqual({ deviceId: device, project: { name: "launch-draft", path } });
  const { token } = await apiTokensFor(db).createService(orgId, {
    name: "bot",
    role: "admin",
    createdBy: ownerId,
  });
  for (const [r, status, code] of [
    [await k.http.inject({ method: "GET", url }), 401, "auth.required"],
    [
      await k.http.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } }),
      403,
      "forbidden",
    ],
    [await owner({ method: "GET", url: url.replace(orgId, randomUUID()) }), 404, "org.not_found"],
    [
      await owner({ method: "GET", url: url.replace(locationRef.locationKey, "bad") }),
      400,
      "validation_failed",
    ],
    [await other({ method: "GET", url }), 409, "conflict"],
  ] as const) {
    expect(r.statusCode, r.body).toBe(status);
    expect(errCode(r)).toBe(code);
  }
  await db
    .updateTable("devices")
    .set({ deleted_at: new Date() })
    .where("id", "=", device)
    .execute();
  try {
    const removed = await owner({ method: "GET", url });
    expect(removed.statusCode).toBe(409);
    expect(errCode(removed)).toBe("conflict");
    const calls = fakeTargetCalls().length;
    const start = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/first-message`,
      payload: {
        locationRef,
        target: { extension: EXT, targetKey: "echo" },
        deviceId: device,
        project: "launch-draft",
        message: { text: "removed", clientMessageId: randomUUID() },
      },
    });
    expect(start.statusCode, start.body).toBe(409);
    expect(errCode(start)).toBe("conflict");
    expect(fakeTargetCalls()).toHaveLength(calls);
  } finally {
    await db.updateTable("devices").set({ deleted_at: null }).where("id", "=", device).execute();
  }
});

it.each([
  { kind: "native", pin: "location" },
  { kind: "external", pin: "location" },
  { kind: "native", pin: "project" },
  { kind: "external", pin: "project" },
])(
  "checks the $kind $pin before work and at commit, replaying only an identical send",
  async ({ kind, pin }) => {
    const project = `launch-${kind}-${pin}`;
    const { locationRef, path, replace } = await launchFixture(project);
    const url = `/api/v1/orgs/${orgId}/conversations/first-message`;
    const message = { text: "hello", clientMessageId: randomUUID() };
    const projectBinding = createHash("sha256")
      .update(JSON.stringify([device, project, path]))
      .digest("hex");
    const body = {
      deviceId: device,
      project,
      ...(pin === "location" ? { locationRef } : { projectBinding }),
      message,
      ...(kind === "native"
        ? { agentId, permission: { profile: "request-approval" } }
        : { target: { extension: EXT, targetKey: "echo" } }),
    };
    const send = (changes: Record<string, unknown> = {}) =>
      owner({ method: "POST", url, payload: { ...body, ...changes } });
    const refused = async (changes: Record<string, unknown>) => {
      const r = await send(changes);
      expect(r.statusCode, r.body).toBe(409);
      expect(errCode(r)).toBe("conflict");
    };
    const forged = { locationRef: { ...locationRef, locationKey: "0".repeat(64) } };
    const calls = fakeTargetCalls().length;
    if (pin === "location") {
      await refused(forged);
      await refused({ deviceId: undefined });
      await refused({ deviceId: randomUUID() });
      await refused({ project: undefined });
      await refused({ project: "beta" });
      await refused({ projectBinding: "0".repeat(64) });
    } else {
      for (const invalid of [
        { deviceId: undefined },
        { project: undefined },
        { projectBinding: "A".repeat(64) },
      ]) {
        expect(errCode(await send(invalid))).toBe("validation_failed");
      }
    }
    expect(fakeTargetCalls()).toHaveLength(calls);
    if (kind === "native")
      await refused({ permission: { profile: "full-access", consentScopeRevision: "expired" } });
    const created = await send();
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().conversation).toMatchObject({
      deviceId: device,
      project: { name: project, path },
    });
    const projects = k.app.get(DeviceProjectsService);
    const resolve = projects.resolveForBinding.bind(projects);
    const check = vi
      .spyOn(projects, "resolveForBinding")
      .mockImplementationOnce(async (...args) => {
        const before = await resolve(...args);
        await replace();
        return before;
      });
    const nextMessage = { text: "race", clientMessageId: randomUUID() };
    try {
      await refused({ message: nextMessage });
      expect(check).toHaveBeenCalled();
    } finally {
      check.mockRestore();
    }
    const before = fakeTargetCalls().length;
    const { providers } = await withOrgScope(orgId, () =>
      k.app.get(ExtensionPointDefaults).providersFor<ConversationTarget>(orgId, TARGET_POINT),
    );
    const provider = providers.find((p) => p.extension === EXT);
    if (!provider) throw new Error("missing test provider");
    const targets = vi.spyOn(provider.impl, "targets");
    const files = vi.spyOn(k.app.get(DeviceProjectFilesService), "statAll");
    try {
      await refused({
        message:
          kind === "native"
            ? {
                ...nextMessage,
                text: "\uFFFC",
                tokens: [{ type: "projectFile", path: "README.md" }],
              }
            : nextMessage,
      });
      expect(files).not.toHaveBeenCalled();
      expect(targets).not.toHaveBeenCalled();
    } finally {
      files.mockRestore();
      targets.mockRestore();
    }
    const replay = await send();
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().conversation.id).toBe(created.json().conversation.id);
    if (pin === "location") await refused(forged);
    else {
      await refused({ projectBinding: undefined });
      await refused({ projectBinding: "0".repeat(64) });
    }
    expect(fakeTargetCalls()).toHaveLength(before);
    expect(
      await db
        .selectFrom("conversations")
        .select("id")
        .where("create_request_id", "=", nextMessage.clientMessageId)
        .execute(),
    ).toEqual([]);
  },
);

it.each(["file", "skill"])(
  "rejects expired location consent before reading a project %s",
  async (kind) => {
    const project = `launch-expired-${kind}`;
    const { locationRef } = await launchFixture(project);
    const clientMessageId = randomUUID();
    const files = vi.spyOn(k.app.get(DeviceProjectFilesService), "statAll");
    const skills = vi.spyOn(k.app.get(SkillInvoker), "prepare");
    try {
      const res = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/first-message`,
        payload: {
          agentId,
          deviceId: device,
          project,
          locationRef,
          permission: { profile: "full-access", consentScopeRevision: "expired" },
          message:
            kind === "file"
              ? {
                  clientMessageId,
                  text: "\uFFFC",
                  tokens: [{ type: "projectFile", path: "README.md" }],
                }
              : { clientMessageId, text: "deploy", skill: { name: "project:deploy" } },
        },
      });
      expect(files).not.toHaveBeenCalled();
      expect(skills).not.toHaveBeenCalled();
      expect(res.statusCode, res.body).toBe(409);
      expect(errCode(res)).toBe("conflict");
      expect(
        await db
          .selectFrom("conversations")
          .select("id")
          .where("create_request_id", "=", clientMessageId)
          .execute(),
      ).toEqual([]);
    } finally {
      files.mockRestore();
      skills.mockRestore();
    }
  },
);

it("keeps sidebar first-send IDs separate from direct creation while replaying direct sends", async () => {
  const project = "launch-replay";
  const { locationRef } = await launchFixture(project);
  const url = `/api/v1/orgs/${orgId}/conversations`;
  const clientMessageId = randomUUID();
  const sidebar = (id: string) =>
    owner({
      method: "POST",
      url: `${url}/first-message`,
      payload: {
        agentId,
        deviceId: device,
        project,
        locationRef,
        permission: { profile: "request-approval" },
        message: { text: "sidebar", clientMessageId: id },
      },
    });
  const direct = (id: string) =>
    owner({
      method: "POST",
      url,
      payload: {
        agentId,
        message: { text: "direct", clientMessageId: id },
      },
    });
  const created = await sidebar(clientMessageId);
  expect(created.statusCode, created.body).toBe(201);
  const denied = await direct(clientMessageId);
  expect(denied.statusCode, denied.body).toBe(409);
  expect(errCode(denied)).toBe("conflict");
  const directId = randomUUID();
  const first = await direct(directId);
  expect(first.statusCode, first.body).toBe(201);
  const retry = await direct(directId);
  expect(retry.statusCode, retry.body).toBe(200);
  expect(retry.json().conversation.id).toBe(first.json().conversation.id);
  const reversed = await sidebar(directId);
  expect(reversed.statusCode, reversed.body).toBe(409);
  expect(errCode(reversed)).toBe("conflict");
});

it("rejects reuse of an external send ID before a native draft reads the device", async () => {
  const project = "launch-cross-kind";
  const { locationRef } = await launchFixture(project);
  const clientMessageId = randomUUID();
  const url = `/api/v1/orgs/${orgId}/conversations/first-message`;
  const first = await owner({
    method: "POST",
    url,
    payload: {
      deviceId: device,
      target: { extension: EXT, targetKey: "echo" },
      message: { text: "external first", clientMessageId, locale: "en" },
    },
  });
  expect(first.statusCode, first.body).toBe(201);
  const files = vi
    .spyOn(k.app.get(DeviceProjectFilesService), "statAll")
    .mockResolvedValue({ missing: [] });
  try {
    const replay = await owner({
      method: "POST",
      url,
      payload: {
        agentId,
        deviceId: device,
        project,
        locationRef,
        permission: { profile: "request-approval" },
        message: {
          clientMessageId,
          text: "\uFFFC",
          tokens: [{ type: "projectFile", path: "README.md" }],
        },
      },
    });
    expect(files).not.toHaveBeenCalled();
    expect(replay.statusCode, replay.body).toBe(409);
    expect(errCode(replay)).toBe("conflict");
  } finally {
    files.mockRestore();
  }
});
