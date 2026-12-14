"use client";

import {
  type ActionRowProps,
  ApprovalFileRow,
  Button,
  CodeBlock,
  ConfirmDialog,
  clipCommand,
  DateTime,
  Field,
  formatDateTime,
  InboxPage,
  ItemList,
  LinkButton,
  type ListDetailFact,
  ListDetailList,
  Stack,
  StatusMark,
  Text,
  Textarea,
  TextLink,
  useTimeZone,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useState } from "react";
import {
  ApprovalInput,
  commandLeadOf,
  ScopePicker,
  useDecide,
} from "../../../components/ApprovalCard";
import { PendingConnectorDialog } from "../../../components/agent/PendingConnectorDialog";
import { ErrorFrame } from "../../../components/ErrorFrame";
import { NoAccess } from "../../../components/NoAccess";
import { PermissionScopeDetail } from "../../../components/PermissionScopeDetail";
import { Person } from "../../../components/Person";
import { SandboxEscalationDetail } from "../../../components/SandboxEscalationDetail";
import { SiteApprovalBody } from "../../../components/SiteApprovalBody";
import {
  requesterOf,
  SkillChangeReview,
  useDecideSkillChange,
} from "../../../components/SkillChangeReview";
import { usePagePath, usePathWord } from "../../../components/shell/path";
import { Link, useRouter } from "../../../i18n/navigation";
import {
  type Approval,
  type ApprovalScope,
  siteApprovalOf,
  siteApprovalScopes,
} from "../../../lib/approvals";
import {
  acceptAutomationOffer,
  addAutomationGrants,
  connectionOf,
  declineAutomationOffer,
  reviewHoldOf,
} from "../../../lib/automations";
import {
  type CatalogRequest,
  decideOrgRequest,
  requesterOf as directoryRequester,
  dismissOrgRequest,
  displayNameOf,
  enableSubjectHref,
  isNetworkRequest,
  isSetupRequest,
  requestSubject,
  requestVersion,
} from "../../../lib/catalog";
import { useHashItem } from "../../../lib/hash-item";
import {
  type AutomationAttention,
  type AutomationOffer,
  clickInboxItemAction,
  dismissInboxItem,
  dismissNotice,
  hasNotice,
  type InboxItem,
  isShowable,
  localizedText,
  type OrgNotice,
  type PersonalInboxItem,
} from "../../../lib/inbox";
import { roleAtLeast } from "../../../lib/members";
import { networkGrantHost } from "../../../lib/network-hosts";
import { entryOfRequest } from "../../../lib/pending-connectors";
import { approvalQuery } from "../../../lib/query/conversation";
import { inboxChangeKeys, inboxQuery } from "../../../lib/query/inbox";
import { keys } from "../../../lib/query/keys";
import { useAppMutation } from "../../../lib/query/mutation";
import { usePageQuery } from "../../../lib/query/page-query";
import { useWorkspace } from "../../../lib/query/workspace";
import type { SkillChange } from "../../../lib/skills";
import { approvalToolLabel, toolLabelText } from "../../../lib/tool-label";
import { useErrorMessage } from "../../../lib/use-error-message";
import NotFound from "../not-found";

/**
 * `/inbox`: what waits on me (`GET /inbox` by type): tool call approvals, skill changes of the
 * shared agents I own and catalog requests (InboxPage: the list, the detail, the ActionRow). From
 * the query cache (the layout prefetched the inbox and the first item's skill change on a first
 * load); a decision hides the item at once and invalidates the inbox.
 */
export default function InboxPageView() {
  const ws = useWorkspace();
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <InboxView orgId={ws.orgId} admin={roleAtLeast(ws.role, "admin")} />;
}

function InboxView({ orgId, admin }: { orgId: string; admin: boolean }) {
  const read = usePageQuery(inboxQuery(orgId));
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  return <Inbox orgId={orgId} admin={admin} inbox={read.kind === "ready" ? read.data : null} />;
}

