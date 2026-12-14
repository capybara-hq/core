import { randomUUID } from "node:crypto";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import type { DeviceProviders } from "../../src/sandbox/providers.js";
import { createFakeSandbox } from "../fixtures/plugins/device-fake/index.js";

export const LOOPBACK_PROVIDER = "@loopback-test";
export function registerLoopbackProvider(providers: DeviceProviders, root: string) {
  const base = createFakeSandbox(root);
  providers.register({
    plugin: LOOPBACK_PROVIDER,
    version: "test",
    impl: {
      ...base,
      async create(args) {
        const handle = await base.create(args);
        // Permission previews validate the workspace against the enrolled owner device.
        const id = args.name.slice("cap-device-".length);
        return {
          ...handle,
          roots: {
            skills: "/skills",
            tmp: "/tmp",
            workspace: `/home/test/.capybara/workspace/${id}`,
          },
        };
      },
      declarations: {
        owner: true,
        outsideSandbox: true,
        egressAllowlist: false,
        privateHosts: true,
        hostServices: true,
      },
    },
  });
}

/** A higher profile requires live enrollment-bound delegation. No hosts or ports are delegated. */
export async function seedLoopbackProfile(
  db: KernelSchemaDb,
  who: { orgId: string; deviceId: string; accountId: string; conversationId: string },
  scope: { machineId: string; epoch: string },
) {
  await db
    .insertInto("device_delegations")
    .values({
      id: randomUUID(),
      org_id: who.orgId,
      device_id: who.deviceId,
      account_id: who.accountId,
      conversation_id: who.conversationId,
      scope: JSON.stringify(scope),
      decision: "{}",
      expires_at: new Date(Date.now() + 3600000),
    })
    .execute();
}
