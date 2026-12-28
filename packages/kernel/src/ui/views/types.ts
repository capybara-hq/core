import type {
  CompactForm,
  Logger,
  UiContribution,
  UiIcon,
  UiPageFrame,
  UiPageNav,
  UiSlotId,
  UiSlotScope,
} from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import type { EffectiveConfigs } from "../../extensions/effective-config.js";
import type { ExtensionHost } from "../../extensions/host.js";
import type { OrgRole } from "../../orgs/roles.js";
import type { UiArrangement } from "../arrangement.js";

/** One entry returned by the UI contribution listing endpoints. */
export interface UiContributionItem {
  plugin: string;
  id: string;
  title: UiContribution["title"];
  /** The catalog slot the contribution resolved to. */
  slot: UiSlotId;
  /** For a slot with anchors: the anchor it goes after (resolved: the slot's first by default). */
  after?: string;
  kind: UiContribution["kind"];
  /** Embeds only: path starting with `/ui/` under the plugin route (proxied via `/plugin-ui/<plugin>/...`). */
  path?: string;
  /** From `UI_ICONS`; `puzzle` when the manifest names none. */
  icon: UiIcon;
  /** The form on a compact screen: the slot's, narrowed by the contribution's (spec §5.6). */
  compact: CompactForm;
  /** `org.page` component only, when the manifest names it: who draws the page frame. */
  frame?: UiPageFrame;
  /** `org.page` component only, when the manifest names it: the suggested navigation section. */
  nav?: UiPageNav;
}

/** A list slot of an arrangement listing: where its entry comes from and its items in order. */
export interface UiArrangementListSlot {
  slot: UiSlotId;
  source: "org" | "platform" | "none";
  items: (UiContributionItem & { hidden: boolean })[];
}

/**
 * A single slot of an arrangement listing (client extensions spec §6.3): the contributions that may
 * replace the built-in, the stored `use` (null = the built-in; it may name a key that is not a
 * candidate any more, which renders the built-in) and whether it is the platform's (the org has no
 * entry; always false on the platform's own listing).
 */
export interface UiArrangementSingleSlot {
  slot: UiSlotId;
  candidates: { key: string; title: UiContribution["title"] }[];
  use: string | null;
  followsPlatform: boolean;
}

/** One slot of an arrangement listing. */
export type UiArrangementSlot = UiArrangementListSlot | UiArrangementSingleSlot;

/** Validated embed token issuance target (org enablement and conversation access already verified). */
export interface UiEmbedTarget {
  plugin: string;
  contribution: string;
  /** Manifest `path` (starting with `/ui/`). */
  path: string;
  conversationId?: string;
  /** Only an agent embed: the agent the token is for. */
  agentId?: string;
  /** Only a `file.preview` embed: the one file the token is for. */
  fileId?: string;
  /** Only a `file.preview` embed of a skill file: the resolved version and the path. */
  skillFile?: { skillId: string; version: number; path: string };
}

export interface UiViewsDeps {
  host: Pick<ExtensionHost, "uiContributions" | "checkRevisionKey" | "current">;
  /**
   * Whether the client build `build` of `plugin` was killed (the browser kill switch, plan task
   * 1.5b; `ClientAccess.buildKilled`): true for a build the plugin has no package of.
   */
  buildKilled(plugin: string, build: string): Promise<boolean>;
  /**
   * The effective deployment config of an extension for an org (layering spec A §6): passed to
   * `render` / `action` as `config`; when it is not valid the block fails alone (409
   * `extension.needs_config`) and the extension is not called.
   */
  effective: Pick<EffectiveConfigs, "get" | "platform">;
  /** Names of the extensions enabled in the organization (the org intent projection, `enabled.ts`), queried every time, not cached. */
  enabledPlugins(orgId: string): Promise<Set<string>>;
  /** Whether the caller can access the conversation (same check as the conversation SSE stream). */
  canAccessConversation(orgId: string, conversationId: string, accountId: string): Promise<boolean>;
  /** Whether the caller can read the agent and it belongs to `orgId`. */
  canReadAgent(orgId: string, agentId: string, accountId: string): Promise<boolean>;
  /**
   * Throws unless the caller may write to the conversation: a sub-agent's is read-only (409
   * `conversation.read_only`, sub-agents spec §6.1). Checked before an action (final review m3).
   */
  checkWritable?(orgId: string, conversationId: string, accountId: string): Promise<void>;
  /**
   * A `file.preview` embed token: whether that extension's previewer with `embed: contribution`
   * takes this file of the conversation (the viewer must read it), or without `conversationId`
   * this library file of the viewer's own; not found throws 404.
   */
  previewEmbedAllowed?(t: {
    orgId: string;
    accountId: string;
    conversationId?: string;
    fileId: string;
    plugin: string;
    contribution: string;
  }): Promise<boolean>;
  /**
   * A `file.preview` embed token for a skill file: the file (resolved version) when that
   * extension's previewer with `embed: contribution` takes it, else null; a skill or file the org
   * cannot see throws its 404.
   */
  skillPreviewEmbed?(t: {
    orgId: string;
    skillId: string;
    version: number | undefined;
    path: string;
    plugin: string;
    contribution: string;
  }): Promise<{ skillId: string; version: number; path: string } | null>;
  /**
   * The `card` a `tool_result` of this conversation recorded for `callId` (`ToolResult.card`), or
   * null. An inline card request is served only when it matches (the card is attested by the log).
   */
  recordedCard?(
    conversationId: string,
    callId: string,
  ): Promise<{ plugin: string; view: string; key?: string } | null>;
  /** The org's stored arrangement, read live (lists only; never the access gate). */
  orgArrangement(orgId: string): Promise<UiArrangement | undefined>;
  /** The platform default arrangement, read live (lists only; never the access gate). */
  platformArrangement(): Promise<UiArrangement>;
  log: Pick<Logger, "warn">;
}