function Inbox({
  orgId,
  admin,
  inbox,
}: {
  orgId: string;
  /** An org admin: a decided request links to the plugin on the Plugins surface. */
  admin: boolean;
  /** `null` while it loads. */
  inbox: { items: InboxItem[]; truncated?: boolean } | null;
}) {
  const here = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("inbox");
  const locale = useLocale();
  const toast = useToast();
  const ta = useTranslations("approval");
  const router = useRouter();
  const qc = useQueryClient();
  // Items decided here: hidden at once, before the inbox is read again (their actions can't be
  // pressed twice meanwhile).
  const [decided, setDecided] = useState<ReadonlySet<string>>(new Set());
  const rows = (inbox?.items ?? []).filter((i) => isShowable(i) && !decided.has(subjectOf(i)));
  const truncated = inbox?.truncated === true;
  const [activeId, setActiveId] = useState<string>();
  // The two-level stack (spec §6.47): the list is the page until an item is opened; the open item
  // is in the URL hash, so the system back closes it and `#item=<id>` deep-links.
  const hashItem = useHashItem();
  // an offer's push opens its own item's id: the offer stands for it
  const wanted = hashItem.id ?? activeId;
  const active =
    rows.find(
      (a) => a.id === wanted || (a.type === "automation_offer" && a.offer.inboxItemId === wanted),
    ) ?? rows[0];
  const [scope, setScope] = useState<ApprovalScope>("once");
  const approvals = useDecide(orgId);
  const changes = useDecideSkillChange(orgId);
  const td = useTranslations("catalog.inbox");
  const errorMessage = useErrorMessage();
  const [requestPending, setRequestPending] = useState<"approve" | "reject">();
  // A connector setup request (ruling P4-7): the reason a rejection sends, and the configure dialog
  const [rejectReason, setRejectReason] = useState("");
  const [configuring, setConfiguring] = useState<CatalogRequest | null>(null);
  const ts = useTranslations("inbox.setup");
  const tnn = useTranslations("inbox.orgNotice");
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
  const ti = useTranslations("inbox.item");
  // A `danger` button of a personal item waits for its confirmation here
  const [dangerAction, setDangerAction] = useState<{
    item: PersonalInboxItem;
    action: PersonalInboxItem["actions"][number];
  } | null>(null);
  // A personal item: pressing a button runs the plugin's action as me; dismissing closes it.
  // Either changes only the inbox (the plugin refreshes its own views).
  const itemActionMutation = useAppMutation({
    fn: (v: { id: string; actionId: string }) =>
      clickInboxItemAction(orgId, v.id, v.actionId, locale === "zh" ? "zh" : "en"),
    invalidates: () => inboxChangeKeys(orgId),
  });
  const dismissItemMutation = useAppMutation({
    fn: (id: string) => dismissInboxItem(orgId, id),
    invalidates: () => inboxChangeKeys(orgId),
  });
  const to = useTranslations("inbox.offer");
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
  async function decideOffer(offer: AutomationOffer, decision: "accept" | "decline") {
    try {
      if (decision === "accept") await acceptOfferMutation.mutateAsync(offer.id);
      else await declineOfferMutation.mutateAsync(offer.id);
      handled(offer.id, to(decision === "accept" ? "accepted" : "declined"));
    } catch (e) {
      toast.error(errorMessage(e));
      handled(offer.id, null);
    }
  }
  const tdd = useTranslations("inbox.requestDecided");
  const tsa = useTranslations("inboxAutomation");
  const tnr = useTranslations("inbox.network");
  const departed = useTranslations("people")("departed");
  // Approving a refused tool for my task changes the task's grants and the inbox
  const addGrantMutation = useAppMutation({
    fn: (v: { taskId: string; toolKey: string }) =>
      addAutomationGrants(orgId, v.taskId, [v.toolKey]),
    invalidates: (v) => [keys.org(orgId).automationGrants(v.taskId), ...inboxChangeKeys(orgId)],
  });
  async function addGrant(taskId: string, toolKey: string) {
    try {
      await addGrantMutation.mutateAsync({ taskId, toolKey });
      toast.success(tsa("added"));
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }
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
  // What this tab already knows of the selected approval (a conversation's card, a decision, a
  // supersession event read it): a cached inbox item that is no longer pending offers no actions.
  // Only the cache is read here: no request.
  const approvalQ = approvalQuery(
    orgId,
    active?.type === "tool_approval" ? active.approval.id : "",
  );
  const cachedApproval = useQuery({
    ...approvalQ,
    enabled: false,
  }).data;
  // 换一项时审批范围回到「仅本次」
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在选中项变化时重置
  useEffect(() => {
    setScope("once");
    setRejectReason("");
  }, [active?.id]);

  const timeZone = useTimeZone();
  const labels: Labels = {
    skillChange: { share: t("skillChange.kind.share"), version: t("skillChange.kind.version") },
    request: td("label"),
    setup: ts("label"),
    setupDecided: ts("decidedLabel"),
    notice: tnn,
    decided: tdd("label"),
    approved: tdd("approved"),
    rejected: tdd("rejected"),
    cancelled: tdd("cancelled"),
    schedule: tsa("label"),
    automationReason: (a) => automationReason(a, tsa, departed),
    network: tnr("label"),
    networkDecided: tnr("decidedLabel"),
    item: (i) => personalItemTexts(i, ti, locale),
    offer: to("label"),
  };
  /**
   * An item was handled (or failed as already handled elsewhere: it is no longer pending): it is
   * hidden and the first item is selected. A decision invalidated the inbox itself; a failure
   * (`message === null`) reads it again here.
   */
  const handled = (id: string, message: string | null) => {
    if (message !== null) toast.success(message);
    setDecided((s) => new Set(s).add(id));
    setActiveId(undefined);
    hashItem.close();
    if (message === null) {
      for (const queryKey of inboxChangeKeys(orgId)) void qc.invalidateQueries({ queryKey });
    }
  };

  async function decideApproval(
    approval: Approval,
    decision: "approve" | "deny",
    selectedScope = scope,
  ) {
    // 顶栏待处理数的刷新由 useDecide 负责
    const r = await approvals.decide(approval.id, decision, selectedScope);
    handled(approval.id, r ? (decision === "approve" ? t("approved") : t("denied")) : null);
  }

  async function decideChange(change: SkillChange, decision: "approve" | "reject") {
    const ok = await changes.decide(change, decision);
    handled(
      change.id,
      ok ? (decision === "approve" ? t("skillChange.approved") : t("skillChange.rejected")) : null,
    );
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
      handled(
        request.id,
        r.notice === "needs_another_switch"
          ? td("needsAnotherSwitch")
          : isSetupRequest(request)
            ? ts("rejected")
            : isNetworkRequest(request)
              ? tnr(decision === "approve" ? "approved" : "rejected")
              : decision === "approve"
                ? td("approved")
                : td("rejected"),
      );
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
      handled(request.id, tnn("dismissed"));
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
      handled(item.id, r.toast ? r.toast[locale === "zh" ? "zh" : "en"] : ti("done"));
    } catch (e) {
      toast.error(errorMessage(e));
      handled(item.id, null);
    }
  }

  async function dismissItem(item: PersonalInboxItem) {
    try {
      await dismissItemMutation.mutateAsync(item.id);
      handled(item.id, ti("dismissed"));
    } catch (e) {
      toast.error(errorMessage(e));
      handled(item.id, null);
    }
  }

  async function dismiss(notice: OrgNotice) {
    setNoticePending(true);
    try {
      await dismissMutation.mutateAsync(notice.id);
      handled(notice.id, tnn("dismissed"));
    } catch (e) {
      toast.error(errorMessage(e));
      handled(notice.id, null);
    } finally {
      setNoticePending(false);
    }
  }

  const detail: Detail | null =
    active === undefined
      ? null
      : active.type === "automation_offer"
        ? offerDetail({
            offer: active.offer,
            pending: acceptOfferMutation.isPending || declineOfferMutation.isPending,
            onDecide: (d) => void decideOffer(active.offer, d),
            to,
            locale,
          })
        : active.type === "item"
          ? personalItemDetail({
              item: active.item,
              pending: itemActionMutation.isPending || dismissItemMutation.isPending,
              onAction: (actionId) => void pressItemAction(active.item, actionId),
              onDanger: (action) => setDangerAction({ item: active.item, action }),
              onDismiss: () => void dismissItem(active.item),
              // an in-app path stays on the router; a subject outside the app opens in a new tab
              onOpen: (link) =>
                link.startsWith("/")
                  ? router.push(link)
                  : window.open(link, "_blank", "noopener,noreferrer"),
              ti,
              locale,
            })
          : active.type === "automation_attention"
            ? automationDetail({
                attention: active.attention,
                createdAt: active.createdAt,
                pending: addGrantMutation.isPending,
                onAdd: (k) => void addGrant(active.attention.taskId, k),
                onOpen: () =>
                  router.push(`/automations/${encodeURIComponent(active.attention.taskId)}`),
                tsa,
                t,
                departed,
              })
            : hasNotice(active)
              ? noticeDetail({
                  notice: active.notice,
                  pending: noticePending,
                  onDismiss: () => void dismiss(active.notice),
                  tnn,
                  t,
                  locale,
                })
              : active.type === "catalog_request_decided" && isNetworkRequest(active.request)
                ? networkDecidedDetail({
                    request: active.request,
                    pending: noticePending,
                    onDismiss: () => void dismissDecided(active.request),
                    tnr,
                    tdd,
                    t,
                  })
                : active.type === "catalog_request" && isNetworkRequest(active.request)
                  ? networkRequestDetail({
                      request: active.request,
                      pending: requestPending,
                      reason: rejectReason,
                      setReason: setRejectReason,
                      onDecide: (d) => void decideRequest(active.request, d, rejectReason),
                      tnr,
                      td,
                      t,
                      departed,
                    })
                  : active.type === "catalog_request_decided" && isSetupRequest(active.request)
                    ? setupDecidedDetail({
                        request: active.request,
                        pending: noticePending,
                        onDismiss: () => void dismissDecided(active.request),
                        ts,
                        tdd,
                        t,
                      })
                    : active.type === "catalog_request" && isSetupRequest(active.request)
                      ? setupRequestDetail({
                          request: active.request,
                          pending: requestPending,
                          reason: rejectReason,
                          setReason: setRejectReason,
                          onConfigure: () => setConfiguring(active.request),
                          onReject: () =>
                            void decideRequest(active.request, "reject", rejectReason),
                          ts,
                          td,
                          t,
                          locale,
                        })
                      : active.type === "catalog_request_decided"
                        ? decidedRequestDetail({
                            request: active.request,
                            admin,
                            pending: noticePending,
                            onDismiss: () => void dismissDecided(active.request),
                            tdd,
                            t,
                            locale,
                          })
                        : active.type === "catalog_request"
                          ? directoryRequestDetail({
                              request: active.request,
                              pending: requestPending,
                              onDecide: (d) => void decideRequest(active.request, d),
                              td,
                              t,
                              locale,
                            })
                          : active.type === "tool_approval"
                            ? toolApprovalDetail({
                                approval: knownApproval(active.approval, cachedApproval),
                                scope,
                                setScope,
                                pending: approvals.pending,
                                onDecide: (d, chosenScope) =>
                                  void decideApproval(active.approval, d, chosenScope),
                                openConversation: () =>
                                  router.push(active.approval.conversationPath),
                                locale,
                                t,
                                ta,
                              })
                            : skillChangeDetail({
                                orgId,
                                change: active.skillChange,
                                pending: changes.pending,
                                onDecide: (d) => void decideChange(active.skillChange, d),
                                t,
                              });

  if (inbox === null) {
    return (
      <InboxPage
        header={{ path: [...here, pw("inbox")], title: t("title") }}
        // The loaded inbox opens its first item: its facts and the decision row
        factsLabel={t("inspectorTitle")}
        actionRow={{
          secondary: { label: ta("deny"), onSelect: () => {} },
          primary: { label: ta("approve"), onSelect: () => {} },
        }}
        loading={{ facts: { rows: 4, keyWidth: "10ch" } }}
      />
    );
  }
  const setupAgent = configuring?.agent ?? null;
  return (
    <>
      {dangerAction !== null && (
        <ConfirmDialog
          open
          danger
          onOpenChange={(o) => {
            if (!o) setDangerAction(null);
          }}
          title={ti("confirmTitle", {
            action: dangerAction.action.label[locale === "zh" ? "zh" : "en"],
          })}
          description={
            <Text variant="prose">
              {ti("confirmHint", {
                title: localizedText(dangerAction.item.title, locale),
                action: dangerAction.action.label[locale === "zh" ? "zh" : "en"],
              })}
            </Text>
          }
          confirmLabel={dangerAction.action.label[locale === "zh" ? "zh" : "en"]}
          onConfirm={async () => {
            const { item, action } = dangerAction;
            setDangerAction(null);
            await pressItemAction(item, action.id);
          }}
        />
      )}
      {configuring !== null && setupAgent !== null && (
        <PendingConnectorDialog
          orgId={orgId}
          agentId={setupAgent.id}
          agentName={setupAgent.name}
          entries={(configuring.connectors ?? []).map(entryOfRequest)}
          onClose={() => setConfiguring(null)}
          onDone={() => handled(configuring.id, ts("configured"))}
        />
      )}
      <InboxPage
        header={{
          path: [...here, pw("inbox")],
          title: t("title"),
          count: `${rows.length}${truncated ? "+" : ""}`,
        }}
        {...(rows.length === 0 ? { empty: { text: t("empty"), hint: t("emptyHint") } } : {})}
        open={hashItem.id !== null && rows.some((a) => a.id === hashItem.id)}
        onBack={hashItem.close}
        onRefresh={() =>
          Promise.all(inboxChangeKeys(orgId).map((queryKey) => qc.invalidateQueries({ queryKey })))
        }
        list={
          <ListDetailList
            label={t("listLabel")}
            items={rows.map((item) => {
              const r = rowOf(item, labels, locale);
              return {
                id: item.id,
                title: r.title,
                ...(r.trailing !== null ? { trailing: r.trailing } : {}),
                ...(r.description !== "" ? { meta: r.description } : {}),
                at: formatDateTime(item.createdAt, "compact", timeZone),
                ...(waitsForMe(item) ? { waiting: true } : {}),
              };
            })}
            current={active?.id}
            onOpen={(id) => {
              setActiveId(id);
              hashItem.open(id);
            }}
          />
        }
        {...(detail
          ? {
              title: detail.title,
              ...(detail.status !== undefined ? { status: detail.status } : {}),
              facts: detail.facts,
              factsLabel: t("inspectorTitle"),
              ...(detail.aside !== undefined ? { aside: detail.aside } : {}),
              actionRow: detail.actionRow,
            }
          : {})}
      >
        <Stack gap={12}>
          {truncated && (
            <Text variant="small" tone="warn">
              {t("truncated")}
            </Text>
          )}
          {detail ? detail.content : rows.length > 0 ? <Text tone="muted">{t("pick")}</Text> : null}
        </Stack>
      </InboxPage>
    </>
  );
}

