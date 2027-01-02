"use client";

import {
  ConfirmDialog,
  formatDateTime,
  InboxPage,
  ListDetailList,
  Stack,
  Text,
  useApprovalText,
  useTimeZone,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useState } from "react";
import { PendingConnectorDialog } from "../../../components/agent/PendingConnectorDialog";
import { useApprovalResume } from "../../../components/approval-card/resume";
import { approvalSubject, privateCommandOf } from "../../../components/approval-card/review";
import { ErrorFrame } from "../../../components/ErrorFrame";
import { NoAccess } from "../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../components/shell/path";
import { useRouter } from "../../../i18n/navigation";
import type { ApprovalScope } from "../../../lib/approvals";
import type { CatalogRequest } from "../../../lib/catalog";
import { useHashItem } from "../../../lib/hash-item";
import {
  type InboxItem,
  isShowable,
  localizedText,
  type PersonalInboxItem,
} from "../../../lib/inbox";
import { roleAtLeast } from "../../../lib/members";
import { entryOfRequest } from "../../../lib/pending-connectors";
import { approvalQuery } from "../../../lib/query/conversation";
import { inboxChangeKeys, inboxQuery } from "../../../lib/query/inbox";
import { usePageQuery } from "../../../lib/query/page-query";
import { useWorkspace } from "../../../lib/query/workspace";
import NotFound from "../not-found";
import { automationReason, personalItemTexts } from "./inbox-copy";
import { rowOf } from "./inbox-rows";
import {
  type Detail,
  knownApproval,
  type Labels,
  localeKey,
  subjectOf,
  waitsForMe,
} from "./inbox-types";
import { resolveInboxDetail } from "./resolve-detail";
import { useInboxActions } from "./use-inbox-actions";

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

function inboxDetailProps(detail: Detail | null, factsLabel: string) {
  if (detail === null) return {};
  return {
    title: detail.title,
    ...(detail.status !== undefined ? { status: detail.status } : {}),
    facts: detail.facts,
    factsLabel,
    ...(detail.aside !== undefined ? { aside: detail.aside } : {}),
    actionRow: detail.actionRow,
  };
}

function inboxMainContent(detail: Detail | null, hasRows: boolean, pickLabel: string): ReactNode {
  if (detail) return detail.content;
  if (hasRows) return <Text tone="muted">{pickLabel}</Text>;
  return null;
}

/** Keep a removed approval's original facts while the detail read learns its outcome. */
function useInboxSelection(rows: InboxItem[], wanted: string | undefined) {
  const [pinned, setPinned] = useState<Extract<InboxItem, { type: "tool_approval" }>>();
  const selected = wanted ?? pinned?.id;
  const match = rows.find(
    (a) => a.id === selected || (a.type === "automation_offer" && a.offer.inboxItemId === selected),
  );
  const active =
    match ??
    (selected === pinned?.id ? pinned : undefined) ??
    (wanted === undefined ? rows[0] : undefined);
  const nextPin = active?.type === "tool_approval" ? active : undefined;
  if (nextPin !== pinned) setPinned(nextPin);
  const removed = !!nextPin && !rows.includes(nextPin);
  return { active, removed, nextPin };
}

type ToolApproval = Extract<InboxItem, { type: "tool_approval" }>;

function approvalPosition(
  rows: InboxItem[],
  pin: ToolApproval | undefined,
  subject: string | undefined,
) {
  if (!pin) return undefined;
  const approvals = rows.filter((row) => row.type === "tool_approval");
  const index = approvals.findIndex((row) => row.id === pin.id);
  return {
    index: index + 1 || 1,
    total: index < 0 ? 1 : approvals.length,
    subject: subject || pin.approval.toolKey,
  };
}

