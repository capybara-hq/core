import type { LocalizedName, ThemeScheme } from "@capybara-hq/plugin-sdk";
import type { ThemeSwatch } from "../../themes/theme-state.js";
import type { ThemePreview } from "../../themes/theme-usage.js";
import type { ActorOpts } from "../catalog.service.js";
import type { OrgRow } from "../component-promotion.js";
import type { ComponentKind, ComponentRow } from "../component-state.js";
import type { Owner } from "../ownership.js";
import type { PluginScope } from "../scope.js";

/**
 * What a component scope change, a component disable or a switch back to its plugin's scope would
 * do (spec §5 rules 8 and 10): the orgs where it is on now and would be off, with their agents that
 * use it (by its id or an org copy linked to it), and the orgs it would newly be offered to whose
 * own skills already use its name (the change is refused while there are any). `scopeHash` is
 * confirmed with the change.
 */
export interface ComponentScopePreview {
  affected: {
    orgId: string;
    orgName: string;
    agents: { id: string; name: string }[];
    /** A connector template: the org's connectors made from it, which stay as the org's own. */
    connectorsKept: number;
  }[];
  /**
   * `skills`: the clashing skill ids (org skills, other platform skills; for an agent template the
   * clashing template ids, `name` its roster type, ruling P4-13); `plugins`: theirs.
   */
  conflicts: {
    orgId: string;
    orgName: string;
    name: string;
    skills: string[];
    plugins: string[];
    /** An agent template's: the owner of each clashing template, in `skills`' order. */
    owners?: Owner[];
    /** A theme's: the clashing themes on in the org (`skills` then empty). */
    themes?: string[];
  }[];
  /**
   * A theme the change takes away from some orgs (themes spec §6): the orgs among them whose
   * default it is and how many people picked it. Absent when no theme is taken away.
   */
  themes?: ThemePreview[];
  scopeHash: string;
}

/** A component's own scope (`orgs` only with `named`), a disable, or following its plugin again. */
export type ComponentTarget =
  | { scope: PluginScope; orgs?: string[] }
  | { disabled: boolean }
  | { follow: true };

/**
 * A component in the admin list (`GET admin/components`): a platform component, or (ruling P2-11)
 * an org's own skill or agent template, listed read-only (`owner` = the org; its scope fields
 * say it is on in that org only; scope, disable and uploads are platform-only, 404 for it).
 */
export interface ComponentView {
  kind: ComponentKind;
  id: string;
  /** Skill or template name; a connector template's id (the file's base name). */
  name: string;
  /** A connector template's localized display name (null: show `name`). */
  displayName: { zh: string; en: string } | null;
  description: string | null;
  /** The description's Chinese text (null: show `description` in every locale). */
  descriptionZh: string | null;
  /** The plugin it came from (null: none). */
  plugin: string | null;
  itemId: string | null;
  /** The platform, or the org that owns it (ruling P3-1). */
  owner: Owner;
  /** Its owner shares it with other orgs (the share gate; always false for the platform's). */
  shareable: boolean;
  /**
   * A platform row created from an org's own skill or agent template when it was first shared
   * (promote on share, ruling P3-3); false for an org row and for a plugin's component.
   */
  promoted: boolean;
  /** Of a builtin plugin: on everywhere, its scope cannot be changed nor disabled (409). */
  builtin: boolean;
  scopeMode: "follow" | "own";
  /** The effective scope: the plugin's (builtin: `all`) when following it, else its own. */
  scope: PluginScope;
  /** The effective `named` list (the plugin's when following it), sorted. */
  orgs: string[];
  disabled: boolean;
  /** The plugin is disabled or deleted: the component is off everywhere. */
  pluginStopped: boolean;
  shownToOthers: boolean;
  version: string;
  /** The orgs it is on in now, sorted. */
  onIn: string[];
  /**
   * Orgs whose admin switched it off while its effective scope is `all` (layering spec §4); 0 for
   * other scopes, builtin plugins and orgs' own rows.
   */
  offCount: number;
  /** A theme: its name and swatches from its current version (absent for other kinds). */
  theme?: { name: LocalizedName; swatches: Partial<Record<ThemeScheme, ThemeSwatch>> };
}

