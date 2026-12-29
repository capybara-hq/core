"use client";

import { useTranslations } from "next-intl";
import {
  type ConfigNode,
  type Draft,
  type FieldMeta,
  type ItemDraft,
  type Segment,
  toDraft,
  within,
} from "../model";

export interface Ctx {
  meta: ReadonlyMap<string, FieldMeta>;
  disabled: boolean;
  /** The current value (item titles, keys). */
  value: unknown;
  /** Messages per node id: server issues, then client problems. */
  messages: Map<string, string>;
  /** Keys of the items added since the form opened. */
  fresh: Set<string>;
  /** A field was left (or picked): its missing-value message may show. */
  touch(segs: readonly Segment[]): void;
  /** Marks `segs` edited since the current server issues arrived. */
  markEdited(segs: readonly Segment[]): void;
}

/**
 * Sets a node's draft: a draft, or an update of the latest one. Every level composes updates
 * functionally, so a late call (an undo toast's restore) never rebuilds ancestors from an old
 * render and keeps the edits made since.
 */
export type DraftUpdate = Draft | ((prev: Draft) => Draft);
export type SetDraft = (next: DraftUpdate) => void;

export interface NodeProps {
  node: ConfigNode;
  draft: Draft;
  set: SetDraft;
  segs: Segment[];
  ctx: Ctx;
  /** The enclosing object's drafts (an item secret reads its item's key field). */
  itemFields?: Record<string, Draft>;
}

/** Marks `segs` edited (clearing stale server issues on it) before updating the draft. */
export const edit =
  (set: SetDraft, ctx: Ctx, segs: readonly Segment[]): SetDraft =>
  (u) => {
    ctx.markEdited(segs);
    set(u);
  };

export const apply = (u: DraftUpdate, prev: Draft): Draft =>
  typeof u === "function" ? u(prev) : u;

export const itemsOf = (d: Draft): ItemDraft[] => (d.t === "array" ? d.items : []);

export const fieldsOf = (draft: Draft): Record<string, Draft> =>
  draft.t === "object" ? draft.fields : {};

export function fieldOf(fields: Record<string, Draft>, key: string): Draft | undefined {
  return Object.hasOwn(fields, key) ? new Map(Object.entries(fields)).get(key) : undefined;
}

/** The setter of an object's child `c`, applied to the latest object draft. */
export const childSetter =
  (set: SetDraft, c: ConfigNode): SetDraft =>
  (u) =>
    set((prev) => {
      const fields = prev.t === "object" ? prev.fields : {};
      const cur = fieldOf(fields, c.key) ?? toDraft(c, undefined);
      return { t: "object", fields: { ...fields, [c.key]: apply(u, cur) } };
    });

export const hasMessageIn = (ctx: Ctx, id: string) =>
  [...ctx.messages.keys()].some((k) => within(k, id));

export const valueAt = (value: unknown, segs: readonly Segment[]): unknown => {
  let at = value;
  for (const s of segs) {
    if (typeof at !== "object" || at === null) return undefined;
    if (Array.isArray(at)) {
      at = typeof s === "number" ? at[s] : undefined;
    } else {
      at = new Map(Object.entries(at)).get(String(s));
    }
  }
  return at;
};

/** The node is its config field's own node (not a part of an array's items). */
export const isFieldRoot = (node: ConfigNode, segs: readonly Segment[]) =>
  segs.every((s) => typeof s === "string") && segs.join(".") === node.fieldPath;

/** Help line: the hint's help, the read-only source and the "applies immediately" note. */
export function useHelp(node: ConfigNode, segs: Segment[], ctx: Ctx): string | undefined {
  const t = useTranslations("configForm");
  const m = ctx.meta.get(node.fieldPath);
  const own = isFieldRoot(node, segs);
  const parts = [
    node.help,
    own && m?.readonly !== undefined ? t("readonly", { source: m.readonly }) : undefined,
    own && m?.readonly === undefined && m?.hot === true ? t("hot") : undefined,
    own && m?.readonly === undefined && m?.platform !== undefined ? t("platformSet") : undefined,
    own && m?.secretState !== undefined ? t(`secretState.${m.secretState}`) : undefined,
    own && m?.level !== undefined ? t(`level.${m.level}`) : undefined,
  ].filter((s): s is string => s !== undefined && s !== "");
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export const isLocked = (node: ConfigNode, ctx: Ctx) =>
  ctx.disabled || ctx.meta.get(node.fieldPath)?.readonly !== undefined;
