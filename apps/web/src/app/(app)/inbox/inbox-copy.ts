import { versionLabel } from "@capybara-hq/design";
import type { AutomationAttention, OrgNotice, PersonalInboxItem } from "../../../lib/inbox";
import { localeKey, type Translate } from "./inbox-types";

/** The platform's own item kinds that read with their own copy (`inbox.item.kinds.<kind>`). */
const KERNEL_ITEM_KINDS: ReadonlySet<string> = new Set([
  "automation_depth_stopped",
  "automation_offer_declined",
]);

/** The `name` of the object fact `key` of a platform item's detail, when it is a non-empty string. */
function factName(detail: Record<string, unknown> | null, key: string): string | null {
  const v = detail?.[key];
  if (typeof v !== "object" || v === null) return null;
  const name = (v as { name?: unknown }).name;
  return typeof name === "string" && name !== "" ? name : null;
}

function personalItemHint(i: PersonalInboxItem, ti: Translate, known: boolean): string | null {
  if (!known) return null;
  if (i.kind === "automation_offer_declined") {
    return ti("kinds.automation_offer_declined.hint", {
      person: factName(i.detail, "declinedBy") ?? ti("someone"),
      agent: factName(i.detail, "agent") ?? ti("theirAgent"),
    });
  }
  return ti(`kinds.${i.kind}.hint`);
}

/**
 * A personal item's source (the plugin's display name, or the platform's own label) and, for the
 * platform's own kinds, the label of its kind and its hint (null otherwise).
 */
export function personalItemTexts(
  i: PersonalInboxItem,
  ti: Translate,
  locale: string,
): { source: string; label: string | null; hint: string | null } {
  const source =
    i.source === "kernel" ? ti("platform") : (i.pluginName?.[localeKey(locale)] ?? i.plugin ?? "");
  const known =
    i.source === "kernel" &&
    (KERNEL_ITEM_KINDS.has(i.kind) ||
      (i.kind === "external_request" &&
        i.link?.startsWith("/chat/") === true &&
        new URLSearchParams(i.link.split("?")[1]).has("seq")));
  return {
    source,
    label: known ? ti(`kinds.${i.kind}.label`) : null,
    hint: personalItemHint(i, ti, known),
  };
}

/**
 * Where a personal item opens: its in-app link, else (a platform item about something outside the
 * app) the absolute `http(s)` URL its detail keeps; null when neither.
 */
export function itemLink(i: PersonalInboxItem): string | null {
  if (i.link !== null) return i.link;
  const url = i.source === "kernel" ? i.detail?.subjectUrl : undefined;
  return typeof url === "string" && /^https?:\/\//.test(url) ? url : null;
}

/** Why a task needs me, in one line. */
export function automationReason(a: AutomationAttention, tsa: Translate, departed: string): string {
  // an admin pause always names its admin: null is one who has left ("Former member")
  if (a.reason === "admin") return tsa("reason.admin", { name: a.pausedBy?.name ?? departed });
  return tsa(`reason.${a.reason}`);
}

export interface NoticeLine {
  label: string;
  name: string | null;
  /** The version the row shows beside the name (`v0.1.0`), null when it has none. */
  version: string | null;
  subtitle: string;
  title: string;
  hint: string;
  rows: { k: string; v: string }[];
}

function asText(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asVersion(v: unknown): string {
  return typeof v === "string" && v !== "" ? versionLabel(v) : "";
}

function noticeOrgName(org: unknown, tnn: Translate): string {
  if (org === "all_orgs") return tnn("allOrgs");
  if (typeof org === "object" && org !== null) {
    return asText((org as { name?: unknown }).name);
  }
  return "";
}

function itemSharedNoticeLine(
  d: Record<string, unknown>,
  name: string,
  tnn: Translate,
): NoticeLine {
  const org = d.org;
  const orgName = noticeOrgName(org, tnn);
  return {
    label: tnn("itemSharedLabel"),
    name,
    version: null,
    subtitle: orgName,
    title:
      org === "all_orgs"
        ? tnn("itemSharedAllTitle", { name })
        : tnn("itemSharedTitle", { name, org: orgName }),
    hint: tnn("itemSharedHint"),
    rows: [
      { k: tnn("item"), v: name },
      { k: tnn("org"), v: orgName },
    ],
  };
}

function sharedItemUpdatedNoticeLine(
  d: Record<string, unknown>,
  name: string,
  tnn: Translate,
): NoticeLine {
  const from = asVersion(d.from);
  const to = asVersion(d.to);
  const o = d.owner as { kind?: string; name?: string } | undefined;
  const owner = o?.kind === "org" ? asText(o.name) : tnn("ownerPlatform");
  return {
    label: tnn("sharedItemUpdatedLabel"),
    name,
    version: to === "" ? null : to,
    subtitle: owner,
    title: tnn("sharedItemUpdatedTitle", { owner, name, from, to }),
    hint: tnn("sharedItemUpdatedHint"),
    rows: [
      { k: tnn("item"), v: name },
      { k: tnn("owner"), v: owner },
      { k: tnn("from"), v: from },
      { k: tnn("to"), v: to },
    ],
  };
}

/**
 * The texts of an org notice: the row label, the item name (null for a
 * kind this app does not know), the row's second line, the detail's title, hint and key rows. A
 * kind or a detail it does not know reads generically.
 */
export function noticeLine(notice: OrgNotice, tnn: Translate, locale: string): NoticeLine {
  const unknown: NoticeLine = {
    label: tnn("unknownLabel"),
    name: null,
    version: null,
    subtitle: "",
    title: tnn("unknownTitle"),
    hint: "",
    rows: [],
  };
  const d: Record<string, unknown> =
    "detail" in notice && typeof notice.detail === "object" && notice.detail !== null
      ? (notice.detail as unknown as Record<string, unknown>)
      : {};
  const id = typeof d.name === "string" ? d.name : null;
  if (id === null) return unknown;
  // A plugin is named by its display name when the notice carries one (upload notices)
  const dn = d.displayName as { zh?: unknown; en?: unknown } | null | undefined;
  const localized = dn?.[localeKey(locale)];
  const name = typeof localized === "string" && localized !== "" ? localized : id;
  switch (notice.kind) {
    case "item_shared":
      return itemSharedNoticeLine(d, name, tnn);
    case "shared_item_updated":
      return sharedItemUpdatedNoticeLine(d, name, tnn);
    default:
      return unknown;
  }
}
