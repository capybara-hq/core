import type { LocalizedName } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { AgentDefinition } from "../../agents/definition.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { avatarColumns, personAvatarUrl } from "../../identity/account-avatar.js";
import { readEnableDetail, targetKey } from "../enable-targets.js";
import type {
  CatalogRequestKind,
  CatalogRequestStatus,
  CatalogRequestView,
  EnableName,
  EnableRequestView,
  RequestRow,
  SetupRequestConnector,
} from "./types.js";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Keeps an `in` list non-empty. */
export const NIL_UUID = "00000000-0000-0000-0000-000000000000";

/** The org-level kinds (decided by the org admins). */
export const ORG_KINDS = ["enable", "connector_setup"] as const;

/** The statuses a requester's inbox notice can have (the requester index's predicate). */
export const DECIDED_STATUSES: CatalogRequestStatus[] = ["approved", "rejected", "cancelled"];

/** The codes a resolution answers when the org cannot see the subject (it is hidden). */
export const NOT_FOUND_CODES: ReadonlySet<string> = new Set([
  "catalog.item_not_found",
  "extension.not_found",
  "component.not_found",
  "connector.not_found",
  "model.not_found",
]);

export const requestNotFound = () =>
  new ApiError("catalog.request_not_found", "Catalog request not found");

export const itemNotFound = () => new ApiError("catalog.item_not_found", "Catalog item not found");

export const itemDisabled = () =>
  new ApiError(
    "catalog.item_disabled",
    "This catalog item is disabled by the super admin and cannot be requested",
  );

export const alreadyDecided = () =>
  new ApiError("catalog.request_decided", "This request has already been decided");

export const pendingExists = () =>
  new ApiError(
    "catalog.request_pending",
    "This organization already has a pending request of this kind for it",
  );

export const enableStale = (why: string) =>
  new ApiError(
    "catalog.request_stale",
    `What this request asks for has changed (${why}); it was cancelled and the member can ask again for what is needed now`,
  );

/** A unique violation (the partial index of pending requests). */
export const isUniqueViolation = (e: unknown) =>
  typeof e === "object" && e !== null && (e as { code?: unknown }).code === "23505";

/**
 * The requests a requester sees decided in the inbox: approved, rejected, and enable requests a
 * switch change cancelled (`cancelReason: "target_changed"`: they ask again for what is needed).
 */
export function decidedForRequester(status: "status" | "r.status", detail: "detail" | "r.detail") {
  return sql<boolean>`(${sql.ref(status)} IN ('approved', 'rejected') OR (${sql.ref(status)} = 'cancelled' AND ${sql.ref(detail)} ->> 'cancelReason' = 'target_changed'))`;
}

export function buildBaseRequestQuery(db: KernelSchemaDb) {
  return (
    db
      .selectFrom("catalog_requests as r")
      .leftJoin("catalog_items as i", "i.id", "r.item_id")
      .innerJoin("orgs as o", "o.id", "r.org_id")
      .leftJoin("accounts as a", "a.id", "r.requested_by")
      // a connector_setup request's agent and its current version (name, pending connectors)
      .leftJoin("agents as ag", "ag.id", "r.agent_id")
      .leftJoin("agent_versions as av", (j) =>
        j.onRef("av.agent_id", "=", "ag.id").onRef("av.version", "=", "ag.current_version"),
      )
      .select((eb) => [
        "r.agent_id",
        "r.pending_keys",
        "ag.deleted_at as agent_deleted_at",
        "av.definition as agent_definition",
        "r.id",
        "r.org_id",
        "o.name as org_name",
        "r.kind",
        "r.item_id",
        "i.name",
        "i.display_name",
        "r.marketplace_id",
        "r.entry_name",
        "r.entry_version",
        "r.status",
        "r.note",
        "r.reason",
        "r.requested_by",
        "a.display_name as requested_by_name",
        ...avatarColumns(eb, "a", "requester"),
        "r.decided_by",
        "r.decided_at",
        "r.staging_id",
        "r.detail",
        "r.created_at",
      ])
  );
}