function useInboxApproval(
  orgId: string,
  listed: ToolApproval["approval"] | undefined,
  removed: boolean,
  decided: ReadonlySet<string>,
  pending: "approve" | "deny" | undefined,
) {
  // What this tab already knows of the selected approval (a conversation's card, a decision, a
  // supersession event read it): a cached inbox item that is no longer pending offers no actions.
  // If it disappeared, read that same id to learn its outcome.
  const qc = useQueryClient();
  const approvalQ = approvalQuery(orgId, listed?.id ?? "");
  const approvalRead = useQuery({
    ...approvalQ,
    enabled: (query) =>
      removed &&
      pending === undefined &&
      !decided.has(listed?.id ?? "") &&
      (query.state.data?.status ?? "pending") === "pending",
    staleTime: 0,
    retry: false,
  });

  const cachedApproval = approvalRead.data;
  const current = listed && knownApproval(listed, cachedApproval);
  const unresolved = removed && current?.status === "pending";
  const resume = useApprovalResume(
    current?.status === "pending" ? current.id : undefined,
    async () => {
      // During the selection commit an observer's refetch can still target the previous row.
      // A previous visit may still be fetching the same key. Do not let query
      // deduplication turn that old response into this visit's proof.
      void qc.cancelQueries({ queryKey: approvalQ.queryKey, exact: true });
      const result = await qc.fetchQuery({ ...approvalQ, staleTime: 0, retry: false });
      if (result.id !== listed?.id) throw new Error("Unexpected approval");
    },
    () => void qc.cancelQueries({ queryKey: approvalQ.queryKey, exact: true }),
  );
  const subject = privateCommandOf(current) ? undefined : approvalSubject(current);
  const review = useApprovalText(subject ?? "", listed?.id);

  return {
    subject,
    detail: {
      cachedApproval,
      review,
      missing: subject === undefined || unresolved || approvalRead.isError || resume.blocked,
      reading: resume.checking || approvalRead.isFetching || (unresolved && pending !== undefined),
      blocked: resume.checking || unresolved,
      retry: resume.blocked ? resume.check : () => void approvalRead.refetch(),
    },
  };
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
  const ta = useTranslations("approval");
  const td = useTranslations("catalog.inbox");
  const ts = useTranslations("inbox.setup");
  const tnn = useTranslations("inbox.orgNotice");
  const ti = useTranslations("inbox.item");
  const to = useTranslations("inbox.offer");
  const tdd = useTranslations("inbox.requestDecided");
  const tsa = useTranslations("inboxAutomation");
  const departed = useTranslations("people")("departed");
  const locale = useLocale();
  const router = useRouter();
  const qc = useQueryClient();
  const timeZone = useTimeZone();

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
  const { active, removed, nextPin } = useInboxSelection(rows, wanted);
  const [scope, setScope] = useState<ApprovalScope>("once");
  // A connector setup request (ruling P4-7): the reason a rejection sends, and the configure dialog
  const [rejectReason, setRejectReason] = useState("");
  const [configuring, setConfiguring] = useState<CatalogRequest | null>(null);
  // A `danger` button of a personal item waits for its confirmation here
  const [dangerAction, setDangerAction] = useState<{
    item: PersonalInboxItem;
    action: PersonalInboxItem["actions"][number];
  } | null>(null);

  const actions = useInboxActions({
    orgId,
    locale,
    scope,
    copy: { t, td, ts, tnn, ti, to, tsa },
    onMarkDecided: (id) => setDecided((s) => new Set(s).add(id)),
    onResetSelection: () => {
      setActiveId(undefined);
      hashItem.close();
    },
  });

  const approval = useInboxApproval(
    orgId,
    nextPin?.approval,
    removed,
    decided,
    actions.pending.approval,
  );
  // Reset approval scope to "once" when switching items
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the selected item changes
  useEffect(() => {
    setScope("once");
    setRejectReason("");
  }, [active?.id]);

  const labels: Labels = {
    directChat: t("directChat"),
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
    item: (i) => personalItemTexts(i, ti, locale),
    offer: to("label"),
  };

  const detail = resolveInboxDetail({
    orgId,
    admin,
    locale,
    active,
    ...approval.detail,
    scope,
    setScope,
    rejectReason,
    setRejectReason,
    setConfiguring,
    setDangerAction,
    openPath: (path) => router.push(path),
    openExternal: (url) => window.open(url, "_blank", "noopener,noreferrer"),
    pending: actions.pending,
    handlers: actions.handlers,
    copy: { t, ta, td, ts, tnn, ti, to, tdd, tsa, departed },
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
  const lk = localeKey(locale);
  return (
    <>
      {dangerAction !== null && (
        <ConfirmDialog
          open
          danger
          onOpenChange={(o) => {
            if (!o) setDangerAction(null);
          }}
          title={ti("confirmTitle", { action: dangerAction.action.label[lk] })}
          description={
            <Text variant="prose">
              {ti("confirmHint", {
                title: localizedText(dangerAction.item.title, locale),
                action: dangerAction.action.label[lk],
              })}
            </Text>
          }
          confirmLabel={dangerAction.action.label[lk]}
          onConfirm={async () => {
            const { item, action } = dangerAction;
            setDangerAction(null);
            await actions.handlers.pressItemAction(item, action.id);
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
          onDone={() => actions.handled(configuring.id, ts("configured"))}
        />
      )}
      <InboxPage
        header={{
          path: [...here, pw("inbox")],
          title: t("title"),
          count: `${rows.length}${truncated ? "+" : ""}`,
        }}
        {...(rows.length === 0 ? { empty: { text: t("empty"), hint: t("emptyHint") } } : {})}
        open={hashItem.id !== null && active !== undefined}
        selectionId={active?.id}
        approvalPosition={approvalPosition(rows, nextPin, approval.subject || detail?.title)}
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
        {...inboxDetailProps(detail, t("inspectorTitle"))}
      >
        <Stack gap={12}>
          {truncated && (
            <Text variant="small" tone="warn">
              {t("truncated")}
            </Text>
          )}
          {inboxMainContent(detail, rows.length > 0, t("pick"))}
        </Stack>
      </InboxPage>
    </>
  );
}
