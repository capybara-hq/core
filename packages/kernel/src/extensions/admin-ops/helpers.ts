import { extensionPointRefs, type PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import semver from "semver";
import { EMPTY_EXTENSION_SCHEMA_COMMENT } from "../../db/extension-login-provisioner.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { pluginSchemaName } from "../../db/plugin-schema-name.js";
import { ApiError } from "../../errors.js";
import { EXTENSION_EFFECT_HANDOFF } from "../../infra/database/extension-handoff.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import type { AdminExtensionView } from "../permission-view.js";
import type { RevisionGrant } from "../revision-grants.js";
import type { RevisionReview } from "../revision-review.js";
import type { ExtensionOpsOwner } from "./types.js";

/**
 * Builds the in-memory `RevisionGrant` representation of a freshly verified and acknowledged
 * {@link RevisionReview} whose DB row is written immediately after `ops.install` commits.
 */
export function pendingGrantFromReview(review: RevisionReview): RevisionGrant {
  const purposes = review.display.rows.map(({ key, zh, en }) => ({ key, zh, en }));
  return {
    revision: { ...review.revision },
    generation: 0,
    keys: purposes.map((p) => p.key),
    purposes,
    purposesDigest: "",
    realms: review.display.execution.realms,
    reviewHash: review.hash,
    approvalScope: review.display.approvalScope,
    source: "review",
    authority: review.display.authority,
    publisher: review.publisher.evidence === "verified" ? review.publisher.identity : null,
    publisherEvidence: review.publisher.evidence,
    continuedFrom: null,
    state: "approved",
    revokedByKeys: false,
    disabledKeys: [],
    retiredKeys: [],
    retiredForcing: {},
    approvedBy: null,
    approvedAt: new Date(0),
    stateChangedBy: null,
    stateChangedAt: null,
  };
}

/**
 * Degraded admin view returned when building the post-commit view fails (same shape as an
 * unreadable package in the admin list: status failed, empty permissions, with `error`).
 */
export function fallbackView(
  name: string,
  known: { version: string; sha256: string; state: "enabled" | "disabled" | undefined },
  err: unknown,
): AdminExtensionView {
  return {
    name,
    // the degraded item reads nothing more (the read that failed may be the database)
    displayName: null,
    version: known.version,
    source: "install",
    provides: [],
    sha256: known.sha256,
    status: "failed",
    desired:
      known.state === undefined
        ? null
        : { version: known.version, sha256: known.sha256, state: known.state },
    replicas: [],
    serving: "unknown",
    permissions: [],
    added: [],
    addedItems: [],
    removed: [],
    reviewHash: "",
    sensitive: false,
    warnings: [],
    configurable: false,
    configValid: true,
    removable: true,
    required: false,
    scope: null,
    enabledOrgs: 0,
    builtin: false,
    canonicalItemId: null,
    sourceItemIds: [],
    installSource: null,
    uiDropped: [],
    client: null,
    clientReports: [],
    error: `the change was saved, but its current status cannot be read: ${err instanceof Error ? err.message : String(err)}`,
  };
}

/** Retained grant history, deployment or org config, or the extension schema reserve its name. */
export async function hasRetainedData(db: KernelSchemaDb, name: string): Promise<boolean> {
  return asPlatform("whether any org kept config for a plugin", async () => {
    const schema = await sql<{
      x: number;
    }>`SELECT 1 AS x FROM pg_catalog.pg_namespace n
      WHERE n.nspname = ${pluginSchemaName(name)} AND (
        pg_catalog.obj_description(n.oid, 'pg_namespace') IS DISTINCT FROM ${EMPTY_EXTENSION_SCHEMA_COMMENT}
        OR EXISTS (
          SELECT FROM pg_catalog.pg_depend d
          WHERE d.refclassid = 'pg_catalog.pg_namespace'::regclass AND d.refobjid = n.oid
            AND d.deptype = 'n'
            AND NOT EXISTS (
              SELECT FROM pg_catalog.pg_class c
              WHERE d.classid = 'pg_catalog.pg_class'::regclass AND c.oid = d.objid
                AND c.relname = ${EXTENSION_EFFECT_HANDOFF} AND c.relkind = 'r'
                AND c.relowner <> n.nspowner
            )
        )
      )`.execute(db);
    if (schema.rows.length > 0) return true;
    // org-filter: whether any org kept config for the plugin name (a deployment-wide existence check)
    const hit = await db
      .selectFrom("extension_revision_grants")
      .select(sql<number>`1`.as("x"))
      .where("plugin", "=", name)
      .union(
        db
          .selectFrom("extension_deployment_configs")
          .select(sql<number>`1`.as("x"))
          .where("plugin", "=", name),
      )
      .union(
        db
          .selectFrom("component_org_switches")
          .select(sql<number>`1`.as("x"))
          .where("kind", "=", "extension")
          .where("component_id", "=", name),
      )
      .union(
        db
          .selectFrom("extension_org_overrides")
          .select(sql<number>`1`.as("x"))
          .where("plugin", "=", name),
      )
      .limit(1)
      .executeTakeFirst();
    return hit !== undefined;
  });
}

export const requiredError = (name: string) =>
  new ApiError(
    "extension.required",
    `Extension ${name} is required by this deployment (a bootstrap plugin): it is enabled in every organization and cannot be disabled or uninstalled; a super admin can upgrade it`,
  );

export const notFoundError = (name: string) =>
  new ApiError("extension.not_found", `Extension ${name} is not installed in this deployment`);

/** Returns true when `to` is older than `from` (non-semver versions do not count as downgrades). */
export const isDowngrade = (to: string, from: string): boolean =>
  semver.valid(to) !== null && semver.valid(from) !== null && semver.lt(to, from);

/** The extension points a stored package's reviewed manifest provides. */
export function providesOf(section: unknown): string[] {
  return extensionPointRefs((section as PluginExtensionSection | null)?.manifest?.provides ?? []);
}

/** The audit detail of an owner's operation. */
export function ownerDetail(owner: ExtensionOpsOwner | undefined): Record<string, unknown> {
  if (owner === undefined) return {};
  return { ownerOrgId: owner.orgId, ...(owner.rollback === true && { rollback: true }) };
}

/** Resolves the effective installation source for the selected package and catalog revision. */
export function resolveInstallSource(
  bootstrap: true | undefined,
  catalogRevision: { source: string } | undefined,
  pkgSource: "npm" | "file" | "catalog" | "bootstrap",
): "bootstrap" | "catalog" | "npm" | "file" {
  if (bootstrap || catalogRevision?.source === "bootstrap") return "bootstrap";
  if (catalogRevision) return "catalog";
  if (pkgSource === "npm") return "npm";
  return "file";
}
