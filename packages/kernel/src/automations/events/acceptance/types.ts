import type {
  LocalizedName,
  TriggerEventDeclaration,
  TriggerSource,
  TriggerSubject,
} from "@capybara-hq/plugin-sdk";
import type { AgentLookup } from "../../../agents/agent-lookup.js";
import type { AcceptanceMode, KernelSchemaDb } from "../../../db/kernel-schema.js";
import { ApiError } from "../../../errors.js";
import type { CapabilityAvailability } from "../../../extensions/capability-availability.js";
import type { ExtensionDisplayNames } from "../../../extensions/display-name.js";
import type { ExtensionPointDefaults } from "../../../extensions/point-defaults.js";
import type { InboxItemsService } from "../../../inbox/inbox-items.service.js";
import type { KernelConfigService } from "../../../infra/config/kernel-config.service.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../../../invalidation/audiences.js";
import type { KernelLogger } from "../../../log.js";
import type { OrgLock } from "../../../orgs/org-lock.js";
import type { EffectiveAutomationSettings } from "../../effective-settings.js";
import type { AutomationCaller } from "../../service/types.js";
import type { EventCause, EventRow } from "../deliver.js";

/** How long a work offer stays open (collaboration spec §4.4). */
export const OFFER_TTL_SECONDS = 7 * 24 * 3600;

/**
 * The prompt of an acceptance automation (model-visible, stored on the automation and recorded as
 * each fire's message text). It states only the mechanism: a directed event is any event its
 * source addressed to this person and agent (an assignment, an unassignment, an answer, ...), so
 * what happened is the event block's type, subject and summary, never this text.
 */
export const ACCEPTANCE_PROMPT =
  "The events above were directed to you and your agent by their source; your acceptance rule for that source delivers them to this automation. Each one names its type, its subject and the source's own summary of what happened. Decide from them what, if anything, is now expected of you: do it within what you are allowed to do and report what you did, or say why nothing needs doing.";

/** A person's acceptance rule for one trigger source with directed event types. */
export interface AcceptanceRuleView {
  source: string;
  /** The source's display name. */
  name: LocalizedName;
  /** The person's rule; null = they follow the org's `directedDefault`. */
  mode: AcceptanceMode | null;
}

/** What `GET automations/acceptance` answers. */
export interface AcceptanceRulesView {
  items: AcceptanceRuleView[];
  /** The org's default for a source without a rule (`automations.directedDefault`). */
  directedDefault: AcceptanceMode;
}

/** An open work offer, as its person's inbox shows it. */
export interface AutomationOfferView {
  id: string;
  source: string;
  sourceName: LocalizedName;
  agent: { id: string; name: string };
  eventType: string;
  subject: TriggerSubject;
  /** The extension's summary of what happened (written by people, shown as text). */
  summary: string;
  /** The offer's own inbox item (it carries the push, whose link names it); null if not posted. */
  inboxItemId: string | null;
  createdAt: string;
  expiresAt: string;
}

/**
 * What routing a directed event did: `paused` when the rule is `auto` but the person's acceptance
 * automation is paused or ended (nothing runs); `skipped` when its own audience agent caused it
 * (self-trigger) or another dispatch of it settled it first.
 */
export type RouteOutcome = "fired" | "offered" | "off" | "paused" | "undelivered" | "skipped";

/** The most open offers one inbox read returns. */
export const OFFERS_LIST_MAX = 100;

/** What the dispatcher already knows when it hands a directed event over. */
export interface RouteContext {
  decl: TriggerEventDeclaration;
  /** Every event type the source declares now. */
  declared: readonly TriggerEventDeclaration[];
  cause: EventCause;
  settings: EffectiveAutomationSettings;
  /**
   * The source's `visible()` within its deadline; undefined when it did not answer on the
   * dispatch's last attempt (the dispatcher then left the event `undelivered`).
   */
  visible(accountIds: string[]): Promise<string[] | undefined>;
}

/** An eligible trigger source that declares at least one directed event type. */
export interface DirectedSource {
  source: string;
  declared: TriggerEventDeclaration[];
  impl: TriggerSource;
  config: unknown;
}

/**
 * Live adapter exposing `AcceptanceService` dependencies and `@Transactional` methods to
 * submodules while preserving transaction boundaries on the service instance.
 */
export interface AcceptanceHost {
  readonly db: KernelSchemaDb;
  readonly hints: HintPublisher;
  readonly orgLock: OrgLock;
  readonly config: Pick<KernelConfigService, "get">;
  readonly points: Pick<ExtensionPointDefaults, "providersFor">;
  readonly availability: Pick<CapabilityAvailability, "platformAllows">;
  readonly outbox: Pick<OutboxService, "add">;
  readonly log: Pick<KernelLogger, "info" | "warn">;
  readonly inbox: Pick<InboxItemsService, "post" | "close">;
  readonly agents: Pick<AgentLookup, "get">;
  readonly displayNames: Pick<ExtensionDisplayNames, "many">;

  refuseIn(ev: EventRow, audience: NonNullable<EventRow["audience"]>): Promise<RouteOutcome>;
  routeIn(ev: EventRow, mode: AcceptanceMode, ctx: RouteContext): Promise<RouteOutcome>;
  writeRules(
    orgId: string,
    accountId: string,
    rules: readonly { source: string; mode: AcceptanceMode | null }[],
    caller: AutomationCaller,
    actorTokenId?: string,
  ): Promise<void>;
  acceptIn(
    orgId: string,
    accountId: string,
    offerId: string,
    ev: EventRow,
    decl: TriggerEventDeclaration,
    types: string[],
    settings: EffectiveAutomationSettings,
  ): Promise<{ automationId: string }>;
  declineIn(orgId: string, accountId: string, offerId: string, ev: EventRow): Promise<void>;
  expireOffer(orgId: string, offerId: string, cutoff?: Date): Promise<boolean>;
}

export const offerNotFound = (): ApiError =>
  new ApiError("automation.offer_not_found", "Work offer not found");

export const offerClosed = (): ApiError =>
  new ApiError(
    "automation.offer_closed",
    "This work offer was already accepted, declined or has expired",
  );

export const offerUnavailable = (message: string): ApiError =>
  new ApiError("automation.offer_unavailable", message);

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The directed event types a source declares, sorted. */
export const directedTypes = (declared: readonly TriggerEventDeclaration[]): string[] =>
  [...new Set(declared.filter((d) => d.directed).map((d) => d.type))].sort();

/** An in-app link a kernel inbox item may carry; anything else is left out. */
export const inAppLink = (url: string | undefined): string | undefined =>
  url?.startsWith("/") && !url.startsWith("//") && url.length <= 2048 ? url : undefined;

/** An absolute `http(s)` link (a subject outside the app); anything else is left out. */
export const webLink = (url: string | undefined): string | undefined => {
  if (url === undefined || url.length > 2048) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
};
