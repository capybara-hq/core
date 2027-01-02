import type { TriggerEventDeclaration } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module } from "@nestjs/common";
import { AgentLookup, AgentLookupModule } from "../../agents/agent-lookup.js";
import type { AcceptanceMode } from "../../db/kernel-schema.js";
import { CapabilityAvailability } from "../../extensions/capability-availability.js";
import { ExtensionDisplayNames } from "../../extensions/display-name.js";
import { ExtensionsModule } from "../../extensions/extensions.module.js";
import { ExtensionPointDefaults } from "../../extensions/point-defaults.js";
import { InboxItemsModule, InboxItemsService } from "../../inbox/inbox-items.service.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { OutboxService } from "../../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../../infra/tokens.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import { InvalidationHints } from "../../invalidation/invalidation-hints.js";
import { InvalidationHintsModule } from "../../invalidation/invalidation-hints.module.js";
import type { KernelLogger } from "../../log.js";
import { OrgLock, OrgLockModule } from "../../orgs/org-lock.js";
import type { EffectiveAutomationSettings } from "../effective-settings.js";
import type { AutomationCaller } from "../service/types.js";
import {
  acceptOffer,
  acceptOfferIn,
  declineOffer,
  declineOfferIn,
  expireOfferIn,
  listOpenOffers,
} from "./acceptance/offers.js";
import { refuseEventIn, routeEvent, routeEventIn } from "./acceptance/routing.js";
import {
  getAcceptanceRules,
  setAcceptanceRules,
  writeAcceptanceRulesIn,
} from "./acceptance/rules.js";
import type {
  AcceptanceHost,
  AcceptanceRulesView,
  AutomationOfferView,
  RouteContext,
  RouteOutcome,
} from "./acceptance/types.js";
import type { EventRow } from "./deliver.js";

export type { AcceptanceMode } from "../../db/kernel-schema.js";
export {
  ACCEPTANCE_PROMPT,
  type AcceptanceRulesView,
  type AcceptanceRuleView,
  type AutomationOfferView,
  OFFER_TTL_SECONDS,
  OFFERS_LIST_MAX,
  type RouteContext,
  type RouteOutcome,
} from "./acceptance/types.js";

/**
 * Directed events and acceptance (collaboration spec §4.4). A directed event names the person and
 * the agent the work is for (`audience`); work runs as that person, with that agent, only within
 * what the person allowed:
 *
 * - **Rules.** The person's rule for the source (`automation_acceptance`), else the org's
 *   `automations.directedDefault` (default `auto`): `auto` runs the work through the person's
 *   acceptance automation for (source, agent), made by the kernel on first need (owner = the
 *   person, `subject` mode, no grants, `unattended_ask = wait`, every directed type of the source);
 *   `confirm` posts a work offer to the person's inbox; `off` runs nothing. The rule is read on
 *   every event, so switching to `confirm` or `off` takes effect even while the acceptance
 *   automation exists, and a paused one runs nothing.
 * - **Guards** (before the rule): the type must be directed; the person must be an active member
 *   (member role or above) who may use the agent (`AgentLookup.get`) and whom the source's
 *   `visible()` admits, in an org with automations on; otherwise the event is `undelivered`. An
 *   event caused by a run of that person on that agent (self-trigger) runs nothing.
 * - **Offers.** Accept (the person's own act, never an agent's) makes or reuses the acceptance
 *   automation and delivers the event to it, after checking the guards again; decline tells the
 *   person who caused the event (`cause_account_id`, else the cause run's trigger account) through
 *   a kernel inbox item. An offer is open for {@link OFFER_TTL_SECONDS}; past it, it is `expired`
 *   when next read.
 *
 * Every read and write filters by the org; the person acts only on their own rules and offers.
 */
@Injectable()
export class AcceptanceService {
  private readonly host: AcceptanceHost;

  constructor(
    /** Offers publish `inbox` to their person after the commit. */
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(ExtensionPointDefaults)
    private readonly points: Pick<ExtensionPointDefaults, "providersFor">,
    @Inject(CapabilityAvailability)
    private readonly availability: Pick<CapabilityAvailability, "platformAllows">,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "info" | "warn">,
    @Inject(InboxItemsService) private readonly inbox: Pick<InboxItemsService, "post" | "close">,
    @Inject(AgentLookup) private readonly agents: Pick<AgentLookup, "get">,
    @Inject(ExtensionDisplayNames)
    private readonly displayNames: Pick<ExtensionDisplayNames, "many">,
  ) {
    const self = this;
    this.host = {
      get db() {
        return self.kdb.db;
      },
      hints: this.hints,
      orgLock: this.orgLock,
      config: this.config,
      points: this.points,
      availability: this.availability,
      outbox: this.outbox,
      log: this.log,
      inbox: this.inbox,
      agents: this.agents,
      displayNames: this.displayNames,
      refuseIn: (ev, audience) => this.refuseIn(ev, audience),
      routeIn: (ev, mode, ctx) => this.routeIn(ev, mode, ctx),
      writeRules: (orgId, accountId, rules, caller, actorTokenId) =>
        this.writeRules(orgId, accountId, rules, caller, actorTokenId),
      acceptIn: (orgId, accountId, offerId, ev, decl, types, settings) =>
        this.acceptIn(orgId, accountId, offerId, ev, decl, types, settings),
      declineIn: (orgId, accountId, offerId, ev) => this.declineIn(orgId, accountId, offerId, ev),
      expireOffer: (orgId, offerId, cutoff) => this.expireOffer(orgId, offerId, cutoff),
    };
  }

