import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isSandboxScopeDeniedError, ToolError } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EventLog } from "../../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../../src/conversations/events.js";
import { PermissionProfilesService } from "../../../src/conversations/permission-profiles.service.js";
import { type KernelSchemaDb, kernelDb } from "../../../src/db/kernel-schema.js";
import { createDb } from "../../../src/db/pool.js";
import { ConversationDevices } from "../../../src/devices/conversation-devices.js";
import { withOrgScope } from "../../../src/infra/database/org-scope.js";
import { MANAGED_DEVICE_CONTEXT_STALE_TEXT } from "../../../src/sandbox/managed-device-context.js";
import { PermissionFacts } from "../../../src/sandbox/permission-facts.js";
import { CommandReviewService } from "../../../src/sandbox/review/index.js";
import { SandboxService } from "../../../src/sandbox/sandbox.service.js";
import {
  checkToolPath,
  checkToolWritable,
  mapSandboxError,
  SCOPE_DENIED_TOOL_TEXT,
} from "../../../src/tools/builtins/sandbox/common.js";
import { onlyBuiltins } from "../../helpers/disabled-tools.js";
import { accountsFor } from "../../helpers/identity.js";
import { managedUseOn, setupConversationOn } from "../../helpers/managed-calls.js";
import { MODEL_FAKE } from "../../helpers/model-plugins.js";
import {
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
  waitForTerminal,
} from "../../helpers/runs.js";

/**
 * Auto mode spec §4.1 (decision 1): in auto mode `Read` / `Write` / `Edit` / `Glob` / `Grep`
 * accept any absolute path (shape checks only); sandbox mode keeps the device roots; the skills
 * directory stays read-only; and a write outside the workspace passes the command review first,
 * after which the existing read-before-write guard still applies.
 *
 * Project root spec §4.3: a bound conversation works in its project's root. `Bash` runs there, a
 * relative `Read` resolves there, and the command review takes it as its `workspace` fact: a write
 * outside the project root asks even inside the device's workspace. The review's facts take the
 * root conversation's latest usable `project_root`, else the device's workspace. The fake's `list`
 * is on, so a run start of a bound conversation reads its project from the device.
 */

const SANDBOX_FAKE = fileURLToPath(
  new URL("../../fixtures/plugins/device-fake/index.ts", import.meta.url),
);

let pgc: TestContainer;
let rd: TestContainer;
let db: KernelSchemaDb;
let raw: ReturnType<typeof createDb>;
let destroyDb: () => Promise<void>;
let k: TestKernel;
let root: string;
let owner: Req;
let ownerId: string;
let orgId: string;
let agentId: string;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  root = await mkdtemp(join(tmpdir(), "cap-file-tools-"));
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        extensions: [MODEL_FAKE, SANDBOX_FAKE],
        extensionConfig: { "device-fake": { root, list: true } },
      },
    ),
  );
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  ownerId = (
    await accountsFor(db).createLocal({
      login: "owner",
      password: PW,
      displayName: "O",
    })
  ).id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  const created = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Coder",
        instructions: "Use the device.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins(
          ["Bash", "Read", "Write", "Edit", "Glob", "Grep"].map((name) => ({
            kind: "builtin" as const,
            name,
          })),
        ),
      },
      visibility: "org",
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  agentId = (created.json() as { agent: { id: string } }).agent.id;
  expect(ownerId).toBeTruthy();
});

afterAll(async () => {
  await k?.close();
  await destroyDb?.();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (root) await rm(root, { recursive: true, force: true });
});

type ToolResult = Extract<ConversationEvent, { type: "tool_result" }>;

const results = async (conv: string): Promise<ToolResult[]> =>
  (await eventsOf(db, conv)).filter((e): e is ToolResult => e.type === "tool_result");

