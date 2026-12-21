import { PRIVATE_ENDPOINT_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import type { CleanupInventory, PermissionRevokeInput } from "./permissions.schemas.js";
import { STORAGE_PLUGIN } from "./personal-storage.js";
import { CleanupFenceError, type StorageCleanupPolicy } from "./storage-cleanup-policy.js";

type Policy = NonNullable<Awaited<ReturnType<StorageCleanupPolicy["current"]>>>;

/** Explicit allowlist. The signing tag and internal policy digest stay private. */
export function cleanupInventory(p: Policy): CleanupInventory {
  return {
    revision: { version: p.version, sha512: p.sha512 },
    generation: p.grant_generation,
    cleanup: {
      deployment: p.deployment,
      profileGeneration: p.profile_generation,
      epoch: p.epoch,
      state: p.state,
      alias: p.alias,
    },
  };
}

/** Called with the grant locked. The policy read is optimistic until final settlement. */
export function withdrawalMode(name: string, body: PermissionRevokeInput, p: Policy | undefined) {
  const { cleanup, cleanupOnly, keys, revision, generation } = body;
  const bound =
    name === STORAGE_PLUGIN &&
    p &&
    p.version === revision.version &&
    p.sha512 === revision.sha512 &&
    p.grant_generation === generation;
  const aliasKey = bound && p.alias ? PRIVATE_ENDPOINT_KEY_PREFIX + p.alias : undefined;
  if (!cleanup && !cleanupOnly && !(aliasKey && keys?.includes(aliasKey))) return "ordinary";
  if (
    !bound ||
    !cleanup ||
    cleanup.deployment !== p.deployment ||
    cleanup.profileGeneration !== p.profile_generation ||
    cleanup.epoch !== p.epoch ||
    cleanup.state !== p.state ||
    cleanup.alias !== p.alias ||
    body.suspectedCompromise
  )
    throw new CleanupFenceError();
  if (cleanupOnly) {
    if (keys || p.state === "disabled") throw new CleanupFenceError();
    return "policy";
  }
  // Never let a missing key turn a cleanup request into a whole-grant revoke.
  if (!aliasKey || keys?.length !== 1 || keys[0] !== aliasKey) throw new CleanupFenceError();
  return p.state === "whole" ? "historical" : "alias";
}
