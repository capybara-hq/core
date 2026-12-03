import { ok } from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  HISTORY_EVENT_TYPES,
  type HistoryEventRow,
  loadHistoryReader,
  reasonsFor,
  recordHistoryExport,
  selectHistoryCandidates,
} from "../../scripts/export-0210-history.js";
import { AgentDefinitionSchema } from "../../src/agents/definition.js";
import {
  ConversationEventSchema,
  type PermissionContextSandbox,
} from "../../src/conversations/events.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { reconstructRequest } from "../../src/evals/reconstruct.js";
import { type CaseSnapshot, readSnapshot, type SnapshotEvent } from "../../src/evals/snapshot.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { permissionSandboxHash } from "../../src/runtime/context/permission-profile.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  enableModelProviders,
  PW,
  postMessage,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitForTerminal,
} from "../helpers/runs.js";
import fixture from "./fixtures/0210-history.json" with { type: "json" };
import { selectionFixtures, unaffectedHistoryId as unaffected } from "./fixtures/0210-selection.js";
import { backfillHistoricalEventOwners } from "./fixtures/event-ownership.js";

const migration = "0210_normalize_conversation_history.sql";
const dir = mkdtempSync(join(tmpdir(), "cap-history-"));
let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;

const snapshot = fixture.snapshot as unknown as CaseSnapshot;
const { conversationId, orgId, agentId, runId } = snapshot;
const accountId = "a-history";
const compactRun = "r-compact-history";
const idleRun = "r-idle";
const selection = selectionFixtures(snapshot);
const managed = snapshot.events.find((e) => e.type === "device_paths")?.payload as {
  roots: { workspace: string; skills: string; tmp: string };
  deviceId: string;
};
const laterBaseline = fixture.baseline.at(-1);
ok(laterBaseline);
const located = snapshot.events.find((e) => e.seq === laterBaseline.context.contextSeq);
ok(located);
const { location: _location, ...normalizedSandbox } = (
  located.payload as { sandbox: PermissionContextSandbox & { location: string } }
).sandbox;
const canonicalDigest = permissionSandboxHash(normalizedSandbox);
const oldCall = snapshot.events.find((e) => e.seq === laterBaseline.seq);
ok(oldCall);
const oldCallPayload = oldCall.payload as {
  request: { toSeq: number; permissionContext: typeof laterBaseline.context };
};
const calls = [
  { title: "already canonical", seq: 12, sandbox: canonicalDigest, toSeq: 11 },
  { title: "different digest", seq: 13, sandbox: "f".repeat(64), toSeq: 12 },
  {
    title: "located context outside the request",
    seq: 14,
    sandbox: laterBaseline.context.sandbox,
    toSeq: 8,
  },
  {
    title: "newer context within the request",
    seq: 16,
    sandbox: laterBaseline.context.sandbox,
    toSeq: 15,
  },
];

const untypedEvent = {
  seq: oldCall.seq + 1,
  runId: oldCall.runId,
  createdAt: oldCall.createdAt,
  payload: { keep: "unrecognized event" },
} as SnapshotEvent;
const savedCase = {
  ...snapshot,
  conversationId: "already-removed",
  events: [...snapshot.events, untypedEvent],
};
const incompatibleCase: CaseSnapshot = {
  ...savedCase,
  events: savedCase.events.map((e) =>
    e.type === "device_paths" ? { ...e, payload: { roots: managed.roots } } : e,
  ),
};

const addConversation = (id: string, parent: string | null = null, depth = 0, lastSeq = 0) =>
  sql`INSERT INTO capybara.conversations
    (id, org_id, agent_id, account_id, kind, parent_conversation_id, subagent_depth, title, last_seq)
    VALUES (${id}, ${orgId}, ${agentId}, ${accountId}, ${parent === null ? "chat" : "subagent"},
      ${parent}, ${depth}, 'Same title', ${lastSeq})`.execute(db);

