import type { Locale } from "../cards.js";
import type { DevicePersonHandle } from "../ctx.js";
import type { FormAnswer, InputForm } from "../tool.js";
import type { CompactForm, UiSlotId, UiSlotScope } from "../ui-slots.js";

/**
 * Icons a contribution may use (design system icon names; `puzzle` is the default and is drawn as
 * the design `extension` icon). The title-bar button of a panel shows it.
 */
export const UI_ICONS = [
  "list-checks",
  "layout-grid",
  "file",
  "chart",
  "calendar",
  "users",
  "bot",
  "book",
  "message-square",
  "globe",
  "puzzle",
] as const;

export type UiIcon = (typeof UI_ICONS)[number];

/**
 * An "open" target: a `conversation.panel` contribution of the same extension, scrolled to the
 * block or item whose `id` equals `item` (the panel's render receives it as
 * {@link UiRenderArgs.item}).
 */
export interface UiOpen {
  contribution: string;
  item?: string;
}

/**
 * The kind of a UI contribution: `view` = a render schema drawn by the host's components; `embed` =
 * the extension's own page in an iframe; `component` = a React component from the extension's
 * client code (client extensions spec §5).
 */
export type UiKind = "view" | "embed" | "component";

/**
 * One UI contribution of the extension manifest's `ui`. Its `id` must be listed in the list of its
 * kind: `permissions.ui.views` (view), `permissions.ui.embeds` (embed) or
 * `permissions.ui.components` (component, which also needs `permissions.client: true`); an embed's
 * page is served by an extension route.
 */
export interface UiContribution {
  id: string;
  title: { zh: string; en: string };
  /**
   * The slot it goes in: `"<id>"` (version 1) or `"<id>@<n>"`, an id of `UI_SLOTS`. Required. An
   * unknown slot or version does not fail the extension: the contribution is dropped (see
   * `resolveUiSlots`).
   */
  slot: string;
  /**
   * One of the slot's `anchors` to be placed after; omitted (or not an anchor of the slot) = the
   * slot's first anchor.
   */
  after?: string;
  kind: UiKind;
  /** Embed only: a path under `/ui/` of the extension's routes, declared in `permissions.http` as GET. */
  path?: string;
  /** Icon from {@link UI_ICONS}; default `puzzle`. */
  icon?: UiIcon;
  /**
   * The form on a compact screen; may only narrow the slot's own (`kept` -> `drawer` -> `hidden`),
   * see `effectiveCompact`. Omitted = the slot's form.
   */
  compact?: CompactForm;
  /**
   * `org.page` component only. `"host"` (default): the host draws the page title and the page
   * chrome around the component; `"page"`: the component draws the whole page itself.
   */
  frame?: UiPageFrame;
  /**
   * `org.page` component only, a suggestion an org admin's saved choice beats. `"more"`
   * (default): listed under the navigation's more entry; `"primary"`: listed in the primary
   * navigation (at most 3 plugin pages there).
   */
  nav?: UiPageNav;
}

/** How an `org.page` component page is framed ({@link UiContribution.frame}). */
export type UiPageFrame = "host" | "page";
/** Where an `org.page` component page is listed ({@link UiContribution.nav}). */
export type UiPageNav = "primary" | "more";
/** The accepted values of {@link UiContribution.frame}. */
export const UI_PAGE_FRAMES: readonly UiPageFrame[] = ["host", "page"];
/** The accepted values of {@link UiContribution.nav}. */
export const UI_PAGE_NAVS: readonly UiPageNav[] = ["primary", "more"];

/**
 * Blocks of the render schema. Text is for humans and shown as is (the plugin decides the language
 * itself, usually taking `locale`).
 * `text.markdown` does not support native HTML, and links may only be absolute http(s) addresses.
 */
export type UiBlock =
  | { type: "heading"; text: string }
  | { type: "text"; markdown: string }
  | {
      type: "checklist";
      items: {
        text: string;
        status: "pending" | "in_progress" | "completed";
        /** Anchor for an open target's `item`. */
        id?: string;
        open?: UiOpen;
      }[];
    }
  | {
      type: "keyValue";
      items: { label: string; value: string; id?: string; open?: UiOpen }[];
    }
  | {
      type: "table";
      columns: { key: string; label: string }[];
      /**
       * Each row takes its cell by column key, and a column may be missing. When rendering, use
       * `Object.hasOwn(row, key)` to tell whether a cell exists,
       * do not use `row[key]` or `in`: a column key may be `constructor` / `toString` and the like,
       * which would pick up values from the prototype chain.
       */
      rows: Record<string, string>[];
      /** Per row (same index), an open target or null; never a key inside a row. */
      open?: (UiOpen | null)[];
    }
  | { type: "code"; language?: string; text: string }
  | { type: "image"; url: string; alt: string }
  | { type: "chart"; kind: "bar" | "line"; series: { label: string; value: number }[] }
  | {
      type: "actions";
      buttons: { actionId: string; label: string; payload?: unknown; danger?: boolean }[];
    }
  | { type: "form"; form: InputForm; actionId: string; submitLabel: string };

