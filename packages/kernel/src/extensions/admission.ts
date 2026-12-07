import { type ExtensionManifest, OBJECT_STORE_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import {
  type RevisionDecision,
  type RevisionGrantStatus,
  revisionDecisionDetail,
} from "./revision-approvals.js";

/**
 * An extension not admitted this time (one item of `ExtensionHost.pending()` /
 * `capybara extensions review`).
 * reason: grant = its revision has no serving grant of its own ({@link PendingExtension.status} says
 * why, {@link PendingExtension.detail} what to do); dependency = its own grant serves, but an
 * extension point it `requires` is provided only by extensions that are not admitted (or not loaded
 * because of that); the same when it declares `permissions.storage` and `object-store@1` has no
 * provider that will load (providers may be empty); conflict = see {@link PendingExtension.conflicts}.
 */
export interface PendingExtension {
  plugin: string;
  version: string;
  reason: "grant" | "dependency" | "conflict";
  /** When reason is grant: the revision's grant status. */
  status?: RevisionGrantStatus;
  /** When reason is grant: what is missing and what clears it (English, actionable). */
  detail?: string;
  /**
   * When reason is dependency: the extension points blocking it and their providers (only providers
   * that are not loading; empty when there is no provider at all).
   */
  blockedBy?: { extensionPoint: string; providers: string[] }[];
  /**
   * When reason is conflict (an installed extension, not an approval matter): the single-provider
   * extension points it provides that other extensions already provide, and those providers. It
   * loads once they are disabled or uninstalled.
   */
  conflicts?: { extensionPoint: string; providers: string[] }[];
}

/** {@link planAdmission}'s conclusion for one extension. */
export type ApprovalDecision =
  | { plugin: string; action: "load" }
  | { plugin: string; action: "pending"; pending: PendingExtension };

/** Whether a revision is admitted by its grant, and why not (what {@link planAdmission} reads). */
export type AdmissionGrant = Pick<RevisionDecision, "status" | "wouldServe"> & {
  /** Shown when it is not admitted ({@link revisionDecisionDetail}). */
  detail?: string;
};

/** The {@link AdmissionGrant} of a revision decision. */
export function admissionGrantOf(d: RevisionDecision): AdmissionGrant {
  return {
    status: d.status,
    wouldServe: d.wouldServe,
    ...(!d.wouldServe && { detail: revisionDecisionDetail(d) }),
  };
}

/** An extension that already runs on this replica: its admission stands. */
export const SERVING: AdmissionGrant = { status: "granted", wouldServe: true };

/**
 * Admission in dependency topological order (`ordered`), each revision by its own grant
 * (`grants`, from `revisionDecision`; a missing entry is not admitted):
 * - a revision whose grant does not serve it → pending (reason grant, with its status);
 * - a `requires` extension point whose providers are all not admitted → pending as well (reason
 *   dependency); `optional` is not affected;
 * - `permissions.storage` while `object-store@1` has no provider, or none that is admitted →
 *   pending (reason dependency).
 * There is no automatic approval here (`extensionPermissions.autoApprove` records `auto` grants
 * before) and no older-version rule: a rollback is admitted only under its own grant.
 */
export function planAdmission(
  ordered: ExtensionManifest[],
  grants: ReadonlyMap<string, AdmissionGrant>,
): ApprovalDecision[] {
  const skipped = new Set<string>();
  const out: ApprovalDecision[] = [];
  for (const m of ordered) {
    const grant = grants.get(m.name);
    if (!grant?.wouldServe) {
      skipped.add(m.name);
      out.push({
        plugin: m.name,
        action: "pending",
        pending: {
          plugin: m.name,
          version: m.version,
          reason: "grant",
          status: grant?.status ?? "missing_grant",
          detail: grant?.detail ?? `${m.name}@${m.version} has no live grant of its own`,
        },
      });
      continue;
    }
    const blockedBy: { extensionPoint: string; providers: string[] }[] = [];
    for (const cap of m.requires ?? []) {
      const providers = ordered.filter((p) => p.provides.includes(cap)).map((p) => p.name);
      if (providers.length > 0 && providers.every((p) => skipped.has(p))) {
        blockedBy.push({ extensionPoint: cap, providers });
      }
    }
    if (m.permissions?.storage) {
      const providers = ordered
        .filter((p) => p !== m && p.provides.includes(OBJECT_STORE_EXTENSION_POINT))
        .map((p) => p.name);
      if (providers.every((p) => skipped.has(p))) {
        blockedBy.push({ extensionPoint: OBJECT_STORE_EXTENSION_POINT, providers });
      }
    }
    if (blockedBy.length > 0) {
      skipped.add(m.name);
      out.push({
        plugin: m.name,
        action: "pending",
        pending: { plugin: m.name, version: m.version, reason: "dependency", blockedBy },
      });
      continue;
    }
    out.push({ plugin: m.name, action: "load" });
  }
  return out;
}
