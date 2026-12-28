"use client";

import { useToast } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useDecide } from "../../../components/ApprovalCard";
import { useDecideSkillChange } from "../../../components/SkillChangeReview";
import type { Approval, ApprovalScope } from "../../../lib/approvals";
import {
  acceptAutomationOffer,
  addAutomationGrants,
  declineAutomationOffer,
} from "../../../lib/automations";
import {
  type CatalogRequest,
  decideOrgRequest,
  dismissOrgRequest,
  isSetupRequest,
} from "../../../lib/catalog";
import {
  type AutomationOffer,
  clickInboxItemAction,
  dismissInboxItem,
  dismissNotice,
  type OrgNotice,
  type PersonalInboxItem,
} from "../../../lib/inbox";
import { inboxChangeKeys } from "../../../lib/query/inbox";
import { keys } from "../../../lib/query/keys";
import { useAppMutation } from "../../../lib/query/mutation";
import type { SkillChange } from "../../../lib/skills";
import { useErrorMessage } from "../../../lib/use-error-message";
import { localeKey, type Translate } from "./inbox-types";

function requestDecisionMessage(
  notice: string | null | undefined,
  request: CatalogRequest,
  decision: "approve" | "reject",
  td: Translate,
  ts: Translate,
): string {
  if (notice === "needs_another_switch") return td("needsAnotherSwitch");
  if (isSetupRequest(request)) return ts("rejected");
  return decision === "approve" ? td("approved") : td("rejected");
}

export interface InboxActionsCopy {
  t: Translate;
  td: Translate;
  ts: Translate;
  tnn: Translate;
  ti: Translate;
  to: Translate;
  tsa: Translate;
}

