"use client";

import {
  DateTime,
  Field,
  ItemList,
  Stack,
  StatusMark,
  Text,
  Textarea,
  versionLabel,
} from "@capybara-hq/design";
import { Person } from "../../../components/Person";
import { Link } from "../../../i18n/navigation";
import {
  type CatalogRequest,
  requesterOf as directoryRequester,
  displayNameOf,
  enableSubjectHref,
  requestSubject,
  requestVersion,
} from "../../../lib/catalog";
import type { OrgNotice } from "../../../lib/inbox";
import { noticeLine } from "./inbox-copy";
import type { Detail, Translate } from "./inbox-types";

type RequestConnector = NonNullable<CatalogRequest["connectors"]>[number];
type DecidedOutcome = "approved" | "cancelled" | "rejected";

const DECIDED_META: Record<
  DecidedOutcome,
  {
    titleKey: "titleApproved" | "titleCancelled" | "titleRejected";
    hintKey: "hintApproved" | "hintCancelled" | "hintRejected";
    mark: "success" | "cancelled" | "failed";
  }
> = {
  approved: { titleKey: "titleApproved", hintKey: "hintApproved", mark: "success" },
  cancelled: { titleKey: "titleCancelled", hintKey: "hintCancelled", mark: "cancelled" },
  rejected: { titleKey: "titleRejected", hintKey: "hintRejected", mark: "failed" },
};

function decidedOutcomeOf(status: CatalogRequest["status"]): DecidedOutcome {
  if (status === "approved") return "approved";
  if (status === "cancelled") return "cancelled";
  return "rejected";
}

function connectorMeta(c: RequestConnector, ts: Translate, locale: string): string {
  if ("template" in c.source) {
    const name =
      c.source.template.displayName !== null
        ? displayNameOf({ name: c.label, displayName: c.source.template.displayName }, locale)
        : c.label;
    return ts("fromTemplate", { name });
  }
  return ts("needs", {
    protocol: c.source.needs.protocol,
    endpoint: c.source.needs.endpoint,
  });
}

/** Member catalog request (org admins): item, version, note, and approve / reject actions. */
export function directoryRequestDetail({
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

/**
 * A connector setup request (org admins, ruling P4-7): the agent, the requester and the connectors
 * it still needs; configure opens the configure dialog (per connector: pick or create, then bind; the
 * request closes on the last bind), reject sends the optional reason typed here.
 */
export function setupRequestDetail({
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
            meta: connectorMeta(c, ts, locale),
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
export function setupDecidedDetail({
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
export function decidedRequestDetail({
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
  const outcome = decidedOutcomeOf(request.status);
  const meta = DECIDED_META[outcome];
  // an enable request (the member's own subject, a follower's too) leads back to where it is used
  // (its picker), never to the admins' Plugins page
  const useHref =
    request.enable != null ? enableSubjectHref(request.enable.subject, request.status) : null;
  const showReason = outcome === "rejected" && request.reason !== null && request.reason !== "";
  // the plugin page is an org admin's (management pages need it): members get no link
  const showPluginLink = useHref === null && admin && request.enable == null && subject.id !== null;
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
    title: tdd(meta.titleKey, { name }),
    status: <StatusMark status={meta.mark} label={tdd(outcome)} />,
    content: (
      <Stack gap={8}>
        <Text variant="prose">{tdd(meta.hintKey)}</Text>
        {showReason && (
          <Stack gap={4}>
            <Text variant="small" tone="muted">
              {tdd("reason")}
            </Text>
            <Text variant="prose">{request.reason}</Text>
          </Stack>
        )}
        {useHref !== null && (
          <Text>
            <Link href={useHref}>{tdd("openSubject")}</Link>
          </Text>
        )}
        {showPluginLink && subject.id !== null && (
          <Text>
            <Link href={`/plugins/${encodeURIComponent(subject.id)}`}>{tdd("openItem")}</Link>
          </Text>
        )}
      </Stack>
    ),
  };
}

/** An org notice (org admins): what happened; dismiss. */
export function noticeDetail({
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