  /**
   * Routes the pending directed event `ev` (the dispatcher's guards for depth, the source and its
   * declarations already passed), see the class. The event ends `dispatched` (fired, offered, off
   * or self-triggered) or `undelivered`.
   */
  route(ev: EventRow, ctx: RouteContext): Promise<RouteOutcome> {
    return routeEvent(this.host, ev, ctx);
  }

  /** Settle a routing refusal and owe its notice in the same transaction. */
  @Transactional()
  private refuseIn(
    ev: EventRow,
    audience: NonNullable<EventRow["audience"]>,
  ): Promise<RouteOutcome> {
    return refuseEventIn(this.host, ev, audience);
  }

  /** {@link route}'s writes, in one transaction under the event row's lock. */
  @Transactional()
  private routeIn(ev: EventRow, mode: AcceptanceMode, ctx: RouteContext): Promise<RouteOutcome> {
    return routeEventIn(this.host, ev, mode, ctx);
  }

  /**
   * The caller's rules (`GET automations/acceptance`): each trigger source that serves the org
   * (not switched off) and declares a directed type, with the caller's rule or null, and the org's
   * default. A source whose `events()` fails or times out is left out.
   */
  rules(orgId: string, accountId: string): Promise<AcceptanceRulesView> {
    return getAcceptanceRules(this.host, orgId, accountId);
  }

  /**
   * Sets the caller's rules (`PUT automations/acceptance`): each `{ source, mode }` stores the
   * rule, `mode: null` removes it (the org default applies again). A rule for a source that is not
   * a serving source with directed types is `automation.event_source_unavailable`; removing one is
   * always allowed. Returns {@link rules}.
   */
  setRules(
    orgId: string,
    accountId: string,
    rules: readonly { source: string; mode: AcceptanceMode | null }[],
    caller: AutomationCaller,
    actorTokenId?: string,
  ): Promise<AcceptanceRulesView> {
    return setAcceptanceRules(this.host, orgId, accountId, rules, caller, actorTokenId);
  }

  @Transactional()
  private writeRules(
    orgId: string,
    accountId: string,
    rules: readonly { source: string; mode: AcceptanceMode | null }[],
    caller: AutomationCaller,
    actorTokenId?: string,
  ): Promise<void> {
    return writeAcceptanceRulesIn(this.host, orgId, accountId, rules, caller, actorTokenId);
  }

  /**
   * The caller's open, unexpired offers, newest first (the inbox's `automation_offer` entries).
   */
  openOffers(orgId: string, accountId: string): Promise<AutomationOfferView[]> {
    return listOpenOffers(this.host, orgId, accountId);
  }

  /**
   * The person accepts their own open offer (`POST automations/offers/:id/accept`): the guards of
   * {@link route} are checked again (`automation.offer_unavailable` when one fails: the source no
   * longer serves the org or shows the subject, the agent cannot be used, automations are off, or
   * the acceptance automation is paused), then the acceptance automation is made or reused and the
   * event delivered to it, and the offer is `accepted`. Another person's offer or an unknown id is
   * `automation.offer_not_found`; one decided or expired is `automation.offer_closed`.
   */
  accept(orgId: string, accountId: string, offerId: string): Promise<{ automationId: string }> {
    return acceptOffer(this.host, orgId, accountId, offerId);
  }

  @Transactional()
  private acceptIn(
    orgId: string,
    accountId: string,
    offerId: string,
    ev: EventRow,
    decl: TriggerEventDeclaration,
    types: string[],
    settings: EffectiveAutomationSettings,
  ): Promise<{ automationId: string }> {
    return acceptOfferIn(this.host, orgId, accountId, offerId, ev, decl, types, settings);
  }

  /**
   * The person declines their own open offer (`POST automations/offers/:id/decline`): the offer is
   * `declined`, its inbox item resolved, and the person who caused the event (the event's
   * `cause_account_id`, else the trigger account of the run that caused it; nobody when neither,
   * or when it is the decliner) gets a kernel inbox item `automation_offer_declined`. Errors as
   * {@link accept}'s.
   */
  decline(orgId: string, accountId: string, offerId: string): Promise<void> {
    return declineOffer(this.host, orgId, accountId, offerId);
  }

  @Transactional()
  private declineIn(
    orgId: string,
    accountId: string,
    offerId: string,
    ev: EventRow,
  ): Promise<void> {
    return declineOfferIn(this.host, orgId, accountId, offerId, ev);
  }

  /**
   * Marks the open offer `offerId` `expired` when it was made at or before `cutoff` (default: its
   * seven days ago, on the database's clock), resolves its inbox item and tells the event's source
   * plugin (`run.lifecycle` `offer_declined`, reason `expired`), all in one transaction; the trigger
   * event sweep calls it for every stale open offer, and offer reads for one found stale. False
   * when the offer was not open or not yet stale (nothing written).
   */
  @Transactional()
  expireOffer(orgId: string, offerId: string, cutoff?: Date): Promise<boolean> {
    return expireOfferIn(this.host, orgId, offerId, cutoff);
  }
}

/**
 * {@link AcceptanceService}: the trigger dispatcher (worker) routes directed events through it; the
 * acceptance routes, the inbox and the Platform operations (API) read and decide through it.
 */
@Module({
  imports: [
    // invalidation hints its writers publish after their commit
    OrgLockModule,
    InvalidationHintsModule,
    ExtensionsModule,
    AgentLookupModule,
    InboxItemsModule,
  ],
  providers: [AcceptanceService],
  exports: [AcceptanceService],
})
export class AcceptanceModule {}
