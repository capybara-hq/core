import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  type FakeChannelServer,
  startFakeChannelServer,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { readOrgSettings } from "../../src/orgs/settings.service.js";
import type { ActorFacts } from "../../src/platform/actor.js";
import { availability } from "../../src/platform/availability.js";
import { nextStepFor, toToolError } from "../../src/platform/errors.js";
import type { OperationContext } from "../../src/platform/operation.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createAgent,
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

const WITHOUT_PYPI = ["registry.npmjs.org"];

/**
 * Task 10 of the Platform tool: channel connection and org settings operations against PG with
 * the real services. Operations run by `op.run(input, ctx)`, refusals by `availability()`.
 */

const CHAN_MINI = fileURLToPath(new URL("../fixtures/plugins/chan-mini/index.ts", import.meta.url));
const SECRET = "app-secret-9f3c2a7e51d4";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let im: FakeChannelServer;
let owner: Req;
let ownerId: string;
let memberId: string;
let orgId: string;
let agentId: string;
let otherAgentId: string;
let ops: PlatformOperations;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  im = await startFakeChannelServer();
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        extensions: [MODEL_FAKE, CHAN_MINI],
        devices: { network: { mode: "allowlist", hosts: [...WITHOUT_PYPI, "pypi.org"] } },
        http: { port: 0, publicUrl: "https://cap.example" },
        auth: { cookieSecure: false },
      },
    ),
  );
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  const accounts = accountsFor(db);
  const o = await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
  const m = await accounts.createLocal({ login: "member", password: PW, displayName: "M" });
  ownerId = o.id;
  memberId = m.id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  agentId = await createAgent(owner, orgId);
  otherAgentId = await createAgent(owner, orgId);
  await testMembers(db).add(orgId, m.id, "member", o.id);
  await owner({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/chan-mini`,
    payload: { enabled: true },
  });
  ops = k.app.get(PlatformOperations);
});

afterAll(async () => {
  await k?.close();
  await im?.stop();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const op = (id: string) => {
  const o = ops.get(id);
  if (o === null) throw new Error(`no operation ${id}`);
  return o;
};
const ctxOf = (accountId: string): OperationContext => ({
  orgId,
  actorAccountId: accountId,
  agentId,
  conversationId: randomUUID(),
  runId: randomUUID(),
  signal: new AbortController().signal,
});
const run = (id: string, input: unknown, accountId = ownerId) => {
  const o = op(id);
  const ctx = ctxOf(accountId);
  return withOrgScope(ctx.orgId, () => o.run(o.input.parse(input), ctx)).catch((e: unknown) => {
    throw toToolError(e, (code) => nextStepFor(o.errors, code, "orgAdmin"));
  });
};
const facts = async (role: ActorFacts["role"]): Promise<ActorFacts> => ({
  role,
  isSuperAdmin: false,
  personPresent: true,
  agentPrivateToActor: true,
  setting: (await readOrgSettings(db, orgId)).platformTool,
});
const audits = (action: string) =>
  db.selectFrom("audit_events").selectAll().where("action", "=", action).execute();

describe("channels", () => {
  let id: string;
  const updatePrecheck = (input: unknown) => {
    const update = op("channels.update");
    return withOrgScope(orgId, () => update.precheck?.(update.input.parse(input), ctxOf(ownerId)));
  };

  it("lists and reads a connection without any credential", async () => {
    const res = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/channels`,
      payload: {
        plugin: "chan-mini",
        name: "Lark bot",
        agentId,
        config: { platformUrl: im.url, appId: "cli_1", appSecret: SECRET },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    id = (res.json() as { channel: { id: string } }).channel.id;

    const list = (await run("channels.list", {})) as { items: Record<string, unknown>[] };
    expect(list.items).toEqual([
      {
        id,
        name: "Lark bot",
        state: "active",
        plugin: "chan-mini",
        agentId,
        unboundPolicy: "bind",
      },
    ]);
    const got = await run("channels.get", { connectionId: id });
    expect(got).toMatchObject({
      channel: {
        id,
        agentId,
        secrets: [
          { path: "appSecret", set: true },
          { path: "webhookToken", set: false },
        ],
      },
    });
    expect(JSON.stringify([list, got])).not.toContain(SECRET);
  });

  it("refuses a guest and an unknown connection with the next step", async () => {
    // members use the channel operations (their own connections; the service checks the rest)
    for (const id of ["channels.list", "channels.get", "channels.update", "channels.delete"]) {
      expect(availability(op(id), await facts("guest")).ok, id).toBe(false);
      expect(availability(op(id), await facts("member")).ok, id).toBe(true);
    }
    expect(availability(op("channels.update"), await facts("admin")).ok).toBe(true);
    await expect(run("channels.get", { connectionId: "nope" })).rejects.toThrow(/channels\.list/);
    const pre = await updatePrecheck({ connectionId: "nope", status: "disabled" });
    expect(pre).toMatchObject({ ok: false, code: "channel.not_found" });
  });

  it("a member reads another person's connection projected and is told who changes it", async () => {
    await db
      .updateTable("channel_connections")
      .set({ last_error: "invalid_auth: token for cli_1" })
      .where("id", "=", id)
      .execute();
    try {
      const list = (await run("channels.list", {}, memberId)) as {
        items: Record<string, unknown>[];
      };
      expect(list.items).toEqual([expect.objectContaining({ id, agentId, failing: true })]);
      expect(list.items[0]).not.toHaveProperty("reason");
      const got = (await run("channels.get", { connectionId: id }, memberId)) as {
        channel: Record<string, unknown>;
      };
      expect(got.channel).toMatchObject({
        lastError: null,
        hasError: true,
        config: {},
        secrets: [],
      });
      const admin = (await run("channels.get", { connectionId: id })) as {
        channel: Record<string, unknown>;
      };
      expect(admin.channel).toMatchObject({ lastError: "invalid_auth: token for cli_1" });
    } finally {
      await db
        .updateTable("channel_connections")
        .set({ last_error: null })
        .where("id", "=", id)
        .execute();
    }
    await expect(
      run("channels.update", { connectionId: id, name: "Taken over" }, memberId),
    ).rejects.toThrow(/ask an org admin/);
  });

  it("denies the known failures before the card", async () => {
    const pre = (input: Record<string, unknown>) => updatePrecheck({ connectionId: id, ...input });
    expect(await pre({ agentId: "no-such-agent" })).toMatchObject({
      ok: false,
      code: "agent.not_found",
    });
    // chan-mini has no webhook support
    expect(await pre({ inboundMode: "webhook" })).toMatchObject({
      ok: false,
      code: "channel.webhook_unavailable",
    });
    expect(await pre({ agentId: otherAgentId, status: "disabled" })).toEqual({ ok: true });
  });

  it("changes the binding with the agent audit detail; credentials are not an input", async () => {
    const o = op("channels.update");
    expect(o.confirm).toBe("org");
    expect(() => o.input.parse({ connectionId: id, config: { appSecret: "x" } })).toThrow();
    expect(() => o.input.parse({ connectionId: id })).toThrow();
    const input = { connectionId: id, agentId: otherAgentId, unboundPolicy: "anonymous" };
    const summarize = (value: unknown) =>
      withOrgScope(orgId, () => o.summary?.(o.input.parse(value), ctxOf(ownerId)));
    const summary = await summarize(input);
    expect(summary?.en).toContain("Lark bot");
    // the process display is named for people, never the raw enum
    const brief = await summarize({ connectionId: id, processDisplay: "brief" });
    expect(brief?.zh).toContain("过程显示 → 简洁");
    expect(brief?.en).toContain("process display → Brief");
    const reset = await summarize({ connectionId: id, processDisplay: null });
    expect(reset?.zh).toContain("过程显示 → 默认");
    expect(reset?.en).toContain("process display → Default");
    const r = await run("channels.update", input);
    expect(r).toMatchObject({
      channel: { agentId: otherAgentId, unboundPolicy: "anonymous", webhookUrl: null },
    });
    expect(r).not.toHaveProperty("note");
    const [a] = await audits("channel.updated");
    expect(a?.detail).toMatchObject({
      changed: ["agentId", "unboundPolicy"],
      via: "agent",
      operation: "channels.update",
    });
  });

  it("deletes a connection (org class) and the next read is not found", async () => {
    const o = op("channels.delete");
    expect(o.confirm).toBe("org");
    await run("channels.delete", { connectionId: id });
    const [a] = await audits("channel.deleted");
    expect(a?.detail).toMatchObject({ via: "agent", operation: "channels.delete" });
    await expect(run("channels.get", { connectionId: id })).rejects.toThrow();
  });
});

