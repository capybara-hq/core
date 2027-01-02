"use client";

import {
  type ActionRowProps,
  ApprovalCode,
  ApprovalFileRow,
  type ApprovalText,
  Button,
  DateTime,
  type ListDetailFact,
  Stack,
  StatusMark,
  Text,
  TextLink,
} from "@capybara-hq/design";
import type { ReactNode } from "react";
import { ApprovalInput, commandLeadOf, ScopePicker } from "../../../components/ApprovalCard";
import {
  ApprovalReadStatus,
  privateCommandOf,
  toolCommand,
} from "../../../components/approval-card/review";
import { PermissionScopeDetail } from "../../../components/PermissionScopeDetail";
import { Person } from "../../../components/Person";
import { SandboxEscalationDetail } from "../../../components/SandboxEscalationDetail";
import { SiteApprovalBody } from "../../../components/SiteApprovalBody";
import { requesterOf, SkillChangeReview } from "../../../components/SkillChangeReview";
import {
  type Approval,
  type ApprovalScope,
  siteApprovalOf,
  siteApprovalScopes,
} from "../../../lib/approvals";
import type { SkillChange } from "../../../lib/skills";
import { approvalToolLabel, toolLabelText } from "../../../lib/tool-label";
import type { Detail, Translate } from "./inbox-types";

type ApprovalCommand = NonNullable<Approval["command"]>;

function approvalTitle(
  approval: Approval,
  site: ReturnType<typeof siteApprovalOf>,
  command: ApprovalCommand | null,
  locale: string,
  ta: Translate,
): string {
  if (site) return ta(`site.title.${site.action}`, { origin: site.origin });
  if (command === null) return toolLabelText(approvalToolLabel(approval, locale));
  if (command.kind === "write") return ta("command.titleWrite");
  if (command.kind === "read") return ta("command.titleRead");
  return ta("command.title");
}

function finalStatusMark(status: Approval["status"]): "success" | "failed" | "cancelled" {
  if (status === "approved") return "success";
  if (status === "denied") return "failed";
  // As ApprovalCard: expired, cancelled, skipped, superseded
  return "cancelled";
}

function approvalStatus(approval: Approval, final: boolean, ta: Translate): ReactNode {
  if (!final) return <StatusMark status="waiting" label={ta("waiting")} />;
  return (
    <StatusMark
      status={finalStatusMark(approval.status)}
      label={ta(`decision.${approval.status as Exclude<typeof approval.status, "pending">}`)}
    />
  );
}

function commandReasonValue(
  command: ApprovalCommand,
  lead: ReturnType<typeof commandLeadOf>,
  ta: Translate,
): ReactNode {
  if (lead === undefined) return command.reason;
  return (
    <Stack gap={4}>
      <Text variant="small">{ta(`command.lead.${lead.key}`, lead.values)}</Text>
      {lead.detail ? (
        <Text variant="small" tone="muted">
          {command.reason}
        </Text>
      ) : null}
    </Stack>
  );
}

function approvalFacts(
  approval: Approval,
  command: ApprovalCommand | null,
  lead: ReturnType<typeof commandLeadOf>,
  t: Translate,
  ta: Translate,
): ListDetailFact[] {
  // Translated labels only (spec §6.47); the tool key is the one mono value.
  return [
    { label: ta("tool"), value: approval.toolKey, mono: true },
    ...(approval.connector ? [{ label: ta("connector"), value: approval.connector.name }] : []),
    ...(command === null
      ? []
      : [
          { label: ta("command.device"), value: command.deviceName },
          { label: ta("command.reason"), value: commandReasonValue(command, lead, ta) },
        ]),
    ...(approval.agent ? [{ label: ta("agent"), value: approval.agent.name }] : []),
    // a link, never the raw id
    {
      label: t("conversation"),
      value: <TextLink href={approval.conversationPath}>{t("openConversation")}</TextLink>,
    },
    { label: t("requested"), value: <DateTime value={approval.createdAt} /> },
    { label: ta("expires"), value: <DateTime value={approval.expiresAt} /> },
  ];
}

function approvalActionRow({
  final,
  expand,
  reviewInChat,
  site,
  firstSiteScope,
  secondSiteScope,
  pending,
  open,
  deny,
  onDecide,
  ta,
}: {
  final: boolean;
  expand: ApprovalText["expand"] | undefined;
  reviewInChat: boolean;
  site: ReturnType<typeof siteApprovalOf>;
  firstSiteScope: "once" | "session" | undefined;
  secondSiteScope: "once" | "session" | undefined;
  pending: "approve" | "deny" | undefined;
  open: { label: string; onSelect(): void };
  deny: { label: string; onSelect(): void; loading: boolean; disabled: boolean };
  onDecide(decision: "approve" | "deny", scope?: ApprovalScope): void;
  ta: Translate;
}): ActionRowProps {
  if (final) return { primary: open };
  if (reviewInChat || (site && firstSiteScope === undefined)) {
    return { primary: open, secondary: deny };
  }
  if (expand) return { primary: expand, secondary: deny };
  if (firstSiteScope !== undefined) {
    const siteApprove = (choice: "once" | "session") => ({
      label: ta(`site.scope.${choice}`),
      approvalGrant: true,
      onSelect: () => onDecide("approve", choice),
      loading: pending === "approve",
      disabled: pending !== undefined,
    });
    return {
      ...(secondSiteScope !== undefined
        ? { secondary: siteApprove(secondSiteScope), cancel: deny }
        : { secondary: deny }),
      primary: siteApprove(firstSiteScope),
    };
  }
  return {
    secondary: deny,
    primary: {
      label: ta("approve"),
      approvalGrant: true,
      onSelect: () => onDecide("approve"),
      loading: pending === "approve",
      disabled: pending !== undefined,
    },
  };
}