/**
 * An item that waits for my decision (the row's warn dot, spec §6.47); notices, answers and
 * personal items without buttons don't.
 */
const waitsForMe = (i: InboxItem): boolean =>
  (i.type === "item" && i.item.actions.length > 0) ||
  i.type === "automation_offer" ||
  i.type === "tool_approval" ||
  i.type === "skill_change" ||
  i.type === "automation_attention" ||
  i.type === "catalog_request";

/** The id of what an item asks to decide (the approval, the skill change, the request, the notice). */
const subjectOf = (i: InboxItem): string =>
  i.type === "tool_approval"
    ? i.approval.id
    : i.type === "skill_change"
      ? i.skillChange.id
      : i.type === "automation_attention" || i.type === "item" || i.type === "automation_offer"
        ? i.id
        : hasNotice(i)
          ? i.notice.id
          : i.request.id;

/** The labels the row titles start with. */
interface Labels {
  skillChange: Record<SkillChange["kind"], string>;
  request: string;
  setup: string;
  setupDecided: string;
  notice: Translate;
  decided: string;
  approved: string;
  rejected: string;
  cancelled: string;
  schedule: string;
  automationReason(a: AutomationAttention): string;
  network: string;
  networkDecided: string;
  item(i: PersonalInboxItem): { source: string; label: string | null };
  offer: string;
}

/**
 * One list row (spec §5.7): it leads with what the item is about (the tool, the skill, the
 * plugin's display name), the version beside it (never cut, the name takes the ellipsis), and
 * the kind of item on the second line (共享技能 · the agent, 已共享 · the org, 上传已确认 …).
 */