/** Runs the call; a command ask it raises is approved once (the test's writes outside the workspace). */
async function callAllowed(
  conv: string,
  key: string,
  input: unknown,
  n: number,
): Promise<ToolResult> {
  await postMessage(owner, orgId, conv, `tool:${key}:${JSON.stringify(input)}`);
  const ask = await waitFor(
    async () =>
      db
        .selectFrom("approvals")
        .select("id")
        .where("conversation_id", "=", conv)
        .where("kind", "=", "command")
        .where("status", "=", "pending")
        .executeTakeFirst(),
    20_000,
    "the command ask",
  );
  const decided = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/approvals/${ask.id}/decision`,
    payload: { decision: "approve", scope: "once" },
  });
  expect(decided.statusCode, decided.body).toBe(200);
  await waitForTerminal(db, conv, n, 30_000);
  return (await results(conv)).at(-1) as ToolResult;
}

/** Runs a call that is not expected to ask (reads inside/outside the roots, sandbox-mode refusals). */
async function call(conv: string, key: string, input: unknown, n: number): Promise<ToolResult> {
  await postMessage(owner, orgId, conv, `tool:${key}:${JSON.stringify(input)}`);
  await waitForTerminal(db, conv, n, 30_000);
  return (await results(conv)).at(-1) as ToolResult;
}

describe("file tool paths in the device's mode", () => {
  // An operation scope names no read roots (device provider phase 1, ruling R1): an approved read
  // outside the project reaches the provider without its directory, and this operation-boundary
  // fake (like a local device until phase 4) refuses it. Phase 4 restores the read.
  it("Full access: a write outside the workspace runs with no ask; a later Read there is the provider's call", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await fullAccess(conv);
    // Full access: no discretionary review, so nothing asks
    const written = await call(
      conv,
      "Write",
      { file_path: "/etc/capybara-t7/note.txt", content: "hello\n" },
      1,
    );
    expect(written.payload.isError).toBe(false);
    expect(written.payload.content).toContain("Created /etc/capybara-t7/note.txt");
    // a Read outside the workspace needs no review, and the provider's read rule refuses it
    const read = await call(conv, "Read", { file_path: "/etc/capybara-t7/note.txt" }, 2);
    expect(read.payload.isError).toBe(true);
    expect(read.payload.content).not.toContain("hello");
    expect(read.payload.content).toBe(SCOPE_DENIED_TOOL_TEXT);
    expect(read.payload.review).toMatchObject({ decision: "allow", decisionSource: "full-access" });
  });

  it("Full access: an Edit of a file outside the workspace that was never read hits the guard, with no review", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await fullAccess(conv);
    // the file lives on the device's machine (another conversation wrote it); Full access has no
    // discretionary review, so nothing asks
    const edit = await call(
      conv,
      "Edit",
      { file_path: "/etc/capybara-t7/note.txt", old_string: "hello", new_string: "bye" },
      1,
    );
    expect(edit.payload.isError).toBe(true);
    expect(edit.payload.content).toContain("File has not been read yet");
    expect(edit.payload.view).toMatchObject({ kind: "guard", reason: "not_read" });
    expect(edit.payload.review).toMatchObject({ decision: "allow", decisionSource: "full-access" });
    // reading it first does not lift the guard while the provider refuses the read (an
    // approved outside read is not conveyed until phase 4, ruling R1): the Edit stays guarded
    const read = await call(conv, "Read", { file_path: "/etc/capybara-t7/note.txt" }, 2);
    expect(read.payload.isError).toBe(true);
    expect(read.payload.content).toBe(SCOPE_DENIED_TOOL_TEXT);
    const again = await call(
      conv,
      "Edit",
      { file_path: "/etc/capybara-t7/note.txt", old_string: "hello", new_string: "bye" },
      3,
    );
    expect(again.payload.isError).toBe(true);
    expect(again.payload.view).toMatchObject({ kind: "guard", reason: "not_read" });
  });

  it("auto mode: the skills directory stays read-only", async () => {
    const conv = await createConv(owner, orgId, agentId);
    // the write is outside the workspace, so the review asks first; then the tool refuses it
    const r = await callAllowed(conv, "Write", { file_path: "/skills/x.md", content: "x" }, 1);
    expect(r.payload.isError).toBe(true);
    expect(r.payload.content).toContain("read-only");
    expect(r.payload.content).toContain("/skills");
  });

  // the file tools' own path check no longer follows the tier: a read is no crossing (reads are
  // the provider's rule), so it reaches the device, which refuses what lies outside its scope
  it("sandbox mode: a read outside the workspace is refused by the device's own read rule", async () => {
    const off = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/settings`,
      payload: { outsideSandbox: "off" },
    });
    expect(off.statusCode, off.body).toBe(200);
    const conv = await createConv(owner, orgId, agentId);
    const read = await call(conv, "Read", { file_path: "/etc/passwd" }, 1);
    expect(read.payload.isError).toBe(true);
    // reads are the provider's rule: no approval is proposed, the device refuses it
    expect(read.payload.content).toContain("outside the scope this conversation has on the device");
    // a write outside the workspace is a crossing the profile decides (not run here); a write
    // inside works at once
    const inside = await call(conv, "Write", { file_path: "/workspace/b.txt", content: "b" }, 2);
    expect(inside.payload.isError, inside.payload.content).toBe(false);
    const ok = await call(conv, "Write", { file_path: "/workspace/a.txt", content: "a" }, 3);
    expect(ok.payload.isError).toBe(false);
  });

  it("the path checks are pure: the admitted scope bounds a path, the kernel checks its shape", () => {
    const roots = { workspace: "/workspace", skills: "/skills", tmp: "/tmp" };
    expect(checkToolPath("/etc/hosts")).toBe("/etc/hosts");
    expect(() => checkToolPath("/etc/../etc/hosts")).toThrow(/\.\./);
    expect(() => checkToolPath("relative/x")).toThrow(/absolute/);
    const workingRoot = roots.workspace;
    expect(() => checkToolWritable("/skills/x.md", { roots, workingRoot })).toThrow(/read-only/);
  });
});