/** One version of a platform component (`GET admin/components/:kind/:id/versions`). */
export interface ComponentVersionView {
  /** The component's own version counter (a connector template: its catalog version). */
  version: string;
  /** The plugin version it came from (null: uploaded on its own). */
  catalogVersion: string | null;
  /** Written by an upload of the component on its own (spec §7.2). */
  updatedOnOwn: boolean;
  createdAt: string;
}

/** An org's view of one component after its switch. */
export interface OrgComponentView {
  kind: ComponentKind;
  id: string;
  name: string;
  plugin: string | null;
  /** The org's switch (null: never switched). */
  switch: boolean | null;
  on: boolean;
  /**
   * Of a builtin plugin, or the platform default theme (themes spec §7): it cannot be switched off
   * (an `all` one can, layering spec §4).
   */
  locked: boolean;
}

/**
 * A platform component offered to an org (`GET orgs/:orgId/components`, Task 10): on there, or one
 * an org admin could switch on; what the workspace skills / agent templates pages and the plugin
 * detail show with their switches. Never a component the org cannot see.
 */
export interface OrgOfferedComponentView extends OrgComponentView {
  /** A connector template's localized display name (null: show `name`). */
  displayName: { zh: string; en: string } | null;
  description: string | null;
  /** The description's Chinese text (null: show `description` in every locale). */
  descriptionZh: string | null;
  itemId: string | null;
  version: string;
  scopeMode: "follow" | "own";
  /** A `follow` component's plugin is on in the org (always true for `own`). */
  pluginOn: boolean;
  /**
   * An org admin may switch it now: not locked, and (`follow`) its plugin is on in the org (a
   * component of a plugin that is off is switched on with the plugin, spec §5 rule 5).
   */
  switchable: boolean;
  /** On by platform default: the effective scope (its own, or its plugin's) is `all` and it is not builtin. */
  platformDefault: boolean;
  /**
   * The org's copies linked to it without a pin (skills, agent templates): agents that select one
   * of these ids use this component, and lose it while it is off (spec §5 rule 8).
   */
  linkedIds: string[];
  /**
   * The platform, or the org that owns it (an org's upload, ruling P3-1): what the workspace pages
   * name as its owner ("this organization" for the viewing org's own, the owner's name for another org's).
   */
  owner: Owner;
  /**
   * Connector templates only: the template's setup guide in its plugin's latest version (`GET
   * …/catalog/:itemId/guides/:guideId`), null without one (spec 2026-11-09-setup-guides-v2 §9.3).
   */
  guide?: { itemId: string; guideId: string } | null;
  /**
   * Off in the org, and the reader may ask an org admin to turn it on ("Ask to turn on", org-usable
   * spec): set only then, with the org's pending request for its owning switch (the component's
   * switch or its plugin) or null. Absent for an entry that is on, locked, or not requestable.
   */
  requestable?: true;
  pendingRequestId?: string | null;
}

/** The result of an org switch: the component, or (switching off without `confirm`) the preview. */
export type ComponentSwitchResult =
  | { kind: "done"; component: OrgComponentView }
  | {
      kind: "preview";
      preview: {
        agents: { id: string; name: string; refs: string[] }[];
        connectorsKept: number;
        /**
         * A theme: whether it is the org's default and how many of its members picked it (themes
         * spec §6). Absent for other kinds and for a theme nobody there chose.
         */
        themes?: ThemePreview[];
      };
      confirm: string;
    };

/** Resolved component target state after validating the input. */
export interface Target {
  scopeMode: "follow" | "own";
  scope: PluginScope;
  orgs: string[];
  disabled: boolean;
}

/** Actor facts of a write: the token, and detail the caller adds to the audit row. */
export type AuditOpts = ActorOpts & { auditDetail?: Record<string, unknown> };

/** Result of resolving an admin route component id (platform row or unpromoted org row). */
export type ResolvedComponent = { c: ComponentRow } | { org: OrgRow };

/** Read-only switch preview response returned by `ComponentScopeService.switchPreview`. */
export interface SwitchPreviewResult {
  component: OrgComponentView;
  stopped: boolean;
  preview: {
    agents: { id: string; name: string; refs: string[] }[];
    connectorsKept: number;
  } | null;
  confirm: string | null;
}
