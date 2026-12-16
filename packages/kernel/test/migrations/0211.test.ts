import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentDefinitionSchema } from "../../src/agents/definition.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import {
  permissionConfigFingerprint,
  permissionConfigProjection,
} from "../../src/sandbox/permission-config-publication.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { PW, runConfig, session, startKernel } from "../helpers/runs.js";
import { backfillHistoricalEventOwners } from "./fixtures/event-ownership.js";
import { recordHistoryExport } from "./fixtures/history-export-receipt.js";

const historyMigration = "0210_normalize_conversation_history.sql";
const migration = "0211_pre_release_cleanup.sql";
const dir = mkdtempSync(join(tmpdir(), "cap-contract-"));
const orgId = "contract-org";
const convId = "03000000-0000-4000-8000-000000000005";
const deviceId = "03000000-0000-4000-8000-000000000006";
const shareId = "03000000-0000-4000-8000-000000000001";
const fileId = "03000000-0000-4000-8000-000000000002";
const shareCode = "Aa1234Bb56";
const legacyKey = "attachments/legacy-chat";
let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let redis: Awaited<ReturnType<typeof startTestRedis>>;
let db: ReturnType<typeof createDb>;
let config: ReturnType<typeof runConfig>;
let ownerId: string;
let readerId: string;

