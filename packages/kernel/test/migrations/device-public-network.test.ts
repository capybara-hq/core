import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startTestPostgres } from "@capybara-hq/testing";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { authorityCases } from "./fixtures/device-authority.js";
import { activeV4, conversions, largeV3, singleHostV3 } from "./fixtures/device-public-network.js";
import { migrateThrough } from "./migrate-through.js";

// Provisional until the cutover lands. Read the target before acquiring a database.
const source = await readFile(
  new URL("../../src/migrations/0286_device_public_network.sql", import.meta.url),
  "utf8",
);
let server: Awaited<ReturnType<typeof startTestPostgres>>;
let client: pg.Client;

beforeAll(async () => {
  server = await startTestPostgres();
  await migrateThrough(server.url, "0285");
  client = new pg.Client({ connectionString: server.url });
  await client.connect();
});
afterAll(async () => {
  await client?.end();
  await server?.stop();
});
beforeEach(async () => {
  await client.query(
    "BEGIN; SET LOCAL search_path TO capybara, public; SET LOCAL capybara.scope = 'platform'",
  );
});
afterEach(async () => {
  await client.query("ROLLBACK");
});

const rows = async (query: string) => (await client.query(query)).rows;
const active = () => rows("SELECT * FROM permission_config_publication");
const stage = () => rows("SELECT * FROM permission_config_stage");
const settings = () => rows("SELECT id, settings FROM orgs ORDER BY id");
const choices = () =>
  rows("SELECT key, value FROM deployment_settings WHERE key LIKE 'devices%' ORDER BY key");
const columns = () =>
  rows(`SELECT column_name FROM information_schema.columns
  WHERE table_schema='capybara' AND table_name='devices'
  AND column_name IN ('network_mode','network_hosts') ORDER BY column_name`);
const apply = () => client.query(source);
async function publish(projection: unknown, hash: string) {
  await client.query(
    `INSERT INTO permission_config_publication(id,projection,fingerprint)
    VALUES ('platform',$1::jsonb,$2)`,
    [JSON.stringify(projection), hash],
  );
}

async function seedLegacy() {
  await client.query(`
    INSERT INTO orgs(id,slug,name,settings) VALUES
      ('device','device','Device','{"locale":"en"}'),
      ('hosts','hosts','Hosts','{}'),
      ('malformed','malformed','Malformed','{}'),
      ('profiles','profiles','Profiles','{"allowedProfiles":["request-approval"]}'),
      ('unchanged','unchanged','Unchanged','{}'),
      ('follow','follow','Follow','{"outsideSandbox":"off","projectReach":"paths","locale":"en"}'),
      ('invalid','invalid','Invalid','{"deviceNetwork":{"extraHosts":[42]}}'),
      ('org','org','Org','{"deviceNetwork":{"base":"none"},"locale":"en"}');
    INSERT INTO accounts(id,display_name) VALUES ('a','Alice');
    INSERT INTO devices(id,org_id,owner_kind,owner_account_id,network_mode)
      VALUES ('d','device','personal','a','none');
    INSERT INTO devices(id,org_id,owner_kind,owner_account_id,network_mode,network_hosts) VALUES
      ('hosts','hosts','personal','a',NULL,'["a.example.com"]'),
      ('malformed','malformed','personal','a',NULL,'[42]'),
      ('unchanged','unchanged','personal','a',NULL,'[]');
    INSERT INTO device_instances(org_id,device_id,provider,status,handle,generation,instance_limits)
      VALUES ('device','d','device-docker','suspended','{"id":"preserve"}',7,
        '{"mode":"sandbox","network":{"kind":"open-public","hosts":[]},"networkGeneration":6}');
    INSERT INTO conversations(id,org_id,account_id,kind,external) VALUES ('c','device','a','external','{}');
    INSERT INTO device_delegations(id,org_id,device_id,account_id,conversation_id,scope,decision,expires_at)
      VALUES ('chat','device','d','a','c','{}','{}',NULL);
    INSERT INTO device_withdrawals(org_id,id,scope) VALUES ('device','withdraw','org');
    INSERT INTO device_cleanup_routes(route_version,provider,engine_id,deployment_id,endpoint_digest,credential_origin)
      VALUES (gen_random_uuid(),'device-docker',gen_random_uuid(),gen_random_uuid(),decode(repeat('00',32),'hex'),'keyless');
    INSERT INTO outbox(queue,job_name,job_id,data) VALUES ('other','other','keep','{}');
    INSERT INTO deployment_settings(key,value) VALUES
      ('devicesNetwork','{"default":"open","ceiling":"open"}'),
      ('devicesOutsideSandbox','{"permission":"off"}'),
      ('devicesProjectReach','{"ceiling":"paths"}'),
      ('devicesAllowedProfiles','{"value":["request-approval","approve-for-me"]}');
  `);
}

