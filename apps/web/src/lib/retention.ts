import { ApiClientError } from "./api";

export interface OrgRetention {
  conversationDays: number | null;
  auditDays: number | null;
  usageDays: number | null;
}

export interface PlatformRetention extends OrgRetention {
  platformAuditDays: number | null;
}

export const ORG_RETENTION_FIELDS = ["conversationDays", "auditDays", "usageDays"] as const;
export const PLATFORM_RETENTION_FIELDS = [...ORG_RETENTION_FIELDS, "platformAuditDays"] as const;
export const RETENTION_MAX_DAYS = 2_000_000;
export const OFF_RETENTION: PlatformRetention = {
  conversationDays: null,
  auditDays: null,
  usageDays: null,
  platformAuditDays: null,
};

export type RetentionDraft<K extends keyof PlatformRetention> = Partial<Record<K, string>>;

/** Blank clears the field. Undefined signals invalid input. */
export function retentionDays(text: string): number | null | undefined {
  const value = text.trim();
  if (value === "") return null;
  const days = Number(value);
  return /^\d+$/.test(value) && days >= 1 && days <= RETENTION_MAX_DAYS ? days : undefined;
}

export function readRetentionDraft<K extends keyof PlatformRetention>(
  fields: readonly K[],
  saved: Partial<Record<K, number | null>> | undefined,
  draft: RetentionDraft<K> | undefined,
) {
  const patch: Partial<Record<K, number | null>> = {};
  let errors = 0;
  for (const field of fields) {
    const text = draft?.[field];
    if (text === undefined) continue;
    const value = retentionDays(text);
    if (value === (saved?.[field] ?? null)) continue;
    if (value === undefined) errors += 1;
    else patch[field] = value;
  }
  return { patch, errors };
}

export function retentionConfirmationRequired(error: unknown): boolean {
  return error instanceof ApiClientError && error.code === "retention.confirmation_required";
}
