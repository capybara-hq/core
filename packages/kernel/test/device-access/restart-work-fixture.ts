import { sql } from "kysely";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";

interface WorkSeed {
  orgId: string;
  deviceId: string;
  accountId: string;
  machineId: string;
  epoch: string;
  placementId: string;
  digest: string;
  nextDigest: string;
  hostConsentId: string;
  serviceConsentId: string;
}

// The caller seeds the enrollment and grants. Reproduce the retained state
// after reserveTree, the correlated launch reply and stopBinding.
export async function seedRestartWork(
  db: KernelSchemaDb,
  target: WorkSeed,
  instanceId = "restart-instance",
  treeIds: readonly string[] = ["tree_C", "tree-a", "tree_B"],
) {
  const {
    orgId,
    deviceId,
    accountId,
    machineId,
    epoch,
    placementId,
    digest,
    hostConsentId,
    serviceConsentId,
  } = target;
  const root = `~/.capybara/workspace/${deviceId}`;
  const scope = { agent: "codex", mode: "read-only", root, initiator: "person" };
  await sql`INSERT INTO capybara.device_instances
   (device_id,org_id,provider,status,fs_status,handle,fs_handle,had_instance)
   VALUES (${deviceId},${orgId},'device-local','running','ready',
           ${JSON.stringify({ id: instanceId })}::jsonb,${JSON.stringify({ id: deviceId })}::jsonb,true)`.execute(
    db,
  );
  for (const tree of treeIds) {
    const chat = `chat-${tree}`,
      mode = `mode-${tree}`,
      binding = `binding-${tree}`;
    await sql`INSERT INTO capybara.conversations
     (id,org_id,account_id,device_id,kind,external,external_delivered_seq)
     VALUES (${chat},${orgId},${accountId},${deviceId},'external',
      '{"extension":"local-agents","targetKey":"codex","label":"Codex"}',1)`.execute(db);
    await sql`INSERT INTO capybara.device_person_modes
     (org_id,device_id,account_id,conversation_id,id,agent,mode,root,decision)
     VALUES (${orgId},${deviceId},${accountId},${chat},${mode},'codex','read-only',${root},
       ${JSON.stringify({ ...scope, accountId, deviceId, conversationId: chat })}::jsonb)`.execute(
      db,
    );
    await sql`INSERT INTO capybara.device_work_bindings
    (org_id,device_id,account_id,machine_id,epoch,id,instance_id,conversation_id,service,placement_id,tree_id,required_scope,status,stop_reason)
    VALUES (${orgId},${deviceId},${accountId},${machineId},${epoch},${binding},${instanceId},${chat},
      'local-agents.agents',${placementId},${tree},${JSON.stringify({ ...scope, extension: "local-agents", service: "agents" })}::jsonb,
      'stopping',${digest === target.nextDigest ? "digest_changed" : "consent_superseded"})`.execute(
      db,
    );
    await sql`INSERT INTO capybara.device_work_dependencies
    (org_id,binding_id,authority_kind,authority_id,revision,required_scope)
    SELECT b.org_id,b.id,d.kind,d.id,1,b.required_scope FROM capybara.device_work_bindings b
      CROSS JOIN (VALUES ('person-mode',${mode}),('service-consent',${hostConsentId}),('service-consent',${serviceConsentId})) d(kind,id)
    WHERE b.id=${binding}`.execute(db);
    await sql`INSERT INTO capybara.device_host_decisions
     (id,org_id,device_id,account_id,conversation_id,kind,placement_id,tree_id,turn_id,scope,dispatched_at,decision,closed_at)
     VALUES (${`dispatch-${tree}`},${orgId},${deviceId},${accountId},${chat},'message',${placementId},${tree},
       ${`message-${tree}`},${JSON.stringify(scope)}::jsonb,'2026-12-01 01:02:03.456789+00',
       '{"launch":true,"outcome":"accepted"}','2026-12-01 01:02:04.456789+00')`.execute(db);
    await sql`INSERT INTO capybara.device_local_launches
     (org_id,device_id,account_id,machine_id,epoch,conversation_id,instance_id,service,digest,placement_id,tree_id,
      binding_id,mode_id,mode_revision,host_consent_id,host_consent_revision,service_consent_id,service_consent_revision,
      outcome,death_reported,stop_acknowledged)
    VALUES (${orgId},${deviceId},${accountId},${machineId},${epoch},${chat},${instanceId},'local-agents.agents',
       ${digest},${placementId},${tree},${binding},${mode},1,${hostConsentId},1,${serviceConsentId},1,'accepted',false,false)`.execute(
      db,
    );
    await sql`INSERT INTO capybara.device_provider_stop_evidence
    (org_id,device_id,source_kind,source_id,target_kind,target_id,machine_id,epoch)
    VALUES(${orgId},${deviceId},'binding',${binding},'tree',${JSON.stringify([placementId, tree])},${machineId},${epoch})`.execute(
      db,
    );
  }
}