async function evidence() {
  return {
    active: await active(),
    instances: await rows("SELECT * FROM device_instances ORDER BY device_id"),
    grants: await rows("SELECT * FROM device_delegations ORDER BY id"),
    withdrawals: await rows("SELECT * FROM device_withdrawals ORDER BY id"),
    routes: await rows("SELECT * FROM device_cleanup_routes ORDER BY route_version"),
    epochs: await rows("SELECT * FROM permission_authority_epochs ORDER BY kind,id"),
    jobs: await rows("SELECT * FROM outbox ORDER BY id"),
  };
}

it.each(conversions)(
  "stages the $name baseline exactly once and preserves authority evidence",
  async ({ input, v3, baseline }) => {
    await seedLegacy();
    await publish(input, v3.hash);
    const before = await evidence();
    expect(await columns()).toHaveLength(2);
    for (let run = 0; run < 2; run++) {
      await apply();
      expect(await evidence()).toEqual(before);
      expect(await stage()).toEqual([
        {
          id: "platform",
          previous_hash: v3.hash,
          baseline: JSON.parse(baseline.bytes),
          baseline_hash: baseline.hash,
        },
      ]);
      expect(await columns()).toEqual([]);
      expect(await choices()).toEqual([
        { key: "devicesAllowedProfiles", value: { value: ["request-approval", "approve-for-me"] } },
        { key: "devicesNetwork", value: { mode: "allowlist", hosts: [] } },
      ]);
      const deny = { hosts: [] };
      expect(await settings()).toEqual([
        {
          id: "device",
          settings: { locale: "en", deviceNetwork: deny },
        },
        { id: "follow", settings: { locale: "en" } },
        { id: "hosts", settings: { deviceNetwork: deny } },
        { id: "invalid", settings: { deviceNetwork: deny } },
        { id: "malformed", settings: { deviceNetwork: deny } },
        { id: "org", settings: { locale: "en", deviceNetwork: deny } },
        { id: "profiles", settings: { allowedProfiles: ["request-approval"] } },
        { id: "unchanged", settings: {} },
      ]);
    }
  },
);

it("leaves a fresh install unpublished on replay", async () => {
  await apply();
  await apply();
  expect(await active()).toEqual([]);
  expect(await stage()).toEqual([]);
  expect(await columns()).toEqual([]);
  expect(await choices()).toEqual([]);
});

it("allows ordinary data without a publication or any device authority", async () => {
  await client.query(`
    INSERT INTO orgs(id,slug,name,settings) VALUES ('plain','plain','Plain','{"locale":"en"}');
    INSERT INTO accounts(id,display_name) VALUES ('member','Member');
    INSERT INTO conversations(id,org_id,account_id,kind,external)
      VALUES ('chat','plain','member','external','{}');
    INSERT INTO deployment_settings(key,value) VALUES ('unrelated','{"preserve":true}');
  `);
  const snapshot = async () => ({
    orgs: await settings(),
    conversations: await rows("SELECT * FROM conversations ORDER BY id"),
    deployment: await rows("SELECT * FROM deployment_settings ORDER BY key"),
  });
  const before = await snapshot();
  expect(before.conversations).toMatchObject([
    { permission_profile: "approve-for-me", permission_consent: null },
  ]);
  await apply();
  await apply();
  expect(await snapshot()).toEqual(before);
  expect(await active()).toEqual([]);
  expect(await stage()).toEqual([]);
  expect(await columns()).toEqual([]);
});

it.each([...Object.values(activeV4), conversions[0].baseline, conversions[2].baseline])(
  "preserves later PG choices on v4 replay ($hash)",
  async ({ bytes, hash }) => {
    await apply();
    await publish(JSON.parse(bytes), hash);
    await client.query(`INSERT INTO deployment_settings(key,value) VALUES ('devicesNetwork','{"mode":"open","hosts":["a.example.com"]}');
    INSERT INTO orgs(id,slug,name,settings) VALUES ('later','later','Later','{"deviceNetwork":{"hosts":["a.example.com"]}}')`);
    const before = [await active(), await choices(), await settings()];
    await apply();
    expect([await active(), await choices(), await settings()]).toEqual(before);
    expect(await stage()).toEqual([]);
  },
);