/** Mutations and decision handlers for the org inbox. */
export function useInboxActions({
  orgId,
  locale,
  scope,
  copy,
  onMarkDecided,
  onResetSelection,
}: {
  orgId: string;
  locale: string;
  scope: ApprovalScope;
  copy: InboxActionsCopy;
  onMarkDecided(id: string): void;
  onResetSelection(): void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();
  const approvals = useDecide(orgId);
  const changes = useDecideSkillChange(orgId);
  const [requestPending, setRequestPending] = useState<"approve" | "reject">();
  const [noticePending, setNoticePending] = useState(false);

  // Dismissing a notice changes only the inbox
  const dismissMutation = useAppMutation({
    fn: (id: string) => dismissNotice(orgId, id),
    invalidates: () => inboxChangeKeys(orgId),
  });
  // Dismissing a decided request of mine changes only the inbox
  const dismissDecidedMutation = useAppMutation({
    fn: (id: string) => dismissOrgRequest(orgId, id),
    invalidates: () => inboxChangeKeys(orgId),
  });
  // A personal item: pressing a button runs the plugin's action as me; dismissing closes it.
  // Either changes only the inbox (the plugin refreshes its own views).
  const itemActionMutation = useAppMutation({
    fn: (v: { id: string; actionId: string }) =>
      clickInboxItemAction(orgId, v.id, v.actionId, localeKey(locale)),
    invalidates: () => inboxChangeKeys(orgId),
  });
  const dismissItemMutation = useAppMutation({
    fn: (id: string) => dismissInboxItem(orgId, id),
    invalidates: () => inboxChangeKeys(orgId),
  });
  // Accepting work makes (or uses) my acceptance automation, so my automations change too;
  // declining changes only the inbox
  const acceptOfferMutation = useAppMutation({
    fn: (id: string) => acceptAutomationOffer(orgId, id),
    invalidates: () => [keys.org(orgId).automationsAll(), ...inboxChangeKeys(orgId)],
  });
  const declineOfferMutation = useAppMutation({
    fn: (id: string) => declineAutomationOffer(orgId, id),
    invalidates: () => inboxChangeKeys(orgId),
  });
  // Approving a refused tool for my task changes the task's grants and the inbox
  const addGrantMutation = useAppMutation({
    fn: (v: { taskId: string; toolKey: string }) =>
      addAutomationGrants(orgId, v.taskId, [v.toolKey]),
    invalidates: (v) => [keys.org(orgId).automationGrants(v.taskId), ...inboxChangeKeys(orgId)],
  });
  // A catalog request decision changes the catalog's view of the item and the inbox (a failure
  // reads the inbox again through `handled`).
  const decideRequestMutation = useAppMutation({
    fn: (v: { id: string; decision: "approve" | "reject"; reason?: string }) =>
      decideOrgRequest(orgId, v.id, {
        approve: v.decision === "approve",
        ...(v.reason !== undefined && v.reason !== "" ? { reason: v.reason } : {}),
      }),
    invalidates: () => [
      keys.org(orgId).catalog(),
      keys.org(orgId).catalogItemsAll(),
      ...inboxChangeKeys(orgId),
    ],
  });

  /**
   * An item was handled (or failed as already handled elsewhere: it is no longer pending): it is
   * hidden and the first item is selected. A decision invalidated the inbox itself; a failure
   * (`message === null`) reads it again here.
   */
  const handled = (id: string, message: string | null) => {
    if (message !== null) toast.success(message);
    onMarkDecided(id);
    onResetSelection();
    if (message === null) {
      for (const queryKey of inboxChangeKeys(orgId)) void qc.invalidateQueries({ queryKey });
    }
  };

  async function decideOffer(offer: AutomationOffer, decision: "accept" | "decline") {
    try {
      if (decision === "accept") await acceptOfferMutation.mutateAsync(offer.id);
      else await declineOfferMutation.mutateAsync(offer.id);
      handled(offer.id, copy.to(decision === "accept" ? "accepted" : "declined"));
    } catch (e) {
      toast.error(errorMessage(e));
      handled(offer.id, null);
    }
  }

  async function addGrant(taskId: string, toolKey: string) {
    try {
      await addGrantMutation.mutateAsync({ taskId, toolKey });
      toast.success(copy.tsa("added"));
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }

  async function decideApproval(
    approval: Approval,
    decision: "approve" | "deny",
    selectedScope = scope,
  ) {
    // useDecide refreshes the top-bar pending count
    const r = await approvals.decide(approval.id, decision, selectedScope);
    const okMessage = decision === "approve" ? copy.t("approved") : copy.t("denied");
    handled(approval.id, r ? okMessage : null);
  }

  async function decideChange(change: SkillChange, decision: "approve" | "reject") {
    const ok = await changes.decide(change, decision);
    const okMessage =
      decision === "approve" ? copy.t("skillChange.approved") : copy.t("skillChange.rejected");
    handled(change.id, ok ? okMessage : null);
  }

  async function decideRequest(
    request: CatalogRequest,
    decision: "approve" | "reject",
    reason?: string,
  ) {
    setRequestPending(decision);
    try {
      const r = await decideRequestMutation.mutateAsync({
        id: request.id,
        decision,
        ...(reason !== undefined ? { reason: reason.trim() } : {}),
      });
      handled(request.id, requestDecisionMessage(r.notice, request, decision, copy.td, copy.ts));
    } catch (e) {
      toast.error(errorMessage(e));
      handled(request.id, null);
    } finally {
      setRequestPending(undefined);
    }
  }

  async function dismissDecided(request: CatalogRequest) {
    setNoticePending(true);
    try {
      await dismissDecidedMutation.mutateAsync(request.id);
      handled(request.id, copy.tnn("dismissed"));
    } catch (e) {
      toast.error(errorMessage(e));
      handled(request.id, null);
    } finally {
      setNoticePending(false);
    }
  }

  async function pressItemAction(item: PersonalInboxItem, actionId: string) {
    try {
      const r = await itemActionMutation.mutateAsync({ id: item.id, actionId });
      handled(item.id, r.toast ? r.toast[localeKey(locale)] : copy.ti("done"));
    } catch (e) {
      toast.error(errorMessage(e));
      handled(item.id, null);
    }
  }

  async function dismissItem(item: PersonalInboxItem) {
    try {
      await dismissItemMutation.mutateAsync(item.id);
      handled(item.id, copy.ti("dismissed"));
    } catch (e) {
      toast.error(errorMessage(e));
      handled(item.id, null);
    }
  }

  async function dismissOrgNotice(notice: OrgNotice) {
    setNoticePending(true);
    try {
      await dismissMutation.mutateAsync(notice.id);
      handled(notice.id, copy.tnn("dismissed"));
    } catch (e) {
      toast.error(errorMessage(e));
      handled(notice.id, null);
    } finally {
      setNoticePending(false);
    }
  }

  return {
    handled,
    pending: {
      offer: acceptOfferMutation.isPending || declineOfferMutation.isPending,
      item: itemActionMutation.isPending || dismissItemMutation.isPending,
      grant: addGrantMutation.isPending,
      notice: noticePending,
      request: requestPending,
      approval: approvals.pending,
      skillChange: changes.pending,
    },
    handlers: {
      decideOffer,
      pressItemAction,
      dismissItem,
      addGrant,
      dismissNotice: dismissOrgNotice,
      dismissDecided,
      decideRequest,
      decideApproval,
      decideChange,
    },
  };
}
