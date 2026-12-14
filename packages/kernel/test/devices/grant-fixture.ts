import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { liveDelegation } from "../../src/devices/live-delegation.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
export const owner = { orgId: "o", deviceId: "d", accountId: "a" };
export const placementId = randomUUID(),
  machineId = randomUUID(),
  id = randomUUID();
export const service = "local-agents.agents";
export function tree(conversationId: string) {
  return {
    ...owner,
    instanceId: "instance",
    conversationId,
    service,
    placementId,
    treeId: randomUUID(),
    agent: "codex",
    mode: "full-access",
    root: `/${conversationId}`,
    extension: "local-agents",
    initiator: "agent" as const,
  };
}
export function fixture(reset = false) {
  let pg: TestContainer, raw: ReturnType<typeof createDb>;
  beforeAll(async () => {
    pg = await startTestPostgres();
    await migrate(pg.url, {
      schema: "capybara",
      dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
    });
    raw = createDb(pg.url, 5);
    if (!reset) await seed();
  });
  if (reset)
    beforeEach(async () => {
      await sql`TRUNCATE capybara.accounts,capybara.orgs,capybara.outbox,capybara.device_service_placements,capybara.device_work_bindings,capybara.device_host_decisions CASCADE`.execute(
        raw,
      );
      await seed();
    });
  async function seed() {
    await sql`
 INSERT INTO capybara.orgs(id,slug,name) VALUES ('o','one','One');
 INSERT INTO capybara.accounts(id,display_name) VALUES ('a','Alice');
 INSERT INTO capybara.memberships(org_id,account_id,role) VALUES ('o','a','owner');
 INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES ('d','o','personal','a','device-local');
 INSERT INTO capybara.agents(id,org_id,visibility,owner_account_id,current_version) VALUES ('agent','o','org','a',1);
 INSERT INTO capybara.conversations(id,org_id,account_id,agent_id,device_id,kind) SELECT id,'o','a','agent','d','chat' FROM unnest(ARRAY['one','two','other']) id;
 INSERT INTO capybara.automations(id,org_id,account_id,agent_id,name,prompt,trigger,mode,device_id) VALUES ('task','o','a','agent','Task','Prompt','{"kind":"event"}','new','d');
 INSERT INTO capybara.device_instances(org_id,device_id,provider,status,handle) VALUES ('o','d','device-local','running','{"id":"instance"}');
 `.execute(raw);
    await sql`INSERT INTO capybara.device_machines(id,org_id,device_id,account_id,credential_hash,name,os,arch,consent_revision,consent)
 VALUES (${machineId},'o','d','a','hash','Test','linux','arm64',1,'{"epoch":"test","revision":1,"outsideSandbox":true,"hostServices":true}')`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.device_service_placements(org_id,device_id,account_id,extension,service,placement_id,generation,status,spec,digest,machine_id,epoch) VALUES ('o','d','a','local-agents','agents',${placementId},1,'ready','{}','digest',${machineId},'test')`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.device_owner_consents(id,org_id,device_id,account_id,machine_id,epoch,kind,service,files_digest,decision)
 VALUES ('host','o','d','a',${machineId},'test','hostServices',null,null,'{}'),('service','o','d','a',${machineId},'test','service',${service},'digest','{}')`.execute(
      raw,
    );
    const scope = {
      kinds: ["host-service", "outside-sandbox", "private-host"],
      services: [service],
      hosts: ["10.0.0.1:443"],
      directories: [],
      machineId,
      epoch: "test",
      taskRevision: 1,
      serviceScopes: {
        [service]: {
          initiators: ["agent"],
          agents: ["codex"],
          modes: ["full-access"],
          roots: ["/one", "/two"],
        },
      },
    };
    await sql`INSERT INTO capybara.device_delegations(id,org_id,device_id,account_id,task_id,scope,decision,expires_at) VALUES (${id},'o','d','a','task',${JSON.stringify(scope)}::jsonb,'{}',date_trunc('milliseconds',now())+interval '10 minutes')`.execute(
      raw,
    );
  }
  afterAll(async () => {
    await raw?.destroy();
    await pg?.stop();
  });
  return () => {
    const tx = new TransactionHost(raw, createLogger("error")),
      db = new KernelDb(raw, tx);
    const outbox = new OutboxService(tx, db, async () => {});
    const grant = async () => {
      const g = await liveDelegation(db.db, { ...owner, taskId: "task" });
      if (!g) throw new Error("missing grant");
      return g;
    };
    return { tx, db, outbox, grant, url: pg.url, raw };
  };
}