async function seedCurrentAndRetiredRows() {
  const accounts = accountsFor(db);
  ownerId = (
    await accounts.createLocal({ login: "contract-owner", password: PW, displayName: "Owner" })
  ).id;
  readerId = (
    await accounts.createLocal({ login: "contract-reader", password: PW, displayName: "Reader" })
  ).id;
  await sql`INSERT INTO capybara.orgs (id, slug, name, settings)
    VALUES (${orgId}, ${orgId}, 'Contract org',
      '{"autoMode":"allowed","fullAccess":"allowed","cloudNetwork":{"mode":"open"},"outsideSandbox":"off",
        "deviceNetwork":{"ceiling":"allowlist"},"shareExternal":false}')`.execute(db);
  await sql`INSERT INTO capybara.memberships (org_id, account_id, role)
    VALUES (${orgId}, ${ownerId}, 'owner'), (${orgId}, ${readerId}, 'member')`.execute(db);

  await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
    VALUES ('contract-agent', ${orgId}, ${ownerId}, 'org', 1)`.execute(db);
  const definition = AgentDefinitionSchema.parse({
    name: "Contract agent",
    instructions: "Read the retained file.",
    model: { provider: "model-fake", model: "fake-1" },
  });
  await sql`INSERT INTO capybara.agent_versions (agent_id, version, definition, created_by)
    VALUES ('contract-agent', 1, ${JSON.stringify(definition)}::jsonb, ${ownerId})`.execute(db);
  await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id, title, last_seq)
    VALUES (${convId}, ${orgId}, 'contract-agent', ${ownerId}, 'Retained conversation', 1),
      ('deleted-conversation', ${orgId}, 'contract-agent', ${ownerId}, 'Deleted conversation', 0)`.execute(
    db,
  );
  await sql`UPDATE capybara.conversations SET deleted_at = now() WHERE id = 'deleted-conversation'`.execute(
    db,
  );
  await sql`INSERT INTO capybara.conversation_events (conversation_id, seq, type, payload)
    VALUES (${convId}, 1, 'user_message', jsonb_build_object('authorAccountId', ${ownerId}::text,
      'content', '[{"type":"text","text":"Retained message"}]'::jsonb))`.execute(db);

  await sql`INSERT INTO capybara.attachments
    (id, org_id, conversation_id, account_id, name, content_type, size, object_key, status, purpose)
    SELECT id, ${orgId}, ${convId}, ${ownerId}, id, 'text/plain', 13,
      CASE WHEN purpose = 'chat' THEN ${legacyKey} ELSE 'attachments/' || id END,
      'ready', purpose
    FROM (VALUES (${fileId}, 'chat'), ('keep-skill', 'skill-package'),
      ('keep-avatar', 'agent-avatar'), ('keep-read', 'read')) AS attachment(id, purpose)`.execute(
    db,
  );
  await sql`INSERT INTO capybara.blobs (id, org_id, size, object_key, status)
    VALUES ('retained-blob', ${orgId}, 13, ${legacyKey}, 'ready')`.execute(db);
  await sql`INSERT INTO capybara.files
    (id, org_id, account_id, blob_id, name, content_type, size, origin, status,
      source_conversation_id, ref_key)
    VALUES (${fileId}, ${orgId}, ${ownerId}, 'retained-blob', 'retained.txt', 'text/plain', 13,
      'upload', 'ready', ${convId}, ${legacyKey})`.execute(db);
  await sql`INSERT INTO capybara.conversation_files (conversation_id, file_id, org_id, role)
    VALUES (${convId}, ${fileId}, ${orgId}, 'attached')`.execute(db);
  await sql`INSERT INTO capybara.file_shares
    (id, org_id, code, conversation_id, file_id, source_file_id, blob_id, created_by, audience,
      name, content_type, size, object_key)
    VALUES (${shareId}, ${orgId}, ${shareCode}, ${convId}, ${fileId}, ${fileId}, 'retained-blob',
      ${ownerId}, 'internal', 'retained.txt', 'text/plain', 13, 'shares/legacy-object')`.execute(
    db,
  );

  await sql`INSERT INTO capybara.sandboxes (conversation_id, org_id, provider, status)
    VALUES (${convId}, ${orgId}, 'legacy-provider', 'running')`.execute(db);
  await sql`INSERT INTO capybara.devices
    (id, org_id, owner_kind, owner_account_id, provider, mode, network_mode, owner_full_access,
      outer_network, permission_migration, permission_reconcile_required)
    VALUES (${deviceId}, ${orgId}, 'personal', ${ownerId}, 'device-fake', 'sandbox', 'none', true,
      '{"kind":"allowlist","hosts":["legacy.example"]}', '{}', true)`.execute(db);
  await sql`INSERT INTO capybara.device_instances (device_id, org_id, provider, fs_handle, fs_status)
    VALUES (${deviceId}, ${orgId}, 'device-fake', '{"id":"existing-workspace"}', 'ready')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.legacy_launch_freeze (id, frozen_by)
    VALUES ('platform', ${ownerId})`.execute(db);
  await sql`WITH obligation AS (
      INSERT INTO capybara.device_retirement_obligations (device_id, org_id, provider, instance_generation)
      VALUES (${deviceId}, ${orgId}, 'device-fake', '1000') RETURNING id
    )
    INSERT INTO capybara.device_retirement_members (obligation_id, kind, ref_id)
      SELECT id, 'legacy-task', 'legacy-task' FROM obligation`.execute(db);
  await sql`INSERT INTO capybara.device_instance_retirement_identities
    (org_id, device_id, provider, instance_generation, provider_generation)
    VALUES (${orgId}, ${deviceId}, 'device-fake', '1000', '1')`.execute(db);

  await sql`INSERT INTO capybara.background_tasks
    (id, org_id, conversation_id, sandbox_conversation_id, run_id, call_id, trigger_account_id,
      description, command, output_path, deadline_at, sid, launch_state, operation_id,
      working_root, retain_until, sandbox_created_at)
    VALUES ('legacy-task', ${orgId}, ${convId}, ${convId}, 'old-run', 'old-call', ${ownerId},
      'Legacy SID', 'echo old', 'output.txt', now(), '42', 'legacy', null, null, null, now()),
      ('managed-task', ${orgId}, ${convId}, ${convId}, 'current-run', 'current-call', ${ownerId},
      'Managed task', 'echo current', '/workspace/output.txt', now(), null, 'terminal',
      'managed-operation', '/workspace', now() + interval '1 day', now())`.execute(db);
  await sql`UPDATE capybara.background_tasks SET status = 'completed', finished_at = now()
    WHERE id = 'managed-task'`.execute(db);
  await sql`INSERT INTO capybara.sandbox_operation_intents
    (operation_id, org_id, account_id, device_id, conversation_id, method, ordinal,
      input_hash, admission_hash, input, scope, epochs, provider, provider_version,
      instance_generation, deadline, retain_until, state, execution_id)
    VALUES ('live-operation', ${orgId}, ${ownerId}, ${deviceId}, ${convId}, 'readFile', 1,
      'input', 'admission', '{}', '{}', '{}', 'device-fake', '1', '2000',
      now() + interval '1 day', now() + interval '1 day', 'admitted', 'test-execution')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_instance_destructions (device_id, provider, instance_generation)
    VALUES (${deviceId}, 'device-fake', '1000')`.execute(db);
  await sql`INSERT INTO capybara.device_conversation_notices (id, org_id, device_id, conversation_id, kind)
    VALUES ('current-notice', ${orgId}, ${deviceId}, 'deleted-conversation', 'conversation_deleted')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.permission_config_publication (id, fingerprint, projection)
    VALUES ('platform', ${permissionConfigFingerprint(config)},
      ${JSON.stringify(permissionConfigProjection(config))}::jsonb)`.execute(db);

  await sql`INSERT INTO capybara.automations (id, org_id, account_id, agent_id, name, prompt, trigger, mode)
    VALUES ('keep-automation', ${orgId}, ${ownerId}, 'contract-agent',
      'Keep automation', 'Read', '{}', 'new')`.execute(db);
  await sql`INSERT INTO capybara.automation_grants (automation_id, tool_key, spec_hash)
    VALUES ('keep-automation', 'tier:dev', 'old'), ('keep-automation', 'Read', 'current')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.extension_org_configs (plugin, org_id, enabled, config)
    VALUES ('contract-extension', ${orgId}, true, '{"retired":true}')`.execute(db);
  await sql`INSERT INTO capybara.secrets (namespace, org_id, key, ciphertext)
    VALUES ('kernel', ${orgId}, 'plugin-config:contract-extension:token', decode('01','hex')),
      ('kernel', ${orgId}, 'plugin-override:contract-extension:token', decode('02','hex')),
      ('contract-extension', ${orgId}, 'plugin-config:private', decode('03','hex')),
      ('kernel', '_deployment', 'plugin-config:deployment-lookalike', decode('04','hex'))`.execute(
    db,
  );
  await sql`INSERT INTO capybara.deployment_settings (key, value)
    VALUES ('fileLibraryCopySettled', 'true'), ('templateConnectorsReconciled', 'true'),
      ('devicesOutsideSandbox', '{"permission":"off"}'), ('devicesNetwork', '{"ceiling":"allowlist"}'),
      ('devicesAutoMode', '{"mode":"off"}'), ('devicesFullAccess', '{"permission":"off"}'),
      ('templateConnectorsReconciledOther', 'true')`.execute(db);
  await sql`INSERT INTO capybara.trigger_events (id, org_id, plugin, type, subject, summary, dedupe_key, audience)
    VALUES ('03000000-0000-4000-8000-000000000005', ${orgId}, 'collab', 'assigned',
      '{"kind":"item","id":"task-1","title":"Task"}', 'Assigned', 'contract-event',
      jsonb_build_object('accountId', ${ownerId}::text, 'agentId', 'contract-agent'))`.execute(db);
  await sql`INSERT INTO capybara.outbox (queue, job_name, job_id, data)
    VALUES ('cap-kernel-maintenance', 'share-object-delete', 'retired-share', '{}'),
      ('cap-kernel-maintenance', 'file-library-backfill', 'retired-backfill', '{}'),
      ('cap-kernel-maintenance', 'blob-delete', 'current-blob', '{}'),
      ('cap-kernel-maintenance', 'device-conversation-notice', 'current-notice', '{}'),
      ('different-queue', 'share-object-delete', 'similar-share', '{}'),
      ('cap-kernel-maintenance', 'trigger-dispatch',
        'trigger-dispatch-03000000-0000-4000-8000-000000000003-sweep-2',
        '{"eventId":"03000000-0000-4000-8000-000000000003"}'),
      ('cap-kernel-maintenance', 'trigger-dispatch',
        'trigger-dispatch-03000000-0000-4000-8000-000000000003',
        '{"eventId":"03000000-0000-4000-8000-000000000003"}'),
      ('cap-kernel-maintenance', 'trigger-dispatch',
        'trigger-dispatch-03000000-0000-4000-8000-000000000003-sweep-3',
        '{"eventId":"03000000-0000-4000-8000-000000000004"}'),
      ('cap-kernel-maintenance', 'trigger-dispatch',
        'trigger-dispatch-03000000-0000-4000-8000-000000000005-sweep-1',
        '{"eventId":"03000000-0000-4000-8000-000000000005"}')`.execute(db);
}