/** A JSON value: what survives `JSON.stringify` and `JSON.parse` unchanged. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** A plugin view: a block list with limits; `badge` is shown on the tab (e.g. "2/4"). */
export interface UiView {
  badge?: string;
  /** The ⤢ of an inline card's title row and a properties section's header. */
  open?: UiOpen;
  /** A component's view may have no blocks (`[]`). */
  blocks: UiBlock[];
  /**
   * Only from a component's render (`useView` hands it to the component): at most
   * `UI_LIMITS.componentDataBytes` bytes of JSON. Refused in the views of the other kinds.
   */
  data?: JsonValue;
}

/**
 * View limits (checked uniformly by {@link validateUiView}):
 * - `blocks`: number of blocks;
 * - `tableRows`: number of table rows, also used as the upper bound for keyValue items, table
 *   columns, chart points and buttons;
 * - `checklistItems`: number of checklist items;
 * - `textChars`: total characters of all text in the whole view (form JSON included);
 * - `payloadBytes`: UTF-8 bytes of a single button `payload` after JSON serialization.
 * - `componentDataBytes`: the UTF-8 bytes of a component view's `data` as JSON.
 * - `componentQueryBytes`: the UTF-8 bytes of a `ctx.ui.query` result as JSON.
 * - `componentQueryParamsBytes`: the UTF-8 bytes of a query's `params` as JSON.
 * - `componentActionPayloadBytes`: the UTF-8 bytes of a component action's `payload` as JSON
 *   (view block buttons keep `payloadBytes`).
 * - `pageParamsBytes`: the UTF-8 bytes of a page's URL params (all keys and values).
 */
export const UI_LIMITS = {
  blocks: 50,
  tableRows: 200,
  checklistItems: 100,
  textChars: 20000,
  payloadBytes: 2000,
  componentDataBytes: 32768,
  componentQueryBytes: 1048576,
  componentQueryParamsBytes: 16384,
  componentActionPayloadBytes: 65536,
  pageParamsBytes: 2048,
} as const;

/**
 * The caller's role in the org (owner / admin / member / guest, highest first). A slot's `minRole`
 * decides who may use its contributions, then its scope's rule (the kernel answers 404 to anyone
 * else, so the extension never sees such a request): `org.page` member and up,
 * `org.settings.section` admin and up; conversation slots any role that can read the
 * conversation; `agent.detail.section` any role that can read the agent (read-only viewers
 * included: tighten on `role` if you must).
 */
export type UiRole = "owner" | "admin" | "member" | "guest";

/** The render args every scope shares (identity comes from the kernel's auth, never the caller's credentials). */
export interface UiRenderArgsBase {
  accountId: string;
  /** The catalog slot the contribution resolved to. */
  slot: UiSlotId;
  locale: Locale;
  signal: AbortSignal;
  /**
   * The extension's effective deployment config: for an org, the platform's deployment config
   * with the org's copy applied to the overridable fields (every field not marked `platformOnly`),
   * or the platform's config (equal to `ctx.config`) while the org follows it; for the platform
   * scope, the platform's config. Use it, not `ctx.config`, for work done for this org.
   */
  config?: unknown;
}

/**
 * The parameters passed when the kernel calls the plugin's `render`: the position within the org
 * (conversation, agent, org, file).
 */
export interface UiOrgRenderArgs extends UiRenderArgsBase {
  /** The scope of {@link slot}: which of the context ids below are set. */
  scope: Exclude<UiSlotScope, "platform">;
  orgId: string;
  /**
   * The caller's role in `orgId` at this moment (filled by the kernel from membership; a plugin may
   * use it to tighten buttons etc., see {@link UiRole}).
   */
  role: UiRole;
  /** Conversation views only. */
  conversationId?: string;
  /** Only an agent view (`agent.detail.section`): an agent of `orgId` the caller can read. */
  agentId?: string;
  /** A panel opened from an open target: the block or item `id` to scroll to. */
  item?: string;
  /**
   * An inline card: the tool call it hangs off and the `key` from `ToolResult.card`. Attested by the
   * kernel: given only to an `inline` view, and only when a `tool_result` of `conversationId`
   * recorded this very card (same extension, view and key); scope lookups by `conversationId` too.
   */
  card?: { callId: string; key?: string };
}