/** The view fields of a `connector_setup` request (ruling P4-T6-5); null for other kinds. */
export function setupFields(
  r: {
    kind: CatalogRequestKind;
    agent_id: string | null;
    pending_keys: string[] | null;
    agent_deleted_at: Date | null;
    agent_definition: unknown;
  },
  templateNames: ReadonlyMap<string, LocalizedName | null>,
): Pick<CatalogRequestView, "agent" | "connectors"> {
  if (r.kind !== "connector_setup" || r.agent_id === null) return { agent: null, connectors: null };
  const def = (r.agent_definition ?? null) as Pick<
    AgentDefinition,
    "name" | "pendingConnectors"
  > | null;
  const pending = new Map((def?.pendingConnectors ?? []).map((c) => [c.key, c]));
  const connectors: SetupRequestConnector[] = [];
  for (const key of r.pending_keys ?? []) {
    const c = pending.get(key);
    if (c === undefined) continue;
    const src = c.source;
    connectors.push({
      key,
      label: c.label,
      kind: "template" in src ? "template" : "needs",
      source:
        "template" in src
          ? { template: { id: src.template, displayName: templateNames.get(src.template) ?? null } }
          : {
              needs: {
                protocol: src.needs.protocol,
                endpoint: src.needs.endpoint,
                tools: [...src.needs.tools],
              },
            },
      tools: c.tools !== undefined && c.tools.length > 0 ? [...c.tools] : null,
      // jsonb keeps no key order: sorted
      policies: Object.keys(c.policies ?? {}).sort(),
    });
  }
  return {
    agent: { id: r.agent_id, name: def?.name ?? "", deleted: r.agent_deleted_at !== null },
    connectors,
  };
}

/** The `enable` field of an `enable` request; null for other kinds. */
export function enableFields(
  r: { kind: CatalogRequestKind; detail: unknown },
  names: ReadonlyMap<string, EnableName>,
): EnableRequestView | null {
  if (r.kind !== "enable") return null;
  const d = readEnableDetail(r.detail);
  if (d === null) return null;
  const n = names.get(targetKey(d.target));
  return {
    target: d.target,
    subject: d.subject ?? d.target,
    name: n?.name ?? null,
    displayName: n?.displayName ?? null,
    cancelReason: d.cancelReason ?? null,
  };
}

/**
 * A request as `viewer` reads it. The requester sees it whole. Another member (a follower of an
 * enable request, or the member a duplicate ask returns it to) never sees the requester, their
 * note, the reason or the decider; a follower sees their own subject and, once settled, their
 * own outcome (approved, or cancelled with `target_changed`), never the requester's.
 */
export function personalize(
  view: CatalogRequestView,
  viewer: string,
  detail: unknown,
): CatalogRequestView {
  if (view.requestedBy === viewer) return view;
  const redacted: CatalogRequestView = {
    ...view,
    requestedBy: null,
    requestedByName: null,
    requestedByAvatarUrl: null,
    note: "",
    reason: null,
    decidedBy: null,
  };
  const follower =
    view.kind === "enable"
      ? readEnableDetail(detail)?.followers?.find((f) => f.accountId === viewer)
      : undefined;
  if (follower === undefined || redacted.enable === null) return redacted;
  const settled = follower.outcome !== undefined && view.status !== "rejected";
  let cancelReason = redacted.enable.cancelReason;
  if (settled) {
    cancelReason = follower.outcome === "target_changed" ? "target_changed" : null;
  }
  return {
    ...redacted,
    ...(settled && { status: follower.outcome === "approved" ? "approved" : "cancelled" }),
    enable: {
      ...redacted.enable,
      subject: follower.subject,
      cancelReason,
    },
  };
}

/** Sorts decided request views newest first, breaking ties by id ascending. */
export function compareDecidedViews(a: CatalogRequestView, b: CatalogRequestView): number {
  const aAt = a.decidedAt ?? "";
  const bAt = b.decidedAt ?? "";
  if (bAt < aAt) return -1;
  if (bAt > aAt) return 1;
  return a.id < b.id ? -1 : 1;
}

export function toView(
  r: RequestRow,
  templateNames: ReadonlyMap<string, LocalizedName | null>,
  enableNames: ReadonlyMap<string, EnableName> = new Map(),
): CatalogRequestView {
  return {
    id: r.id,
    orgId: r.org_id,
    orgName: r.org_name,
    kind: r.kind,
    item:
      r.item_id !== null && r.name !== null
        ? { id: r.item_id, name: r.name, displayName: r.display_name }
        : null,
    entry:
      r.entry_name !== null
        ? { marketplaceId: r.marketplace_id, name: r.entry_name, version: r.entry_version }
        : null,
    ...setupFields(r, templateNames),
    enable: enableFields(r, enableNames),
    status: r.status,
    note: r.note,
    reason: r.reason,
    requestedBy: r.requested_by,
    requestedByName: r.requested_by_name,
    requestedByAvatarUrl:
      r.requested_by === null ? null : personAvatarUrl(r, "requester", r.requested_by),
    decidedBy: r.decided_by,
    decidedAt: r.decided_at?.toISOString() ?? null,
    stagingId: r.status === "pending" ? r.staging_id : null,
    createdAt: r.created_at.toISOString(),
  };
}
