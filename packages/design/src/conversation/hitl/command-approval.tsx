import { type JSX, useId, useState } from "react";
import { Button } from "../../controls/button";
import { Icon } from "../../icons/icon";
import { useDesignT } from "../../provider";
import { fillCopy } from "../tool-copy";
import { ApprovalFooter } from "./approval-footer";
import {
  ApprovalDenyForm,
  ApprovalFacts,
  ApprovalNotes,
  ApprovalReason,
  ScopeChoice,
  ScopeHintLines,
  WorkingRoot,
} from "./approval-parts";
import { ApprovalCode, reviewActions, useApprovalText } from "./approval-text";
import {
  type ApprovalBlockProps,
  type ApprovalScope,
  type ApprovalState,
  type CommandAsk,
  SCOPE_LABEL,
} from "./approval-types";
import { joinDots, stackActions, useActionOrder, whoNode } from "./shared";

/**
 * A command ask's decided line. `skipped` never happens for a command ask — a message never skips
 * one — and is drawn as cancelled rather than the generic "skipped" label so the card cannot claim
 * it.
 */
const COMMAND_DECIDED = {
  denied: "hitl.command.denied",
  expired: "hitl.command.expired",
  cancelled: "hitl.command.cancelled",
  skipped: "hitl.command.cancelled",
} as const;

type DecidedApprovalState = Extract<ApprovalState, { kind: "decided" }>;

function commandTitle(kind: CommandAsk["kind"], t: ReturnType<typeof useDesignT>): string {
  if (kind === "write") return t("hitl.command.titleWrite");
  if (kind === "read") return t("hitl.command.titleRead");
  return t("hitl.command.title");
}

function commandApprovedWord(
  directoryScope: CommandAsk["directoryScope"],
  scope: ApprovalScope | undefined,
  t: ReturnType<typeof useDesignT>,
): string {
  if (directoryScope === "conversation") return t("hitl.command.allowedConversation");
  if (scope === "session") return t("hitl.command.allowedSession");
  return t("hitl.command.allowedOnce");
}

function commandScopeLabel(
  scope: ApprovalScope,
  scopeLabels: Partial<Record<ApprovalScope, string>> | undefined,
  t: ReturnType<typeof useDesignT>,
): string {
  const custom = scopeLabels?.[scope];
  if (custom !== undefined) return custom;
  if (scope === "session") return t("hitl.command.allowSession");
  if (scope === "once") return t("hitl.command.allowOnce");
  return t(SCOPE_LABEL[scope]);
}

function CommandDecidedLine({
  state,
  toolKey,
  decidedNote,
  directoryScope,
}: {
  state: DecidedApprovalState;
  toolKey: string;
  decidedNote?: string | undefined;
  directoryScope?: CommandAsk["directoryScope"] | undefined;
}): JSX.Element {
  const t = useDesignT();
  const approved = state.decision === "approved";
  const word =
    state.decision === "approved"
      ? commandApprovedWord(directoryScope, state.scope, t)
      : t(COMMAND_DECIDED[state.decision]);
  // expiry and cancel name no one; a skip is drawn like a cancel (it never happens here)
  const who =
    state.decision === "expired" || state.decision === "cancelled" || state.decision === "skipped"
      ? ""
      : whoNode(state.who);
  return (
    <div
      className="cb-tool-line"
      data-part="tool-line"
      data-decision={state.decision}
      data-command="true"
    >
      <Icon name={approved ? "check" : "x"} size={12} />
      <span className="cb-tool-label">
        {word}{" "}
        <span className="cb-faint" data-part="tool-key">
          {joinDots([toolKey, decidedNote, who])}
        </span>
        {state.reason ? (
          <span className="cb-muted">
            {` · ${fillCopy(t("hitl.reasonQuote"), { reason: state.reason })}`}
          </span>
        ) : null}
        {state.when ? <span className="cb-faint">{` · ${state.when}`}</span> : null}
      </span>
    </div>
  );
}

/** The command review variant of {@link ApprovalBlock} (auto mode spec §5.4). */
export function CommandApproval(p: ApprovalBlockProps & { command: CommandAsk }): JSX.Element {
  const t = useDesignT();
  const actionOrder = useActionOrder();
  const [denying, setDenying] = useState(p.defaultDeny !== undefined);
  const [reason, setReason] = useState(p.defaultDeny?.reason ?? "");
  const inputId = useId();
  const s = p.state;
  // a file ask (write or read) names its target path
  const file = p.command.kind !== "command";
  const review = useApprovalText(file ? (p.command.path ?? p.command.command) : p.command.command);
  const title = commandTitle(p.command.kind, t);

  if (s.kind === "decided") {
    return (
      <CommandDecidedLine
        state={s}
        toolKey={p.toolKey}
        decidedNote={p.decidedNote}
        directoryScope={p.command.directoryScope}
      />
    );
  }

  const busy = s.busy === true;
  const label = (scope: ApprovalScope) => commandScopeLabel(scope, p.scopeLabels, t);

  const actions = denying ? (
    <ApprovalDenyForm
      inputId={inputId}
      reason={reason}
      busy={busy}
      onReasonChange={setReason}
      onDeny={p.onDeny}
      onCancel={() => setDenying(false)}
    />
  ) : (
    <div className="cb-hcard-actions" data-stack={stackActions(p.scopes.length + 1)}>
      {actionOrder(
        reviewActions(
          review,
          p.scopes.map((scope, i) => (
            <ScopeChoice
              key={scope}
              primary={i === 0}
              disabled={busy}
              label={label(scope)}
              hint={undefined}
              onClick={() => p.onApprove?.(scope)}
            />
          )),
        ),
        <Button key="deny" disabled={busy} onClick={() => setDenying(true)}>
          {t("hitl.command.deny")}
        </Button>,
        <Button key="deny" disabled={busy} onClick={() => setDenying(true)}>
          {t("hitl.deny")}
        </Button>,
      )}
    </div>
  );

  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings its own border and legend layout
    <div
      className="cb-hcard"
      data-part="approval-block"
      data-pending="true"
      data-command="true"
      role="group"
      aria-label={title}
    >
      <div className="cb-hcard-head">
        <span className="cb-hcard-dot" aria-hidden="true" />
        <strong className="cb-hcard-strong">{title}</strong>
        <span className="cb-muted cb-small">{p.tool}</span>
        <span className="cb-faint cb-small cb-hcard-key" data-part="tool-key">
          {p.toolKey}
        </span>
      </div>
      {p.reason ? <ApprovalReason reason={p.reason} /> : null}
      <div className="cb-small" data-part="command-reason">
        {p.command.lead ?? p.command.reason}
      </div>
      {p.command.lead !== undefined && p.command.detail ? (
        <div className="cb-faint cb-small" data-part="command-detail">
          {p.command.detail}
        </div>
      ) : null}
      {p.facts ? <ApprovalFacts facts={p.facts} /> : null}
      {p.workingRoot !== undefined ? <WorkingRoot path={p.workingRoot} /> : null}
      <ApprovalCode review={review} title={file ? t("hitl.command.path") : undefined} />
      <ApprovalFooter subject={review.shown}>{actions}</ApprovalFooter>
      {denying ? null : (
        <ScopeHintLines
          scopes={p.scopes.length ? p.scopes : ["once"]}
          hints={p.scopeHints}
          label={label}
        />
      )}
      {denying ? null : <ApprovalNotes notes={p.notes} />}
    </div>
  );
}