const addEvent = (id: string, event: SnapshotEvent) =>
  sql`INSERT INTO capybara.conversation_events
    (conversation_id, seq, type, run_id, idem_key, payload, created_at)
    VALUES (${id}, ${event.seq}, ${event.type}, ${event.runId}, ${`idem-${event.seq}`},
      ${JSON.stringify(event.payload)}::jsonb, ${event.createdAt}::timestamptz)`.execute(db);

const rowsOf = async (id: string) =>
  (
    await sql<SnapshotEvent & { idemKey: string }>`SELECT seq::integer, type, payload,
        run_id AS "runId", idem_key AS "idemKey",
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
      FROM capybara.conversation_events WHERE conversation_id = ${id} ORDER BY seq`.execute(db)
  ).rows;

const addRun = (id: string, conversation: string, compact: boolean, origin: string | null) =>
  sql`INSERT INTO capybara.runs
    (id, conversation_id, status, agent_version, trigger_account_id, compact, compact_origin)
    VALUES (${id}, ${conversation}, 'completed', 1, ${accountId}, ${compact}, ${origin})`.execute(
    db,
  );

const approvalIds = ["remove-approval", "keep-approval"];
const grants = ["00000000-0000-4000-8000-000000000211", "00000000-0000-4000-8000-000000000212"];

let before: Awaited<ReturnType<typeof rowsOf>>;

