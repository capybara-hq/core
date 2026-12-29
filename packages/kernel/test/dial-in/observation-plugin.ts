import { DEVICE_HOST_KEY_PREFIX, DIAL_IN_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";

const hostKey = `${DEVICE_HOST_KEY_PREFIX}agents`;
const version = "1.0.0";
export const dialKey = DIAL_IN_KEY_PREFIX + DEVICE_DIAL_IN_PROTOCOL;
export function installObservationProvider(db: KernelDb) {
  return installObservationPlugin(db, "device-local", "c".repeat(64), "d".repeat(128), [
    dialKey,
    "provides:device-provider@2",
  ]);
}
export async function installObservationPlugin(
  db: KernelDb,
  plugin: string,
  sha256: string,
  sha512: string,
  keys: string[],
) {
  await db
    .insertInto("extension_packages")
    .values({
      name: plugin,
      sha256,
      sha512,
      version,
      package_name: `@test/${plugin}`,
      size: 1,
      section: "{}",
      blob_store: "pg",
      source: "file",
      source_ref: "test",
    })
    .execute();
  await approveObservationPlugin(db, plugin, sha512, keys, 1);
  await db
    .insertInto("extension_installs")
    .values({
      name: plugin,
      sha256,
      version,
      source: "file",
      desired_state: "enabled",
      approved_version: version,
      approved_sha512: sha512,
      approved_generation: 1,
    })
    .execute();
}

export async function approveObservationPlugin(
  db: KernelDb,
  plugin: string,
  sha512: string,
  keys: string[],
  generation: number,
) {
  await db
    .insertInto("extension_revision_grants")
    .values({
      plugin,
      version,
      sha512,
      generation,
      keys: JSON.stringify(keys),
      purposes: JSON.stringify(keys.map((key) => ({ key, zh: "测试", en: "Fixture" }))),
      purposes_digest: "0".repeat(64),
      realms: JSON.stringify(keys.includes(hostKey) ? { device: [hostKey] } : {}),
      review_hash: "fixture",
      approval_scope: "all",
      source: "review",
      authority: "super_admin",
      publisher_evidence: "none",
      approved_by: null,
    })
    .execute();
}
