import {
  effectiveCompact,
  type UiBlock,
  type UiOpen,
  type UiView,
  validateUiView,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { SetupObservation } from "../../device-access/person-handles.js";
import type { LoadedUiContribution } from "../../extensions/host.js";
import { keyOf, orderItems, type UiListEntry } from "../arrangement.js";
import {
  notFound,
  type UiArrangementSingleSlot,
  type UiContributionItem,
  type UiTarget,
} from "./types.js";

/** Snapshot the selected device before dispatch. The component cannot supply a review. */
export function setupObservation(
  t: UiTarget,
  entry: LoadedUiContribution,
  input: { actionId: string; payload?: unknown },
): SetupObservation | undefined {
  if (
    t.scope === "platform" ||
    t.fromSession !== true ||
    t.conversationId !== undefined ||
    t.agentId !== undefined ||
    entry.slot.id !== "org.page" ||
    entry.contribution.kind !== "component" ||
    entry.contribution.frame !== "page" ||
    input.actionId !== "setup" ||
    !isObj(input.payload) ||
    typeof input.payload.deviceId !== "string"
  )
    return;
  return { extension: t.plugin, deviceId: input.payload.deviceId, attempts: 0 };
}

const TOAST_MAX = 500;
/** At most this many query names in an action result's `invalidate`. */
const INVALIDATE_MAX = 50;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The card a `tool_result` of the conversation recorded for `callId`, or null (the inline-card
 * attestation of `UiViewsDeps.recordedCard`). Scans one conversation's tool results.
 */
// org-filter: callers verified conversationId belongs to the caller's org before loading the card
export async function recordedCard(
  db: KernelSchemaDb,
  conversationId: string,
  callId: string,
): Promise<{ plugin: string; view: string; key?: string } | null> {
  const row = await db
    .selectFrom("conversation_events")
    .select(sql<unknown>`payload->'card'`.as("card"))
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "tool_result")
    .where(sql<string>`payload->>'callId'`, "=", callId)
    .where(sql<boolean>`payload ? 'card'`)
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  const c = row?.card as { plugin?: unknown; view?: unknown; key?: unknown } | null | undefined;
  if (!c || typeof c.plugin !== "string" || typeof c.view !== "string") return null;
  return { plugin: c.plugin, view: c.view, ...(typeof c.key === "string" && { key: c.key }) };
}

/**
 * Drops open targets that name no `panel` of the extension (design spec §6.16; review M6): the web
 * only opens listed panels of the same extension, and the kernel does not pass others on.
 */
export function dropForeignOpens(view: UiView, panels: ReadonlySet<string>): UiView {
  const ok = (o: UiOpen | null | undefined) => o != null && panels.has(o.contribution);
  const blocks = view.blocks.map((b): UiBlock => {
    if (b.type === "checklist" || b.type === "keyValue") {
      const items = b.items.map((it) => {
        if (it.open === undefined || ok(it.open)) return it;
        const { open: _drop, ...rest } = it;
        return rest;
      });
      return { ...b, items } as UiBlock;
    }
    if (b.type === "table" && b.open !== undefined) {
      return { ...b, open: b.open.map((o) => (ok(o) ? o : null)) };
    }
    return b;
  });
  const { open, ...rest } = view;
  return { ...rest, ...(open !== undefined && ok(open) && { open }), blocks };
}

function compareContributionEntries(
  x: { c: LoadedUiContribution; i: number },
  y: { c: LoadedUiContribution; i: number },
): number {
  if (x.c.plugin === y.c.plugin) return x.i - y.i;
  return x.c.plugin < y.c.plugin ? -1 : 1;
}

/**
 * Lists contributions for a listing route: a view's render registered (an embed or a
 * component is listed without one: a component's server view is optional); base order (spec §5):
 * extension name, then manifest order (stable).
 */
export function listed(entries: LoadedUiContribution[]): UiContributionItem[] {
  return entries
    .filter(
      (c) => c.contribution.kind === "embed" || c.contribution.kind === "component" || c.render,
    )
    .map((c, i) => ({ c, i }))
    .sort(compareContributionEntries)
    .map(({ c: { plugin, contribution: c, slot: s, after } }) => ({
      plugin,
      id: c.id,
      title: c.title,
      slot: s.id,
      ...(after !== undefined && { after }),
      kind: c.kind,
      ...(c.kind === "embed" && c.path !== undefined && { path: c.path }),
      icon: c.icon ?? "puzzle",
      compact: effectiveCompact(s.compact, c.compact),
      ...(c.frame !== undefined && { frame: c.frame }),
      ...(c.nav !== undefined && { nav: c.nav }),
    }));
}

/** The candidates of a single slot in an arrangement listing. */
export const candidatesOf = (items: UiContributionItem[]): UiArrangementSingleSlot["candidates"] =>
  items.map((i) => ({ key: keyOf(i), title: i.title }));

/** The items in effective order, each marked hidden or not (hidden ones stay in place). */
export function withHidden(
  items: UiContributionItem[],
  entry: UiListEntry,
): (UiContributionItem & { hidden: boolean })[] {
  const hidden = new Set(entry.hidden);
  return orderItems(items, entry).map((i) => ({ ...i, hidden: hidden.has(`${i.plugin}/${i.id}`) }));
}

/** A platform route's contribution: found, and in `platform.page`; else 404. */
export function platformEntry(entry: LoadedUiContribution | undefined): LoadedUiContribution {
  if (entry === undefined || entry.slot.id !== "platform.page") throw notFound();
  return entry;
}

/**
 * Checks an action result and returns its problems (empty = valid). A new `view` may carry
 * `data`, and `invalidate` (query names the host refetches) is read, only for a component
 * (`component`).
 */
export function actionResultProblems(r: unknown, component: boolean): string[] {
  if (!isObj(r)) return ["action result must be an object"];
  if (component && r.invalidate !== undefined) {
    const inv = r.invalidate;
    if (
      !Array.isArray(inv) ||
      inv.length > INVALIDATE_MAX ||
      !inv.every((q) => typeof q === "string" && q !== "" && q.length <= 200)
    ) {
      return [`invalidate must be at most ${INVALIDATE_MAX} query names of 1-200 characters`];
    }
  }
  if (r.view !== undefined) return validateUiView(r.view, { component }).map((p) => `view: ${p}`);
  if (r.toast === undefined) return [];
  if (r.tone !== undefined && r.tone !== "success" && r.tone !== "error") {
    return ["tone must be success or error"];
  }
  if (!isObj(r.toast)) return ["toast must be an object with zh and en"];
  const out: string[] = [];
  for (const k of ["zh", "en"] as const) {
    const v = r.toast[k];
    if (typeof v !== "string" || v === "" || v.length > TOAST_MAX) {
      out.push(`toast.${k} must be a non-empty string of at most ${TOAST_MAX} characters`);
    }
  }
  return out;
}
