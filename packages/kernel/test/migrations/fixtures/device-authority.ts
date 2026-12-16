// Shared by migration and startup checks. Each case uses only columns surviving the cutover.
const org = "INSERT INTO orgs(id,slug,name) VALUES ('other','other','Other');";
const account = "INSERT INTO accounts(id,display_name) VALUES ('a','Alice');";
const device = `${org} ${account}
  INSERT INTO devices(id,org_id,owner_kind,owner_account_id)
  VALUES ('d','other','personal','a');`;
const conversation = `${org} ${account}
  INSERT INTO conversations(id,org_id,account_id,kind,external)
  VALUES ('c','other','a','external','{}');`;

export const authorityCases: [string, string][] = [
  ["device", device],
  ["deleted device", `${device} UPDATE devices SET deleted_at=now()`],
  [
    "instance with its required device",
    `${device}
    INSERT INTO device_instances(org_id,device_id,provider,status)
    VALUES ('other','d','device-docker','suspended')`,
  ],
  ["epoch", "INSERT INTO permission_authority_epochs(kind,id) VALUES ('platform','platform')"],
  [
    "retained intent",
    `INSERT INTO sandbox_operation_intents
    (operation_id,org_id,account_id,device_id,ordinal,input_hash,epochs,provider,provider_version,
     deadline,retain_until,state,execution_id,tag,rules,legacy,legacy_method)
    VALUES ('i','other','a','d',0,'hash','{}','device-docker','1',now(),now(),'completed','e','i','{}',true,'exec')`,
  ],
  ["conversation consent", `${conversation} UPDATE conversations SET permission_consent='{}'`],
  [
    "non-default conversation profile",
    `${conversation} UPDATE conversations SET permission_profile='request-approval'`,
  ],
];

for (const [field, key] of [
  ["deviceNetwork", "devicesNetwork"],
  ["outsideSandbox", "devicesOutsideSandbox"],
  ["projectReach", "devicesProjectReach"],
  ["allowedProfiles", "devicesAllowedProfiles"],
] as const) {
  for (const value of ["{}", "[]", "null", "42"]) {
    authorityCases.push(
      [
        `deployment ${key} = ${value}`,
        `INSERT INTO deployment_settings(key,value) VALUES ('${key}','${value}')`,
      ],
      [`org ${field} = ${value}`, `${org} UPDATE orgs SET settings='{"${field}":${value}}'`],
    );
  }
}
