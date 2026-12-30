import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { hostPlan } from "../../src/device-access/host-intents.js";

function plan(version: string, content: string) {
  return hostPlan(
    {
      extension: "local-agents",
      services: [],
      hostServices: ["agents"],
      loopbackPorts: false,
      sha256: version.repeat(64),
    },
    {
      name: "agents",
      host: true,
      runtime: "node",
      entry: "bin/daemon.js",
      args: [],
      files: { "bin/daemon.js": Buffer.from(content) },
    },
  );
}

export async function seedRestartEnrollment(
  db: KernelSchemaDb,
  sameDigest = false,
  pin = "a".repeat(64),
) {
  const machineId = randomUUID(),
    placementId = randomUUID(),
    bootId = randomUUID();
  const epoch = "epoch-1",
    ceilingRevision = 1;
  const original = plan("b", "before");
  const successor = {
    ...plan("c", sameDigest ? "before" : "after"),
    machineId,
    epoch,
    ceilingRevision,
    ...(!sameDigest && { revisions: [1, 1] }),
  };
  const decision = (digest: string) =>
    JSON.stringify({
      intentId: randomUUID(),
      accountId: "a",
      allow: true,
      machineId,
      epoch,
      service: original.service,
      digest,
    });
  const first = decision(original.digest);
  await sql`
 INSERT INTO capybara.orgs(id,slug,name) VALUES ('o','one','One');
 INSERT INTO capybara.accounts(id,display_name) VALUES ('a','Alice');
 INSERT INTO capybara.memberships(org_id,account_id,role) VALUES ('o','a','owner');
 INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES ('d','o','personal','a','device-local')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_machines(id,org_id,device_id,account_id,credential_hash,name,os,arch,consent_revision,consent,debt_commitment,boot_id,program_run_id)
 VALUES (${machineId},'o','d','a','hash','Test','darwin','arm64',1,
 '{"epoch":"epoch-1","revision":1,"outsideSandbox":false,"hostServices":true}',${pin},${bootId},${randomUUID()})`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_service_placements(org_id,device_id,account_id,extension,service,placement_id,generation,status,spec,digest,machine_id,epoch,next_spec,reservations,install_dispatched_at)
 VALUES ('o','d','a','local-agents','agents',${placementId},1,'sealed',${JSON.stringify(original)},${original.digest},${machineId},${epoch},${JSON.stringify(successor)},4096,now())`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_host_services(org_id,device_id,extension,service,placement_id,digest,started_at)
 VALUES ('o','d','local-agents','agents',${placementId},${original.digest},now())`.execute(db);
  await sql`INSERT INTO capybara.device_owner_consents(id,org_id,device_id,account_id,machine_id,epoch,kind,service,files_digest,decision)
 VALUES ('host','o','d','a',${machineId},${epoch},'hostServices',null,null,${first}),
 ('service','o','d','a',${machineId},${epoch},'service',${original.service},${original.digest},${first})`.execute(
    db,
  );
  if (!sameDigest) {
    await sql`UPDATE capybara.device_owner_consents SET revoked_at=now(),revoked_reason='replaced' WHERE id='service'`.execute(
      db,
    );
    await sql`INSERT INTO capybara.device_owner_consents(id,org_id,device_id,account_id,machine_id,epoch,kind,service,files_digest,decision,revision)
 VALUES ('replacement','o','d','a',${machineId},${epoch},'service',${original.service},${successor.digest},${decision(successor.digest)},2)`.execute(
      db,
    );
  }
  return {
    orgId: "o",
    deviceId: "d",
    accountId: "a",
    machineId,
    epoch,
    placementId,
    digest: original.digest,
    hostConsentId: "host",
    serviceConsentId: "service",
    bootId,
    pin,
    generation: 1,
    entry: original.spec.entry,
    nextDigest: successor.digest,
    ceilingRevision,
  };
}
