import { Redis } from "ioredis";
import { KERNEL_FIXTURE_TRUST } from "../../src/app.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { writeSnapshot } from "../../src/extensions/approvals.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { PLUGINS_CHANGED_TOPIC } from "../../src/extensions/lifecycle-topics.js";

/** Seed the operator snapshot for a source fixture and notify the real kernel replicas. */
export async function approveConfiguredFixture(
  db: KernelSchemaDb,
  redisUrl: string,
  specifier: string,
): Promise<void> {
  const [declared] = await ExtensionHost.inspect([specifier], { [KERNEL_FIXTURE_TRUST]: true });
  if (!declared) throw new Error(`The fixture ${specifier} is missing`);
  const { name, version } = declared.manifest;
  await writeSnapshot(db, name, version, declared.permissions, { source: "cli" });
  const redis = new Redis(redisUrl);
  try {
    await redis.publish(`cap:kernel:${PLUGINS_CHANGED_TOPIC}`, JSON.stringify({ plugin: name }));
  } finally {
    await redis.quit();
  }
}
