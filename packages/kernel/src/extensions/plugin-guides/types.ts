import type { SetupGuideAudience, SetupGuideBlock, SetupGuidePlace } from "@capybara-hq/plugin-sdk";
import type { GuideAckJson } from "../../db/kernel-schema.js";
import type { GuideTarget, GuideTargetQuery, UnresolvedReason } from "../guide-places.js";
import type { latestItems } from "./helpers.js";

/**
 * The setup guide a target was set up with (`channel_connections.guide_ack`,
 * `connectors.guide_ack`): the guide, the plugin version, the drift hash of the admin audience and
 * the mode (null for a place without modes).
 */
export type GuideAck = GuideAckJson;

/** Where a page finds its plugin's guide (`GET /orgs/:orgId/catalog/:itemId/guides/:guideId`). */
export interface SetupGuideRef {
  itemId: string;
  guideId: string;
  /** The item's latest version (the guide's). */
  version: string;
}

/** The guide fields of a channel connection or connector page. */
export interface ConnectionGuideState {
  /**
   * The plugin's channel-connection guide (or the connector's template guide) the org may see,
   * null without one.
   */
  setupGuide: SetupGuideRef | null;
  /**
   * The plugin changed the guide's code blocks or checks for the ack's mode since the connection
   * was set up (its ack): the version acked and the current one; null otherwise (or without an
   * ack).
   */
  guideDrift: { from: string; to: string } | null;
}

/** Where a connector template's page finds its guide (`guide` of the template entries). */
export interface TemplateGuideRef {
  itemId: string;
  guideId: string;
}

/**
 * A template whose guide an update changes (the platform update preview, spec §11): the admin
 * hash differs between the platform's current version and the target. `orgs` counts the orgs with
 * a connector set up with that guide (an ack of it) whose ack the target leaves behind: org admins
 * asked to update their app. Counts only, never org names.
 */
export interface TemplateGuideChange {
  templateId: string;
  guideId: string;
  /** The platform's current version (null: never synced). */
  from: string | null;
  to: string;
  orgs: number;
}

/** A guide rendered for an org or the platform (spec 2026-11-09-setup-guides-v2-design.md §7.2). */
export interface RenderedSetupGuide {
  itemId: string;
  plugin: string;
  version: string;
  id: string;
  place: SetupGuidePlace;
  /**
   * The connector template a `connector-template` guide is rendered for (the target connector's,
   * the one asked for, or the guide's only one); null for other places and when a guide covering
   * several templates was rendered without naming one.
   */
  template: string | null;
  /** The connector templates a `connector-template` guide covers; empty for other places. */
  templates: string[];
  /**
   * The extension point an `extension-deployment` guide belongs to (`identity-source@1`, from the
   * manifest's `capability`): the extension page draws it in that capability's section. Null for
   * other places and for a guide that names none (it stays in the page's setup guides section).
   */
  capability: string | null;
  /** The document rendered (zh falls back to en). */
  locale: "en" | "zh";
  title: string;
  /** The modes the document's sections use; empty = no mode switch. */
  modes: string[];
  /** The mode rendered; null for a place without modes. */
  mode: string | null;
  /** The audiences the document has sections for. */
  audiences: SetupGuideAudience[];
  audience: SetupGuideAudience;
  blocks: SetupGuideBlock[];
  /** The check rows, in document order. */
  checks: { id: string; label: string; source: "plugin" | "kernel" }[];
  /** Known variables the rendered text uses without a value (left as written), with why. */
  unresolved: { name: string; reason: UnresolvedReason }[];
  /** The drift hash of this mode and audience (what an ack records). */
  hash: string;
  target: GuideTarget | null;
}

/** The query of the guide route. */
export interface GuideQuery extends GuideTargetQuery {
  mode?: string | undefined;
  audience?: SetupGuideAudience | undefined;
  locale?: "en" | "zh" | undefined;
}

export type VersionFile = { path: string; size: number; sha256: string };

/** A live item with its latest version, as `PluginGuides` reads it. */
export type ItemRow = Awaited<ReturnType<typeof latestItems>>[number];
