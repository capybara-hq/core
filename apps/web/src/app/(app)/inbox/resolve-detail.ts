import type { ApprovalText } from "@capybara-hq/design";

("use client");

import type { Approval, ApprovalScope } from "../../../lib/approvals";
import { type CatalogRequest, isSetupRequest } from "../../../lib/catalog";
import {
  type AutomationOffer,
  hasNotice,
  type InboxItem,
  type OrgNotice,
  type PersonalInboxItem,
} from "../../../lib/inbox";
import type { SkillChange } from "../../../lib/skills";
import { skillChangeDetail, toolApprovalDetail } from "./approval-detail";
import { type Detail, knownApproval, type Translate } from "./inbox-types";
import { automationDetail, offerDetail, personalItemDetail } from "./item-details";
import {
  decidedRequestDetail,
  directoryRequestDetail,
  noticeDetail,
  setupDecidedDetail,
  setupRequestDetail,
} from "./request-details";

export interface ResolveInboxDetailParams {
  orgId: string;
  admin: boolean;
  locale: string;
  active: InboxItem | undefined;
  cachedApproval: Approval | undefined;
  review: ApprovalText;
  missing: boolean;
  reading: boolean;
  blocked: boolean;
  retry(): void;
  scope: ApprovalScope;
  setScope(scope: ApprovalScope): void;
  rejectReason: string;
  setRejectReason(v: string): void;
  setConfiguring(request: CatalogRequest): void;
  setDangerAction(next: {
    item: PersonalInboxItem;
    action: PersonalInboxItem["actions"][number];
  }): void;
  openPath(path: string): void;
  openExternal(url: string): void;
  pending: {
    offer: boolean;
    item: boolean;
    grant: boolean;
    notice: boolean;
    request: "approve" | "reject" | undefined;
    approval: "approve" | "deny" | undefined;
    skillChange: "approve" | "reject" | undefined;
  };
  handlers: {
    decideOffer(offer: AutomationOffer, decision: "accept" | "decline"): Promise<void>;
    pressItemAction(item: PersonalInboxItem, actionId: string): Promise<void>;
    dismissItem(item: PersonalInboxItem): Promise<void>;
    addGrant(taskId: string, toolKey: string): Promise<void>;
    dismissNotice(notice: OrgNotice): Promise<void>;
    dismissDecided(request: CatalogRequest): Promise<void>;
    decideRequest(
      request: CatalogRequest,
      decision: "approve" | "reject",
      reason?: string,
    ): Promise<void>;
    decideApproval(
      approval: Approval,
      decision: "approve" | "deny",
      selectedScope?: ApprovalScope,
    ): Promise<void>;
    decideChange(change: SkillChange, decision: "approve" | "reject"): Promise<void>;
  };
  copy: {
    t: Translate;
    ta: Translate;
    td: Translate;
    ts: Translate;
    tnn: Translate;
    ti: Translate;
    to: Translate;
    tdd: Translate;
    tsa: Translate;
    departed: string;
  };
}

/** Dispatches the selected inbox item to its detail builder. */
export function resolveInboxDetail(p: ResolveInboxDetailParams): Detail | null {
  const { active, copy, handlers, pending, locale } = p;
  if (active === undefined) return null;

  if (active.type === "automation_offer") {
    return offerDetail({
      offer: active.offer,
      pending: pending.offer,
      onDecide: (d) => void handlers.decideOffer(active.offer, d),
      to: copy.to,
      locale,
    });
  }
  if (active.type === "item") {
    return personalItemDetail({
      item: active.item,
      pending: pending.item,
      onAction: (actionId) => void handlers.pressItemAction(active.item, actionId),
      onDanger: (action) => p.setDangerAction({ item: active.item, action }),
      onDismiss: () => void handlers.dismissItem(active.item),
      // an in-app path stays on the router; a subject outside the app opens in a new tab
      onOpen: (link) => (link.startsWith("/") ? p.openPath(link) : p.openExternal(link)),
      ti: copy.ti,
      locale,
    });
  }
  if (active.type === "automation_attention") {
    return automationDetail({
      attention: active.attention,
      createdAt: active.createdAt,
      pending: pending.grant,
      onAdd: (k) => void handlers.addGrant(active.attention.taskId, k),
      onOpen: () => p.openPath(`/automations/${encodeURIComponent(active.attention.taskId)}`),
      tsa: copy.tsa,
      t: copy.t,
      departed: copy.departed,
    });
  }
  if (hasNotice(active)) {
    return noticeDetail({
      notice: active.notice,
      pending: pending.notice,
      onDismiss: () => void handlers.dismissNotice(active.notice),
      tnn: copy.tnn,
      t: copy.t,
      locale,
    });
  }
  if (active.type === "catalog_request_decided" && isSetupRequest(active.request)) {
    return setupDecidedDetail({
      request: active.request,
      pending: pending.notice,
      onDismiss: () => void handlers.dismissDecided(active.request),
      ts: copy.ts,
      tdd: copy.tdd,
      t: copy.t,
    });
  }
  if (active.type === "catalog_request" && isSetupRequest(active.request)) {
    return setupRequestDetail({
      request: active.request,
      pending: pending.request,
      reason: p.rejectReason,
      setReason: p.setRejectReason,
      onConfigure: () => p.setConfiguring(active.request),
      onReject: () => void handlers.decideRequest(active.request, "reject", p.rejectReason),
      ts: copy.ts,
      td: copy.td,
      t: copy.t,
      locale,
    });
  }
  if (active.type === "catalog_request_decided") {
    return decidedRequestDetail({
      request: active.request,
      admin: p.admin,
      pending: pending.notice,
      onDismiss: () => void handlers.dismissDecided(active.request),
      tdd: copy.tdd,
      t: copy.t,
      locale,
    });
  }
  if (active.type === "catalog_request") {
    return directoryRequestDetail({
      request: active.request,
      pending: pending.request,
      onDecide: (d) => void handlers.decideRequest(active.request, d),
      td: copy.td,
      t: copy.t,
      locale,
    });
  }
  if (active.type === "tool_approval") {
    return toolApprovalDetail({
      approval: knownApproval(active.approval, p.cachedApproval),
      review: p.review,
      missing: p.missing,
      reading: p.reading,
      blocked: p.blocked,
      retry: p.retry,
      scope: p.scope,
      setScope: p.setScope,
      pending: pending.approval,
      onDecide: (d, chosenScope) => void handlers.decideApproval(active.approval, d, chosenScope),
      openConversation: () => p.openPath(active.approval.conversationPath),
      locale,
      t: copy.t,
      ta: copy.ta,
    });
  }
  return skillChangeDetail({
    orgId: p.orgId,
    change: active.skillChange,
    pending: pending.skillChange,
    onDecide: (d) => void handlers.decideChange(active.skillChange, d),
    t: copy.t,
  });
}