beforeAll(async () => {
  for (const name of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && name < migration)
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, name), join(dir, name));
  }
  pg = await startTestPostgres();
  db = createDb(pg.url, 3);
  await migrate(pg.url, { schema: "capybara", dir });
  await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES (${orgId}, ${orgId}, 'History'),
    ('other-org', 'other-org', 'Other')`.execute(db);
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES (${accountId}, 'History')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
    VALUES (${agentId}, ${orgId}, ${accountId}, 'org', 1)`.execute(db);
  await sql`INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id, provider)
    VALUES (${managed.deviceId}, ${orgId}, 'personal', ${accountId}, 'device-fake')`.execute(db);
  await addConversation(conversationId, null, 0, snapshot.events.length);
  await addConversation("keep-parent");
  await addConversation("keep-convertible-child", "keep-parent");
  await addConversation("keep-recorded-depth", "keep-convertible-child", 2);
  await addConversation("remove-child", "keep-parent", 1);
  await addConversation("remove-descendant", "remove-child", 2);
  await addConversation("remove-bad-depth", "keep-convertible-child");
  await addConversation(unaffected, null, 0, 2);
  await addConversation("remove-child-similar");
  for (const { id, event } of selection.removable) {
    if (id !== "remove-child") await addConversation(id);
    await addEvent(id, event);
  }
  for (const { id, event } of selection.additional) await addEvent(id, event);
  for (const event of snapshot.events) await addEvent(conversationId, event);
  for (const { seq, sandbox, toSeq } of calls)
    await addEvent(conversationId, {
      ...oldCall,
      seq,
      payload: {
        ...oldCallPayload,
        request: {
          ...oldCallPayload.request,
          toSeq,
          permissionContext: { ...oldCallPayload.request.permissionContext, sandbox },
        },
      },
    });

  before = await rowsOf(conversationId);
  await addRun(runId, conversationId, false, null);
  await addRun(compactRun, conversationId, true, null);
  await addRun(idleRun, conversationId, true, "idle");
  await addRun("remove-run", "remove-child", false, null);
  await sql`INSERT INTO capybara.approvals
    (id, org_id, conversation_id, run_id, call_id, tool_key, spec_hash, requested_for, expires_at)
    VALUES (${approvalIds[0]}, ${orgId}, 'remove-child', 'remove-run', 'call', 'Read', 'spec', ${accountId}, now()),
      (${approvalIds[1]}, ${orgId}, 'keep-parent', ${runId}, 'call', 'Read', 'spec', ${accountId}, now())`.execute(
    db,
  );
  await sql`INSERT INTO capybara.conversation_queue
    (id, conversation_id, account_id, position, text, content, client_message_id)
    VALUES ('remove-message', 'remove-child', ${accountId}, 1, 'same', '[]', 'one'),
      ('keep-message', 'keep-parent', ${accountId}, 1, 'same', '[]', 'one')`.execute(db);
  await sql`INSERT INTO capybara.permission_call_grants
    (id, org_id, root_conversation_id, conversation_id, device_id, account_id, run_id, call_id,
      tool_key, spec_hash, call_input_hash, resolved_input_hash, profile, profile_revision,
      scope_revision, authority_revision, binding_hash, expansion, expansion_hash,
      candidate_hash, scope_kind, source, approval_id, decided_by)
    SELECT id, ${orgId}, 'keep-parent', conv, ${managed.deviceId}, ${accountId}, run_id, 'call',
      'Read', 'spec', 'input', 'resolved', 'request-approval', 1, 'scope', 'authority', run_id,
      '{}', 'expansion', 'candidate', 'directories-and-hosts', 'human', approval, ${accountId}
    FROM (VALUES (${grants[0]}::uuid, 'remove-child', 'remove-run', ${approvalIds[0]}),
      (${grants[1]}::uuid, 'keep-parent', ${runId}, ${approvalIds[1]})) AS g(id, conv, run_id, approval)`.execute(
    db,
  );
  await sql`INSERT INTO capybara.sandbox_operation_intents
    (operation_id, org_id, account_id, device_id, conversation_id, run_id, method, ordinal,
      input_hash, admission_hash, input, scope, epochs, provider, provider_version,
      instance_generation, deadline, retain_until, state, execution_id, permission_grant_id)
    SELECT op, ${orgId}, ${accountId}, ${managed.deviceId}, conv, run_id, 'readFile', 1,
      'input', 'admission', '{}', '{}', '{}', 'device-fake', '1', '1', now(), now(),
      'completed', 'test-execution', grant_id
    FROM (VALUES ('remove-op', 'remove-child', 'remove-run', ${grants[0]}::uuid),
      ('keep-op', 'keep-parent', ${runId}, ${grants[1]}::uuid)) AS i(op, conv, run_id, grant_id)`.execute(
    db,
  );
  await sql`INSERT INTO capybara.sandbox_operation_payload_chunks (operation_id, slot, sequence, data)
    VALUES ('remove-op', 'input', 1, decode('00', 'hex')),
      ('keep-op', 'input', 1, decode('00', 'hex'))`.execute(db);
  await sql`INSERT INTO capybara.inbox_items (id, org_id, account_id, source, kind, title, link, detail, expires_at)
    VALUES ('remove-item', ${orgId}, ${accountId}, 'kernel', 'fixture', 'Same title',
      '/chat/remove-child?focus=x#anchor', null, now()),
      ('keep-similar-link', ${orgId}, ${accountId}, 'kernel', 'fixture', 'Same title',
        '/chat/remove-child-similar', '{"conversationId":"remove-child"}', now()),
      ('keep-cross-org', 'other-org', ${accountId}, 'kernel', 'fixture', 'Same title',
        '/chat/remove-child', null, now())`.execute(db);
  await sql`INSERT INTO capybara.blobs (id, org_id, size, object_key, status)
    VALUES ('blob', ${orgId}, 42, 'blobs/shared', 'ready')`.execute(db);
  await sql`INSERT INTO capybara.files
    (id, org_id, account_id, blob_id, name, content_type, size, origin, status, source_conversation_id)
    VALUES ('file', ${orgId}, ${accountId}, 'blob', 'Shared', 'text/plain', 42, 'generated',
      'ready', 'remove-child')`.execute(db);
  await sql`INSERT INTO capybara.conversation_files (conversation_id, file_id, org_id, role)
    VALUES ('remove-child', 'file', ${orgId}, 'delivered'), ('keep-parent', 'file', ${orgId}, 'attached')`.execute(
    db,
  );

  const member = await accountsFor(db).createLocal({
    login: "history-owner",
    password: PW,
    displayName: "Owner",
  });
  await sql`INSERT INTO capybara.memberships (org_id, account_id, role)
    VALUES (${orgId}, ${member.id}, 'owner')`.execute(db);
  await sql`UPDATE capybara.conversations SET account_id = ${member.id}, consumed_seq = 2
    WHERE id = ${unaffected}`.execute(db);
  const definition = AgentDefinitionSchema.parse({
    name: "History fixture",
    instructions: "Continue the conversation.",
    model: { provider: "model-fake", model: "fake-1" },
  });
  await sql`INSERT INTO capybara.agent_versions (agent_id, version, definition, created_by)
    VALUES (${agentId}, 1, ${JSON.stringify(definition)}::jsonb, ${accountId})`.execute(db);

  const set = await sql<{ id: string }>`INSERT INTO capybara.eval_sets
    (org_id, agent_id, name, created_by) VALUES (${orgId}, ${agentId}, 'Saved history', ${accountId})
    RETURNING id`.execute(db);
  for (const [title, copy] of [
    ["compatible", savedCase],
    ["incompatible", incompatibleCase],
  ] as const) {
    await sql`INSERT INTO capybara.eval_cases (set_id, org_id, source_conversation_id, source_run_id,
        agent_version, title, snapshot, snapshot_bytes, plan_step, plan_run, added_by)
      VALUES (${set.rows[0]?.id}, ${orgId}, ${copy.conversationId}, ${title},
        1, ${title}, ${JSON.stringify(copy)}::jsonb, ${Buffer.byteLength(JSON.stringify(copy))},
        '{}', '{}', ${accountId})`.execute(db);
  }

  copyFileSync(join(KERNEL_MIGRATIONS_DIR, migration), join(dir, migration));
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const applyMigration = () => migrate(pg.url, { schema: "capybara", dir });