/**
 * The render args of a `platform.page` contribution: rendered for a super admin in the admin
 * console, with no org (and so no org role, conversation or agent).
 */
export interface UiPlatformRenderArgs extends UiRenderArgsBase {
  scope: "platform";
  orgId?: undefined;
  role: "superAdmin";
  conversationId?: undefined;
  agentId?: undefined;
  item?: undefined;
  card?: undefined;
}

/**
 * The parameters passed when the kernel calls the plugin's `render`: narrow on `scope`
 * (`"platform"` has no `orgId`).
 */
export type UiRenderArgs = UiOrgRenderArgs | UiPlatformRenderArgs;

/** What a button or form submit adds to the render args. */
export interface UiActionInput {
  actionId: string;
  payload?: unknown;
  answer?: FormAnswer;
}

/** An action of an org-scope view. */
export interface UiOrgActionArgs extends UiOrgRenderArgs, UiActionInput {
  /**
   * The person the action runs for, for `ctx.deviceAccess` host service calls
   * (`DevicePersonScope`): valid only while this handler runs.
   */
  person: DevicePersonHandle;
}
/** An action of a `platform.page` view. */
export interface UiPlatformActionArgs extends UiPlatformRenderArgs, UiActionInput {}
/**
 * A button or form submission in a view: `actionId` comes from the block; a form submission carries
 * `answer`.
 */
export type UiActionArgs = UiOrgActionArgs | UiPlatformActionArgs;

/** What a component query adds to the render args. */
export interface UiQueryInput {
  query: string;
  params: JsonValue;
  signal: AbortSignal;
}

/** A query of an org-scope component. */
export interface UiOrgQueryArgs extends UiOrgRenderArgs, UiQueryInput {
  /** The person the query runs for (as {@link UiOrgActionArgs.person}). */
  person: DevicePersonHandle;
}
/** A query of a `platform.page` component. */
export interface UiPlatformQueryArgs extends UiPlatformRenderArgs, UiQueryInput {}
/**
 * The args of a `ctx.ui.query` handler: the org or platform position of the call (narrow on
 * `scope`), the query id and its params (JSON of at most `UI_LIMITS.componentQueryParamsBytes`
 * bytes). `signal` aborts when the caller goes away.
 */
export type UiQueryArgs = UiOrgQueryArgs | UiPlatformQueryArgs;

/**
 * A toast defaults to success. Use tone "error" for a refusal, or return a new view. `invalidate` names queries the host refetches
 * (component actions only).
 */
export type UiActionResult =
  | { toast?: { zh: string; en: string }; tone?: "success" | "error"; invalidate?: string[] }
  | { view: UiView; invalidate?: string[] };

/** The embed claims every scope shares. `exp` is Unix seconds. */
export interface EmbedClaimsBase {
  plugin: string;
  contribution: string;
  exp: number;
}

/** An org-scope embed token's claims (every slot but `platform.page`). */
export interface OrgEmbedClaims extends EmbedClaimsBase {
  scope: "org";
  orgId: string;
  accountId: string;
  /**
   * The caller's role: written at issuance; `ctx.ui.verifyEmbedToken` returns the current role at
   * validation time.
   */
  role: UiRole;
  conversationId?: string;
  /** Only an agent embed's token (`agent.detail.section`): the agent it was issued for. */
  agentId?: string;
  /**
   * Only a `file-preview` embed's token: the one file it previews, of `conversationId`, or without
   * one a library file of `accountId`'s own.
   */
  fileId?: string;
  /**
   * Only a `file-preview` embed's token for a skill file (no `conversationId`, `agentId` or
   * `fileId`): the skill, the version and the file's path in it.
   */
  skillFile?: { skillId: string; version: number; path: string };
}

/** A `platform.page` embed token's claims: a super admin's, with no org, conversation, agent or file. */
export interface PlatformEmbedClaims extends EmbedClaimsBase {
  scope: "platform";
  accountId: string;
  orgId?: undefined;
  role: "superAdmin";
  conversationId?: undefined;
  agentId?: undefined;
  fileId?: undefined;
  skillFile?: undefined;
}