function approvalMainBody({
  approval,
  site,
  final,
  secure,
  command,
  file,
  review,
  ta,
  missing,
  reading,
  retry,
}: {
  approval: Approval;
  site: ReturnType<typeof siteApprovalOf>;
  final: boolean;
  secure: boolean;
  command: ApprovalCommand | null;
  file: boolean;
  review: ApprovalText;
  ta: Translate;
  missing: boolean;
  reading: boolean;
  retry(): void;
}): ReactNode {
  const privateCommand = privateCommandOf(approval);
  if (privateCommand) {
    return final ? null : (
      <Text variant="prose">
        {ta("network.reviewInChat", { host: privateCommand.hosts.map((h) => h.host).join(", ") })}
      </Text>
    );
  }
  if (missing && !final) {
    return <ApprovalReadStatus loading={reading} retry={retry} />;
  }
  if (site) {
    return final ? null : <SiteApprovalBody action={site.action} detail={site.detail} />;
  }
  if (secure) return null;
  if (command === null) {
    const networkCommand =
      approval.kind === "network" && approval.detail && "command" in approval.detail;
    if (review.long || networkCommand || toolCommand(approval) !== undefined) {
      const args = { ...(approval.input as Record<string, unknown>) };
      delete args.command;
      return (
        <Stack gap={4}>
          <ApprovalCode review={review} />
          {Object.keys(args).length > 0 && <ApprovalInput input={args} />}
        </Stack>
      );
    }
    return (
      <Stack gap={4}>
        <Text variant="small" tone="muted">
          {ta("input")}
        </Text>
        <ApprovalInput input={approval.input} />
      </Stack>
    );
  }
  return <ApprovalCode review={review} {...(file ? { title: ta("command.path") } : {})} />;
}

/** Tool call approval: arguments, scope selection, and approve / deny actions. */
export function toolApprovalDetail({
  approval,
  scope,
  review,
  missing,
  reading,
  blocked,
  retry,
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
  review: ApprovalText;
  missing: boolean;
  reading: boolean;
  blocked: boolean;
  retry(): void;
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

  // what is asked, worded from the ask's facts (the kernel's reason is model-facing English)
  const lead = command === null ? undefined : commandLeadOf({}, approval);
  // decided or superseded meanwhile (a cached item): final, without approve, deny or a scope
  const final = approval.status !== "pending";
  // A secure input request: the secret fields are typed on the web card only (as the IM card
  // says), so there is no submit here.
  const secure = approval.kind === "secure_input";
  const personCount = approval.personFields?.length ?? 0;
  const person = secure && !final;
  const retiredPublic =
    approval.kind === "network" &&
    approval.detail?.kind !== "site" &&
    approval.detail?.kind !== "loopback" &&
    approval.detail?.class !== "private";
  const isPrivateNetwork =
    approval.detail !== undefined &&
    approval.detail !== null &&
    "class" in approval.detail &&
    approval.detail.class === "private";
  const reviewInChat =
    missing || retiredPublic || person || !!command?.outsideExec || isPrivateNetwork;
  const site = siteApprovalOf(approval);
  const open = { label: t("openConversation"), onSelect: openConversation };
  const deny = {
    label: ta("deny"),
    onSelect: () => onDecide("deny"),
    loading: pending === "deny",
    disabled: blocked || pending !== undefined,
  };
  const [firstSiteScope, secondSiteScope] = site ? siteApprovalScopes(approval) : [];
  const supersededKey =
    approval.supersededReason === "authority-changed"
      ? "superseded.authorityChanged"
      : "superseded.user";

  return {
    title: approvalTitle(approval, site, command, locale, ta),
    status: <span role="status">{approvalStatus(approval, final, ta)}</span>,
    facts: approvalFacts(approval, command, lead, t, ta),
    // a person approval's one way to the conversation is the primary action
    aside:
      final || reviewInChat ? undefined : (
        <Stack direction="row">
          <Button onClick={openConversation}>{t("openConversation")}</Button>
        </Stack>
      ),
    actionRow: approvalActionRow({
      expand: review.collapsed ? review.expand : undefined,
      final,
      reviewInChat,
      site,
      firstSiteScope,
      secondSiteScope,
      pending,
      open,
      deny,
      onDecide,
      ta,
    }),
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
          {approvalMainBody({
            approval,
            site,
            final,
            secure,
            command,
            file,
            review,
            ta,
            missing,
            reading,
            retry,
          })}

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
              {ta(supersededKey)}
            </Text>
          ) : null}
          {!final && retiredPublic && <Text variant="prose">{ta("network.retiredPublic")}</Text>}
          {!final && !reviewInChat && !missing && !review.collapsed && site === undefined && (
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
export function skillChangeDetail({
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