async function usingClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: pg.url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

const manifest = "/operator-backups/0210-history/manifest.json";
const recordExport = (ids: readonly string[]) =>
  usingClient((client) => recordHistoryExport(client, ids, manifest));

const candidateRows = [
  ...snapshot.events.map((event) => ({ id: conversationId, event })),
  ...selection.additional,
  ...selection.removable,
].filter(({ event }) => HISTORY_EVENT_TYPES.includes(event.type));

async function exportedIds(): Promise<string[]> {
  const baseline = process.env.CAPYBARA_0210_BASELINE_WORKTREE;
  const reader = baseline ? await loadHistoryReader(baseline) : undefined;
  // CI reuses the pinned reader's verdicts on these exact synthetic inputs.
  const classify = (row: HistoryEventRow): string[] => {
    const key = `${row.conversation_id}:${row.seq}`;
    const expected = candidateRows.find(({ id, event }) => `${id}:${event.seq}` === key)?.event;
    expect({ type: row.type, payload: row.payload }).toEqual({
      type: expected?.type,
      payload: expected?.payload,
    });
    const verdict = fixture.selection[key as keyof typeof fixture.selection];
    ok(verdict, `Missing baseline verdict for ${key}`);
    if (reader) expect(reasonsFor(row, reader)).toEqual(verdict);
    return verdict;
  };
  return (await usingClient((client) => selectHistoryCandidates(client, classify))).map(
    ({ id }) => id,
  );
}

async function expectPreserved() {
  expect(await rowsOf(conversationId)).toEqual(before);
  expect(await rowsOf("remove-child")).toHaveLength(1);
}

it("refuses an upgrade with incompatible histories when there is no export receipt", async () => {
  await expect(applyMigration()).rejects.toThrow("0210 history export receipt is missing");
  await expectPreserved();
});

it("refuses a verified export whose conversation IDs differ from the SQL deletion set", async () => {
  const exported = await exportedIds();
  for (const recorded of [exported.slice(1), [...exported, unaffected]]) {
    await recordExport(recorded);
    await expect(applyMigration()).rejects.toThrow("0210 history export does not match");
    await expectPreserved();
  }
});

