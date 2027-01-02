"use client";

import {
  type ApprovalBlockProps,
  type ApprovalFact,
  ApprovalFooter,
  type ApprovalState,
  Button,
  type CommandAsk as CommandAskBlock,
  InlineCard,
  type NetworkAsk,
  Stack,
  StatusMark,
  Text,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import {
  type Approval,
  type ApprovalScope,
  type PersonField,
  scopesFor,
  type siteApprovalOf,
  siteApprovalScopes,
} from "../../lib/approvals";
import { withNode } from "../../lib/node-slot";
import type { WaitTarget } from "../../lib/query/who-waits";
import { shortTime } from "../../lib/time";
import type { ApprovalItem } from "../../lib/timeline";
import { lang } from "../../lib/tool-label";
import { Person } from "../Person";
import { SiteApprovalBody } from "../SiteApprovalBody";
import type { CommandLead, escalationOf, LoopbackAsk, Outcome, permissionScopeOf } from "./parsers";
import { privateCommandOf, privateReview } from "./review";

type ApprovalTranslator = ReturnType<typeof useTranslations<"approval">>;
type SiteApproval = NonNullable<ReturnType<typeof siteApprovalOf>>;

export function resolveApprovalView(
  data: Approval | undefined,
  error: unknown,
): Approval | null | undefined {
  if (data !== undefined) return data;
  if (error !== null) return null;
  return undefined;
}

export function resolveOutcome(
  decided: ApprovalItem["decided"],
  local: (Outcome & { at: string }) | null,
  fromView: Outcome | null,
  view: Approval | null | undefined,
  decidedAt: string | null,
): (Outcome & { at: string | null }) | null {
  if (decided !== null) {
    return {
      ...decided,
      ...(fromView?.byPerson !== undefined ? { byPerson: fromView.byPerson } : {}),
      at: decidedAt,
    };
  }
  if (local !== null) return local;
  if (fromView !== null && view) return { ...fromView, at: view.decidedAt };
  return null;
}

export function resolveApprovalInput(
  itemInput: unknown,
  view: Approval | null | undefined,
): Record<string, unknown> {
  const event =
    typeof itemInput === "object" && itemInput !== null && !Array.isArray(itemInput)
      ? (itemInput as Record<string, unknown>)
      : {};
  if (!view || typeof view.input !== "object" || view.input === null) return event;
  return { ...event, ...view.input };
}

export function resolveNetworkDisplay(
  loopback: LoopbackAsk | undefined,
  netAsk: (NetworkAsk & { service?: true }) | undefined,
  t: ApprovalTranslator,
): NetworkAsk | undefined {
  if (loopback !== undefined) {
    return {
      hosts: [`localhost:${loopback.port}`],
      command: "",
      title: t("network.loopbackTitle", { port: loopback.port }),
      // the body names a database port, else the page that was loading
      body: loopback.database ? t("network.loopbackDatabase") : (loopback.url ?? ""),
    };
  }
  if (netAsk?.service === true) {
    return {
      hosts: netAsk.hosts,
      command: netAsk.command,
      ...(netAsk.appliesAt ? { appliesAt: netAsk.appliesAt } : {}),
      title: t("network.serviceTitle", { host: netAsk.hosts.join(", ") }),
      body: t("network.retiredPublic"),
    };
  }
  return netAsk;
}

export function resolveCommandDisplay(
  asked: CommandAskBlock | undefined,
  lead: CommandLead | undefined,
  t: ApprovalTranslator,
): CommandAskBlock | undefined {
  if (asked === undefined || lead === undefined) return asked;
  return {
    ...asked,
    lead: t(`command.lead.${lead.key}`, lead.values),
    // a crossing's reach and an escalation's justification are drawn below the card; a
    // review rule's own reason says what the lead cannot, so it stays as detail text
    ...(lead.detail ? { detail: asked.reason } : {}),
    // allowed, a directory for this conversation reads so, never "once"
    ...(lead.key.startsWith("directoryConversation")
      ? { directoryScope: "conversation" as const }
      : {}),
  };
}

export function resolveScopes(
  loopback: LoopbackAsk | undefined,
  view: Approval | null | undefined,
): readonly ApprovalScope[] {
  if (loopback !== undefined) return ["session"] as const;
  if (view) return scopesFor(view);
  return ["once"] as const;
}

export function resolvePrivateDevice(
  view: Approval | null | undefined,
  deviceName: (d: NonNullable<Approval["device"]>) => string,
  t: ApprovalTranslator,
): string {
  if (view?.device == null) return t("network.thisDevice");
  if (view.device.name === null) return deviceName(view.device);
  return view.device.name.trim() || t("network.thisDevice");
}

function privateHint(view: Approval | null | undefined, device: string, t: ApprovalTranslator) {
  const command = privateCommandOf(view);
  if (!command) return t("network.privateHint", { device });
  if (privateReview(view)) return t("network.privateCommand");
  return t(command.reason === "too_large" ? "network.tooLarge" : "network.unverified");
}

export function resolveNetworkBlockProps({
  view,
  privateHost,
  state,
  netAsk,
  network,
  retiredPublic,
  privateDevice,
  t,
}: {
  view: Approval | null | undefined;
  privateHost: boolean;
  state: ApprovalState;
  netAsk: (NetworkAsk & { service?: true }) | undefined;
  network: NetworkAsk | undefined;
  retiredPublic: boolean;
  privateDevice: string;
  t: ApprovalTranslator;
}): Partial<Pick<ApprovalBlockProps, "network" | "scopeLabels" | "scopeHints">> {
  if (privateHost && state.kind === "pending" && netAsk !== undefined) {
    const command = privateCommandOf(view);
    return {
      network: {
        ...(command && { variant: "private-command" as const }),
        hosts: netAsk.hosts,
        command: netAsk.command,
        ...(netAsk.emptyCommand ? { emptyCommand: true } : {}),
        reviewId: privateReview(view)?.digest,
        title: t("network.privateAsk", { host: netAsk.hosts.join(", ") }),
        body: privateHint(view, privateDevice, t),
      },
      scopeLabels: { always: t("network.remember") },
      ...(command && {
        scopeHints: {
          once: t("network.privateOnceHint"),
          always: t("network.privateRememberHint", { device: privateDevice }),
        },
      }),
    };
  }
  if (network === undefined) return {};
  const resolvedNetwork =
    retiredPublic && !netAsk?.service && state.kind === "pending"
      ? { ...network, title: t("network.retiredPublic") }
      : network;
  return { network: resolvedNetwork };
}

export function resolveScopeLabelOverrides(
  loopback: LoopbackAsk | undefined,
  forConversation: boolean,
  t: ApprovalTranslator,
): Partial<Pick<ApprovalBlockProps, "scopeLabels">> {
  if (loopback !== undefined) {
    return { scopeLabels: { session: t("network.loopbackAllow") } };
  }
  if (forConversation) {
    return { scopeLabels: { once: t("directoryConversation.allow") } };
  }
  return {};
}

export function buildSecureInputProp({
  secure,
  view,
  item,
  secureFields,
  values,
  fieldErrors,
  locale,
  t,
  onFieldChange,
  onSubmit,
  onCancel,
}: {
  secure: boolean;
  view: Approval | null | undefined;
  item: ApprovalItem;
  secureFields: readonly PersonField[];
  values: ReadonlyMap<string, string>;
  fieldErrors: ReadonlyMap<string, string>;
  locale: string;
  t: ApprovalTranslator;
  onFieldChange(path: string, value: string): void;
  onSubmit(): void;
  onCancel(): void;
}): ApprovalBlockProps["secureInput"] | undefined {
  const secureTarget = view?.personTarget ?? item.secureInput?.target;
  if (!secure || secureTarget === undefined) return undefined;
  const language = lang(locale);
  return {
    target: secureTarget[language],
    fields: secureFields.map((f) => {
      const value = values.get(f.path) ?? "";
      const explicitError = fieldErrors.get(f.path);
      const leakedError =
        explicitError === undefined && value === "" && view?.leakedFields?.includes(f.path)
          ? t("person.leaked")
          : undefined;
      const error = explicitError ?? leakedError;
      return {
        path: f.path,
        label: f.label[language],
        ...(f.description !== undefined ? { description: f.description[language] } : {}),
        multiline: f.multiline,
        value,
        ...(error !== undefined ? { error } : {}),
        onChange: (v: string) => onFieldChange(f.path, v),
      };
    }),
    onSubmit,
    onCancel,
    ...(!view ? { submitDisabled: true } : {}),
  };
}

/**
 * What a crossing puts inside the pending card (design spec §6.16.11, "Details inside the card"):
 * an escalation leads with the agent's justification (plain text, never clipped), names the
 * directory it runs in above the command, says under Allow once that only this call leaves the
 * sandbox, adds a note when it starts a background process (its deadline in whole minutes, rounded
 * up), and its decided line says it ran outside the sandbox. A permission crossing lists its exact
 * reach above the command (every directory and host, nothing inferred; the target file only when
 * it is not the path the card already shows) and hints that a directory includes its contents.
 */
export function useCardDetails(
  scope: ReturnType<typeof permissionScopeOf>,
  escalation: ReturnType<typeof escalationOf>,
  shownPath: string | undefined,
): Pick<
  ApprovalBlockProps,
  "reason" | "workingRoot" | "facts" | "scopeHints" | "notes" | "decidedNote"
> {
  const t = useTranslations("approval");
  if (escalation !== undefined) {
    const { justification, workingRoot, background, maxSeconds } = escalation;
    const backgroundNote =
      maxSeconds !== undefined
        ? t("escalation.backgroundLimit", { minutes: Math.ceil(maxSeconds / 60) })
        : t("escalation.background");
    return {
      reason: { text: justification, label: t("escalation.justification") },
      ...(workingRoot !== undefined ? { workingRoot } : {}),
      scopeHints: { once: t("escalation.hint") },
      ...(background === true ? { notes: [backgroundNote] } : {}),
      decidedNote: t("escalation.decided"),
    };
  }
  if (scope !== undefined) {
    const { permissionScope: reach, targetPath } = scope;
    const facts: ApprovalFact[] = [
      { label: t("permissionScope.write"), values: reach.writeDirectories },
      { label: t("permissionScope.hosts"), values: reach.hosts },
      ...(targetPath !== undefined && targetPath !== shownPath
        ? [{ label: t("permissionScope.target"), values: [targetPath] }]
        : []),
    ];
    return { facts, scopeHints: { once: t("permissionScope.hint") } };
  }
  return {};
}

export function SupersededApproval({
  approvalId,
  tool,
  outcome,
  locale,
  timeZone,
}: {
  approvalId: string;
  tool: string;
  outcome: Outcome & { at: string | null };
  locale: string;
  timeZone: string | undefined;
}) {
  const t = useTranslations("approval");
  return (
    <div data-role="approval" data-approval-id={approvalId} data-state="superseded">
      <Stack gap={8}>
        <Stack direction="row" gap={12} align="center" wrap>
          <Text variant="small">{tool}</Text>
          <StatusMark status="cancelled" label={t("decision.superseded")} />
          {outcome.at ? (
            <Text variant="small" tone="muted">
              {shortTime(outcome.at, locale, timeZone)}
            </Text>
          ) : null}
        </Stack>
        <Text variant="prose" tone="muted">
          {t(
            outcome.reason === "authority-changed"
              ? "superseded.authorityChanged"
              : "superseded.user",
          )}
        </Text>
        {outcome.revision !== undefined && (
          <Text variant="small" tone="muted">
            {t("superseded.revision", { n: outcome.revision })}
          </Text>
        )}
      </Stack>
    </div>
  );
}

export function PendingSiteApproval({
  approvalId,
  site,
  siteDetail,
  view,
  busy,
  grantBlocked,
  onApprove,
  onDeny,
}: {
  approvalId: string;
  site: { action: SiteApproval["action"]; origin: string; service: string };
  siteDetail: SiteApproval | undefined;
  view: Approval | null | undefined;
  busy: boolean;
  grantBlocked: boolean;
  onApprove(choice: ApprovalScope): void;
  onDeny(): void;
}) {
  const t = useTranslations("approval");
  const title = t(`site.title.${site.action}`, { origin: site.origin });
  const choices = siteDetail !== undefined && view ? siteApprovalScopes(view) : (["once"] as const);
  return (
    <section aria-label={title} data-role="approval" data-approval-id={approvalId}>
      {view === null ? (
        <Text variant="small" tone="muted">
          {t("site.otherApprover", { origin: site.origin })}
        </Text>
      ) : (
        <InlineCard title={title} source={site.service} state="ready">
          <Stack gap={12}>
            <SiteApprovalBody action={site.action} detail={siteDetail?.detail} />
            <ApprovalFooter subject={site.origin}>
              <Stack direction="row" gap={8} wrap>
                {choices.map((choice, i) => (
                  <Button
                    key={choice}
                    data-approval-grant=""
                    variant={i === 0 ? "primary" : "default"}
                    disabled={busy || grantBlocked}
                    onClick={() => onApprove(choice)}
                  >
                    {t(`site.scope.${choice}`)}
                  </Button>
                ))}
                <Button disabled={busy} onClick={onDeny}>
                  {t("deny")}
                </Button>
              </Stack>
            </ApprovalFooter>
          </Stack>
        </InlineCard>
      )}
    </section>
  );
}

function commandOtherApproverKey(
  kind: CommandAskBlock["kind"],
): "command.otherApproverWrite" | "command.otherApproverRead" | "command.otherApprover" {
  if (kind === "write") return "command.otherApproverWrite";
  if (kind === "read") return "command.otherApproverRead";
  return "command.otherApprover";
}

export function OtherApproverNotice({
  approvalId,
  tool,
  toolKey,
  command,
  network,
  loopback,
  netAsk,
  target,
}: {
  approvalId: string;
  tool: string;
  toolKey: string;
  command: CommandAskBlock | undefined;
  network: NetworkAsk | undefined;
  loopback: LoopbackAsk | undefined;
  netAsk: (NetworkAsk & { service?: true }) | undefined;
  target: WaitTarget | undefined;
}) {
  const t = useTranslations("approval");
  if (command !== undefined) {
    return (
      <div data-role="approval" data-approval-id={approvalId}>
        <Text variant="small" tone="muted">
          {t(commandOtherApproverKey(command.kind))}
        </Text>
      </div>
    );
  }
  if (network !== undefined) {
    const label =
      loopback !== undefined
        ? t("network.loopbackOtherApprover", { port: loopback.port })
        : t(netAsk?.service ? "network.serviceOtherApprover" : "network.otherApprover", {
            hosts: network.hosts.join(", "),
          });
    return (
      <div data-role="approval" data-approval-id={approvalId}>
        <Text variant="small" tone="muted">
          {label}
        </Text>
      </div>
    );
  }
  return (
    <div data-role="approval" data-approval-id={approvalId}>
      <Text variant="small" tone="muted">
        {target === undefined
          ? t("otherApproverFor", { tool, key: toolKey })
          : withNode(
              (mark) => t("otherApproverNamed", { tool, key: toolKey, who: mark }),
              <WaitTargetName target={target} />,
            )}
      </Text>
    </div>
  );
}

export function OutsideExecBanner({ command }: { command: NonNullable<Approval["command"]> }) {
  const t = useTranslations("approval");
  const outside = command.outsideExec;
  if (!outside) return null;
  return (
    <Stack gap={4}>
      <Text variant="prose">
        {t("command.exact", {
          device: command.deviceName,
          id: command.deviceId,
          cwd: outside.cwd ?? command.workingRoot ?? "—",
          timeout: outside.timeoutMs,
        })}
      </Text>

      {command.enableOutsideSandbox && (
        <Text tone="warn" variant="prose">
          {t("command.enable")}
        </Text>
      )}
    </Stack>
  );
}

/** Who an approval waits for: a role in words, or the person (16) with their avatar. */
function WaitTargetName({ target }: { target: WaitTarget }) {
  return target.kind === "role" ? target.words : <Person person={target.person} size={16} />;
}
