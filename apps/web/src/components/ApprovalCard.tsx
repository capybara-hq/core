"use client";

import {
  ApprovalBlock,
  type ApprovalBlockProps,
  ApprovalGuard,
  type ApprovalState,
  type PersonLike,
  useApprovalPresence,
  useTimeZone,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { ApiClientError } from "../lib/api";
import {
  type Approval,
  type ApprovalScope,
  type PersonField,
  siteApprovalOf,
} from "../lib/approvals";
import type { ToolInfo } from "../lib/conversations";
import { type PersonRef, usePersonLookup, useViewerPerson } from "../lib/people";
import { retryOnMountOf } from "../lib/query/client";
import { approvalQuery } from "../lib/query/conversation";
import { useThreadWaitTarget } from "../lib/query/who-waits";
import { shortTime } from "../lib/time";
import type { ApprovalItem } from "../lib/timeline";
import { lang, PLATFORM_PREFIX, toolLabel, toolLabelOfKey, toolLabelText } from "../lib/tool-label";
import { ApprovalInput, ScopePicker, useDecide } from "./approval-card/controls";
import {
  type CommandLead,
  commandAskOf,
  commandLeadOf,
  escalationOf,
  type LoopbackAsk,
  loopbackAskOf,
  networkAskOf,
  type Outcome,
  outcomeOf,
  permissionScopeOf,
} from "./approval-card/parsers";
import { useApprovalResume } from "./approval-card/resume";
import {
  ApprovalReadStatus,
  approvalSubject,
  matchesApproval,
  privateCommandOf,
  privateReview,
} from "./approval-card/review";
import {
  buildSecureInputProp,
  OtherApproverNotice,
  OutsideExecBanner,
  PendingSiteApproval,
  resolveApprovalInput,
  resolveApprovalView,
  resolveCommandDisplay,
  resolveNetworkBlockProps,
  resolveNetworkDisplay,
  resolveOutcome,
  resolvePrivateDevice,
  resolveScopeLabelOverrides,
  resolveScopes,
  SupersededApproval,
  useCardDetails,
} from "./approval-card/views";
import { useSession } from "./shell/session";
import { useDeviceName } from "./use-device-name";

export type { CommandLead, LoopbackAsk, Outcome };
export {
  ApprovalInput,
  commandAskOf,
  commandLeadOf,
  escalationOf,
  loopbackAskOf,
  networkAskOf,
  outcomeOf,
  permissionScopeOf,
  ScopePicker,
  useDecide,
};

function resolveSecureFields(
  secure: boolean,
  view: Approval | null | undefined,
  item: ApprovalItem,
): readonly PersonField[] {
  if (!secure) return [];
  if (view?.personFields !== undefined) return view.personFields;
  return (item.secureInput?.fields ?? []).map(
    (path): PersonField => ({
      path,
      label: { zh: path, en: path },
      multiline: false,
      required: true,
      isSet: false,
    }),
  );
}

function buildFileProp(file: Approval["file"]): Partial<Pick<ApprovalBlockProps, "file">> {
  if (file === undefined) return {};
  return {
    file: {
      name: file.name,
      size: file.size,
      sha256: file.sha256,
      ...(file.thumbnail !== undefined ? { thumbnail: file.thumbnail } : {}),
    },
  };
}

function resolveDecider({
  outcome,
  meAccountId,
  viewer,
  lookup,
  systemLabel,
  departedLabel,
}: {
  outcome: Outcome;
  meAccountId: string;
  viewer: PersonLike;
  lookup(id: string): PersonRef | null;
  systemLabel: string;
  departedLabel: string;
}): PersonLike | string {
  if (outcome.byAccountId === null) return systemLabel;
  if (outcome.byAccountId === meAccountId) return viewer;
  const p = lookup(outcome.byAccountId) ?? outcome.byPerson ?? null;
  return p ? { name: p.name, avatarUrl: p.avatarUrl } : { name: departedLabel, avatarUrl: null };
}

function resolveApprovalState({
  outcome,
  view,
  pending,
  who,
  locale,
  timeZone,
}: {
  outcome: (Outcome & { at: string | null }) | null;
  view: Approval | null | undefined;
  pending: "approve" | "deny" | undefined;
  who: (o: Outcome) => PersonLike | string;
  locale: string;
  timeZone: string | undefined;
}): ApprovalState {
  if (outcome === null || outcome.decision === "superseded") {
    return { kind: "pending", busy: pending !== undefined };
  }
  const detail = view?.kind === "network" && view.detail?.kind !== "site" ? view.detail : undefined;
  const granted =
    outcome.decision === "approved" && detail?.kind !== "loopback"
      ? detail?.grantedHosts
      : undefined;
  return {
    kind: "decided",
    decision: outcome.decision,
    who: who(outcome),
    when: outcome.at ? shortTime(outcome.at, locale, timeZone) : "",
    ...(outcome.scope !== undefined ? { scope: outcome.scope } : {}),
    ...(granted !== undefined && granted.length > 0 ? { hosts: granted } : {}),
    ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
  };
}

function isDenyOnlyApproval({
  retiredPublic,
  view,
  netAsk,
  loopback,
  site,
}: {
  retiredPublic: boolean;
  view: Approval | null | undefined;
  netAsk: ReturnType<typeof networkAskOf>;
  loopback: LoopbackAsk | undefined;
  site: unknown;
}): boolean {
  if (retiredPublic) return true;
  // An incomplete network record must not fall back to generic tool approval.
  return (
    view?.kind === "network" && netAsk === undefined && loopback === undefined && site === undefined
  );
}

function useApprovalSubmit({
  orgId,
  approvalId,
  view,
  secureFields,
}: {
  orgId: string;
  approvalId: string;
  view: Approval | null | undefined;
  secureFields: readonly PersonField[];
}) {
  const [local, setLocal] = useState<(Outcome & { at: string }) | null>(null);
  const { decide, pending } = useDecide(orgId);
  // What the person types lives only here: sent once with the submit, cleared after, never cached.
  const [values, setValues] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [fieldErrors, setFieldErrors] = useState<ReadonlyMap<string, string>>(() => new Map());

  function onFieldChange(path: string, value: string) {
    setValues((prev) => new Map(prev).set(path, value));
    setFieldErrors((prev) => {
      if (!prev.has(path)) return prev;
      const next = new Map(prev);
      next.delete(path);
      return next;
    });
  }

  async function onDecide(
    decision: "approve" | "deny",
    scope: ApprovalScope,
    reason?: string,
    hosts?: string[],
  ) {
    // values are submitted only once the approval is read (Submit is disabled until then)
    if (decision === "approve" && (!view || approvalSubject(view) === undefined)) return;
    const person =
      decision === "approve" && secureFields.length > 0
        ? {
            inputs: Object.fromEntries(secureFields.map((f) => [f.path, values.get(f.path) ?? ""])),
            onFieldErrors: (errors: Record<string, string>, leaked: boolean) => {
              const nextErrors = new Map(Object.entries(errors));
              setFieldErrors(nextErrors);
              // a leaked value is cleared (its error stays) so it is never resubmitted by accident
              if (!leaked) return;
              setValues((prev) => {
                const next = new Map(prev);
                for (const path of nextErrors.keys()) next.delete(path);
                return next;
              });
            },
          }
        : undefined;
    const r = await decide(
      approvalId,
      decision,
      scope,
      reason,
      hosts,
      person,
      privateReview(view)?.digest,
    );
    if (!r) return;
    setValues(new Map());
    setFieldErrors(new Map());
    setLocal({
      decision: r.status === "pending" ? "cancelled" : r.status,
      ...(r.scope !== null ? { scope: r.scope } : {}),
      // the decision route answers no person: `decidedBy` (the viewer) is looked up
      byAccountId: r.decidedBy,
      ...(reason !== undefined ? { reason } : {}),
      at: r.decidedAt ?? new Date().toISOString(),
    });
  }

  return { local, pending, values, fieldErrors, onFieldChange, onDecide };
}

function shouldFetchApproval(
  item: ApprovalItem,
  meAccountId: string,
  lookup: (id: string) => PersonRef | null,
): boolean {
  const decided = item.decided;
  if (decided === null || item.network !== undefined || item.loopback !== undefined) return true;
  // a decided card whose decider the thread's people do not name (a sub-agent's, decided in its
  // own log) reads the approval for the person
  return (
    decided.byAccountId !== null &&
    decided.byAccountId !== meAccountId &&
    lookup(decided.byAccountId) === null
  );
}

function resolveToolLabel(
  info: ToolInfo | undefined,
  platformKey: string | undefined,
  toolKey: string,
  locale: string,
): string {
  const label =
    info && platformKey === undefined
      ? toolLabel(info, locale)
      : toolLabelOfKey(platformKey ?? toolKey);
  return toolLabelText(label);
}

function ApprovalCardBody({
  item,
  info,
  view,
  grantBlocked,
  tool,
  platformKey,
  site,
  loopback,
  netAsk,
  network,
  command,
  details,
  state,
  secureInput,
  deviceName,
  locale,
  t,
  onDecide,
}: {
  item: ApprovalItem;
  info: ToolInfo | undefined;
  view: Approval | null | undefined;
  grantBlocked: boolean;
  tool: string;
  platformKey: string | undefined;
  site: { origin: string } | undefined;
  loopback: LoopbackAsk | undefined;
  netAsk: ReturnType<typeof networkAskOf>;
  network: ReturnType<typeof resolveNetworkDisplay>;
  command: ReturnType<typeof resolveCommandDisplay>;
  details: ReturnType<typeof useCardDetails>;
  state: ApprovalState;
  secureInput: ApprovalBlockProps["secureInput"] | undefined;
  deviceName: (d: NonNullable<Approval["device"]>) => string;
  locale: string;
  t: ReturnType<typeof useTranslations<"approval">>;
  onDecide(
    decision: "approve" | "deny",
    scope: ApprovalScope,
    reason?: string,
    hosts?: string[],
  ): Promise<void>;
}) {
  const forConversation = command?.directoryScope === "conversation";
  const retiredPublic = netAsk !== undefined && netAsk.variant !== "private";
  const denyOnly =
    grantBlocked ||
    approvalSubject(view) === undefined ||
    isDenyOnlyApproval({ retiredPublic, view, netAsk, loopback, site });
  const privateHost = netAsk?.variant === "private";
  const scopes =
    denyOnly || (privateHost && netAsk.hosts.length !== 1)
      ? []
      : [...resolveScopes(loopback, view)];
  const policyLabel =
    item.policy !== undefined && network === undefined && command === undefined
      ? t(`policy.${item.policy}`)
      : undefined;
  const extraNotes = view?.reviewUnsure ? [...(details.notes ?? []), t("reviewUnsure")] : undefined;
  const summary = view?.summary ? view.summary[lang(locale)] : undefined;
  const passHosts = network !== undefined && loopback === undefined;

  return (
    <div data-role="approval" data-approval-id={item.approvalId}>
      {view?.command?.outsideExec && state.kind === "pending" && (
        <OutsideExecBanner command={view.command} />
      )}
      <ApprovalBlock
        key={item.approvalId}
        tool={tool}
        toolKey={platformKey ?? item.toolKey}
        {...(summary !== undefined ? { summary } : {})}
        input={resolveApprovalInput(item.input, view)}
        keyArgs={info?.keyArgs ?? []}
        {...(site !== undefined ? { decidedNote: site.origin } : {})}
        scopes={scopes}
        {...(policyLabel !== undefined ? { policy: policyLabel } : {})}
        {...resolveNetworkBlockProps({
          view,
          privateHost,
          state,
          netAsk,
          network,
          retiredPublic,
          privateDevice: resolvePrivateDevice(view, deviceName, t),
          t,
        })}
        {...resolveScopeLabelOverrides(loopback, forConversation, t)}
        {...(command !== undefined ? { command } : {})}
        state={state}
        {...buildFileProp(view?.file)}
        {...(secureInput !== undefined ? { secureInput } : {})}
        onApprove={(scope, hosts) => {
          if (!denyOnly) void onDecide("approve", scope, undefined, passHosts ? hosts : undefined);
        }}
        onDeny={(reason) => void onDecide("deny", "once", reason)}
        {...details}
        {...(forConversation ? { scopeHints: { once: t("directoryConversation.hint") } } : {})}
        {...(extraNotes !== undefined ? { notes: extraNotes } : {})}
      />
    </div>
  );
}

function useApprovalRead(
  orgId: string,
  item: ApprovalItem,
  accountId: string,
  lookup: ReturnType<typeof usePersonLookup>,
) {
  // Pending, the approval tells who may decide; not visible = may not decide (assigned to
  // someone else, or the role is too low). A network ask reads it decided too (granted hosts).
  const approvalQ = approvalQuery(orgId, item.approvalId);
  const approval = useQuery({
    ...approvalQ,
    enabled: shouldFetchApproval(item, accountId, lookup),
    retry: false,
    // a 404 the server read (not this viewer's to decide) stays as it was painted
    retryOnMount: retryOnMountOf(approvalQ.queryKey),
  });
  const forbidden =
    approval.error instanceof ApiClientError && [403, 404].includes(approval.error.status);
  const data = approval.data;
  const matches = matchesApproval(data, item);
  const view = resolveApprovalView(
    !approval.isError && matches ? data : undefined,
    forbidden ? approval.error : null,
  );
  return { approval, view };
}

function useReviewNotice(
  orgId: string,
  id: string | undefined,
  approval: ReturnType<typeof useApprovalRead>["approval"],
  view: ReturnType<typeof useApprovalRead>["view"],
) {
  const qc = useQueryClient();
  const resume = useApprovalResume(
    id,
    async () => {
      const result = await approval.refetch({ throwOnError: true });
      if (result.fetchStatus !== "idle" || result.data?.id !== id)
        throw new Error("Unexpected approval");
    },
    () => void qc.cancelQueries({ queryKey: approvalQuery(orgId, id ?? "").queryKey, exact: true }),
  );
  const notice =
    id && (resume.blocked || (!privateCommandOf(view) && approvalSubject(view) === undefined)) ? (
      <ApprovalReadStatus
        loading={approval.isFetching || resume.checking}
        retry={resume.blocked ? resume.check : () => void approval.refetch()}
      />
    ) : null;
  return { blocked: resume.blocked, checking: resume.checking, notice };
}

/**
 * The approval in the conversation (spec §5.7, design `ApprovalBlock`): the tool, its model-visible
 * key and every argument (key arguments first), one approve button per allowed scope, Deny with an
 * optional reason, and which rule asked. Pending, it reads the approval (who may decide, the
 * scopes); a viewer who can't decide (404) sees only that an approver is awaited. Decided, one line:
 * who, the scope, when, and the reason of a denial. With `fromRead` (a sub-agent's wait, whose
 * decision the parent's log does not carry) the item's `decided: null` means unknown, not pending:
 * nothing is drawn until the read answers, so a decided approval never paints as pending first.
 *
 * Pending public network requests can only be denied. Historical approvals still read the
 * granted hosts from the detail. A private address of a device with an owner (device model
 * simplification §5.2) offers run-only access first, with explicit remember. A directory crossing
 * there lasts for the conversation, and the card says so.
 */
export function ApprovalCard(props: Parameters<typeof ApprovalCardContent>[0]) {
  return (
    <ApprovalGuard id={props.item.approvalId}>
      <ApprovalCardContent {...props} />
    </ApprovalGuard>
  );
}

function ApprovalCardContent({
  orgId,
  item,
  info,
  fromRead = false,
}: {
  orgId: string;
  item: ApprovalItem;
  info?: ToolInfo | undefined;
  conversationId?: string;
  fromRead?: boolean;
}) {
  const t = useTranslations("approval");
  const tp = useTranslations("people");
  const deviceName = useDeviceName();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const { me } = useSession();
  const lookup = usePersonLookup();
  const viewer = useViewerPerson();
  const waitTarget = useThreadWaitTarget();
  const { approval, view } = useApprovalRead(orgId, item, me.account.id, lookup);
  const secure = view?.kind === "secure_input" || item.secureInput !== undefined;
  const secureFields = resolveSecureFields(secure, view, item);
  const { local, pending, values, fieldErrors, onFieldChange, onDecide } = useApprovalSubmit({
    orgId,
    approvalId: item.approvalId,
    view,
    secureFields,
  });
  const outcome = resolveOutcome(
    item.decided,
    local,
    view ? outcomeOf(view) : null,
    view,
    item.decidedAt,
  );

  const awaitingRead = fromRead && view === undefined && !approval.isError;
  useApprovalPresence(outcome === null && view !== null && !awaitingRead);
  const { blocked, checking, notice } = useReviewNotice(
    orgId,
    outcome === null ? item.approvalId : undefined,
    approval,
    view,
  );
  // a Platform call's approval is keyed `Platform:<operation>` (the conversation item's key is the tool's)
  const platformKey = view?.toolKey?.startsWith(PLATFORM_PREFIX) ? view.toolKey : undefined;
  const tool = resolveToolLabel(info, platformKey, item.toolKey, locale);
  const loopback = loopbackAskOf(item, view);
  const netAsk = loopback === undefined ? networkAskOf(item, view) : undefined;
  const network = resolveNetworkDisplay(loopback, netAsk, t);
  const asked = commandAskOf(item, view);
  const command = resolveCommandDisplay(
    asked,
    asked === undefined ? undefined : commandLeadOf(item, view),
    t,
  );
  // The crossing's details live inside the pending card (design spec §6.16.11, maintainer
  // decision 2026-11-21); decided or superseded, only its one line remains.
  const details = useCardDetails(
    permissionScopeOf(item, view),
    escalationOf(item, view),
    command?.path,
  );

  // A permission change replaced the ask before anyone decided it: a final line, never actions.
  if (outcome?.decision === "superseded") {
    return (
      <SupersededApproval
        approvalId={item.approvalId}
        tool={tool}
        outcome={outcome}
        locale={locale}
        timeZone={timeZone}
      />
    );
  }

  if (outcome === null && awaitingRead) return null;
  const siteDetail = siteApprovalOf(view);
  const site = siteDetail ?? item.site;
  if (site !== undefined && outcome === null) {
    return (
      <>
        {notice}
        <PendingSiteApproval
          approvalId={item.approvalId}
          site={site}
          siteDetail={siteDetail}
          view={view}
          busy={checking || pending !== undefined}
          grantBlocked={blocked || siteDetail === undefined}
          onApprove={(choice) => void onDecide("approve", choice)}
          onDeny={() => void onDecide("deny", "once")}
        />
      </>
    );
  }

  if (outcome === null && view === null) {
    const target = item.approver === undefined ? undefined : waitTarget(item.approver);
    return (
      <OtherApproverNotice
        approvalId={item.approvalId}
        tool={tool}
        toolKey={item.toolKey}
        command={command}
        network={network}
        loopback={loopback}
        netAsk={netAsk}
        target={target}
      />
    );
  }

  const state = resolveApprovalState({
    outcome,
    view,
    pending,
    who: (o) =>
      resolveDecider({
        outcome: o,
        meAccountId: me.account.id,
        viewer,
        lookup,
        systemLabel: t("system"),
        departedLabel: tp("departed"),
      }),
    locale,
    timeZone,
  });

  const secureInput = buildSecureInputProp({
    secure,
    view: blocked ? undefined : view,
    item,
    secureFields,
    values,
    fieldErrors,
    locale,
    t,
    onFieldChange,
    onSubmit: () => void onDecide("approve", "once"),
    onCancel: () => void onDecide("deny", "once"),
  });

  return (
    <>
      {notice}
      <ApprovalCardBody
        item={item}
        info={info}
        view={view}
        grantBlocked={blocked}
        tool={tool}
        platformKey={platformKey}
        site={site}
        loopback={loopback}
        netAsk={netAsk}
        network={network}
        command={command}
        details={details}
        state={checking && !outcome ? { kind: "pending", busy: true } : state}
        secureInput={secureInput}
        deviceName={deviceName}
        locale={locale}
        t={t}
        onDecide={onDecide}
      />
    </>
  );
}
