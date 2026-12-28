import type { PersonRef } from "../people";
import type { LocalizedName } from "./types";

const enc = encodeURIComponent;

/** What a request asks for (kernel `CatalogRequestKind`). */
export type CatalogRequestKind = "access" | "import" | "enable" | "connector_setup";

/**
 * One connector a `connector_setup` request still needs (kernel `SetupRequestConnector`, ruling
 * P4-7): `key` is the bind route's key; `source` the platform connector template (its id and
 * display name) or the protocol, endpoint and tools a custom connector must offer.
 */
export interface SetupRequestConnector {
  key: string;
  label: string;
  kind: "template" | "needs";
  source:
    | { template: { id: string; displayName: LocalizedName | null } }
    | { needs: { protocol: "mcp" | "openapi"; endpoint: string; tools: string[] } };
  /** The tools the agent takes once bound; null = all. */
  tools: string[] | null;
  /** Tool names with a tightened policy. */
  policies: string[];
}

/** What an enable request points at and targets: a picker subject or a switch. */
export interface EnableTarget {
  kind:
    | "plugin"
    | "extension"
    | "skill"
    | "agent_template"
    | "connector_template"
    | "connector"
    | "model";
  /** A model's id is the JSON tuple `["<provider>","<model>"]`. */
  id: string;
}

/** The `enable` fields of a {@link CatalogRequest}. */
export interface EnableRequestInfo {
  target: EnableTarget;
  subject: EnableTarget;
  name: string | null;
  displayName: LocalizedName | null;
  cancelReason: "target_changed" | null;
}

/** A catalog request (kernel `CatalogRequestView`). */
export interface CatalogRequest {
  id: string;
  orgId: string;
  orgName: string;
  kind: CatalogRequestKind;
  /** null for an `import` request until its confirm writes the item. */
  item: { id: string; name: string; displayName: LocalizedName | null } | null;
  /** The marketplace entry of an `import` request. */
  entry: { marketplaceId: string | null; name: string; version: string | null } | null;
  status: "pending" | "approved" | "rejected" | "cancelled";
  note: string;
  /** The optional reason of a rejection. */
  reason: string | null;
  requestedBy: string | null;
  requestedByName: string | null;
  requestedByAvatarUrl: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  /** The prepared import of an approved `import` request that is not confirmed yet. */
  stagingId: string | null;
  /** A `connector_setup` request's agent (null for the other kinds). */
  agent: { id: string; name: string; deleted: boolean } | null;
  /** A `connector_setup` request's remaining connectors (`[]` once closed; null otherwise). */
  connectors?: SetupRequestConnector[] | null;
  /**
   * An `enable` request's switch (`target`), what the member pointed at (`subject`), the target's
   * name and display name, and `cancelReason: "target_changed"` once a switch change cancelled it
   * (the member asks again). Null for other kinds.
   */
  enable?: EnableRequestInfo | null;
  createdAt: string;
}

/**
 * A model as a request subject: its id the canonical JSON tuple the kernel writes
 * (`encodeModelId`: `["<provider>","<model>"]`, no spaces).
 */
export const modelSubject = (provider: string, model: string): EnableTarget => ({
  kind: "model",
  id: JSON.stringify([provider, model]),
});

/**
 * Where a member uses what an enable request pointed at (its picker), for the decision notice's
 * link: the new conversation's model picker, the connectors, the skills; an agent template's page
 * only once approved (the kernel answers 404 for a template that is not usable), else the templates
 * tab, where its card carries the ask; null for a subject that has no member page (a plugin or an
 * extension).
 */
export function enableSubjectHref(
  subject: EnableTarget,
  status: CatalogRequest["status"],
): string | null {
  switch (subject.kind) {
    case "model":
      return "/";
    case "connector":
    case "connector_template":
      return "/connectors";
    case "agent_template":
      return status === "approved"
        ? `/agents/templates/${enc(subject.id)}`
        : "/agents?tab=templates";
    case "skill":
      return "/skills";
    default:
      return null;
  }
}

/** A `connector_setup` request (ruling P4-7): `item` and `entry` are null, `agent` is set. */
export const isSetupRequest = (r: Pick<CatalogRequest, "kind">): boolean =>
  r.kind === "connector_setup";

/** The decision body of a request: approve, or reject with an optional reason. */
export interface RequestDecision {
  approve: boolean;
  reason?: string;
}

/**
 * What a request is about: its catalog item, or (an `import` request before its confirm) the
 * marketplace entry's name, or (an enable request for a switch other than a plugin) the target's
 * name; `id` is null while there is no item to link to.
 */
export const requestSubject = (
  r: Pick<CatalogRequest, "item" | "entry" | "enable">,
): { id: string | null; name: string; displayName: LocalizedName | null } =>
  r.item ?? {
    id: null,
    name: r.entry?.name ?? r.enable?.name ?? "—",
    displayName: r.enable?.displayName ?? null,
  };

/** The version a request names (an `import` request's entry), null when it names none. */
export const requestVersion = (r: Pick<CatalogRequest, "entry">): string | null =>
  r.entry?.version ?? null;

/**
 * The requester as a person; null (drawn as "Former member") once the account no longer exists:
 * the kernel then names no one, and a raw account id is never shown.
 */
export const requesterOf = (
  r: Pick<CatalogRequest, "requestedBy" | "requestedByName" | "requestedByAvatarUrl">,
): PersonRef | null =>
  r.requestedByName === null
    ? null
    : { id: r.requestedBy ?? "", name: r.requestedByName, avatarUrl: r.requestedByAvatarUrl };