function rowOf(
  item: InboxItem,
  labels: Labels,
  locale: string,
): { title: string; trailing: string | null; description: string } {
  const joined = (...parts: string[]) => parts.filter((p) => p !== "").join(" · ");
  if (item.type === "automation_offer") {
    const o = item.offer;
    return {
      title: o.subject.title,
      trailing: null,
      description: joined(labels.offer, o.sourceName[locale === "zh" ? "zh" : "en"], o.agent.name),
    };
  }
  if (item.type === "item") {
    const texts = labels.item(item.item);
    return {
      title: localizedText(item.item.title, locale),
      trailing: null,
      description: joined(texts.source, texts.label ?? ""),
    };
  }
  if (item.type === "automation_attention") {
    const a = item.attention;
    return {
      title: a.name,
      trailing: null,
      description: joined(labels.schedule, labels.automationReason(a)),
    };
  }
  if (item.type === "skill_change") {
    const c = item.skillChange;
    return {
      title: c.name,
      trailing: null,
      description: joined(labels.skillChange[c.kind], c.agent.name),
    };
  }
  if (
    (item.type === "catalog_request" || item.type === "catalog_request_decided") &&
    isNetworkRequest(item.request)
  ) {
    const r = item.request;
    return {
      title: (r.network?.hosts ?? []).join(", ") || "—",
      trailing: null,
      description:
        item.type === "catalog_request"
          ? joined(labels.network, r.requestedByName ?? "")
          : joined(
              labels.networkDecided,
              r.status === "approved" ? labels.approved : labels.rejected,
            ),
    };
  }
  if (
    (item.type === "catalog_request" || item.type === "catalog_request_decided") &&
    isSetupRequest(item.request)
  ) {
    const r = item.request;
    return {
      title: r.agent?.name ?? "—",
      trailing: null,
      description:
        item.type === "catalog_request"
          ? labels.setup
          : joined(
              labels.setupDecided,
              r.status === "approved" ? labels.approved : labels.rejected,
            ),
    };
  }
  if (item.type === "catalog_request") {
    const version = requestVersion(item.request);
    return {
      title: displayNameOf(requestSubject(item.request), locale),
      trailing: version === null ? null : versionLabel(version),
      description: labels.request,
    };
  }
  if (hasNotice(item)) {
    const n = item.notice;
    const line = noticeLine(n, labels.notice, locale);
    return line.name === null
      ? { title: line.label, trailing: null, description: "" }
      : {
          title: line.name,
          trailing: line.version,
          description: joined(line.label, line.subtitle),
        };
  }
  if (item.type === "catalog_request_decided") {
    return {
      title: displayNameOf(requestSubject(item.request), locale),
      trailing: null,
      description: joined(
        labels.decided,
        item.request.status === "approved"
          ? labels.approved
          : item.request.status === "cancelled"
            ? labels.cancelled
            : labels.rejected,
      ),
    };
  }
  return {
    title: toolLabelText(approvalToolLabel(item.approval, locale)),
    trailing: null,
    description: item.approval.agent.name,
  };
}

/** The platform's own item kinds that read with their own copy (`inbox.item.kinds.<kind>`). */
const KERNEL_ITEM_KINDS: ReadonlySet<string> = new Set([
  "automation_depth_stopped",
  "automation_offer_declined",
]);

/**
 * A personal item's source (the plugin's display name, or the platform's own label) and, for the
 * platform's own kinds, the label of its kind and its hint (null otherwise).
 */
function personalItemTexts(
  i: PersonalInboxItem,
  ti: Translate,
  locale: string,
): { source: string; label: string | null; hint: string | null } {
  const source =
    i.source === "kernel"
      ? ti("platform")
      : (i.pluginName?.[locale === "zh" ? "zh" : "en"] ?? i.plugin ?? "");
  const known = i.source === "kernel" && KERNEL_ITEM_KINDS.has(i.kind);
  return {
    source,
    label: known ? ti(`kinds.${i.kind}.label`) : null,
    hint: !known
      ? null
      : i.kind === "automation_offer_declined"
        ? ti("kinds.automation_offer_declined.hint", {
            person: factName(i.detail, "declinedBy") ?? ti("someone"),
            agent: factName(i.detail, "agent") ?? ti("theirAgent"),
          })
        : ti(`kinds.${i.kind}.hint`),
  };
}

/** The `name` of the object fact `key` of a platform item's detail, when it is a non-empty string. */
function factName(detail: Record<string, unknown> | null, key: string): string | null {
  const v = detail?.[key];
  if (typeof v !== "object" || v === null) return null;
  const name = (v as { name?: unknown }).name;
  return typeof name === "string" && name !== "" ? name : null;
}

/**
 * Where a personal item opens: its in-app link, else (a platform item about something outside the
 * app) the absolute `http(s)` URL its detail keeps; null when neither.
 */
function itemLink(i: PersonalInboxItem): string | null {
  if (i.link !== null) return i.link;
  const url = i.source === "kernel" ? i.detail?.subjectUrl : undefined;
  return typeof url === "string" && /^https?:\/\//.test(url) ? url : null;
}

/**
 * One of my personal items (collaboration spec §4.9): its body (the platform's own kinds read with
 * their own copy), a link to open, and its buttons. The first two buttons that are not `danger`
 * stand in the action row (dismiss as its cancel), the others in the content; a `danger` button
 * is a danger button there and asks for confirmation (`onDanger`) before it runs. Without a plain
 * button, dismiss is the primary and open the secondary.
 */
function personalItemDetail({
  item,
  pending,
  onAction,
  onDanger,
  onDismiss,
  onOpen,
  ti,
  locale,
}: {
  item: PersonalInboxItem;
  pending: boolean;
  onAction(actionId: string): void;
  onDanger(action: PersonalInboxItem["actions"][number]): void;
  onDismiss(): void;
  onOpen(link: string): void;
  ti: Translate;
  locale: string;
}): Detail {
  const texts = personalItemTexts(item, ti, locale);
  const label = (a: PersonalInboxItem["actions"][number]) => a.label[locale === "zh" ? "zh" : "en"];
  const plain = item.actions.filter((a) => a.style !== "danger");
  const danger = item.actions.filter((a) => a.style === "danger");
  const [first, second, ...rest] = plain;
  const button = (a: PersonalInboxItem["actions"][number]) => ({
    label: label(a),
    onSelect: () => onAction(a.id),
    disabled: pending,
  });
  const link = itemLink(item);
  const actionRow: ActionRowProps =
    first === undefined
      ? {
          primary: {
            label: ti("dismiss"),
            onSelect: onDismiss,
            loading: pending,
            disabled: pending,
          },
          ...(link !== null
            ? { secondary: { label: ti("open"), onSelect: () => onOpen(link) } }
            : {}),
        }
      : {
          cancel: { label: ti("dismiss"), onSelect: onDismiss, disabled: pending },
          ...(second !== undefined ? { secondary: button(second) } : {}),
          primary: { ...button(first), loading: pending },
        };
  const body = texts.hint ?? localizedText(item.body, locale);
  const title = localizedText(item.title, locale);
  return {
    title,
    ...(texts.label !== null
      ? { status: <StatusMark status="waiting" label={texts.label} /> }
      : {}),
    facts: [
      { label: ti("source"), value: texts.source },
      ...(link !== null && first !== undefined
        ? [{ label: ti("open"), value: <TextLink href={link}>{title}</TextLink> }]
        : []),
      { label: ti("expires"), value: <DateTime value={item.expiresAt} /> },
    ],
    actionRow,
    content: (
      <Stack gap={12}>
        {body !== "" && <Text variant="prose">{body}</Text>}
        {rest.map((a) => (
          <Button key={a.id} density="dense" disabled={pending} onClick={() => onAction(a.id)}>
            {label(a)}
          </Button>
        ))}
        {danger.map((a) => (
          <Button
            key={a.id}
            variant="danger"
            density="dense"
            disabled={pending}
            onClick={() => onDanger(a)}
          >
            {label(a)}
          </Button>
        ))}
      </Stack>
    ),
  };
}

/**
 * Work a source assigned to me and my agent (collaboration spec §4.4): what happened, the source,
 * the agent and when the offer expires. Accept (primary) lets the agent work on it as me through my
 * acceptance automation for the source; decline (secondary) tells whoever assigned it.
 */