/** The device a conversation is bound to. */
async function deviceOf(convId: string): Promise<string> {
  const r = await db
    .selectFrom("conversations")
    .select("device_id")
    .where("id", "=", convId)
    .executeTakeFirstOrThrow();
  if (r.device_id === null) throw new Error(`conversation ${convId} has no device`);
  return r.device_id;
}

/**
 * Binds a new conversation to the project `app` at `path` (the binding is set at creation); the
 * device keeps the project at that path (a run start checks it), replacing an earlier test's.
 */
async function boundConversation(path: string): Promise<string> {
  const convId = await createConv(owner, orgId, agentId);
  await db
    .insertInto("device_projects")
    .values({ device_id: await deviceOf(convId), name: "app", path, created_by: ownerId })
    .onConflict((c) => c.columns(["device_id", "name"]).doUpdateSet({ path }))
    .execute();
  await db
    .updateTable("conversations")
    // biome-ignore lint/suspicious/noExplicitAny: the binding columns are insert-only in the schema
    .set({ project_name: "app", project_path: path } as any)
    .where("id", "=", convId)
    .execute();
  return convId;
}

/**
 * Writes files into the device's file system (paths relative to `/workspace`) on the managed
 * route, as a tool call does, from a free setup conversation of the owner on the device.
 */
async function put(deviceId: string, files: Record<string, string>): Promise<void> {
  const holder = await setupConversationOn(raw, { orgId, agentId, accountId: ownerId, deviceId });
  await managedUseOn(
    k,
    raw,
    {
      orgId,
      deviceId,
      holderConversationId: holder,
      actor: { accountId: ownerId, conversationId: holder },
    },
    async (h, p, _info, signal) => {
      for (const [path, text] of Object.entries(files)) {
        await p.writeFile(h, `/workspace/${path}`, new TextEncoder().encode(text), signal);
      }
    },
  );
}

/** The org follows the platform's mode again (auto): an earlier test switched auto mode off. */
async function followPlatformMode(): Promise<void> {
  const res = await owner({
    method: "PATCH",
    url: `/api/v1/orgs/${orgId}/settings`,
    payload: { outsideSandbox: null },
  });
  expect(res.statusCode, res.body).toBe(200);
}

/**
 * Switches `convId` to Full access with the displayed scope's consent: on the activated tree a
 * restricted profile reaches only its working root, while these tests exercise the device's auto
 * mode reaching its whole machine (the command review still asks for writes outside the root).
 */