/** Caller and target for an org-scoped view, action, or query (identity from kernel auth). */
export interface UiOrgTarget {
  /** Set at the authenticated entry point. Missing evidence permits no device. */
  fromSession?: boolean;
  scope?: "org";
  orgId: string;
  accountId: string;
  /** Caller's role in `orgId` (resolved by OrgGuard). */
  role: OrgRole;
  plugin: string;
  id: string;
  conversationId?: string;
  /** Only an agent view or embed (`agent.detail.section`). */
  agentId?: string;
  locale: "zh" | "en";
  /** A panel opened from an open target: the item to scroll to. */
  item?: string;
  /** An inline card: the tool call it hangs off and its `ToolResult.card.key`. */
  card?: { callId: string; key?: string };
  /** The client build the calling page runs (`x-capybara-client-build`, set by the web host). */
  clientBuild?: string;
}

/** A super admin's request on the org-less admin UI routes (`platform.page` only). */
export interface UiPlatformTarget {
  scope: "platform";
  accountId: string;
  plugin: string;
  id: string;
  locale: "zh" | "en";
  /** The client build the calling page runs (`x-capybara-client-build`, set by the web host). */
  clientBuild?: string;
}

/** The caller and target of a view, action or embed: an org route's or the platform's. */
export type UiTarget = UiOrgTarget | UiPlatformTarget;

/** {@link UiTarget} without `locale`, per variant (what `embed` takes). */
export type UiEmbedRequest =
  | (Omit<UiOrgTarget, "locale"> & {
      fileId?: string;
      /** A skill file's previewer (no conversation, agent or file id); `version` default current. */
      skillFile?: { skillId: string; version?: number; path: string };
    })
  | Omit<UiPlatformTarget, "locale">;

/** The log field naming where a target is: its org, or the platform scope. */
export const whereOf = (t: UiTarget): { orgId: string } | { scope: "platform" } =>
  t.scope === "platform" ? { scope: "platform" } : { orgId: t.orgId };

/** The args passed to the extension's `render` / `action`, without the signal. */
export type ResolvedArgs =
  | {
      scope: Exclude<UiSlotScope, "platform">;
      orgId: string;
      accountId: string;
      role: OrgRole;
      slot: UiSlotId;
      locale: UiTarget["locale"];
      config: unknown;
      conversationId?: string;
      agentId?: string;
      item?: string;
      card?: { callId: string; key?: string };
    }
  | {
      scope: "platform";
      orgId?: undefined;
      accountId: string;
      role: "superAdmin";
      slot: UiSlotId;
      locale: UiTarget["locale"];
      config: unknown;
      conversationId?: undefined;
      agentId?: undefined;
      item?: undefined;
      card?: undefined;
    };

export const MAX_LOGGED_PROBLEMS = 10;

export const notFound = () => new ApiError("ui.not_found", "UI contribution not found");
export const queryNotFound = () =>
  new ApiError("ui.query_not_found", "UI component query not found");