function offerDetail({
  offer,
  pending,
  onDecide,
  to,
  locale,
}: {
  offer: AutomationOffer;
  pending: boolean;
  onDecide(decision: "accept" | "decline"): void;
  to: Translate;
  locale: string;
}): Detail {
  const source = offer.sourceName[locale === "zh" ? "zh" : "en"];
  const agent = offer.agent.name || offer.agent.id;
  const url = offer.subject.url;
  return {
    title: offer.subject.title,
    status: <StatusMark status="waiting" label={to("label")} />,
    facts: [
      { label: to("source"), value: source },
      { label: to("agent"), value: agent },
      ...(url !== undefined && url !== ""
        ? [{ label: to("item"), value: <TextLink href={url}>{offer.subject.title}</TextLink> }]
        : []),
      { label: to("expires"), value: <DateTime value={offer.expiresAt} /> },
    ],
    actionRow: {
      secondary: { label: to("decline"), onSelect: () => onDecide("decline"), disabled: pending },
      primary: {
        label: to("accept"),
        onSelect: () => onDecide("accept"),
        loading: pending,
        disabled: pending,
      },
    },
    content: (
      <Stack gap={12}>
        <Text variant="prose">{to("hint", { source, agent })}</Text>
        {offer.summary !== "" && <Text variant="prose">{offer.summary}</Text>}
      </Stack>
    ),
  };
}

/** Why a task needs me, in one line. */
function automationReason(a: AutomationAttention, tsa: Translate, departed: string): string {
  // an admin pause always names its admin: null is one who has left ("Former member")
  if (a.reason === "admin") return tsa("reason.admin", { name: a.pausedBy?.name ?? departed });
  return tsa(`reason.${a.reason}`);
}

/**
 * My automation that needs me (automations spec §8): why, and for refused tools each one
 * with what to do: 加入预先批准的工具, 需要你没有的角色 (no action), or 连接 <slug> for a personal
 * connector. The primary opens the task.
 */
function automationDetail({
  attention: a,
  createdAt,
  pending,
  onAdd,
  onOpen,
  tsa,
  t,
  departed,
}: {
  attention: AutomationAttention;
  createdAt: string;
  pending: boolean;
  onAdd(toolKey: string): void;
  onOpen(): void;
  tsa: Translate;
  t: Translate;
  /** "Former member": the name of an admin who has left. */
  departed: string;
}): Detail {
  const reason = automationReason(a, tsa, departed);
  // a call the command review held is no grant: the task run shows it, the inbox never offers it
  const missing = a.missing.filter((k) => reviewHoldOf(k) === null);
  return {
    facts: [
      { label: tsa("task"), value: a.name },
      { label: tsa("reasonLabel"), value: reason },
      { label: t("requested"), value: <DateTime value={createdAt} /> },
    ],
    actionRow: { primary: { label: tsa("open"), onSelect: onOpen } },
    title: a.name,
    status: <StatusMark status="waiting" label={tsa("label")} />,
    content: (
      <Stack gap={12}>
        <Text variant="prose">{reason}</Text>
        {a.error !== null && a.error !== undefined && <Text variant="prose">{a.error}</Text>}
        {missing.length > 0 && (
          <ItemList
            label={tsa("missing")}
            rows={missing.map((k) => {
              const host = networkGrantHost(k);
              if (host !== null) {
                if ((a.needsAdmin ?? []).includes(k)) {
                  return { id: k, title: host, status: { label: tsa("needsAdmin") } };
                }
                return {
                  id: k,
                  title: host,
                  actions: (
                    <Button density="dense" disabled={pending} onClick={() => onAdd(k)}>
                      {tsa("addDomain")}
                    </Button>
                  ),
                };
              }
              const slug = connectionOf(k);
              if (slug !== null) {
                return {
                  id: k,
                  title: slug,
                  actions: (
                    <LinkButton href="/account/connections" density="dense">
                      {tsa("connect", { slug })}
                    </LinkButton>
                  ),
                };
              }
              if (a.needsRole.includes(k)) {
                return { id: k, title: k, status: { label: tsa("needsRole") } };
              }
              return {
                id: k,
                title: k,
                actions: (
                  <Button density="dense" disabled={pending} onClick={() => onAdd(k)}>
                    {tsa("add")}
                  </Button>
                ),
              };
            })}
          />
        )}
      </Stack>
    ),
  };
}

/**
 * The inbox's approval with what the cache knows of it since: a cached detail that is no longer
 * pending (decided, superseded) wins over the listed copy.
 */
function knownApproval(listed: Approval, cached: Approval | undefined): Approval {
  return cached !== undefined && cached.id === listed.id && cached.status !== "pending"
    ? { ...listed, ...cached }
    : listed;
}

/**
 * The open item (spec §6.47, §5.7): its title and status, its facts (translated labels), what
 * belongs with them, the content after them and the decision row.
 */
interface Detail {
  title: string;
  status?: ReactNode;
  facts: ListDetailFact[];
  aside?: ReactNode | undefined;
  content: ReactNode;
  actionRow: ActionRowProps;
}

type Translate = ReturnType<typeof useTranslations>;