beforeAll(async () => {
  pg = await startTestPostgres();
  redis = await startTestRedis();
  config = runConfig(
    { pg: pg.url, redis: redis.url },
    { roles: ["api"], extensions: [MODEL_FAKE] },
  );
  db = createDb(pg.url, 3);
  for (const file of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file < historyMigration) {
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, file), join(dir, file));
    }
  }
  await migrate(pg.url, { schema: "capybara", dir });
  const exporter = new Client({ connectionString: pg.url });
  await exporter.connect();
  try {
    await recordHistoryExport(exporter, [], join(dir, "verified", "manifest.json"));
  } finally {
    await exporter.end();
  }
  copyFileSync(join(KERNEL_MIGRATIONS_DIR, historyMigration), join(dir, historyMigration));
  await migrate(pg.url, { schema: "capybara", dir });
  await seedCurrentAndRetiredRows();
  copyFileSync(join(KERNEL_MIGRATIONS_DIR, migration), join(dir, migration));
  const apply = () => migrate(pg.url, { schema: "capybara", dir });

  // Model live data written after the 0191 copy. Each refusal rolls back without deleting it.
  await sql`INSERT INTO capybara.attachments
    (id, org_id, account_id, name, content_type, size, object_key, status, purpose)
    VALUES ('uncopied-attachment', ${orgId}, ${ownerId}, 'live.txt', 'text/plain', 13,
      'attachments/uncopied', 'ready', 'chat')`.execute(db);
  await expect(apply()).rejects.toThrow(
    "0211 has live chat attachments without migrated library metadata",
  );
  const attachment = await sql`DELETE FROM capybara.attachments
    WHERE id = 'uncopied-attachment' RETURNING id`.execute(db);
  expect(attachment.rows).toEqual([{ id: "uncopied-attachment" }]);

  await sql`UPDATE capybara.file_shares SET blob_id = NULL WHERE id = ${shareId}`.execute(db);
  await expect(apply()).rejects.toThrow("0211 has live shares without a migrated blob");
  const repaired = await sql`UPDATE capybara.file_shares SET blob_id = 'retained-blob'
    WHERE id = ${shareId} RETURNING code`.execute(db);
  expect(repaired.rows).toEqual([{ code: shareCode }]);

  await apply();
});

