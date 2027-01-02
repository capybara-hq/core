import { type JSX, type ReactNode, useId, useState } from "react";
import { Button } from "../../controls/button";
import { Icon } from "../../icons/icon";
import { useDesignT } from "../../provider";
import { fillCopy } from "../tool-copy";
import { ApprovalFooter } from "./approval-footer";
import {
  ApprovalDenyForm,
  ApprovalFacts,
  ApprovalFileRow,
  ApprovalNotes,
  ApprovalReason,
  approvalArgs,
  fullInput,
  ScopeChoice,
  ScopeHintLines,
  WorkingRoot,
} from "./approval-parts";
import {
  ApprovalCode,
  type ApprovalText,
  reviewActions,
  useApprovalText,
  visibleCommand,
} from "./approval-text";
import {
  type ApprovalBlockProps,
  type ApprovalScope,
  type ApprovalState,
  SCOPE_LABEL,
} from "./approval-types";
import { CommandApproval } from "./command-approval";
import { LocalApproval } from "./local-approval";
import { NetworkApproval } from "./network-approval";
import { reviewFields } from "./review-fields";
import { SecureInputApproval } from "./secure-input";
import { fillWho, stackActions, useActionOrder } from "./shared";

type DecidedApprovalState = Extract<ApprovalState, { kind: "decided" }>;

function toolNonApprovedLead(
  state: DecidedApprovalState,
  tool: string,
  resultLabel: string | undefined,
  t: ReturnType<typeof useDesignT>,
): ReactNode {
  if (resultLabel) return tool;
  if (state.decision === "denied") {
    return fillWho(t("hitl.deniedBy"), state.who, { tool });
  }
  if (state.decision === "expired") {
    return fillCopy(t("hitl.expired"), { tool });
  }
  if (state.decision === "skipped") {
    return fillCopy(t("hitl.skippedApproval"), { tool });
  }
  return fillCopy(t("hitl.cancelled"), { tool });
}