/**
 * A share page's `file.preview` embed token's claims: no account and no role, only the org, the
 * share and the share's generation. Valid only for the `file.preview` slot, never for `/api`.
 */
export interface ShareEmbedClaims extends EmbedClaimsBase {
  scope: "share";
  orgId: string;
  shareId: string;
  generation: number;
  accountId?: undefined;
  role?: undefined;
  conversationId?: undefined;
  agentId?: undefined;
  fileId?: undefined;
  skillFile?: undefined;
}

/**
 * Claims in an embed token (trustworthy after validation by `ctx.ui.verifyEmbedToken`): narrow on
 * `scope` (`"platform"` has no `orgId` and `role` `"superAdmin"`; `"share"` has no account or role).
 */
export type EmbedClaims = OrgEmbedClaims | PlatformEmbedClaims | ShareEmbedClaims;

/**
 * The version marker of the `postMessage` protocol between the outer page and the embedded iframe.
 */
export const EMBED_PROTOCOL = "capybara-embed/1";

/**
 * What an embed's `init` says about where it is shown, narrowed on `scope` like {@link EmbedClaims}:
 * an org's page, panel, section or previewer (`orgId`, and the conversation when there is one), or
 * a platform page of the admin console (no org), or a share page (no org or conversation).
 */
export type EmbedInitContext =
  | { scope: "org"; orgId: string; conversationId?: string }
  | { scope: "platform"; orgId?: undefined; conversationId?: undefined }
  | { scope: "share"; orgId?: undefined; conversationId?: undefined };

/** Messages the outer page sends to the iframe. */
export type EmbedParentMessage =
  | {
      protocol: typeof EMBED_PROTOCOL;
      type: "init";
      token: string;
      locale: Locale;
      theme: "dark" | "light";
      tokens: Record<string, string>;
      context: EmbedInitContext;
    }
  | { protocol: typeof EMBED_PROTOCOL; type: "token"; token: string }
  | {
      protocol: typeof EMBED_PROTOCOL;
      type: "theme";
      theme: "dark" | "light";
      tokens: Record<string, string>;
    }
  /**
   * Only to an embed in the `conversation.panel` slot: whether the conversation's right panel is
   * maximised (`full`). Sent right after `init` and on every change, whoever made it (the embed's
   * own `panel-mode` ask, the host's close control or Esc, a size-class change, the host refusing
   * full mode): derive the layout from this message, not from what was asked. The panel's frame
   * stays mounted across a change.
   */
  | { protocol: typeof EMBED_PROTOCOL; type: "panel-mode"; full: boolean }
  /**
   * Only to a `file-preview` embed, once, after `init`: the file being previewed. The embed never
   * gets a URL for it.
   */
  | {
      protocol: typeof EMBED_PROTOCOL;
      type: "file";
      name: string;
      contentType: string;
      size: number;
      data: ArrayBuffer;
    };

/** Messages the iframe sends to the outer page. */
export type EmbedChildMessage =
  /** Height in CSS pixels, 0–10000. */
  | { protocol: typeof EMBED_PROTOCOL; type: "resize"; height: number }
  /**
   * Only in-site paths: a single leading `/`, no `//`, no `.` / `..` segments (including `%2e`
   * encoding), unchanged after normalization.
   */
  | { protocol: typeof EMBED_PROTOCOL; type: "navigate"; path: string }
  | { protocol: typeof EMBED_PROTOCOL; type: "toast"; text: string }
  /**
   * Asks the host to maximise (`true`) or restore (`false`) the conversation's right panel; only an
   * embed in the `conversation.panel` slot is honoured. The host answers with its own
   * `panel-mode` once the mode changed (it may refuse, e.g. on a phone).
   */
  | { protocol: typeof EMBED_PROTOCOL; type: "panel-mode"; full: boolean }
  /**
   * The page's ticket was refused (a route answered 401, e.g. a ticket from before a kernel
   * upgrade): the host mints a new one at once and sends it as `token` (at most once per
   * {@link EMBED_EXPIRED_MIN_MS}); the page retries its request once with it.
   */
  | { protocol: typeof EMBED_PROTOCOL; type: "token-expired" };

/** The least time between two renewals a `token-expired` asks for (milliseconds). */
export const EMBED_EXPIRED_MIN_MS = 30_000;