afterAll(async () => {
  await db?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
  rmSync(dir, { recursive: true, force: true });
});

describe("0211_pre_release_cleanup", () => {
  it("drops the retired tables, functions and columns", async () => {
    const tables = await sql`SELECT name FROM unnest(ARRAY[
        'sandboxes', 'legacy_launch_freeze', 'device_retirement_members',
        'device_retirement_obligations', 'device_instance_retirement_identities',
        '_history_export_0210', 'sandbox_operation_intents_owed_background_revoke_idx'
      ]) AS removed(name) WHERE to_regclass('capybara.' || name) IS NOT NULL`.execute(db);
    expect(tables.rows).toEqual([]);
    const functions = await sql`SELECT name FROM unnest(ARRAY[
        'file_library_copy(timestamptz)', 'reopen_local_retirement_proof()'
      ]) AS removed(name) WHERE to_regprocedure('capybara.' || name) IS NOT NULL`.execute(db);
    expect(functions.rows).toEqual([]);
    const columns = await sql`SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'capybara' AND (table_name, column_name) IN (
        ('background_tasks', 'sid'), ('background_tasks', 'kill_pending'),
        ('background_tasks', 'legacy_dispatch'), ('background_tasks', 'legacy_dispatch_provider'),
        ('background_tasks', 'legacy_dispatch_generation'), ('devices', 'owner_full_access'),
        ('devices', 'outer_network'), ('devices', 'permission_migration'),
        ('devices', 'permission_reconcile_required'), ('file_shares', 'object_key'),
        ('extension_org_configs', 'config')
      )`.execute(db);
    expect(columns.rows).toEqual([]);
  });

  it("keeps managed tasks, live operation intents and current device state", async () => {
    const result = await sql`SELECT
      ARRAY(SELECT id FROM capybara.background_tasks WHERE sandbox_created_at IS NOT NULL
        AND launch_state = 'terminal') AS managed,
      ARRAY(SELECT operation_id FROM capybara.sandbox_operation_intents WHERE state = 'admitted') AS operations,
      ARRAY(SELECT instance_generation FROM capybara.device_instance_destructions WHERE device_id = ${deviceId}) AS destruction,
      ARRAY(SELECT id FROM capybara.device_conversation_notices) AS notices,
      ARRAY(SELECT fingerprint FROM capybara.permission_config_publication) AS publication,
      ARRAY(SELECT fs_handle ->> 'id' FROM capybara.device_instances WHERE device_id = ${deviceId}
        AND fs_status = 'ready') AS workspaces,
      ARRAY(SELECT mode || ':' || network_mode FROM capybara.devices WHERE id = ${deviceId}) AS device,
      (SELECT count(*)::int FROM capybara.background_tasks) AS task_count`.execute(db);
    expect(result.rows).toEqual([
      {
        managed: ["managed-task"],
        operations: ["live-operation"],
        destruction: ["1000"],
        notices: ["current-notice"],
        publication: [permissionConfigFingerprint(config)],
        device: ["sandbox:none"],
        workspaces: ["existing-workspace"],
        task_count: 1,
      },
    ]);
    const newTask = (launchState?: string) =>
      sql`INSERT INTO capybara.background_tasks
      (id, org_id, conversation_id, sandbox_conversation_id, run_id, call_id, trigger_account_id,
        description, command, output_path, deadline_at, operation_id, working_root, retain_until
        ${launchState === undefined ? sql`` : sql`, launch_state`})
      VALUES ('new-task', ${orgId}, ${convId}, ${convId}, 'new-run', 'new-call', ${ownerId},
        'New', 'echo new', '/workspace/new.txt', now(), 'new-operation', '/workspace', now()
        ${launchState === undefined ? sql`` : sql`, ${launchState}`})`.execute(db);
    await expect(newTask("legacy")).rejects.toThrow(/background_tasks_launch_state_check/);
    await expect(newTask()).rejects.toThrow(/column "launch_state".*not-null/);
  });

  it("removes legacy chat rows and requires a supported purpose for new attachments", async () => {
    const attachments = await sql`SELECT id, purpose FROM capybara.attachments ORDER BY id`.execute(
      db,
    );
    expect(attachments.rows).toEqual([
      { id: "keep-avatar", purpose: "agent-avatar" },
      { id: "keep-read", purpose: "read" },
      { id: "keep-skill", purpose: "skill-package" },
    ]);
    const blob = await sql`SELECT f.ref_key, b.object_key FROM capybara.files f
      JOIN capybara.blobs b ON b.id = f.blob_id WHERE f.id = ${fileId}`.execute(db);
    expect(blob.rows).toEqual([{ ref_key: legacyKey, object_key: legacyKey }]);

    const insert = (purpose?: string) =>
      sql`INSERT INTO capybara.attachments
      (id, org_id, account_id, name, content_type, size, object_key, status
        ${purpose === undefined ? sql`` : sql`, purpose`})
      VALUES ('new-attachment', ${orgId}, ${ownerId}, 'new.txt', 'text/plain', 13,
        'attachments/new-attachment', 'pending' ${purpose === undefined ? sql`` : sql`, ${purpose}`})`.execute(
        db,
      );
    await expect(insert("chat")).rejects.toThrow(/attachments_purpose_check/);
    await expect(insert()).rejects.toThrow(/column "purpose".*not-null/);
  });

  it("removes only the retired grants, credentials, settings and jobs", async () => {
    const result = await sql`SELECT
      ARRAY(SELECT tool_key FROM capybara.automation_grants WHERE automation_id = 'keep-automation'
        ORDER BY tool_key) AS grants,
      ARRAY(SELECT key FROM capybara.secrets WHERE org_id IN (${orgId}, '_deployment')
        ORDER BY key) AS secrets,
      ARRAY(SELECT job_id FROM capybara.outbox ORDER BY job_id) AS jobs,
      ARRAY(SELECT key FROM capybara.deployment_settings WHERE key IN
        ('fileLibraryCopySettled', 'templateConnectorsReconciled', 'devicesOutsideSandbox',
          'devicesNetwork', 'devicesAutoMode', 'devicesFullAccess', 'templateConnectorsReconciledOther')
        ORDER BY key) AS deployment,
      (SELECT enabled FROM capybara.extension_org_configs
        WHERE plugin = 'contract-extension' AND org_id = ${orgId}) AS extension_enabled,
      (SELECT settings FROM capybara.orgs WHERE id = ${orgId}) AS settings`.execute(db);
    expect(result.rows).toEqual([
      {
        grants: ["Read"],
        secrets: [
          "plugin-config:deployment-lookalike",
          "plugin-config:private",
          "plugin-override:contract-extension:token",
        ],
        jobs: [
          "current-blob",
          "current-notice",
          "similar-share",
          "trigger-dispatch-03000000-0000-4000-8000-000000000003",
          "trigger-dispatch-03000000-0000-4000-8000-000000000003-sweep-3",
          "trigger-dispatch-03000000-0000-4000-8000-000000000005-0211",
        ],
        deployment: [
          "devicesNetwork",
          "devicesOutsideSandbox",
          "templateConnectorsReconciledOther",
        ],
        extension_enabled: true,
        settings: {
          outsideSandbox: "off",
          deviceNetwork: { ceiling: "allowlist" },
          shareExternal: false,
        },
      },
    ]);
  });

  it("keeps the pending directed event owed under the current dispatch job", async () => {
    const owed = await sql`SELECT queue, job_name, data, org_id FROM capybara.outbox
      WHERE job_id = 'trigger-dispatch-03000000-0000-4000-8000-000000000005-0211'`.execute(db);
    expect(owed.rows).toEqual([
      {
        queue: "cap-kernel-maintenance",
        job_name: "trigger-dispatch",
        data: { eventId: "03000000-0000-4000-8000-000000000005", orgId },
        org_id: orgId,
      },
    ]);
  });

  describe("retained data through the current API", () => {
    const base = `/api/v1/orgs/${orgId}`;
    let kernel: Awaited<ReturnType<typeof startKernel>>;
    let owner: Awaited<ReturnType<typeof session>>;
    let reader: Awaited<ReturnType<typeof session>>;

    beforeAll(async () => {
      await backfillHistoricalEventOwners(pg.url, dir, db);
      kernel = await startKernel(config);
      owner = await session(kernel, "contract-owner");
      reader = await session(kernel, "contract-reader");
    });

    afterAll(async () => {
      await kernel?.close();
    });

    async function read(request: typeof owner, url: string, expected: object) {
      const response = await request({ method: "GET", url });
      expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
      const body: unknown = response.json();
      expect(body, url).toMatchObject(expected);
      return body;
    }

    it("opens the organization and conversation with their existing accounts", async () => {
      await read(reader, base, { org: { id: orgId, name: "Contract org" }, role: "member" });
      await read(owner, `${base}/conversations/${convId}`, {
        conversation: { id: convId, accountId: ownerId },
      });
      await read(owner, `${base}/conversations/${convId}/events`, {
        events: [{ type: "user_message" }],
      });
    });

    it("opens the retained file and its internal share", async () => {
      await read(owner, `${base}/files/${fileId}`, {
        file: { id: fileId, name: "retained.txt" },
        conversations: [{ id: convId }],
      });
      await read(owner, `${base}/files/${fileId}/shares`, { shares: [{ id: shareId }] });
      await read(reader, `/api/v1/s/${shareCode}`, { name: "retained.txt", audience: "internal" });
    });

    it("reads current device settings and lists the managed task", async () => {
      await read(owner, `${base}/devices/${deviceId}`, {
        device: { id: deviceId, provider: { id: "device-fake" } },
      });
      // The raw 0211 settings above are historical evidence. Current readers fail closed on the old shape.
      const view = await read(owner, `${base}/settings`, {
        settings: { deviceNetwork: { hosts: [] } },
        deployment: { deviceNetwork: { mode: "allowlist", hosts: [] } },
        effectiveNetwork: { mode: "allowlist", hosts: [] },
      });
      expect(view).not.toHaveProperty("settings.outsideSandbox");
      expect(view).not.toHaveProperty("settings.deviceNetwork.ceiling");
      await read(owner, `${base}/conversations/${convId}/background-tasks`, {
        tasks: [{ id: "managed-task" }],
      });
    });
  });
});
