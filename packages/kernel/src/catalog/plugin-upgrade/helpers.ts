import { createHash } from "node:crypto";
import type { ConnectorTemplateFile } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import type { RevisionReview } from "../../extensions/revision-review.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import { type CatalogVersionFiles, skillFilesDigest } from "../catalog-content.js";
import type { ComponentKind } from "../component-state.js";
import type {
  ConnectorChange,
  ExtensionStep,
  PlatformUpdateComponent,
  PlatformUpdateConnectorOrg,
  PlatformUpdatePreview,
  UpdateDiff,
  VersionRow,
} from "./types.js";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const KIND_ORDER: Record<ComponentKind, number> = {
  skill: 0,
  agent_template: 1,
  connector_template: 2,
  theme: 3,
};

export const PLATFORM_COMPONENT_TABLE: Record<
  ComponentKind,
  | "platform_skills"
  | "platform_agent_templates"
  | "platform_themes"
  | "platform_connector_templates"
> = {
  skill: "platform_skills",
  agent_template: "platform_agent_templates",
  theme: "platform_themes",
  connector_template: "platform_connector_templates",
};

/** How long one update holds its item (renewed while it runs). */
export const UPDATE_LOCK_TTL_MS = 60_000;

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export const itemNotFound = () => new ApiError("catalog.item_not_found", "Catalog item not found");

export const stale = () =>
  new ApiError(
    "plugin.upgrade_stale",
    "The update preview is out of date (the catalog version, the platform components, a pin or a connector changed); preview the update again",
  );

export const ackInvalid = (why: string) =>
  new ApiError(
    "plugin.full_access_ack_invalid",
    `The full-access acknowledgement does not match this update: ${why}; preview it again`,
    [{ reason: why }],
  );

export const targetInvalid = (message: string, details?: unknown[]) =>
  new ApiError("plugin.upgrade_target_invalid", message, details);

/** A version an org uploaded that was never applied (P3-37, P3-52). */
export const notApplied = (name: string, version: string) =>
  targetInvalid(
    `Version ${version} of plugin ${name} was uploaded by an organization and never applied or confirmed (or was rejected); the generic update cannot apply it`,
    [{ reason: "org_version_not_applied", version }],
  );

/** The digest of all files of a catalog version. */
export const filesDigest = (row: CatalogVersionFiles): string =>
  skillFilesDigest(row.files.map((f) => ({ path: f.path, sha256: f.sha256 })));

export const shippedOff = (f: ConnectorTemplateFile): boolean => f.defaultEnabled === false;

export function reviewNeedsApproval(
  review: Pick<RevisionReview, "blocked" | "consent"> | undefined,
): boolean {
  return review === undefined || review.blocked !== undefined || review.consent.kind === "review";
}

/** The preview of a diff (without `guideChanges`, which reads PG). */
export function previewOf(d: UpdateDiff): Omit<PlatformUpdatePreview, "guideChanges"> {
  return {
    itemId: d.itemId,
    name: d.name,
    from: d.from,
    to: d.to.version,
    components: d.components,
    extension: extensionView(d.extension),
    connectorOrgs: d.connectorOrgs,
    scopeInstalls: d.scopeInstalls,
    ...(d.themes !== undefined && { themes: d.themes }),
    diffHash: d.diffHash,
  };
}

/** The extension step as the preview and the result show it. */
export function extensionView(
  e: ExtensionStep | null,
  canNeedApproval = true,
): PlatformUpdatePreview["extension"] {
  return (
    e && { from: e.from, to: e.to, orgs: e.orgs, needsApproval: canNeedApproval && e.needsApproval }
  );
}

/** Computes the canonical `diffHash` for an update preview/confirm match. */
export function computeDiffHash(params: {
  itemId: string;
  from: string | null;
  to: VersionRow;
  extension: ExtensionStep | null;
  components: PlatformUpdateComponent[];
  connectors: ConnectorChange[];
  connectorOrgs: PlatformUpdateConnectorOrg[];
  scopeInstalls: PlatformUpdatePreview["scopeInstalls"];
  themes: UpdateDiff["themes"];
}): string {
  const {
    itemId,
    from,
    to,
    extension,
    components,
    connectors,
    connectorOrgs,
    scopeInstalls,
    themes,
  } = params;
  return sha256(
    canonicalJson({
      itemId,
      from,
      to: to.version,
      manifest: to.manifest,
      files: filesDigest(to),
      // `needsApproval` is shown only: it does not change what the confirm does
      extension: extension && {
        from: extension.from,
        to: extension.to,
        orgs: extension.orgs,
        sha256: extension.sha256,
      },
      components,
      connectors: connectors.map((c) => ({
        id: c.id,
        endpoint: c.endpoint,
        reset: c.credentialsReset,
      })),
      connectorOrgs,
      // by org and failing state: an org's name or failure message changes nothing it does
      scopeInstalls: scopeInstalls.map((o) => ({ orgId: o.orgId, failing: o.failing === true })),
      // only when present: a diff without themes keeps the hash it had before themes
      ...(themes !== undefined && { themes }),
    }),
  );
}
