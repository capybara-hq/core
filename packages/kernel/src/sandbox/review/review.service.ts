import type { Logger } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { EventLog } from "../../conversations/event-log.js";
import { ExtensionHost } from "../../extensions/host.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { KERNEL_LOGGER } from "../../infra/tokens.js";
import { ModelPurposesService } from "../../models/purposes.js";
import { StepLog } from "../../runtime/step-log.js";
import { REVIEW_ASK_REASON, REVIEW_PURPOSE, readPersonMessages } from "./classifier.js";
import { escalationAskReason, type PermissionApprover } from "./permission-candidate.js";
import { decideCommandReview } from "./review-service/command-decision.js";
import { reviewLoopbackPort, reviewSiteAccess } from "./review-service/device-service.js";
import { decidePermission } from "./review-service/permission-decision.js";
import { grantedRules, rootConversationOf, writtenInTree } from "./review-service/queries.js";
import {
  type CommandReview,
  type LoopbackPortReviewInput,
  type ReviewCall,
  type ReviewInput,
  type ReviewRuntimeContext,
  type ReviewVerdict,
  type SiteAccessReviewInput,
  withEscalation,
} from "./review-service/types.js";

export { escalationAskReason, quotedJustification } from "./permission-candidate.js";
export type {
  CommandReview,
  LoopbackPortReviewInput,
  ReviewCall,
  ReviewInput,
  ReviewVerdict,
  SiteAccessReviewInput,
} from "./review-service/types.js";
export {
  LOOPBACK_FULL_ACCESS_REASON,
  LOOPBACK_UNATTENDED_WHY,
  loopbackAskReason,
  loopbackRefusedReason,
  REVIEW_REASONS,
  SITE_ACCESS_FULL_ACCESS_REASON,
} from "./review-service/types.js";

/**
 * The command review the tool pipeline calls (auto mode spec §5): stage 1 the pure rule table, stage
 * 2 the classifier on the `review` model purpose for the `unsure` hits, then the conversation's
 * session grants. `deny` rules apply in auto and sandbox mode alike and nothing turns a `deny` into
 * an allow; an `ask` becomes a `deny` at once in an unattended run (the pipeline does that).
 *
 * The service never throws: any failure is `ask`. Reads the rule hit's session grant from PG before
 * returning an `ask` (the "allow similar in this session" decision records the rule, not the exact
 * command).
 */
@Injectable()
export class CommandReviewService implements CommandReview {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(ModelPurposesService)
    private readonly purposes: Pick<ModelPurposesService, "chat" | "chatLimits" | "resolve">,
    @Inject(StepLog)
    private readonly stepLog: Pick<StepLog, "appendReported" | "appendCounted" | "appendAudited">,
    @Inject(EventLog) private readonly eventLog: Pick<EventLog, "notify">,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(KERNEL_LOGGER) private readonly log: Logger,
    /** Extension hooks (absent in a hand-built test service: none fire). */
    @Inject(ExtensionHost)
    private readonly host: Pick<ExtensionHost, "hooks" | "current"> | undefined,
  ) {}

  private get db() {
    return this.kdb.db;
  }

  private get runtimeContext(): ReviewRuntimeContext {
    return {
      log: this.log,
      classifierDeps: {
        purposes: this.purposes,
        eventLog: this.eventLog,
        stepLog: this.stepLog,
        config: this.config,
        log: this.log,
        hooks: this.host?.hooks,
      },
      classifierMapped: (orgId) => this.classifierMapped(orgId),
      rootConversationOf: (orgId, conversationId) =>
        rootConversationOf(this.db, orgId, conversationId),
      grantedRules: (rootConversationId) => grantedRules(this.db, rootConversationId),
      writtenInTree: (orgId, rootConversationId, facts) =>
        writtenInTree(this.db, orgId, rootConversationId, facts),
      personMessages: (conversationId) =>
        readPersonMessages(this.db, conversationId, this.config.get().sandbox.review.messageTokens),
    };
  }

  async review(input: ReviewInput & ReviewCall): Promise<ReviewVerdict> {
    try {
      return await decideCommandReview(this.runtimeContext, input, (inp, result, opts) =>
        this.decidePermission(inp, result, opts),
      );
    } catch (err) {
      // fail closed: a review that could not run is an ask, never an allow
      this.log.warn("command review failed; asking", {
        conversationId: input.conversationId,
        callId: input.callId,
        toolKey: input.toolKey,
        err,
      });
      const escalation =
        input.permissionCandidate?.scopeKind === "sandbox-escalation"
          ? input.permissionCandidate.escalation
          : undefined;
      return {
        decision: "ask",
        by: "rule",
        reason: escalation
          ? withEscalation(escalationAskReason(escalation), REVIEW_ASK_REASON)
          : REVIEW_ASK_REASON,
        rule: null,
      };
    }
  }

  async reviewLoopbackPort(
    input: LoopbackPortReviewInput,
  ): Promise<ReviewVerdict & { approver: PermissionApprover }> {
    return reviewLoopbackPort(this.runtimeContext, input);
  }

  async reviewSiteAccess(
    input: SiteAccessReviewInput,
  ): Promise<ReviewVerdict & { approver: PermissionApprover }> {
    return reviewSiteAccess(this.runtimeContext, input);
  }

  private async decidePermission(
    input: ReviewInput & ReviewCall,
    result: Parameters<typeof decidePermission>[2],
    opts: Parameters<typeof decidePermission>[3],
  ): Promise<ReviewVerdict> {
    return decidePermission(this.runtimeContext, input, result, opts);
  }

  /** Whether a `review` model purpose is mapped and usable in the organization. */
  private async classifierMapped(orgId: string): Promise<boolean> {
    try {
      await this.purposes.resolve(orgId, REVIEW_PURPOSE);
      return true;
    } catch {
      // an unmapped purpose (or one the org cannot use) means no classifier: unsure becomes ask
      return false;
    }
  }
}