async function fullAccess(convId: string): Promise<void> {
  const deviceId = await deviceOf(convId);
  // the device started first, so its provider's support is known and the confirmation shows the
  // crossings it allows (a consent given before covers none, and its first start would ask again)
  await withOrgScope(orgId, () =>
    k.app.get(SandboxService).ensureRunning(
      {
        orgId,
        deviceId,
        holderConversationId: convId,
        actor: { accountId: ownerId, conversationId: convId },
      },
      AbortSignal.timeout(30_000),
    ),
  );
  const preview = await withOrgScope(orgId, () =>
    k.app.get(PermissionFacts).scope(orgId, deviceId, null, null),
  );
  if (!preview.scopeRevision) throw new Error("the device offers no Full access scope");
  await withOrgScope(orgId, () =>
    k.app.get(PermissionProfilesService).set(orgId, convId, ownerId, {
      profile: "full-access",
      consentScopeRevision: preview.scopeRevision,
      expectedRevision: 0,
    }),
  );
}

const appendProjectRoot = (convId: string, payload: Record<string, unknown>) =>
  withOrgScope(orgId, () =>
    k.app.get(EventLog).append(convId, [{ type: "project_root", payload } as never]),
  );

describe("a bound conversation works in its project's root", () => {
  beforeAll(followPlatformMode);

  it("Bash runs in the project root, a relative Read resolves there, a relative Write is allowed", async () => {
    const dir = `p-${randomUUID().slice(0, 8)}`;
    const conv = await boundConversation(`/workspace/${dir}`);
    await put(await deviceOf(conv), { [`${dir}/notes.txt`]: "hello project\n" });
    const pwd = await call(conv, "Bash", { command: "pwd", description: "Where" }, 1);
    expect(pwd.payload.isError).toBe(false);
    expect(pwd.payload.content).toContain(`/workspace/${dir}`);
    const roots = (await eventsOf(db, conv)).filter((e) => e.type === "project_root");
    expect(roots.map((e) => (e.payload as { root: string }).root)).toEqual([`/workspace/${dir}`]);
    const read = await call(conv, "Read", { file_path: "notes.txt" }, 2);
    expect(read.payload.isError).toBe(false);
    expect(read.payload.content).toContain("hello project");
    const wrote = await call(conv, "Write", { file_path: "out.txt", content: "x" }, 3);
    expect(wrote.payload.isError).toBe(false);
    expect(wrote.payload.content).toContain(`Created /workspace/${dir}/out.txt`);
    expect(wrote.payload.review).toMatchObject({
      decision: "allow",
      rule: "allow.workspace-write",
    });
  });

  it("a write outside the admitted write roots that reaches the device is refused and writes nothing", async () => {
    const dir = `p-${randomUUID().slice(0, 8)}`;
    const conv = await boundConversation(`/workspace/${dir}`);
    const deviceId = await deviceOf(conv);
    await put(deviceId, { [`${dir}/notes.txt`]: "x\n" });
    // inside the instance's roots but outside the bound conversation's write roots (its project
    // root, no directory granted): admitted without a grant, the device refuses the write
    const outside = `/workspace/outside-${dir}.txt`;
    const err = await managedUseOn(
      k,
      raw,
      {
        orgId,
        deviceId,
        holderConversationId: conv,
        actor: { accountId: ownerId, conversationId: conv },
      },
      (h, p, _info, signal) => p.writeFile(h, outside, new TextEncoder().encode("x"), signal),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isSandboxScopeDeniedError(err)).toBe(true);
    expect(mapSandboxError(err, undefined)).toEqual(new ToolError(SCOPE_DENIED_TOOL_TEXT));
    // nothing was written: a free conversation on the device reads its workspace
    const holder = await setupConversationOn(raw, { orgId, agentId, accountId: ownerId, deviceId });
    const got = await managedUseOn(
      k,
      raw,
      {
        orgId,
        deviceId,
        holderConversationId: holder,
        actor: { accountId: ownerId, conversationId: holder },
      },
      (h, p, _info, signal) => p.readFile(h, outside, { maxBytes: 100, signal }),
    );
    expect(got).toBeNull();
  });

  it("the review judges a write against the project root: outside it asks, even in the device's workspace", async () => {
    const dir = `p-${randomUUID().slice(0, 8)}`;
    const conv = await boundConversation(`/workspace/${dir}`);
    await put(await deviceOf(conv), { [`${dir}/notes.txt`]: "x\n" });
    const elsewhere = { file_path: "/workspace/elsewhere.txt", content: "x" };
    await postMessage(owner, orgId, conv, `tool:Write:${JSON.stringify(elsewhere)}`);
    const ask = await waitFor(
      async () =>
        db
          .selectFrom("approvals")
          .select(["id", "detail"])
          .where("conversation_id", "=", conv)
          .where("kind", "=", "command")
          .where("status", "=", "pending")
          .executeTakeFirst(),
      30_000,
      "the command ask",
    );
    // the device's workspace is outside the project root: its directory is the proposal
    expect(ask.detail as Record<string, unknown>).toMatchObject({
      rule: "ask.outside-write",
      permissionScope: { writeDirectories: ["/workspace"] },
    });
    const declined = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/approvals/${ask.id}/decision`,
      payload: { decision: "deny" },
    });
    expect(declined.statusCode, declined.body).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);

    // the same command in a free conversation writes inside its workspace: allowed
    const free = await createConv(owner, orgId, agentId);
    const r = await call(free, "Write", elsewhere, 1);
    expect(r.payload.review).toMatchObject({ decision: "allow", rule: "allow.workspace-write" });
  });
  // B-18: the review judged the call against a working root; held evidence of another root is
  // stale, so the approved call is refused before it runs (never in the later snapshot's root)
  it("an approved command never runs against a later snapshot than the root it was reviewed with", async () => {
    const dir = `p-${randomUUID().slice(0, 8)}`;
    const conv = await boundConversation(`/workspace/${dir}`);
    await put(await deviceOf(conv), {
      [`${dir}/notes.txt`]: "x\n",
      [`${dir}-later/notes.txt`]: "y\n",
    });
    // a sensitive-command consent ask holds the call (approved, it runs under the base scope)
    const line = { command: "pwd && sudo -n true", description: "Where" };
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(line)}`);
    const ask = await waitFor(
      async () =>
        db
          .selectFrom("approvals")
          .select(["id", "detail"])
          .where("conversation_id", "=", conv)
          .where("kind", "=", "command")
          .where("status", "=", "pending")
          .executeTakeFirst(),
      30_000,
      "the command ask",
    );
    expect(ask.detail as Record<string, unknown>).toMatchObject({
      workingRoot: `/workspace/${dir}`,
    });
    // a newer snapshot lands between the review and the execution
    await appendProjectRoot(conv, { project: "app", root: `/workspace/${dir}-later`, skills: [] });
    const approved = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/approvals/${ask.id}/decision`,
      payload: { decision: "approve", scope: "once" },
    });
    expect(approved.statusCode, approved.body).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
    const r = (await results(conv)).at(-1) as ToolResult;
    expect(r.payload.isError).toBe(true);
    expect(r.payload.content).toContain(MANAGED_DEVICE_CONTEXT_STALE_TEXT);
    expect(r.payload.content).not.toContain(`/workspace/${dir}-later`);
  });

  const appendStalePaths = async (conv: string) => {
    const deviceId = await deviceOf(conv);
    return withOrgScope(orgId, () =>
      k.app.get(EventLog).append(conv, [
        {
          type: "device_paths",
          payload: {
            permissionContextVersion: 1,
            deviceId,
            roots: { workspace: "/stale", skills: "/skills", tmp: "/tmp" },
            workingRoot: "/stale",
          },
        },
      ]),
    );
  };

  it("a free conversation with a stale recorded workspace runs where the instance is", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await appendStalePaths(conv);
    const r = await call(conv, "Bash", { command: "pwd", description: "Where" }, 1);
    expect(r.payload.isError, r.payload.content).toBe(false);
    expect(r.payload.content).toMatch(/^\/workspace\n/m);
    // the managed writer records the device paths from the held instance's roots
    const paths = (await eventsOf(db, conv)).filter((e) => e.type === "device_paths");
    expect(
      (paths.at(-1)?.payload as { roots?: { workspace?: string } } | undefined)?.roots?.workspace,
    ).toBe("/workspace");
  });

  it("a free conversation's ask records the root it judged; the approved call still runs where the instance is", async () => {
    const conv = await createConv(owner, orgId, agentId);
    await appendStalePaths(conv);
    const line = { command: "pwd && sudo -n true", description: "Where" };
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(line)}`);
    const ask = await waitFor(
      async () =>
        db
          .selectFrom("approvals")
          .select(["id", "detail"])
          .where("conversation_id", "=", conv)
          .where("kind", "=", "command")
          .where("status", "=", "pending")
          .executeTakeFirst(),
      30_000,
      "the command ask",
    );
    // the review reads the same source as admission: the held instance's committed roots, not
    // the stale record
    expect(ask.detail as Record<string, unknown>).toMatchObject({ workingRoot: "/workspace" });
    const approved = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/approvals/${ask.id}/decision`,
      payload: { decision: "approve", scope: "once" },
    });
    expect(approved.statusCode, approved.body).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
    const r = (await results(conv)).at(-1) as ToolResult;
    expect(r.payload.isError).toBe(false);
    expect(r.payload.content).toMatch(/^\/workspace\n/m);
  });

  // B-18: a mode switch and a newer snapshot while the run waits change the working root the
  // call was reviewed against, so the approved call is refused as stale instead of re-deciding it
  it("an approved command resumed after a mode switch and a newer snapshot is refused as stale", async () => {
    const dir = `p-${randomUUID().slice(0, 8)}`;
    const conv = await boundConversation(`/workspace/${dir}`);
    await put(await deviceOf(conv), {
      [`${dir}/notes.txt`]: "x\n",
      [`${dir}-later/notes.txt`]: "y\n",
    });
    const line = { command: "pwd && sudo -n true", description: "Where" };
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(line)}`);
    const ask = await waitFor(
      async () =>
        db
          .selectFrom("approvals")
          .select(["id", "detail"])
          .where("conversation_id", "=", conv)
          .where("kind", "=", "command")
          .where("status", "=", "pending")
          .executeTakeFirst(),
      30_000,
      "the command ask",
    );
    expect(ask.detail as Record<string, unknown>).toMatchObject({
      mode: "auto",
      workingRoot: `/workspace/${dir}`,
    });
    // a newer snapshot and a switch to sandbox mode land while the run waits
    await appendProjectRoot(conv, { project: "app", root: `/workspace/${dir}-later`, skills: [] });
    const off = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/settings`,
      payload: { outsideSandbox: "off" },
    });
    expect(off.statusCode, off.body).toBe(200);
    try {
      const approved = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/approvals/${ask.id}/decision`,
        payload: { decision: "approve", scope: "once" },
      });
      expect(approved.statusCode, approved.body).toBe(200);
      await waitForTerminal(db, conv, 1, 30_000);
      const r = (await results(conv)).at(-1) as ToolResult;
      expect(r.payload.isError).toBe(true);
      expect(r.payload.content).toContain(MANAGED_DEVICE_CONTEXT_STALE_TEXT);
    } finally {
      await followPlatformMode();
    }
  });

  it("the command ask card shows a relative write's path resolved against the project root", async () => {
    const dir = `p-${randomUUID().slice(0, 8)}`;
    const conv = await boundConversation(`/workspace/${dir}`);
    await put(await deviceOf(conv), { [`${dir}/notes.txt`]: "x\n" });
    const hook = { file_path: ".git/hooks/pre-commit", content: "#!/bin/sh\n" };
    await postMessage(owner, orgId, conv, `tool:Write:${JSON.stringify(hook)}`);
    const ask = await waitFor(
      async () =>
        db
          .selectFrom("approvals")
          .select(["id", "detail"])
          .where("conversation_id", "=", conv)
          .where("kind", "=", "command")
          .where("status", "=", "pending")
          .executeTakeFirst(),
      30_000,
      "the command ask",
    );
    expect(ask.detail as Record<string, unknown>).toMatchObject({
      kind: "write",
      path: `/workspace/${dir}/.git/hooks/pre-commit`,
      rule: "ask.persistence",
    });
    const declined = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/approvals/${ask.id}/decision`,
      payload: { decision: "deny" },
    });
    expect(declined.statusCode, declined.body).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
  });
});

describe("the review's facts name the working root", () => {
  beforeAll(followPlatformMode);

  const facts = (convId: string) =>
    withOrgScope(orgId, () => k.app.get(ConversationDevices).reviewFacts(orgId, convId));

  it("the review judges home-level paths against the home it is given, not the project root", async () => {
    const conv = await createConv(owner, orgId, agentId);
    const review = (command: string, home: string | null, deviceHome?: string) =>
      withOrgScope(orgId, () =>
        k.app.get(CommandReviewService).review({
          orgId,
          conversationId: conv,
          runId: randomUUID(),
          accountId: ownerId,
          toolKey: "Bash",
          input: { command },
          mode: "auto",
          workspace: "/opt/app",
          home,
          ...(deviceHome !== undefined && { deviceHome }),
          attended: true,
          step: 1,
          callId: `c-${randomUUID()}`,
          signal: new AbortController().signal,
        }),
      );
    expect(await review("cat /Users/u/.ssh/id_rsa", "/Users/u")).toMatchObject({
      decision: "ask",
      rule: "ask.ssh",
    });
    expect(await review("cat /Users/u/.aws/credentials", "/Users/u")).toMatchObject({
      decision: "ask",
      rule: "ask.secret-file",
    });
    expect(await review("cat README.md", "/Users/u")).toMatchObject({ decision: "allow" });
    // an implausible reported home: the device workspace's home is still judged
    expect(await review("cat /Users/u/.ssh/id_rsa", "/", "/Users/u")).toMatchObject({
      decision: "ask",
      rule: "ask.ssh",
    });
  });

  it("a partial index answers the latest project_root lookup", async () => {
    const r = await sql<{ indexdef: string }>`SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'capybara' AND indexname = 'conversation_events_project_root_idx'`.execute(
      db,
    );
    expect(r.rows[0]?.indexdef).toMatch(
      /ON capybara\.conversation_events USING btree \(conversation_id, seq\) WHERE \(type = 'project_root'::text\)/,
    );
  });

  it("the root conversation's latest usable project root, else the device's workspace", async () => {
    // free: the device's workspace
    const free = await createConv(owner, orgId, agentId);
    await deviceOf(free);
    expect(await facts(free)).toMatchObject({
      mode: "auto",
      workspace: "/workspace",
      workingRoot: "/workspace",
    });

    // bound, before any run start recorded a snapshot (the device could not be asked): the bound
    // root, under the same mode and home rules
    const conv = await boundConversation("/srv/app");
    expect((await facts(conv))?.workingRoot).toBe("/srv/app");

    // a usable snapshot outside the device's workspace (auto mode): the project root
    await appendProjectRoot(conv, { project: "app", root: "/srv/app", skills: [] });
    expect(await facts(conv)).toMatchObject({ workspace: "/workspace", workingRoot: "/srv/app" });
    // a sub-agent's call reads the root conversation's
    expect(
      (
        await withOrgScope(orgId, () =>
          k.app.get(ConversationDevices).reviewFacts(orgId, conv, randomUUID()),
        )
      )?.workingRoot,
    ).toBe("/srv/app");

    // the latest one says the project is unavailable: the device's workspace again
    await appendProjectRoot(conv, {
      project: "app",
      root: "/srv/app",
      unavailable: { reason: "gone", message: "The project's root /srv/app no longer exists." },
      skills: [],
    });
    expect((await facts(conv))?.workingRoot).toBe("/workspace");

    // the owner's home comes from the machine or the device workspace, never from the project root
    const other = await boundConversation("/home/other/app");
    await appendProjectRoot(other, { project: "app", root: "/home/other/app", skills: [] });
    expect(await facts(other)).toMatchObject({
      workspace: "/workspace",
      home: null,
      workingRoot: "/home/other/app",
    });

    // the owner's home is a working root (the review keeps its home-level rules there); a root
    // above every home is too broad
    const home = await boundConversation("/home/owner");
    await appendProjectRoot(home, { project: "app", root: "/home/owner", skills: [] });
    expect((await facts(home))?.workingRoot).toBe("/home/owner");
    const broad = await boundConversation("/home");
    await appendProjectRoot(broad, { project: "app", root: "/home", skills: [] });
    expect((await facts(broad))?.workingRoot).toBe("/workspace");
  });
});
