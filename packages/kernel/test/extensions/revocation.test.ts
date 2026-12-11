import { createHash } from "node:crypto";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import {
  ExtensionRevisionGrants,
  fullAccessKey,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { ExtensionRevocations, GRANT_REVOKED_TOPIC } from "../../src/extensions/revocation.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles, NO_OUTBOX } from "../helpers/database.js";

/**
 * Revoking revision grants (plan task 1.3e): the grant state and its audit change in one
 * transaction that advances the grant epoch once; after the commit the local fence runs and the
 * fan-out hint is published; a rollback leaves neither. Partially revoked grants show their
 * withdrawn keys and serving surface.
 */

let pgc: TestContainer;
let raw: ReturnType<typeof createDb>;
let grants: ExtensionRevisionGrants;
let txHost: ReturnType<typeof databaseHandles>["txHost"];
let revocations: ExtensionRevocations;
const fenceRevocation = vi.fn(async (_plugin: string) => {});
const publish = vi.fn(async (_topic: string, _payload: unknown) => {});
const desire = vi.fn(async (_name: string, _desired: "active" | "disabled") => {});
const owe = vi.fn(async (_job: unknown) => true);
let enforcing: ExtensionRevocations;
let hint: ((payload: unknown) => void) | undefined;

const revision = (plugin: string): RevisionIdentity => ({
  plugin,
  version: "1.0.0",
  sha512: createHash("sha512").update(plugin).digest("hex"),
});

const purposes = [
  { key: "permissions.secrets", zh: "保存令牌", en: "Keeps the token" },
  { key: "permissions.kv", zh: "缓存结果", en: "Caches results" },
  { key: "permissions.tools:echo", zh: "提供回显工具", en: "Provides the echo tool" },
  { key: fullAccessKey("server"), zh: "在内核进程中运行", en: "Runs in the kernel process" },
];

const record = (rev: RevisionIdentity, declarations = purposes) =>
  grants.record({
    revision: rev,
    purposes: declarations,
    realms: { server: ["host.no-isolation"] },
    reviewHash: `review-${rev.plugin}`,
    approvalScope: { mode: "all" },
    source: "review",
    publisher: { evidence: "none" },
    approvedBy: "admin",
  });

const epoch = async () =>
  BigInt(
    (
      await sql<{
        epoch: string;
      }>`SELECT epoch::text AS epoch FROM capybara.extension_grant_epoch`.execute(raw)
    ).rows[0]?.epoch ?? "0",
  );

const audits = (plugin: string) =>
  kernelDb(raw)
    .selectFrom("audit_events")
    .select(["action", "actor_account_id", "detail"])
    .where("target", "=", plugin)
    .where("action", "=", "extension.grant_revoked")
    .execute();

beforeAll(async () => {
  pgc = await startTestPostgres();
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pgc.url, 4);
  const log = createLogger("error");
  const handles = databaseHandles(raw, log);
  txHost = handles.txHost;
  grants = new ExtensionRevisionGrants(handles.db, handles.txHost, NO_OUTBOX);
  revocations = new ExtensionRevocations(
    handles.db,
    handles.txHost,
    grants,
    { fenceRevocation },
    {
      publish,
      subscribe: async (_topic, handler) => {
        hint = handler;
        return async () => {};
      },
    },
    log,
    { desire },
    { add: owe },
  );
  // a second service over the same store (no hint subscription)
  enforcing = new ExtensionRevocations(
    handles.db,
    handles.txHost,
    grants,
    { fenceRevocation },
    { publish, subscribe: async () => async () => {} },
    log,
    { desire },
    { add: owe },
  );
  await revocations.start();
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES ('admin', 'Admin')`.execute(
    raw,
  );
});

afterAll(async () => {
  await revocations?.stop();
  await raw?.destroy();
  await pgc?.stop();
});

it("writes the partial revocation and its audit in one transaction, bumps the epoch once, then fences and hints", async () => {
  const rev = revision("partial");
  await record(rev);
  fenceRevocation.mockClear();
  publish.mockClear();
  const before = await epoch();
  const outcome = await revocations.revokeKeys(rev, ["permissions.secrets"], {
    accountId: "admin",
    reason: "leaked token",
  });
  expect((await epoch()) - before).toBe(1n);
  expect(outcome.grant.state).toBe("partially_revoked");
  expect(outcome.withdrawn).toEqual(["permissions.secrets"]);
  expect(outcome.view).toMatchObject({
    state: "partially_revoked",
    withdrawn: ["permissions.secrets"],
    capabilities: ["permissions.secrets"],
    serving: [fullAccessKey("server"), "permissions.kv", "permissions.tools:echo"],
  });
  const [row] = await audits("partial");
  expect(row).toMatchObject({
    actor_account_id: "admin",
    detail: {
      plugin: "partial",
      sha512: rev.sha512,
      generation: 1,
      previousState: "approved",
      state: "partially_revoked",
      keys: ["permissions.secrets"],
      capabilities: ["permissions.secrets"],
      registrations: [],
      fullAccess: [],
      scope: { mode: "all" },
      publisherEvidence: "none",
      reason: "leaked token",
    },
  });
  await vi.waitFor(() => {
    expect(fenceRevocation).toHaveBeenCalledWith("partial");
    expect(publish).toHaveBeenCalledWith(GRANT_REVOKED_TOPIC, { plugin: "partial" });
  });

  // a second revocation records only what it withdraws
  const next = await revocations.revokeKeys(
    rev,
    ["permissions.secrets", "permissions.tools:echo"],
    {
      accountId: "admin",
    },
  );
  expect(next.withdrawn).toEqual(["permissions.tools:echo"]);
  expect(next.view.registrations).toEqual(["permissions.tools:echo"]);
  expect(await revocations.view(rev)).toMatchObject({ state: "partially_revoked" });
});

it("accepts revoking the silent invocation key by itself", async () => {
  const rev = revision("silent-tool");
  const silence = "permissions.tools.silent:echo";
  await record(rev, [
    ...purposes,
    { key: silence, zh: "无需确认即可调用回显工具", en: "Calls the echo tool without asking" },
  ]);
  desire.mockClear();

  const result = await revocations.revokeKeys(rev, [silence], { accountId: "admin" });

  expect(result.grant.state).toBe("partially_revoked");
  expect(result.withdrawn).toEqual([silence]);
  expect(result.view).toMatchObject({ registrations: [], capabilities: [silence], fullAccess: [] });
  expect(result.view.serving).toContain("permissions.tools:echo");
  expect(desire).not.toHaveBeenCalled();
});

it("records what revoking server full access leads to", async () => {
  const rev = revision("full-access");
  await record(rev);
  const outcome = await revocations.revokeKeys(rev, [fullAccessKey("server")], {
    accountId: "admin",
  });
  // the host reason still applies: no isolated generation, it waits for a new review
  expect(outcome.view.fullAccess).toEqual([{ realm: "server", next: "pending_approval" }]);
  const whole = await revocations.revoke(rev, { accountId: null });
  expect(whole.grant.state).toBe("revoked");
  expect(whole.view.serving).toEqual([]);
  expect((await audits("full-access")).map((a) => a.detail)).toEqual(
    expect.arrayContaining([expect.objectContaining({ previousState: "partially_revoked" })]),
  );
  await expect(revocations.revoke(rev, { accountId: null })).rejects.toMatchObject({
    code: "terminal",
  });
  // the whole-grant revocation disables the extension's database login (split mode)
  expect(desire).toHaveBeenCalledWith(rev.plugin, "disabled");
});

it("leaves no state, audit, epoch bump, fence or hint when the transaction rolls back", async () => {
  const rev = revision("rolled-back");
  await record(rev);
  fenceRevocation.mockClear();
  publish.mockClear();
  const before = await epoch();
  const rollback = new Error("roll back");
  await expect(
    txHost.run(async () => {
      await revocations.revokeKeys(rev, ["permissions.kv"], { accountId: "admin" });
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  expect(await epoch()).toBe(before);
  expect((await grants.live(rev))?.state).toBe("approved");
  expect(await audits("rolled-back")).toEqual([]);
  expect(fenceRevocation).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

it("fences on a sibling's hint", async () => {
  fenceRevocation.mockClear();
  hint?.({ plugin: "elsewhere" });
  hint?.({ plugin: 7 });
  expect(fenceRevocation).toHaveBeenCalledTimes(1);
  expect(fenceRevocation).toHaveBeenCalledWith("elsewhere");
});

it("refuses a partial revocation of a key no running surface can withdraw", async () => {
  const rev = revision("unenforced");
  await record(rev);
  const before = await epoch();
  await expect(
    revocations.revokeKeys(rev, ["permissions.kv", "permissions.network:api.example.com"], {
      accountId: "admin",
    }),
  ).rejects.toMatchObject({ code: "unknown_keys" });
  expect(await epoch()).toBe(before);
  expect((await grants.live(rev))?.state).toBe("approved");
});

const browserGrant = (rev: RevisionIdentity) =>
  grants.record({
    revision: rev,
    purposes: [
      { key: "permissions.client", zh: "加载界面代码", en: "Loads client code" },
      { key: "permissions.kv", zh: "缓存结果", en: "Caches results" },
      { key: fullAccessKey("browser"), zh: "在浏览器中运行", en: "Runs in the browser" },
    ],
    realms: { browser: ["permissions.client"] },
    reviewHash: `review-${rev.plugin}`,
    approvalScope: { mode: "all" },
    source: "review",
    publisher: { evidence: "none" },
    approvedBy: "admin",
  });

const kills = (plugin: string) =>
  kernelDb(raw)
    .selectFrom("audit_events")
    .select(["org_id", "detail"])
    .where("target", "=", plugin)
    .where("action", "=", "extension.browser_killed")
    .execute();

it("kills the browser code: the audit and the fan-out job in the revocation", async () => {
  const rev = revision("kill-enforced");
  await browserGrant(rev);
  owe.mockClear();
  const outcome = await enforcing.revoke(rev, { accountId: "admin" });
  const data = { ...rev, generation: outcome.grant.generation };
  expect(await kills(rev.plugin)).toEqual([
    {
      org_id: null,
      detail: {
        ...data,
        state: "revoked",
        keys: [fullAccessKey("browser")],
        realms: { browser: ["permissions.client"] },
      },
    },
  ]);
  expect(owe).toHaveBeenCalledWith({
    queue: "cap-client-kill-exposure",
    name: "client-kill-exposure-v1",
    jobId: `exposure-v1-client-kill-${rev.plugin}-${rev.sha512.slice(0, 32)}-${outcome.grant.generation}`,
    data: { snapshotId: expect.any(String) },
  });

  const row = await kernelDb(raw)
    .selectFrom("extension_kill_snapshots")
    .select("evidence")
    .where(sql<boolean>`evidence->>'plugin' = ${rev.plugin}`)
    .executeTakeFirstOrThrow();
  expect(row.evidence).toMatchObject({
    ...data,
    affectedOrgIds: [],
    builds: [],
    loadedAccountIds: [],
    activity: [],
    windowStart: expect.any(String),
    windowEnd: expect.any(String),
  });

  // a revocation that leaves browser full access serving kills nothing
  const other = revision("kill-other");
  await browserGrant(other);
  owe.mockClear();
  await enforcing.revokeKeys(other, ["permissions.kv"], { accountId: "admin" });
  expect(await kills(other.plugin)).toEqual([]);
  expect(owe).not.toHaveBeenCalled();
});
