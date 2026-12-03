import { z } from "zod";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";

// Keep cutoffs representable by both JavaScript Date and PostgreSQL timestamptz.
const days = z.number().int().min(1).max(2_000_000).nullable();
export const OrgRetentionSchema = z.strictObject({
  conversationDays: days,
  auditDays: days,
  usageDays: days,
});
export const PlatformRetentionSchema = OrgRetentionSchema.extend({ platformAuditDays: days });
export const OFF_RETENTION = {
  conversationDays: null,
  auditDays: null,
  usageDays: null,
  platformAuditDays: null,
};
export type OrgRetention = z.infer<typeof OrgRetentionSchema>;
type PlatformRetention = z.infer<typeof PlatformRetentionSchema>;
type OrgRetentionPatch = { [K in keyof OrgRetention]?: number | null | undefined };
const keys = OrgRetentionSchema.keyof().options;

type PolicyLock = "share" | "update";

/** An ordered transaction prelude locks the singleton before conversation rows. An absent
 * row cannot be locked in PostgreSQL, so only its first locking reader or writer creates it. */
export async function platformRetentionRow(db: KernelSchemaDb, lock?: PolicyLock) {
  let query = db.selectFrom("deployment_settings").select("value").where("key", "=", "retention");
  if (lock === "share") query = query.forShare();
  if (lock === "update") query = query.forUpdate();
  const row = await query.executeTakeFirst();
  if (row || !lock) return row;
  await db
    .insertInto("deployment_settings")
    .values({ key: "retention", value: JSON.stringify(OFF_RETENTION) })
    .onConflict((oc) => oc.column("key").doNothing())
    .execute();
  return query.executeTakeFirstOrThrow();
}

export const StoredPlatformRetentionSchema = PlatformRetentionSchema.partial().transform(
  (stored): PlatformRetention => ({
    conversationDays: stored.conversationDays ?? null,
    auditDays: stored.auditDays ?? null,
    usageDays: stored.usageDays ?? null,
    platformAuditDays: stored.platformAuditDays ?? null,
  }),
);

export async function readPlatformRetention(db: KernelSchemaDb, lock = false) {
  const row = await platformRetentionRow(db, lock ? "share" : undefined);
  return StoredPlatformRetentionSchema.parse(row === undefined ? {} : row.value);
}

export function resolveRetention(
  platform: OrgRetention,
  override?: OrgRetentionPatch,
): OrgRetention {
  const { conversationDays, auditDays, usageDays } = platform;
  const result = { conversationDays, auditDays, usageDays };
  for (const key of keys) {
    const value = override?.[key];
    if (value != null) result[key] = Math.min(value, platform[key] ?? Infinity);
  }
  return result;
}

export async function readOrgRetention(
  db: KernelSchemaDb,
  orgId: string,
  opts: { lock?: boolean } = {},
): Promise<OrgRetention> {
  let query = db.selectFrom("orgs").select("settings").where("id", "=", orgId);
  if (opts.lock) query = query.forShare();
  const row = await query.executeTakeFirstOrThrow();
  const platform = await readPlatformRetention(db, opts.lock);
  const { retention } = z
    .object({ retention: OrgRetentionSchema.partial().optional() })
    .parse(row.settings);
  return resolveRetention(platform, retention);
}

export function mergeOrgRetention(
  platform: OrgRetention,
  before: OrgRetentionPatch | undefined,
  patch: OrgRetentionPatch,
) {
  const result = { ...before };
  for (const key of keys) {
    const value = patch[key];
    if (value === undefined) continue;
    if (value === null) delete result[key];
    else {
      const ceiling = platform[key];
      if (ceiling !== null && value > ceiling)
        throw new ApiError(
          "validation_failed",
          `Retention ${key} may be at most ${ceiling} days under the platform policy.`,
        );
      result[key] = value;
    }
  }
  return result;
}

export function confirmRetentionChange<T extends OrgRetention>(
  before: T,
  after: T,
  confirmed: boolean,
  repairingPlatform = false,
) {
  const shortened = (Object.keys(before) as (keyof T)[]).some((key) => {
    const a = before[key],
      b = after[key];
    return typeof b === "number" && (a === null || (typeof a === "number" && b < a));
  });
  // Even a repair to all-null platform defaults resumes previously blocked explicit org policies.
  if (!shortened && !repairingPlatform) return {};
  if (!confirmed)
    throw new ApiError(
      "retention.confirmation_required",
      repairingPlatform
        ? "Confirm this platform retention repair in web settings. Future sweeps will resume existing organization retention policies, expire eligible conversations and permanently delete eligible audit or usage details."
        : "Confirm this shorter retention period in web settings. Future sweeps will expire eligible conversations and permanently delete eligible audit or usage details.",
    );
  return {
    retentionShortening: {
      before,
      after,
      ...(repairingPlatform && { repairedPlatformPolicy: true }),
    },
  };
}