/** 工具调用审批：参数、范围单选；批准 / 拒绝。 */
function toolApprovalDetail({
  approval,
  scope,
  setScope,
  pending,
  onDecide,
  openConversation,
  locale,
  t,
  ta,
}: {
  approval: Approval;
  scope: ApprovalScope;
  setScope(scope: ApprovalScope): void;
  pending: "approve" | "deny" | undefined;
  onDecide(decision: "approve" | "deny", scope?: ApprovalScope): void;
  openConversation(): void;
  locale: string;
  t: Translate;
  ta: Translate;
}): Detail {
  // A command review ask (auto mode spec §5.4): an empty argument box would let its owner allow
  // the held command without ever reading it, so the ask draws what runs instead.
  const command = approval.kind === "command" ? (approval.command ?? null) : null;
  // a file ask (write or read) names its target path
  const file = command !== null && command.kind !== "command";
  const shown =
    command === null ? null : file ? (command.path ?? command.command) : command.command;
  // what is asked, worded from the ask's facts (the kernel's reason is model-facing English)
  const lead = command === null ? undefined : commandLeadOf({}, approval);
  // decided or superseded meanwhile (a cached item): final, without approve, deny or a scope
  const final = approval.status !== "pending";
  // A secure input request: the secret fields are typed on the web card only (as the IM card
  // says), so there is no submit here.
  const secure = approval.kind === "secure_input";
  const personCount = approval.personFields?.length ?? 0;
  const person = secure && !final;
  const reviewInChat =
    person ||
    !!command?.outsideExec ||
    (approval.detail && "class" in approval.detail && approval.detail.class === "private");
  const site = siteApprovalOf(approval);
  const open = { label: t("openConversation"), onSelect: openConversation };
  const deny = {
    label: ta("deny"),
    onSelect: () => onDecide("deny"),
    loading: pending === "deny",
    disabled: pending !== undefined,
  };
  const [firstSiteScope, secondSiteScope] = site ? siteApprovalScopes(approval) : [];
  const siteApprove = (choice: "once" | "session") => ({
    label: ta(`site.scope.${choice}`),
    onSelect: () => onDecide("approve", choice),
    loading: pending === "approve",
    disabled: pending !== undefined,
  });
  return {
    title: site
      ? ta(`site.title.${site.action}`, { origin: site.origin })
      : command === null
        ? toolLabelText(approvalToolLabel(approval, locale))
        : ta(
            command.kind === "write"
              ? "command.titleWrite"
              : command.kind === "read"
                ? "command.titleRead"
                : "command.title",
          ),
    status: final ? (
      <StatusMark
        status={
          approval.status === "approved"
            ? "success"
            : approval.status === "denied"
              ? "failed"
              : "cancelled" // as ApprovalCard: expired, cancelled, skipped, superseded
        }
        label={ta(`decision.${approval.status as Exclude<typeof approval.status, "pending">}`)}
      />
    ) : (
      <StatusMark status="waiting" label={ta("waiting")} />
    ),
    // Translated labels only (spec §6.47); the tool key is the one mono value.
    facts: [
      { label: ta("tool"), value: approval.toolKey, mono: true },
      ...(approval.connector ? [{ label: ta("connector"), value: approval.connector.name }] : []),
      ...(command === null
        ? []
        : [
            { label: ta("command.device"), value: command.deviceName },
            {
              label: ta("command.reason"),
              value:
                lead === undefined ? (
                  command.reason
                ) : (
                  <Stack gap={4}>
                    <Text variant="small">{ta(`command.lead.${lead.key}`, lead.values)}</Text>
                    {lead.detail ? (
                      <Text variant="small" tone="muted">
                        {command.reason}
                      </Text>
                    ) : null}
                  </Stack>
                ),
            },
          ]),
      { label: ta("agent"), value: approval.agent.name },
      // a link, never the raw id
      {
        label: t("conversation"),
        value: <TextLink href={approval.conversationPath}>{t("openConversation")}</TextLink>,
      },
      { label: t("requested"), value: <DateTime value={approval.createdAt} /> },
      { label: ta("expires"), value: <DateTime value={approval.expiresAt} /> },
    ],
    // a person approval's one way to the conversation is the primary action
    aside:
      final || reviewInChat ? undefined : (
        <Stack direction="row">
          <Button onClick={openConversation}>{t("openConversation")}</Button>
        </Stack>
      ),
    actionRow: final
      ? { primary: open }
      : reviewInChat || (site && firstSiteScope === undefined)
        ? { primary: open, secondary: deny }
        : firstSiteScope !== undefined
          ? {
              ...(secondSiteScope !== undefined
                ? { secondary: siteApprove(secondSiteScope), cancel: deny }
                : { secondary: deny }),
              primary: siteApprove(firstSiteScope),
            }
          : {
              secondary: deny,
              primary: {
                label: ta("approve"),
                onSelect: () => onDecide("approve"),
                loading: pending === "approve",
                disabled: pending !== undefined,
              },
            },
    content: (
      <div data-approval-id={approval.id}>
        <Stack gap={12}>
          {person && (
            <Text variant="prose">{ta("secureInput.webOnly", { count: personCount })}</Text>
          )}
          {/* the file the call takes: the person decides on these bytes, not the bare fileId */}
          {approval.file !== undefined && (
            <ApprovalFileRow
              file={{
                name: approval.file.name,
                size: approval.file.size,
                sha256: approval.file.sha256,
                ...(approval.file.thumbnail !== undefined
                  ? { thumbnail: approval.file.thumbnail }
                  : {}),
              }}
            />
          )}
          {site ? (
            final ? null : (
              <SiteApprovalBody action={site.action} detail={site.detail} />
            )
          ) : secure ? null : command === null ? (
            <Stack gap={4}>
              <Text variant="small" tone="muted">
                {ta("input")}
              </Text>
              <ApprovalInput input={approval.input} />
            </Stack>
          ) : (
            <CodeBlock
              text={clipCommand(shown ?? "")}
              framed={false}
              {...(file ? { title: ta("command.path") } : {})}
            />
          )}
          {command?.permissionScope !== undefined && command.escalation === undefined && (
            <PermissionScopeDetail
              scope={command.permissionScope}
              targetPath={command.targetPath}
            />
          )}
          {command?.escalation !== undefined && (
            <SandboxEscalationDetail
              justification={command.escalation.justification}
              workingRoot={command.workingRoot}
              background={command.escalation.background}
              maxSeconds={command.escalation.maxSeconds}
            />
          )}
          {approval.status === "superseded" ? (
            <Text variant="prose" tone="muted">
              {ta(
                approval.supersededReason === "authority-changed"
                  ? "superseded.authorityChanged"
                  : "superseded.user",
              )}
            </Text>
          ) : null}
          {!final && !person && site === undefined && (
            <ScopePicker
              approval={approval}
              value={scope}
              onChange={setScope}
              disabled={pending !== undefined}
            />
          )}
        </Stack>
      </div>
    ),
  };
}

/**
 * A skill change (the inbox lists only those the current user may decide as its owner): the card
 * shows the diff; approve / reject.
 */
function skillChangeDetail({
  orgId,
  change,
  pending,
  onDecide,
  t,
}: {
  orgId: string;
  change: SkillChange;
  pending: "approve" | "reject" | undefined;
  onDecide(decision: "approve" | "reject"): void;
  t: Translate;
}): Detail {
  return {
    facts: [
      { label: t("skillChange.agent"), value: change.agent.name },
      {
        label: t("skillChange.requester"),
        value: <Person person={requesterOf(change)} size={16} />,
      },
      // a link where the reader may open it (the requester), else a dash, never the raw id
      {
        label: t("conversation"),
        value:
          change.conversationPath === null ? (
            "—"
          ) : (
            <TextLink href={change.conversationPath}>{t("openConversation")}</TextLink>
          ),
      },
      { label: t("requested"), value: <DateTime value={change.createdAt} /> },
    ],
    actionRow: {
      secondary: {
        label: t("skillChange.reject"),
        onSelect: () => onDecide("reject"),
        loading: pending === "reject",
        disabled: pending !== undefined,
      },
      primary: {
        label: t("skillChange.approve"),
        onSelect: () => onDecide("approve"),
        loading: pending === "approve",
        disabled: pending !== undefined,
      },
    },
    title: change.name,
    content: <SkillChangeReview key={change.id} orgId={orgId} change={change} />,
  };
}

/** 成员提交的目录申请（组织管理员）：条目、版本与说明；批准 / 拒绝。 */
function directoryRequestDetail({
  request,
  pending,
  onDecide,
  td,
  t,
  locale,
}: {
  request: CatalogRequest;
  pending: "approve" | "reject" | undefined;
  onDecide(decision: "approve" | "reject"): void;
  td: Translate;
  t: Translate;
  locale: string;
}): Detail {
  const subject = requestSubject(request);
  const name = displayNameOf(subject, locale);
  const version = requestVersion(request);
  return {
    facts: [
      { label: td("requester"), value: <Person person={directoryRequester(request)} size={16} /> },
      { label: td("version"), value: version === null ? "—" : versionLabel(version) },
      { label: t("requested"), value: <DateTime value={request.createdAt} /> },
    ],
    actionRow: {
      secondary: {
        label: td("reject"),
        onSelect: () => onDecide("reject"),
        loading: pending === "reject",
        disabled: pending !== undefined,
      },
      primary: {
        label: td("approve"),
        onSelect: () => onDecide("approve"),
        loading: pending === "approve",
        disabled: pending !== undefined,
      },
    },
    title: td("title", { name }),
    status: <StatusMark status="waiting" label={td("label")} />,
    content: (
      <Stack gap={8}>
        {request.note !== "" && (
          <Stack gap={4}>
            <Text variant="small" tone="muted">
              {td("note")}
            </Text>
            <Text variant="prose">{request.note}</Text>
          </Stack>
        )}
        <Text variant="small" tone="muted">
          {td("hint")}
        </Text>
        {subject.id !== null && (
          <Text>
            <Link href={`/plugins/${encodeURIComponent(subject.id)}`}>{td("openItem")}</Link>
          </Text>
        )}
      </Stack>
    ),
  };
}