async function expectRefusal() {
  const before = [await active(), await choices(), await settings(), await columns()];
  await client.query("SAVEPOINT conversion");
  await expect(apply()).rejects.toMatchObject({ code: "P0001" });
  await client.query("ROLLBACK TO SAVEPOINT conversion");
  expect([await active(), await choices(), await settings(), await columns()]).toEqual(before);
}

it("rejects missing publication with existing authority", async () => {
  await seedLegacy();
  await expectRefusal();
});

it("rejects a mismatched fingerprint", async () => {
  await seedLegacy();
  await publish(conversions[0].input, conversions[1].v3.hash);
  await expectRefusal();
});

it("rejects duplicate profiles even when deduplication would restore the fingerprint", async () => {
  const { input, v3 } = conversions[2];
  await publish({ ...input, allowedProfiles: [...input.allowedProfiles, "full-access"] }, v3.hash);
  await expectRefusal();
});

it("validates the v4 fingerprint before taking the replay shortcut", async () => {
  await apply();
  await publish(JSON.parse(activeV4.modeOnly.bytes), activeV4.hostsOnly.hash);
  await expectRefusal();
});

it("refuses a missing active row even if only the converted PG choice remains", async () => {
  await publish(conversions[1].input, conversions[1].v3.hash);
  await apply();
  await client.query(
    "DELETE FROM permission_config_publication; DELETE FROM permission_config_stage",
  );
  expect(await choices()).toEqual([
    { key: "devicesNetwork", value: { mode: "allowlist", hosts: [] } },
  ]);
  await expectRefusal();
});

const original = JSON.parse(conversions[0].v3.bytes);
it.each([
  ["unsupported version", { version: 5 }],
  ["extra field", { unexpected: true }],
  ["null reach", { projectReach: null }],
  ["invalid source", { outsideSandbox: { kind: "deployment-setting", value: "off" } }],
  [
    "invalid nested mode",
    { network: { ...original.network, default: { kind: "configured", value: "none" } } },
  ],
  ["missing mandatory profile", { allowedProfiles: ["full-access"] }],
  ["duplicate profile", { allowedProfiles: ["request-approval", "request-approval"] }],
  ["internal host", { allowHosts: ["router.local"] }],
] as const)("rejects %s even with a matching raw digest", async (_, patch) => {
  const invalid = { ...original, ...patch };
  await publish(invalid, createHash("sha256").update(JSON.stringify(invalid)).digest("hex"));
  await expectRefusal();
});

it("accepts exactly 64 KiB of compact v3 JSON", async () => {
  const { bytes, hash } = largeV3(65536);
  await publish(JSON.parse(bytes), hash);
  await apply();
  expect(await stage()).toEqual([
    expect.objectContaining({ previous_hash: hash, baseline_hash: conversions[1].baseline.hash }),
  ]);
});

it("rejects one byte above 64 KiB even with the right digest", async () => {
  const { bytes, hash } = largeV3(65537);
  await publish(JSON.parse(bytes), hash);
  await expectRefusal();
});

it.each([false, true])(
  "rejects substituted valid profiles on replay (rehash %s)",
  async (rehash) => {
    const { input, v3, baseline } = conversions[0];
    await publish(input, v3.hash);
    await apply();
    const replacement = conversions[2].baseline;
    await client.query("UPDATE permission_config_stage SET baseline=$1::jsonb,baseline_hash=$2", [
      replacement.bytes,
      rehash ? replacement.hash : baseline.hash,
    ]);
    const changed = await stage();
    await expectRefusal();
    expect(await stage()).toEqual(changed);
  },
);

it.each(authorityCases)("refuses to seed over a lone authority witness: %s", async (_, seed) => {
  await client.query(seed);
  await expectRefusal();
});

it.each(["[]", "null", "42"])(
  "rejects non-object org settings %s before discarding siblings",
  async (settings) => {
    await seedLegacy();
    await publish(conversions[0].input, conversions[0].v3.hash);
    await client.query("UPDATE orgs SET settings=$1::jsonb WHERE id='org'", [settings]);
    await expectRefusal();
  },
);