it("refuses to delete history with an unsettled operation or a pending device notice", async () => {
  await recordExport(await exportedIds());
  await sql`UPDATE capybara.sandbox_operation_intents SET state = 'revoked'
    WHERE operation_id = 'remove-op'`.execute(db);
  try {
    await expect(applyMigration()).rejects.toThrow("0210 has unsettled sandbox operations");
    await expectPreserved();
  } finally {
    await sql`UPDATE capybara.sandbox_operation_intents SET state = 'completed'
      WHERE operation_id = 'remove-op'`.execute(db);
  }
  await sql`INSERT INTO capybara.device_conversation_notices
    (id, org_id, device_id, conversation_id, kind)
    VALUES ('pending-notice', ${orgId}, ${managed.deviceId}, 'remove-child', 'conversation_deleted')`.execute(
    db,
  );
  try {
    await expect(applyMigration()).rejects.toThrow("0210 has pending device notices");
    await expectPreserved();
  } finally {
    await sql`DELETE FROM capybara.device_conversation_notices WHERE id = 'pending-notice'`.execute(
      db,
    );
  }
});

describe("with a verified export", () => {
  let exported: string[];
  let existingIds: string[];
  const conversationIds = async () =>
    (
      await sql<{ id: string }>`SELECT id FROM capybara.conversations ORDER BY id`.execute(db)
    ).rows.map(({ id }) => id);

  beforeAll(async () => {
    exported = await exportedIds();
    existingIds = await conversationIds();
    await recordExport(exported);
    await applyMigration();
  });

  it("deletes exactly the set selected by the legacy exporter on the same rows", async () => {
    const remaining = new Set(await conversationIds());
    expect(existingIds.filter((id) => !remaining.has(id))).toEqual(exported);
  });

  it("selects exactly the incompatible histories and preserves the matched child's parent", async () => {
    const remaining = await sql<{ id: string; subagent_depth: number }>`SELECT id, subagent_depth
    FROM capybara.conversations ORDER BY id`.execute(db);
    expect(remaining.rows).toEqual([
      { id: conversationId, subagent_depth: 0 },
      { id: unaffected, subagent_depth: 0 },
      { id: "keep-convertible-child", subagent_depth: 1 },
      { id: "keep-parent", subagent_depth: 0 },
      { id: "keep-recorded-depth", subagent_depth: 2 },
      { id: "remove-child-similar", subagent_depth: 0 },
    ]);
  });

  it("cleans the exact inbox, pending message, approval and operation links", async () => {
    const dependents = await sql`SELECT
    ARRAY(SELECT id FROM capybara.approvals ORDER BY id) AS approvals,
    ARRAY(SELECT id FROM capybara.conversation_queue ORDER BY id) AS queue,
    ARRAY(SELECT id::text FROM capybara.permission_call_grants ORDER BY id) AS grants,
    ARRAY(SELECT operation_id FROM capybara.sandbox_operation_intents ORDER BY operation_id) AS operations,
    ARRAY(SELECT operation_id FROM capybara.sandbox_operation_payload_chunks ORDER BY operation_id) AS chunks,
    ARRAY(SELECT id FROM capybara.inbox_items ORDER BY id) AS inbox,
    ARRAY(SELECT DISTINCT conversation_id FROM capybara.conversation_events ORDER BY conversation_id) AS history,
    ARRAY(SELECT conversation_id FROM capybara.conversation_files ORDER BY conversation_id) AS links`.execute(
      db,
    );
    expect(dependents.rows).toEqual([
      {
        approvals: ["keep-approval"],
        queue: ["keep-message"],
        grants: [grants[1]],
        operations: ["keep-op"],
        chunks: ["keep-op"],
        inbox: ["keep-cross-org", "keep-similar-link"],
        history: [conversationId, unaffected],
        links: ["keep-parent"],
      },
    ]);
  });

  it("keeps the shared blob and account-owned file", async () => {
    const files =
      await sql`SELECT f.id, f.source_conversation_id, b.object_key FROM capybara.files f
    JOIN capybara.blobs b ON b.id = f.blob_id`.execute(db);
    expect(files.rows).toEqual([
      { id: "file", source_conversation_id: null, object_key: "blobs/shared" },
    ]);
  });

  it("sets the origin of old compact runs and preserves other origins", async () => {
    const runs = await sql`SELECT id, compact_origin FROM capybara.runs ORDER BY id`.execute(db);
    expect(runs.rows).toEqual([
      { id: compactRun, compact_origin: "manual" },
      { id: runId, compact_origin: null },
      { id: idleRun, compact_origin: "idle" },
    ]);
  });

  it("opens and continues an unaffected conversation under the strict reader", async () => {
    await backfillHistoricalEventOwners(pg.url, dir, db);
    const redis = await startTestRedis();
    let kernel: TestKernel | undefined;
    try {
      kernel = await startKernel(
        runConfig(
          { pg: pg.url, redis: redis.url },
          {
            roles: ["api", "worker"],
            extensions: [MODEL_FAKE],
          },
        ),
      );
      await enableModelProviders(kernel, orgId);
      const owner = await session(kernel, "history-owner");
      const response = await owner({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/conversations/${unaffected}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      await postMessage(owner, orgId, unaffected, "echo:continue after migration");
      const [finished] = await waitForTerminal(kernelDb(db), unaffected);
      expect(finished?.type, JSON.stringify(finished?.payload)).toBe("run_finished");
    } finally {
      await kernel?.close();
      await redis.stop();
    }
  });

  it("rebuilds the old reader request bytes and metadata on both sides of the summary", async () => {
    const events = await rowsOf(conversationId);
    expect(events.map(({ payload: _payload, ...identity }) => identity)).toEqual(
      before.map(({ payload: _payload, ...identity }) => identity),
    );
    const parsed = events.map((event) => ConversationEventSchema.parse(event));
    expect(parsed.find((e) => e.type === "run_started")?.payload).not.toHaveProperty(
      "compactOrigin",
    );
    expect(events[3]?.payload).not.toHaveProperty("permissionScope.readDirectories");
    expect(events[4]?.payload).not.toHaveProperty("command.permissionScope.readDirectories");
    for (const baseline of fixture.baseline) {
      const { request, drift, meta } = reconstructRequest({ ...snapshot, events }, baseline.seq, {
        model: fixture.model as ModelInfo,
      });
      const { system, messages, tools } = request;
      expect(JSON.stringify({ system, messages, tools })).toBe(baseline.bytes);
      const expectedContext =
        baseline.context.sandbox === undefined
          ? baseline.context
          : { ...baseline.context, sandbox: canonicalDigest };
      expect(meta.permissionContext).toEqual(expectedContext);
      const old = before.find((e) => e.seq === baseline.seq)?.payload as typeof oldCallPayload;
      expect(events.find((e) => e.seq === baseline.seq)?.payload).toEqual({
        ...old,
        request: { ...old.request, permissionContext: expectedContext },
      });
      expect(drift).toEqual([]);
    }
  });

  it("leaves unmatched digests, current digests and stale locators intact", async () => {
    const events = await rowsOf(conversationId);
    for (const { title, seq } of calls) {
      expect(
        events.find((event) => event.seq === seq),
        title,
      ).toEqual(before.find((event) => event.seq === seq));
    }
  });

  it("rewrites compatible saved eval cases independently of their source and retains incompatible copies", async () => {
    const result = await sql<{ title: string; snapshot: CaseSnapshot }>`SELECT title, snapshot
    FROM capybara.eval_cases ORDER BY title`.execute(db);
    expect(result.rows.map((row) => row.title)).toEqual(["compatible", "incompatible"]);
    expect(result.rows[1]?.snapshot).toEqual(incompatibleCase);

    const retained = result.rows[0]?.snapshot;
    ok(retained);
    expect({ ...retained, events: [] }).toEqual({ ...savedCase, events: [] });
    expect(retained.events.at(-1)).toEqual(untypedEvent);
    expect(retained.events.map(({ payload: _payload, ...identity }) => identity)).toEqual(
      savedCase.events.map(({ payload: _payload, ...identity }) => identity),
    );
    for (const baseline of fixture.baseline) {
      const { request, drift } = reconstructRequest(readSnapshot(retained), baseline.seq, {
        model: fixture.model as ModelInfo,
      });
      const { system, messages, tools } = request;
      expect(JSON.stringify({ system, messages, tools })).toBe(baseline.bytes);
      expect(drift).toEqual([]);
    }
  });
});