/** The conversation a network request came from, when the member sent it. */
function conversationLinkOf(request: CatalogRequest): string | null {
  const id = request.network?.conversationId ?? null;
  return id === null ? null : `/chat/${encodeURIComponent(id)}`;
}

/**
 * A member's request to allow hosts in the org's sandbox network (org admins, network ask spec
 * §5.3): the hosts, who asked and why, the conversation it came from; approve adds the hosts to the
 * org's list (an org following the platform's list keeps its own copy from then on), reject sends
 * the optional reason typed here.
 */
function networkRequestDetail({
  request,
  pending,
  reason,
  setReason,
  onDecide,
  tnr,
  td,
  t,
  departed,
}: {
  request: CatalogRequest;
  pending: "approve" | "reject" | undefined;
  reason: string;
  setReason(v: string): void;
  onDecide(decision: "approve" | "reject"): void;
  tnr: Translate;
  td: Translate;
  t: Translate;
  /** "Former member": the name of a requester who has left. */
  departed: string;
}): Detail {
  const hosts = request.network?.hosts ?? [];
  const chat = conversationLinkOf(request);
  return {
    facts: [
      { label: td("requester"), value: <Person person={directoryRequester(request)} size={16} /> },
      { label: tnr("hosts"), value: String(hosts.length) },
      { label: t("requested"), value: <DateTime value={request.createdAt} /> },
    ],
    actionRow: {
      secondary: {
        label: td("reject"),
        onSelect: () => onDecide("reject"),
        loading: pending === "reject",
        disabled: pending !== undefined,
      },
      primary: {
        label: tnr("approve"),
        onSelect: () => onDecide("approve"),
        loading: pending === "approve",
        disabled: pending !== undefined,
      },
    },
    title: tnr("title", { name: directoryRequester(request)?.name ?? departed }),
    status: <StatusMark status="waiting" label={tnr("label")} />,
    content: (
      <Stack gap={12}>
        <ItemList label={tnr("hosts")} rows={hosts.map((h) => ({ id: h, title: h }))} />
        {request.note !== "" && (
          <Stack gap={4}>
            <Text variant="small" tone="muted">
              {td("note")}
            </Text>
            <Text variant="prose">{request.note}</Text>
          </Stack>
        )}
        <Text variant="prose">{tnr("hint")}</Text>
        {chat !== null && (
          <Text>
            <Link href={chat}>{t("openConversation")}</Link>
          </Text>
        )}
        <Field label={tnr("reasonLabel")} optional help={tnr("reasonHelp")}>
          <Textarea
            name="reason"
            rows={2}
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>
      </Stack>
    ),
  };
}

/**
 * My network request, decided: the hosts are allowed now (run the command again) or the reason
 * it was rejected; a link to the conversation; dismiss.
 */
function networkDecidedDetail({
  request,
  pending,
  onDismiss,
  tnr,
  tdd,
  t,
}: {
  request: CatalogRequest;
  pending: boolean;
  onDismiss(): void;
  tnr: Translate;
  tdd: Translate;
  t: Translate;
}): Detail {
  const approved = request.status === "approved";
  const hosts = (request.network?.hosts ?? []).join(", ");
  const chat = conversationLinkOf(request);
  return {
    facts: [
      { label: tdd("status"), value: approved ? tdd("approved") : tdd("rejected") },
      { label: t("requested"), value: <DateTime value={request.createdAt} /> },
      ...(request.decidedAt !== null
        ? [{ label: tdd("decidedAt"), value: <DateTime value={request.decidedAt} /> }]
        : []),
    ],
    actionRow: {
      primary: { label: tdd("dismiss"), onSelect: onDismiss, loading: pending, disabled: pending },
    },
    title: tnr(approved ? "titleApproved" : "titleRejected", { hosts }),
    status: (
      <StatusMark
        status={approved ? "success" : "failed"}
        label={approved ? tdd("approved") : tdd("rejected")}
      />
    ),
    content: (
      <Stack gap={8}>
        <Text variant="prose">{approved ? tnr("hintApproved") : tnr("hintRejected")}</Text>
        {!approved && request.reason !== null && request.reason !== "" && (
          <Stack gap={4}>
            <Text variant="small" tone="muted">
              {tdd("reason")}
            </Text>
            <Text variant="prose">{request.reason}</Text>
          </Stack>
        )}
        {chat !== null && (
          <Text>
            <Link href={chat}>{t("openConversation")}</Link>
          </Text>
        )}
      </Stack>
    ),
  };
}

/**
 * A connector setup request (org admins, ruling P4-7): the agent, the requester and the connectors
 * it still needs; configure opens the configure dialog (per connector: pick or create, then bind; the
 * request closes on the last bind), reject sends the optional reason typed here.
 */
function setupRequestDetail({
  request,
  pending,
  reason,
  setReason,
  onConfigure,
  onReject,
  ts,
  td,
  t,
  locale,
}: {
  request: CatalogRequest;
  pending: "approve" | "reject" | undefined;
  reason: string;
  setReason(v: string): void;
  onConfigure(): void;
  onReject(): void;
  ts: Translate;
  td: Translate;
  t: Translate;
  locale: string;
}): Detail {
  const connectors = request.connectors ?? [];
  const agent = request.agent?.name ?? "—";
  return {
    facts: [
      { label: td("requester"), value: <Person person={directoryRequester(request)} size={16} /> },
      { label: ts("agent"), value: agent },
      { label: ts("count"), value: String(connectors.length) },
      { label: t("requested"), value: <DateTime value={request.createdAt} /> },
    ],
    actionRow: {
      secondary: {
        label: ts("reject"),
        onSelect: onReject,
        loading: pending === "reject",
        disabled: pending !== undefined,
      },
      primary: {
        label: ts("configure"),
        onSelect: onConfigure,
        disabled: pending !== undefined || connectors.length === 0,
      },
    },
    title: ts("title", { agent }),
    status: <StatusMark status="waiting" label={ts("label")} />,
    content: (
      <Stack gap={12}>
        <Text variant="prose">{ts("hint")}</Text>
        <ItemList
          label={ts("connectors")}
          rows={connectors.map((c) => ({
            id: c.key,
            title: c.label,
            meta:
              "template" in c.source
                ? ts("fromTemplate", {
                    name:
                      c.source.template.displayName !== null
                        ? displayNameOf(
                            { name: c.label, displayName: c.source.template.displayName },
                            locale,
                          )
                        : c.label,
                  })
                : ts("needs", {
                    protocol: c.source.needs.protocol,
                    endpoint: c.source.needs.endpoint,
                  }),
          }))}
        />
        <Field label={ts("reasonLabel")} optional help={ts("reasonHelp")}>
          <Textarea
            name="reason"
            rows={2}
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>
      </Stack>
    ),
  };
}