function ToolDecidedLine({
  state,
  tool,
  toolKey,
  resultLabel,
  awaitingResult,
  decidedNote,
}: {
  state: DecidedApprovalState;
  tool: string;
  toolKey: string;
  resultLabel?: string | undefined;
  awaitingResult?: boolean | undefined;
  decidedNote?: string | undefined;
}): JSX.Element {
  const t = useDesignT();
  const scope = state.scope ? t(`hitl.scope.${state.scope}`) : undefined;
  if (state.decision === "approved") {
    return (
      <div className="cb-tool-line" data-part="tool-line" data-decision="approved">
        <Icon name="check" size={12} />
        <span className="cb-tool-label">
          {resultLabel ? tool : fillWho(t("hitl.approvedBy"), state.who, { tool })}{" "}
          <span className="cb-faint" data-part="tool-key">
            {[toolKey, resultLabel, decidedNote, scope, state.when].filter(Boolean).join(" · ")}
          </span>
        </span>
      </div>
    );
  }
  const lead = toolNonApprovedLead(state, tool, resultLabel, t);
  return (
    <div
      className="cb-tool-line"
      data-part="tool-line"
      data-decision={awaitingResult ? "answered" : state.decision}
    >
      {awaitingResult ? null : <Icon name="x" size={12} />}
      <span className="cb-tool-label">
        {lead}{" "}
        <span className="cb-faint" data-part="tool-key">
          {[toolKey, resultLabel].filter(Boolean).join(" · ")}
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

function ToolArgsSection({
  args,
  input,
  hasExplicitActions,
  showInput,
  onToggleInput,
}: {
  args: [string, string][];
  input: Record<string, unknown>;
  hasExplicitActions: boolean;
  showInput: boolean;
  onToggleInput(): void;
}): JSX.Element | null {
  const t = useDesignT();
  if (args.length === 0) {
    if (hasExplicitActions) return null;
    return <div className="cb-muted cb-small">{t("hitl.noArgs")}</div>;
  }
  return (
    <div className="cb-hcard-args">
      <div className="cb-kv cb-kv-capped" data-part="kv">
        {args.map(([k, v], i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: keys are unique; order is stable
          <span key={i} className="cb-kv-pair">
            <span className="cb-kv-key" data-part="kv-key">
              {k}
            </span>
            <span className="cb-kv-value" data-part="kv-value" title={v}>
              {v}
            </span>
          </span>
        ))}
      </div>
      <button
        type="button"
        className="cb-link-btn cb-small"
        aria-expanded={showInput}
        onClick={onToggleInput}
      >
        {t(showInput ? "hitl.hideInput" : "hitl.showInput")}
      </button>
      {showInput ? (
        <pre className="cb-hcard-json" data-part="full-input">
          {visibleCommand(fullInput(input))}
        </pre>
      ) : null}
    </div>
  );
}

function ToolExplicitActions({
  actions,
  busy,
  review,
}: {
  review: ApprovalText | undefined;
  actions: NonNullable<ApprovalBlockProps["actions"]>;
  busy: boolean;
}): JSX.Element {
  const actionOrder = useActionOrder();
  const primary = actions.find((o) => o.kind === "once");
  const accept = actions
    .filter((o) => o.kind !== "reject")
    .sort((a, b) => Number(b === primary) - Number(a === primary));
  const grants = accept.map((o) => (
    <ScopeChoice
      key={o.id}
      primary={o === primary}
      disabled={busy || o.disabled === true}
      label={o.label}
      hint={undefined}
      onClick={o.onSelect}
    />
  ));
  const reject = actions
    .filter((o) => o.kind === "reject")
    .map((o) => (
      <Button key={o.id} disabled={busy || o.disabled === true} onClick={o.onSelect}>
        {o.label}
      </Button>
    ));
  return (
    <div className="cb-hcard-actions" data-stack={stackActions(actions.length)}>
      {actionOrder(review ? reviewActions(review, grants, true) : grants, reject, reject)}
    </div>
  );
}

function ToolScopeActions({
  review,
  scopes,
  scopeLabels,
  policy,
  busy,
  onApprove,
  onStartDeny,
}: {
  scopes: ApprovalScope[];
  review: ApprovalText;
  scopeLabels?: Partial<Record<ApprovalScope, string>> | undefined;
  policy?: string | undefined;
  busy: boolean;
  onApprove?: ((scope: ApprovalScope, hosts?: string[]) => void) | undefined;
  onStartDeny(): void;
}): JSX.Element {
  const t = useDesignT();
  const actionOrder = useActionOrder();
  return (
    <div
      className="cb-hcard-actions"
      data-stack={stackActions(scopes.length + 1)}
      data-scope-grid={scopes.length === 3 || undefined}
    >
      {actionOrder(
        reviewActions(
          review,
          scopes.map((scope, i) => (
            <ScopeChoice
              key={scope}
              primary={i === 0}
              disabled={busy}
              label={scopeLabels?.[scope] ?? t(SCOPE_LABEL[scope])}
              hint={undefined}
              onClick={() => onApprove?.(scope)}
            />
          )),
        ),
        <Button key="deny" disabled={busy} onClick={onStartDeny}>
          {t("hitl.denyEllipsis")}
        </Button>,
        <Button key="deny" disabled={busy} onClick={onStartDeny}>
          {t("hitl.deny")}
        </Button>,
      )}
      {policy ? (
        <span className="cb-hcard-note" data-part="card-note">
          {policy}
        </span>
      ) : null}
    </div>
  );
}

function useToolReview(p: ApprovalBlockProps) {
  const t = useDesignT();
  const command = typeof p.input.command === "string" ? p.input.command : "";
  const evidence = !p.local && p.actions ? p.externalReview : undefined;
  const fields =
    evidence && p.actions ? reviewFields(evidence.text, p.tool, t, p.actions) : undefined;
  const review = useApprovalText(evidence?.text ?? command, evidence?.id, undefined, fields?.rows);
  const hasCommand = !evidence && typeof p.input.command === "string";
  return { evidence, fields, review, hasCommand };
}

function ToolApproval(p: ApprovalBlockProps): JSX.Element {
  const t = useDesignT();
  const [denying, setDenying] = useState(p.defaultDeny !== undefined);
  const [reason, setReason] = useState(p.defaultDeny?.reason ?? "");
  const [showInput, setShowInput] = useState(false);
  const inputId = useId();
  const s = p.state;
  const { evidence, fields, review, hasCommand } = useToolReview(p);

  if (s.kind === "decided") {
    return (
      <ToolDecidedLine
        state={s}
        tool={p.tool}
        toolKey={p.toolKey}
        resultLabel={p.resultLabel}
        awaitingResult={p.awaitingResult}
        decidedNote={p.decidedNote}
      />
    );
  }

  const busy = s.busy === true;
  const args = approvalArgs(p.input, p.keyArgs).filter(([k]) => !hasCommand || k !== "command");
  const title = t("hitl.approvalNeeded");
  let actions: ReactNode;
  if (p.actions) {
    actions = (
      <ToolExplicitActions actions={p.actions} busy={busy} review={evidence ? review : undefined} />
    );
  } else if (denying) {
    actions = (
      <ApprovalDenyForm
        inputId={inputId}
        reason={reason}
        busy={busy}
        onReasonChange={setReason}
        onDeny={p.onDeny}
        onCancel={() => setDenying(false)}
      />
    );
  } else {
    actions = (
      <ToolScopeActions
        review={review}
        scopes={p.scopes}
        scopeLabels={p.scopeLabels}
        policy={p.policy}
        busy={busy}
        onApprove={p.onApprove}
        onStartDeny={() => setDenying(true)}
      />
    );
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings its own border and legend layout
    <div
      className="cb-hcard"
      data-part="approval-block"
      data-pending="true"
      role="group"
      aria-label={title}
    >
      <div className="cb-hcard-head">
        <span className="cb-hcard-dot" aria-hidden="true" />
        <strong className="cb-hcard-strong">{title}</strong>
        <span className="cb-muted cb-small">{p.tool}</span>
        {p.toolKey && (
          <span className="cb-faint cb-small cb-hcard-key" data-part="tool-key">
            {p.toolKey}
          </span>
        )}
      </div>
      {p.reason ? <ApprovalReason reason={p.reason} /> : null}
      {p.summary ? (
        <div className="cb-small" data-part="summary">
          {p.summary}
        </div>
      ) : null}
      {p.facts ? <ApprovalFacts facts={p.facts} /> : null}
      {p.workingRoot !== undefined ? <WorkingRoot path={p.workingRoot} /> : null}
      {evidence && <ApprovalCode review={review} external={fields?.rows} />}
      {hasCommand && <ApprovalCode review={review} title="command" />}
      <ToolArgsSection
        args={args}
        input={p.input}
        hasExplicitActions={p.actions !== undefined || hasCommand}
        showInput={showInput}
        onToggleInput={() => setShowInput((o) => !o)}
      />
      {p.file ? <ApprovalFileRow file={p.file} /> : null}
      <ApprovalFooter subject={review.text || p.tool}>{actions}</ApprovalFooter>
      {denying ? null : (
        <ScopeHintLines
          scopes={p.scopes}
          hints={p.scopeHints}
          label={(scope) => p.scopeLabels?.[scope] ?? t(SCOPE_LABEL[scope])}
        />
      )}
      {denying ? null : <ApprovalNotes notes={p.notes} />}
    </div>
  );
}

/** An approval request (§6.16.11). */
export function ApprovalBlock(p: ApprovalBlockProps): JSX.Element {
  if (p.network) {
    return <NetworkApproval {...p} network={p.network} />;
  }
  if (p.command) {
    return <CommandApproval {...p} command={p.command} />;
  }
  if (p.secureInput) {
    return <SecureInputApproval state={p.state} secureInput={p.secureInput} />;
  }
  if (p.local && p.actions && p.state.kind === "pending")
    return (
      <LocalApproval
        approval={p}
        local={p.local}
        actions={p.actions}
        busy={p.state.busy === true}
      />
    );
  return <ToolApproval {...p} />;
}
