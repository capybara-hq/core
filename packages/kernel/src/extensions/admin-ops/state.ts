import type { PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { oweDeployedExtensionSync } from "../../catalog/effect-work.js";
import { OFFICIAL_MARKETPLACE_ID } from "../../catalog/publisher-policy.js";
import { oweHostServicesStop } from "../../device-access/host-service-stop.js";
import { revokeSiteGrantsOfExtensionEverywhere } from "../../device-access/site-grants.js";
import { assertWithdrawalComplete } from "../../devices/withdrawal-fence.js";
import { ApiError } from "../../errors.js";
import { afterCommit } from "../../infra/database/after-commit.js";
import { publishPlatformCapabilities } from "../../invalidation/audiences.js";
import type { LoadedBootstrapManifest } from "../bootstrap-extra.js";
import type { AdminExtensionView } from "../permission-view.js";
import { notFoundError, ownerDetail, providesOf, requiredError } from "./helpers.js";
import type { ExtensionAdminOpsHost } from "./host.js";
import type {
  EnableOptions,
  ExtensionOpsOwner,
  LockedInstallRow,
  WriteStateInput,
} from "./types.js";

async function preloadEnableAdmissionData(
  host: ExtensionAdminOpsHost,
  name: string,
  enableOpts: EnableOptions | undefined,
): Promise<{
  preloadedSha?: string | undefined;
  preloadedBytes?: { sha256: string; bytes: Uint8Array } | undefined;
  preloadedManifest?: LoadedBootstrapManifest | undefined;
}> {
  // Preload package bytes and bootstrap manifest outside the transaction only when trust
  // admission needs them, so no storage or filesystem I/O runs inside `@Transactional()` and
  // a missing/invalid `bootstrap.extraManifest` never breaks non-bootstrap enables.
  const current = await host.db
    .selectFrom("extension_installs")
    .leftJoin("catalog_items", "catalog_items.id", "extension_installs.catalog_item_id")
    .select([
      "extension_installs.sha256",
      "extension_installs.source",
      "extension_installs.desired_state",
      "catalog_items.marketplace_id",
    ])
    .where("extension_installs.name", "=", name)
    .executeTakeFirst();
  if (!current || current.desired_state === "enabled") return {};
  const preloadedManifest =
    current.source === "bootstrap"
      ? await host.bootstrapManifest(enableOpts?.bootstrapManifest)
      : undefined;
  const needsBytes =
    current.source === "bootstrap" ||
    (current.source === "catalog" && current.marketplace_id === OFFICIAL_MARKETPLACE_ID);
  const preloadedBytes = needsBytes
    ? { sha256: current.sha256, bytes: await host.blobs.get(current.sha256) }
    : undefined;
  return { preloadedSha: current.sha256, preloadedBytes, preloadedManifest };
}

export async function setExtensionState(
  host: ExtensionAdminOpsHost,
  name: string,
  state: "enabled" | "disabled",
  actor: string | null,
  actorTokenId: string | undefined,
  owner?: ExtensionOpsOwner,
  auditDetail?: Record<string, unknown>,
  enableOpts?: EnableOptions,
): Promise<AdminExtensionView> {
  host.assertInstallable(name);
  const preloaded =
    state === "enabled" ? await preloadEnableAdmissionData(host, name, enableOpts) : {};
  const result = await host.writeState({
    name,
    state,
    actor,
    actorTokenId,
    owner,
    auditDetail,
    enableOpts,
    ...preloaded,
  });
  return host.viewAfterCommit(name, {
    version: result.row.version,
    sha256: result.row.sha256,
    state,
  });
}

export async function writeExtensionStateIn(
  host: ExtensionAdminOpsHost,
  input: WriteStateInput,
): Promise<{ row: LockedInstallRow; changed: boolean }> {
  const {
    name,
    state,
    actor,
    actorTokenId,
    owner,
    auditDetail,
    enableOpts,
    preloadedSha,
    preloadedBytes,
    preloadedManifest,
  } = input;
  const db = host.db;
  await host.authorize(actor, owner);
  const row = await host.lockRow(name);
  if (!row) throw notFoundError(name);
  if (state === "disabled" && row.required) throw requiredError(name);
  if (row.desired_state === state) return { row, changed: false };
  if (state === "enabled") {
    await assertWithdrawalComplete(db, name);
    if (preloadedSha !== undefined && preloadedSha !== row.sha256) {
      throw new ApiError(
        "conflict",
        `Extension ${name} changed while checking trust admission; retry the operation`,
      );
    }
    await host.assertRevisionAdmitted({
      name,
      sha256: row.sha256,
      version: row.version,
      source: row.source,
      required: row.required,
      migratedSha: row.migrated_sha,
      sha512: row.sha512,
      catalogItemId: row.catalog_item_id,
      blobStore: row.blob_store,
      section: row.section as PluginExtensionSection,
      lookupCatalogRevision: row.source === "catalog",
      preloadedBytes,
      preloadedManifest,
      verifiedEvidence: enableOpts?.verifiedEvidence,
      enforceIsolatedSection: false,
    });
    await host.singleProvider.assertFree(name, providesOf(row.section));
  }
  await db
    .updateTable("extension_installs")
    .set({
      desired_state: state,
      // When it became enabled: the earliest enabled of two providers of a single-provider point
      // is the one replicas load (only state left from before a second enable was refused)
      enabled_at: state === "enabled" ? (sql<Date>`now()` as unknown as Date) : null,
      updated_by: actor,
      updated_at: sql<Date>`now()` as unknown as Date,
    })
    .where("name", "=", name)
    .execute();
  // switched on or off for the whole platform: every org's members refetch
  publishPlatformCapabilities(host.hints);
  // its database login follows: an enabled extension keeps its grant
  await host.dbLogins.desire(name, state === "enabled" ? "active" : "disabled");
  if (state === "disabled") {
    await revokeSiteGrantsOfExtensionEverywhere(db, name);
    // its host services stop on every machine that runs one (local agents spec, call 5)
    await oweHostServicesStop(
      db,
      host.outbox,
      { extension: name },
      "an extension disabled on the deployment",
    );
  }
  await host.audit(
    actor,
    actorTokenId,
    state === "enabled" ? "extension.enabled" : "extension.disabled",
    name,
    row.version,
    row.sha256,
    { ...ownerDetail(owner), ...auditDetail },
  );
  afterCommit(() => host.notify(name, state === "disabled"));
  // The enable is the deploy: it owes its plugin's scope sync, which installs it where its scope
  // wants it on (a replica that has not loaded it yet retries)
  if (state === "enabled") await oweDeployedExtensionSync(host.outbox, db, name);
  return { row, changed: true };
}

export async function writeExtensionUninstallIn(
  host: ExtensionAdminOpsHost,
  name: string,
  actor: string | null,
  actorTokenId: string | undefined,
  owner: ExtensionOpsOwner | undefined,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  const db = host.db;
  await host.authorize(actor, owner);
  const row = await host.lockRow(name);
  if (!row) throw notFoundError(name);
  if (row.required) throw requiredError(name);
  if (row.desired_state !== "disabled") {
    throw new ApiError(
      "extension.not_disabled",
      `Extension ${name} is enabled; disable it before uninstalling`,
    );
  }
  await db.deleteFrom("extension_installs").where("name", "=", name).execute();
  // the data stays, so the login stays too, without LOGIN
  await host.dbLogins.desire(name, "disabled");
  // Delete catalog source links with the install row so a later non-catalog reinstall is not
  // constrained by stale source policy (T26 ruling).
  await db.deleteFrom("extension_catalog_sources").where("plugin", "=", name).execute();
  await host.audit(actor, actorTokenId, "extension.uninstalled", name, row.version, row.sha256, {
    ...ownerDetail(owner),
    ...auditDetail,
  });
  afterCommit(() => host.notify(name, true));
}
