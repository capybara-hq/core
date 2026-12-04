/**
 * The switch a point-of-use enable request asks the org admins to turn on, and the picker subject
 * it was resolved from (org-usable spec 2026-12-02, `catalog_requests.detail.target`). Pure types
 * and functions: the route schemas import this file.
 */

/** What a member points at in a picker, and what an enable request targets. */
export const ENABLE_TARGET_KINDS = [
  "plugin",
  "extension",
  "skill",
  "agent_template",
  "connector_template",
  "connector",
  "model",
] as const;

export type EnableTargetKind = (typeof ENABLE_TARGET_KINDS)[number];

/**
 * A subject or a target: a plugin's catalog item id, an extension's name, a platform component's
 * id, an org connector's id, or a model's canonical id ({@link encodeModelId}).
 */
export interface EnableTarget {
  kind: EnableTargetKind;
  id: string;
}

/** The longest provider or model name a model id carries (the disabled-list routes' bound). */
export const MODEL_NAME_MAX = 200;

/** The longest subject id (a model id is the longest: two names in a JSON array). */
export const ENABLE_SUBJECT_ID_MAX = 512;

/**
 * A model's id in a request: the canonical JSON tuple `["<provider>","<model>"]` (no spaces), so a
 * provider and model name containing any separator can never collide with another pair.
 */
export function encodeModelId(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

/**
 * The provider and model of a canonical model id, or null when `id` is not one: not JSON, not an
 * array of exactly two non-empty strings of at most {@link MODEL_NAME_MAX} characters, or not in
 * the canonical form {@link encodeModelId} writes.
 */
export function decodeModelId(id: string): { provider: string; model: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(id);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const [provider, model] = parsed as unknown[];
  if (typeof provider !== "string" || typeof model !== "string") return null;
  if (provider.length === 0 || model.length === 0) return null;
  if (provider.length > MODEL_NAME_MAX || model.length > MODEL_NAME_MAX) return null;
  if (encodeModelId(provider, model) !== id) return null;
  return { provider, model };
}

/** A map key for a subject or target. */
export const targetKey = (t: EnableTarget): string => `${t.kind}\u0000${t.id}`;

export const sameTarget = (a: EnableTarget, b: EnableTarget): boolean =>
  a.kind === b.kind && a.id === b.id;

/**
 * An `enable` request's `detail` (0233): `target`, the switch an approval turns on; `subject`, what
 * the member pointed at (equal to `target` when the subject is its own switch; legacy rows have
 * none and count as their target); `bundle`, the plugin an extension or component target needs
 * on (switching that plugin off makes the request stale); `cancelReason`, set when a switch change
 * cancelled the pending request; `followers`, other members who asked for the same switch, each
 * with their own subject and, once settled, their own outcome (they get their own notice);
 * `dismissedBy`, the followers who dismissed that notice.
 */
export interface EnableRequestDetail {
  target: EnableTarget;
  subject?: EnableTarget;
  bundle?: string | null;
  cancelReason?: "target_changed";
  followers?: EnableFollower[];
  dismissedBy?: string[];
}

/** Another member who asked for the same switch, with what they pointed at. */
export interface EnableFollower {
  accountId: string;
  subject: EnableTarget;
  /** Set when the request is settled: whether their own subject is usable now. */
  outcome?: "approved" | "target_changed";
}

const asTarget = (t: unknown): EnableTarget | undefined => {
  const x = t as Partial<EnableTarget> | null | undefined;
  return x && typeof x.id === "string" && ENABLE_TARGET_KINDS.includes(x.kind as never)
    ? { kind: x.kind as EnableTarget["kind"], id: x.id }
    : undefined;
};

/** Reads an `enable` request's detail; null when it carries no valid target. */
export function readEnableDetail(detail: unknown): EnableRequestDetail | null {
  const d = detail as Partial<EnableRequestDetail> | null | undefined;
  const t = d?.target;
  if (!t || typeof t.id !== "string" || !ENABLE_TARGET_KINDS.includes(t.kind)) return null;
  const s = d.subject;
  return {
    target: { kind: t.kind, id: t.id },
    ...(s && typeof s.id === "string" && ENABLE_TARGET_KINDS.includes(s.kind)
      ? { subject: { kind: s.kind, id: s.id } }
      : {}),
    bundle: typeof d.bundle === "string" ? d.bundle : null,
    ...(d.cancelReason === "target_changed" && { cancelReason: "target_changed" as const }),
    followers: (Array.isArray(d.followers) ? d.followers : []).flatMap((f): EnableFollower[] => {
      const subject = asTarget(f?.subject);
      if (typeof f?.accountId !== "string" || subject === undefined) return [];
      return [
        {
          accountId: f.accountId,
          subject,
          ...((f.outcome === "approved" || f.outcome === "target_changed") && {
            outcome: f.outcome,
          }),
        },
      ];
    }),
    dismissedBy: Array.isArray(d.dismissedBy)
      ? d.dismissedBy.filter((a): a is string => typeof a === "string")
      : [],
  };
}