describe("org settings", () => {
  it("reads the settings, members included, and refuses a guest-level write", async () => {
    const r = (await run("org-settings.get", {}, memberId)) as {
      settings: { platformTool: string };
    };
    expect(r.settings.platformTool).toBe("on");
    expect(r).not.toHaveProperty("fileLibraryBytes");
    expect(availability(op("org-settings.get"), await facts("member")).ok).toBe(true);
    expect(availability(op("org-settings.update"), await facts("member")).ok).toBe(false);
  });

  it("reports zero file library bytes for an empty org", async () => {
    const res = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/settings` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toHaveProperty("fileLibraryBytes", 0);
  });

  it("reports ready blobs once to org admins while a file or share references them", async () => {
    const member = await session(k, "member");
    const foreignOrgId = await createOrgWithProviders(k, member, "Other storage org");
    const adminAccount = await accountsFor(db).createLocal({
      login: "storage-admin",
      password: PW,
      displayName: "Storage admin",
    });
    await testMembers(db).add(orgId, adminAccount.id, "admin", ownerId);
    const admin = await session(k, "storage-admin");

    const blobs = {
      shared: { id: randomUUID(), size: 2048, status: "ready", org_id: orgId },
      shareOnly: { id: randomUUID(), size: 2048, status: "ready", org_id: orgId },
      deletedFile: { id: randomUUID(), size: 128, status: "ready", org_id: orgId },
      draft: { id: randomUUID(), size: 64, status: "ready", org_id: orgId },
      orphan: { id: randomUUID(), size: 50, status: "ready", org_id: orgId },
      pending: { id: randomUUID(), size: 10, status: "pending", org_id: orgId },
      gone: { id: randomUUID(), size: 20, status: "gone", org_id: orgId },
      deleting: { id: randomUUID(), size: 30, status: "deleting", org_id: orgId },
      foreign: { id: randomUUID(), size: 100, status: "ready", org_id: foreignOrgId },
      referencedElsewhere: { id: randomUUID(), size: 40, status: "ready", org_id: orgId },
    } as const;
    await db
      .insertInto("blobs")
      .values(Object.values(blobs).map((blob) => ({ ...blob, object_key: `blobs/${blob.id}` })))
      .execute();

    const file = (
      blob: (typeof blobs)[keyof typeof blobs],
      accountId: string,
      status: "ready" | "draft" | "deleted" = "ready",
      fileOrg = blob.org_id,
    ) => ({
      id: randomUUID(),
      org_id: fileOrg,
      account_id: accountId,
      blob_id: blob.id,
      name: "test.txt",
      content_type: "text/plain",
      size: blob.size,
      origin: "upload" as const,
      status,
      deleted_at: status === "deleted" ? new Date() : null,
    });
    await db
      .insertInto("files")
      .values([
        file(blobs.shared, ownerId),
        file(blobs.shared, memberId),
        file(blobs.deletedFile, memberId, "deleted"),
        file(blobs.draft, memberId, "draft"),
        file(blobs.foreign, memberId),
        file(blobs.foreign, memberId, "ready", orgId),
        file(blobs.referencedElsewhere, memberId, "ready", foreignOrgId),
      ])
      .execute();

    await db
      .insertInto("file_shares")
      .values(
        [blobs.shared, blobs.shareOnly, blobs.pending, blobs.gone, blobs.deleting].map((blob) => ({
          id: randomUUID(),
          org_id: orgId,
          code: randomUUID(),
          file_id: randomUUID(),
          created_by: ownerId,
          audience: "internal" as const,
          name: "snapshot.txt",
          content_type: "text/plain",
          size: blob.size,
          blob_id: blob.id,
          revoked_at: blob === blobs.shareOnly ? new Date() : null,
        })),
      )
      .execute();

    const url = `/api/v1/orgs/${orgId}/settings`;
    const expected = 2048 + 2048 + 128 + 64;
    for (const req of [owner, admin]) {
      const res = await req({ method: "GET", url });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toHaveProperty("fileLibraryBytes", expected);
    }
    expect(await run("org-settings.get", {}, adminAccount.id)).toHaveProperty(
      "fileLibraryBytes",
      expected,
    );
    expect(await run("org-settings.get", {}, memberId)).not.toHaveProperty("fileLibraryBytes");

    const { token } = await withOrgScope(orgId, () =>
      k.app.get(ApiTokenService).createService(orgId, {
        name: "admin-service",
        role: "admin",
        createdBy: ownerId,
      }),
    );
    const [memberResponse, serviceResponse, nonMemberResponse] = await Promise.all([
      member({ method: "GET", url }),
      k.http.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } }),
      admin({ method: "GET", url: `/api/v1/orgs/${foreignOrgId}/settings` }),
    ]);
    for (const res of [memberResponse, serviceResponse]) {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).not.toHaveProperty("fileLibraryBytes");
    }
    expect(nonMemberResponse.statusCode, nonMemberResponse.body).toBe(404);
  });

  it("hands retention activation to the person without changing settings", async () => {
    const operation = op("org-settings.update");
    const input = { retention: { auditDays: 31 } };
    expect(operation.input.safeParse({ ...input, confirmRetentionShortening: true }).success).toBe(
      false,
    );
    const result = await run(operation.id, input);
    expect(result).toMatchObject({ applied: false, code: "retention.confirmation_required" });
    expect(operation.handoff?.(input, result, ctxOf(ownerId))).toMatchObject({
      target: { type: "link", url: "/settings/organization" },
    });
  });

  it("writes with the agent audit detail", async () => {
    const r = (await run("org-settings.update", { toolSearch: "off", locale: "zh" })) as {
      settings: { toolSearch: string };
      note?: string;
    };
    expect(r.settings.toolSearch).toBe("off");
    expect(r.note).toBeUndefined();
    const [a] = await audits("org.settings_updated");
    expect(a?.detail).toMatchObject({ via: "agent", operation: "org-settings.update" });
    expect(() => op("org-settings.update").input.parse({})).toThrow();
    const pre = await op("org-settings.update").precheck?.(
      { deviceNetwork: { hosts: [] } },
      ctxOf(ownerId),
    );
    // an empty allowlist narrows public access
    expect(pre).toEqual({ ok: true });
  });

  it("promptSuggestions goes both ways through the tool; null clears it", async () => {
    const o = op("org-settings.update");
    for (const promptSuggestions of ["off", "on", null]) {
      expect(await o.precheck?.({ promptSuggestions }, ctxOf(ownerId))).toEqual({ ok: true });
    }
    const off = (await run("org-settings.update", { promptSuggestions: "off" })) as {
      settings: { promptSuggestions?: string };
    };
    expect(off.settings.promptSuggestions).toBe("off");
    const on = (await run("org-settings.update", { promptSuggestions: "on" })) as {
      settings: { promptSuggestions?: string };
    };
    expect(on.settings.promptSuggestions).toBe("on");
    const cleared = (await run("org-settings.update", { promptSuggestions: null })) as {
      settings: { promptSuggestions?: string };
    };
    expect(cleared.settings.promptSuggestions).toBeUndefined();
    const got = (await run("org-settings.get", {})) as {
      deployment: { promptSuggestions: string };
    };
    expect(got.deployment.promptSuggestions).toBe("on");
  });

  it("rejects obsolete fields on both paths without applying a valid sibling", async () => {
    const url = `/api/v1/orgs/${orgId}/settings`;
    const old = (await owner({ method: "GET", url })).json().settings;
    for (const stale of [
      { outsideSandbox: "off" },
      { deviceNetwork: { hosts: [], ceiling: "allowlist" } },
      { deviceNetwork: { extraHosts: [] } },
    ]) {
      const payload = { ...stale, locale: "zh" };
      expect(() => op("org-settings.update").input.parse(payload)).toThrow();
      const response = await owner({ method: "PATCH", url, payload });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("validation_failed");
    }
    expect((await owner({ method: "GET", url })).json().settings).toEqual(old);
  });

  it("refuses every writer on a damaged settings root without replacing it or publishing", async () => {
    const url = `/api/v1/orgs/${orgId}/settings`;
    const made = await owner({
      method: "POST",
      url: "/api/v1/me/tokens",
      payload: { name: "damaged-settings" },
    });
    expect(made.statusCode, made.body).toBe(201);
    const headers = { authorization: `Bearer ${made.json().token}` };
    const rawSettings = async () =>
      (
        await db
          .selectFrom("orgs")
          .select("settings")
          .where("id", "=", orgId)
          .executeTakeFirstOrThrow()
      ).settings;
    const store = (settings: unknown) =>
      db
        .updateTable("orgs")
        .set({ settings: JSON.stringify(settings) })
        .where("id", "=", orgId)
        .execute();
    const effects = async () => ({
      raw: await rawSettings(),
      epoch: await db
        .selectFrom("permission_authority_epochs")
        .selectAll()
        .where("kind", "=", "org")
        .where("id", "=", orgId)
        .execute(),
      changes: (await audits("org.settings_updated")).map((a) => a.id).sort(),
      publications: (await audits("device.network_published")).map((a) => a.id).sort(),
      jobs: await db
        .selectFrom("outbox")
        .select("job_id")
        .where("org_id", "=", orgId)
        .where("job_name", "in", ["sandbox-network-apply", "service-network"])
        .orderBy("job_id")
        .execute(),
    });
    const original = await rawSettings();
    const publish = vi.spyOn(k.app.get(PermissionCeilingWrites), "publishNetworkLocked");
    try {
      await store([]);
      const before = await effects();
      const denied = {
        settings: { deviceNetwork: { hosts: [] } },
        effectiveNetwork: { mode: "allowlist", hosts: [] },
      };
      const get = await owner({ method: "GET", url });
      expect(get.statusCode, get.body).toBe(200);
      expect(get.json()).toMatchObject(denied);
      expect(await run("org-settings.get", {})).toMatchObject(denied);
      const operation = op("org-settings.update");
      for (const payload of [
        { locale: "en" },
        { deviceNetwork: { hosts: WITHOUT_PYPI } },
        { deviceNetwork: null },
        { deviceNetwork: { hosts: [] } },
      ]) {
        for (const response of [
          await owner({ method: "PATCH", url, payload }),
          await k.http.inject({ method: "PATCH", url, headers, payload }),
        ]) {
          expect(response.statusCode, response.body).toBe(409);
          expect(response.json().error.code).toBe("conflict");
        }
        const pre = await withOrgScope(orgId, () =>
          operation.precheck?.(operation.input.parse(payload), ctxOf(ownerId)),
        );
        expect(pre).toMatchObject({ ok: false, code: "conflict" });
        await expect(run("org-settings.update", payload)).rejects.toThrow("conflict");
        expect(await effects()).toEqual(before);
      }
      expect(publish).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
      await store(original);
    }
  });

  it("rolls back the org choice, audit and epoch when network publication fails", async () => {
    const state = async () => ({
      settings: await readOrgSettings(db, orgId),
      epoch: await db
        .selectFrom("permission_authority_epochs")
        .selectAll()
        .where("kind", "=", "org")
        .where("id", "=", orgId)
        .execute(),
      changes: (await audits("org.settings_updated")).map((a) => a.id).sort(),
      publications: (await audits("device.network_published")).map((a) => a.id).sort(),
    });
    const before = await state();
    const writer = k.app.get(PermissionCeilingWrites);
    const publish = writer.publishNetworkLocked.bind(writer);
    const fault = vi
      .spyOn(writer, "publishNetworkLocked")
      .mockImplementationOnce(async (change) => {
        await publish(change);
        throw new Error("injected after network publication");
      });
    try {
      await expect(run("org-settings.update", { deviceNetwork: { hosts: [] } })).rejects.toThrow(
        "injected after network publication",
      );
      expect(fault).toHaveBeenCalledOnce();
      expect(await state()).toEqual(before);
    } finally {
      fault.mockRestore();
    }
  });

  it("allows only covered restrictions through the tool and leaves following to a person", async () => {
    const o = op("org-settings.update");
    const pre = (input: unknown) => o.precheck?.(o.input.parse(input), ctxOf(ownerId));
    const patch = { deviceNetwork: { hosts: WITHOUT_PYPI } };
    expect(await pre(patch)).toEqual({ ok: true });
    expect(await run("org-settings.update", patch)).toMatchObject({
      settings: patch,
      effectiveNetwork: { mode: "allowlist", hosts: WITHOUT_PYPI },
    });
    for (const hosts of [["pypi.org"], ["x.com"], ["*.npmjs.org"], null]) {
      const input = { deviceNetwork: hosts === null ? null : { hosts } };
      const code = hosts === null ? "org.network_not_allowed" : "org.sandbox_egress_not_allowed";
      expect(await pre(input)).toMatchObject({ ok: false, code });
      await expect(run("org-settings.update", input)).rejects.toThrow(code);
      expect(await run("org-settings.get", {})).toMatchObject({ settings: patch });
    }
    await run("org-settings.update", { deviceNetwork: { hosts: [] } });
    const url = `/api/v1/orgs/${orgId}/settings`;
    const back = await owner({ method: "PATCH", url, payload: patch });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().settings.deviceNetwork).toEqual(patch.deviceNetwork);
    const follow = await owner({ method: "PATCH", url, payload: { deviceNetwork: null } });
    expect(follow.statusCode, follow.body).toBe(200);
    expect(follow.json().settings).not.toHaveProperty("deviceNetwork");
    const platform = { mode: "allowlist", hosts: ["pypi.org", ...WITHOUT_PYPI] };
    expect(follow.json().effectiveNetwork).toEqual(platform);
    expect(follow.json().deployment.deviceNetwork).toMatchObject({
      ...platform,
      locked: { mode: true, hosts: true },
    });
    expect(await run("org-settings.get", {})).toMatchObject({ effectiveNetwork: platform });
  });

  it("a token can restrict public hosts but cannot add, broaden or clear the list", async () => {
    const made = await owner({
      method: "POST",
      url: "/api/v1/me/tokens",
      payload: { name: "cli" },
    });
    expect(made.statusCode, made.body).toBe(201);
    const token = (made.json() as { token: string }).token;
    const viaToken = (payload: unknown) =>
      k.http.inject({
        method: "PATCH",
        url: `/api/v1/orgs/${orgId}/settings`,
        headers: { authorization: `Bearer ${token}` },
        payload: payload as object,
      });
    const obsolete = await viaToken({ outsideSandbox: "off", deviceNetwork: { hosts: [] } });
    expect(obsolete.statusCode).toBe(400);
    expect(obsolete.json().error.code).toBe("validation_failed");
    const narrowed = await viaToken({ deviceNetwork: { hosts: WITHOUT_PYPI } });
    expect(narrowed.statusCode, narrowed.body).toBe(200);
    expect(narrowed.json().effectiveNetwork).toEqual({ mode: "allowlist", hosts: WITHOUT_PYPI });
    const url = `/api/v1/orgs/${orgId}/settings`;
    for (const hosts of [[...WITHOUT_PYPI, "pypi.org"], ["*.npmjs.org"], ["x.com"], null]) {
      const res = await viaToken({ deviceNetwork: hosts === null ? null : { hosts } });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error.code).toBe(
        hosts === null ? "org.network_not_allowed" : "org.sandbox_egress_not_allowed",
      );
      expect((await owner({ method: "GET", url })).json().settings.deviceNetwork).toEqual({
        hosts: WITHOUT_PYPI,
      });
    }
    expect((await viaToken({ toolSearch: "on" })).statusCode).toBe(200);
    const bySession = await owner({
      method: "PATCH",
      url,
      payload: { deviceNetwork: { hosts: ["pypi.org"] } },
    });
    expect(bySession.statusCode, bySession.body).toBe(200);
    expect(
      (await owner({ method: "PATCH", url, payload: { deviceNetwork: null } })).statusCode,
    ).toBe(200);
  });

  it("turning platformTool off applies from the next call and tells the person", async () => {
    const o = op("org-settings.update");
    const input = o.input.parse({ platformTool: "off" });
    const summary = await o.summary?.(input, ctxOf(ownerId));
    expect(summary?.en).toMatch(/Platform tool is off/);
    expect(summary?.zh).toContain("平台工具");
    // before the write the same run may still call
    expect(availability(op("org-settings.update"), await facts("owner")).ok).toBe(true);
    const r = (await run("org-settings.update", { platformTool: "off" })) as { note?: string };
    expect(r.note).toMatch(/switch it back on/);
    // the tool reads the setting on every call: the next one is refused
    const a = availability(op("org-settings.get"), await facts("owner"));
    expect(a).toMatchObject({ ok: false });
    // read-only keeps reads and refuses writes
    await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/settings`,
      payload: { platformTool: "read-only" },
    });
    expect(availability(op("org-settings.get"), await facts("owner")).ok).toBe(true);
    expect(availability(op("org-settings.update"), await facts("owner")).ok).toBe(false);
    await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/settings`,
      payload: { platformTool: "on" },
    });
  });
});

// Last: its audit rows would shift the audit reads of the tests above
describe("the member switch through the tool", () => {
  it("with the member switch off a member does not re-enable their connection through the tool", async () => {
    const member = await session(k, "member");
    const own = await createAgent(member, orgId);
    const made = await member({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/channels`,
      payload: {
        plugin: "chan-mini",
        name: "Member bot",
        agentId: own,
        config: { platformUrl: im.url, appId: "cli_m", appSecret: SECRET },
      },
    });
    expect(made.statusCode, made.body).toBe(201);
    const mine = (made.json() as { channel: { id: string } }).channel.id;
    const setSwitch = async (value: "off" | null) => {
      const res = await owner({
        method: "PATCH",
        url: `/api/v1/orgs/${orgId}/settings`,
        payload: { channelsMemberConnect: value },
      });
      expect(res.statusCode).toBe(200);
    };
    await setSwitch("off");
    try {
      // disabling stays allowed; re-enabling is refused, in the precheck and in the run
      await run("channels.update", { connectionId: mine, status: "disabled" }, memberId);
      const update = op("channels.update");
      const pre = await withOrgScope(orgId, () =>
        update.precheck?.(
          update.input.parse({ connectionId: mine, status: "active" }),
          ctxOf(memberId),
        ),
      );
      expect(pre).toMatchObject({ ok: false, code: "channel.member_connect_off" });
      await expect(
        run("channels.update", { connectionId: mine, status: "active" }, memberId),
      ).rejects.toThrow(/turned off member channel connections/);
      await run("channels.delete", { connectionId: mine }, memberId);
    } finally {
      await setSwitch(null);
    }
  });
});