/**
 * My connector setup request, decided (the agent's owner): every connector configured
 * (`approved`), or rejected with the reason; a link to the agent's Tools section; dismiss.
 */
function setupDecidedDetail({
  request,
  pending,
  onDismiss,
  ts,
  tdd,
  t,
}: {
  request: CatalogRequest;
  pending: boolean;
  onDismiss(): void;
  ts: Translate;
  tdd: Translate;
  t: Translate;
}): Detail {
  const approved = request.status === "approved";
  const agent = request.agent;
  const name = agent?.name ?? "—";
  return {
    facts: [
      { label: tdd("status"), value: approved ? tdd("approved") : tdd("rejected") },
      { label: ts("agent"), value: name },
      { label: t("requested"), value: <DateTime value={request.createdAt} /> },
      ...(request.decidedAt !== null
        ? [{ label: tdd("decidedAt"), value: <DateTime value={request.decidedAt} /> }]
        : []),
    ],
    actionRow: {
      primary: { label: tdd("dismiss"), onSelect: onDismiss, loading: pending, disabled: pending },
    },
    title: ts(approved ? "titleApproved" : "titleRejected", { agent: name }),
    status: (
      <StatusMark
        status={approved ? "success" : "failed"}
        label={approved ? tdd("approved") : tdd("rejected")}
      />
    ),
    content: (
      <Stack gap={8}>
        <Text variant="prose">{approved ? ts("hintApproved") : ts("hintRejected")}</Text>
        {!approved && request.reason !== null && request.reason !== "" && (
          <Stack gap={4}>
            <Text variant="small" tone="muted">
              {tdd("reason")}
            </Text>
            <Text variant="prose">{request.reason}</Text>
          </Stack>
        )}
        {agent !== null && agent !== undefined && !agent.deleted && (
          <Text>
            <Link href={`/agents/${encodeURIComponent(agent.id)}?s=tools`}>{ts("openAgent")}</Link>
          </Text>
        )}
      </Stack>
    ),
  };
}

/** My request, decided: approved (it is usable now) or rejected with the reason; dismiss. */
function decidedRequestDetail({
  request,
  admin,
  pending,
  onDismiss,
  tdd,
  t,
  locale,
}: {
  request: CatalogRequest;
  /** Only org admins have the Plugins surface the decided item links to. */
  admin: boolean;
  pending: boolean;
  onDismiss(): void;
  tdd: Translate;
  t: Translate;
  locale: string;
}): Detail {
  const subject = requestSubject(request);
  const name = displayNameOf(subject, locale);
  const approved = request.status === "approved";
  // an enable request a switch change cancelled: the member asks again for what is needed now
  const cancelled = request.status === "cancelled";
  const outcome = approved ? "approved" : cancelled ? "cancelled" : "rejected";
  // an enable request (the member's own subject, a follower's too) leads back to where it is used
  // (its picker), never to the admins' Plugins page
  const useHref =
    request.enable != null ? enableSubjectHref(request.enable.subject, request.status) : null;
  return {
    facts: [
      { label: tdd("status"), value: tdd(outcome) },
      { label: t("requested"), value: <DateTime value={request.createdAt} /> },
      ...(request.decidedAt !== null
        ? [{ label: tdd("decidedAt"), value: <DateTime value={request.decidedAt} /> }]
        : []),
    ],
    actionRow: {
      primary: { label: tdd("dismiss"), onSelect: onDismiss, loading: pending, disabled: pending },
    },
    title: tdd(approved ? "titleApproved" : cancelled ? "titleCancelled" : "titleRejected", {
      name,
    }),
    status: (
      <StatusMark
        status={approved ? "success" : cancelled ? "cancelled" : "failed"}
        label={tdd(outcome)}
      />
    ),
    content: (
      <Stack gap={8}>
        <Text variant="prose">
          {tdd(approved ? "hintApproved" : cancelled ? "hintCancelled" : "hintRejected")}
        </Text>
        {!approved && !cancelled && request.reason !== null && request.reason !== "" && (
          <Stack gap={4}>
            <Text variant="small" tone="muted">
              {tdd("reason")}
            </Text>
            <Text variant="prose">{request.reason}</Text>
          </Stack>
        )}
        {useHref !== null ? (
          <Text>
            <Link href={useHref}>{tdd("openSubject")}</Link>
          </Text>
        ) : (
          // the plugin page is an org admin's (management pages need it): members get no link
          admin &&
          request.enable == null &&
          subject.id !== null && (
            <Text>
              <Link href={`/plugins/${encodeURIComponent(subject.id)}`}>{tdd("openItem")}</Link>
            </Text>
          )
        )}
      </Stack>
    ),
  };
}

/** An org notice (org admins): what happened; dismiss. */
function noticeDetail({
  notice,
  pending,
  onDismiss,
  tnn,
  t,
  locale,
}: {
  locale: string;
  notice: OrgNotice;
  pending: boolean;
  onDismiss(): void;
  tnn: Translate;
  t: Translate;
}): Detail {
  const line = noticeLine(notice, tnn, locale);
  return {
    facts: [
      ...line.rows.map((r) => ({ label: r.k, value: r.v })),
      { label: t("requested"), value: <DateTime value={notice.createdAt} /> },
    ],
    actionRow: {
      primary: {
        label: tnn("dismiss"),
        onSelect: onDismiss,
        loading: pending,
        disabled: pending,
      },
    },
    title: line.title,
    content: <Text variant="prose">{line.hint}</Text>,
  };
}

/**
 * The texts of an org notice: the row label, the item name (null for a
 * kind this app does not know), the row's second line, the detail's title, hint and key rows. A
 * kind or a detail it does not know reads generically.
 */
function noticeLine(
  notice: OrgNotice,
  tnn: Translate,
  locale: string,
): {
  label: string;
  name: string | null;
  /** The version the row shows beside the name (`v0.1.0`), null when it has none. */
  version: string | null;
  subtitle: string;
  title: string;
  hint: string;
  rows: { k: string; v: string }[];
} {
  const unknown = {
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
  const text = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
  // A plugin is named by its display name when the notice carries one (upload notices)
  const dn = d.displayName as { zh?: unknown; en?: unknown } | null | undefined;
  const localized = dn?.[locale === "zh" ? "zh" : "en"];
  const name = typeof localized === "string" && localized !== "" ? localized : id;
  const v = (x: unknown) => (typeof x === "string" && x !== "" ? versionLabel(x) : "");
  switch (notice.kind) {
    case "item_shared": {
      const org = d.org;
      const orgName =
        org === "all_orgs"
          ? tnn("allOrgs")
          : typeof org === "object" && org !== null
            ? text((org as { name?: unknown }).name)
            : "";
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
    case "shared_item_updated": {
      const from = v(d.from);
      const to = v(d.to);
      const o = d.owner as { kind?: string; name?: string } | undefined;
      const owner = o?.kind === "org" ? text(o.name) : tnn("ownerPlatform");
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
    default:
      return unknown;
  }
}