it.each([
  [
    "missing active",
    "DELETE FROM permission_config_publication; DELETE FROM deployment_settings WHERE key='devicesNetwork'",
  ],
  ["active v4", "UPDATE permission_config_publication SET projection=$1::jsonb, fingerprint=$2"],
  ["wrong previous_hash", "UPDATE permission_config_stage SET previous_hash=repeat('0',64)"],
  ["wrong baseline_hash", "UPDATE permission_config_stage SET baseline_hash=repeat('0',64)"],
] as const)("refuses a pending stage with %s", async (name, change) => {
  const { input, v3, baseline } = conversions[0];
  await publish(input, v3.hash);
  await apply();
  await client.query(change, name === "active v4" ? [baseline.bytes, baseline.hash] : []);
  const pending = await stage();
  expect(pending).toHaveLength(1);
  await expectRefusal();
  expect(await stage()).toEqual(pending);
});

it.each([
  ["missing mandatory profile", { allowedProfiles: ["full-access"] }],
  ["duplicate profiles", { allowedProfiles: ["request-approval", "request-approval"] }],
  [
    "configured mode without value",
    { network: { mode: { kind: "configured" }, hosts: { kind: "deployment-setting" } } },
  ],
  [
    "invalid hosts",
    {
      network: {
        mode: { kind: "deployment-setting" },
        hosts: { kind: "configured", value: ["router.local"] },
      },
    },
  ],
] as const)("rejects v4 with %s even with a matching digest", async (_, patch) => {
  await apply();
  const invalid = { ...JSON.parse(conversions[0].baseline.bytes), ...patch };
  await publish(invalid, createHash("sha256").update(JSON.stringify(invalid)).digest("hex"));
  await expectRefusal();
});

it.each([3, 4])(
  "rejects extra keys in v%i even if stripping restores the hash",
  async (version) => {
    if (version === 4) await apply();
    const { bytes, hash } = version === 3 ? conversions[0].v3 : conversions[0].baseline;
    await publish({ ...JSON.parse(bytes), unexpected: true }, hash);
    await expectRefusal();
  },
);

it.each([4096, 4097])("checks %i raw hosts before deduplication", async (count) => {
  const input = { ...conversions[1].input, allowHosts: Array(count).fill("x.example") };
  await publish(input, singleHostV3.hash);
  if (count === 4097) return expectRefusal();
  await apply();
  expect(await stage()).toEqual([
    expect.objectContaining({
      previous_hash: singleHostV3.hash,
      baseline_hash: conversions[1].baseline.hash,
    }),
  ]);
});

it("requires old public list writers to drain without consuming unrelated approvals", async () => {
  await seedLegacy();
  await publish(conversions[0].input, conversions[0].v3.hash);
  await client.query(`
    INSERT INTO runs(id,conversation_id,status,agent_version,trigger_account_id)
      VALUES ('run','c','waiting',1,'a');
    INSERT INTO approvals
      (id,org_id,conversation_id,run_id,call_id,tool_key,spec_hash,requested_for,expires_at,
       kind,detail,scopes,status)
    SELECT key,'device','c','run',key,'tool','spec','a',now()+interval '1 hour',
      'network',payload::jsonb,ARRAY[choice],state
    FROM (VALUES
      ('public','{"deviceId":"d"}','always','pending'),
      ('service','{"deviceId":"d","kind":"service"}','always','pending'),
      ('once','{"deviceId":"d","kind":"command"}','once','pending'),
      ('private','{"deviceId":"d","class":"private"}','always','pending'),
      ('loopback','{"deviceId":"d","kind":"loopback"}','session','pending'),
      ('site','{"deviceId":"d","kind":"site"}','session','pending'),
      ('history','{"deviceId":"d","kind":"service"}','always','denied')
    ) AS decisions(key,payload,choice,state)
  `);
  await expectRefusal();
  await client.query("UPDATE approvals SET status='cancelled' WHERE id='public'");
  await expectRefusal();
  await client.query("UPDATE approvals SET status='cancelled' WHERE id='service'");
  const approvals = () => rows("SELECT * FROM approvals ORDER BY id");
  const before = await approvals();
  await apply();
  expect(await approvals()).toEqual(before);
  expect(await stage()).toHaveLength(1);
});
