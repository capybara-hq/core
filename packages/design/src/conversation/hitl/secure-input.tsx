import type { JSX } from "react";
import { Button } from "../../controls/button";
import { Icon } from "../../icons/icon";
import { useDesignT } from "../../provider";
import { PersonFieldRow } from "../person-field";
import { fillCopy } from "../tool-copy";
import { ApprovalFooter } from "./approval-footer";
import type { ApprovalBlockProps, ApprovalState } from "./approval-types";

function secureInputDecidedWord(
  decision: Extract<ApprovalState, { kind: "decided" }>["decision"],
  target: string,
  t: ReturnType<typeof useDesignT>,
): string {
  if (decision === "approved") return t("hitl.secureInput.submitted");
  if (decision === "denied" || decision === "cancelled") return t("hitl.secureInput.cancelled");
  return fillCopy(t("hitl.expired"), { tool: target });
}

/**
 * A secure input request (§6.16.11): the head names the target, the note says the values never
 * reach the agent, then the fields, Submit (primary) and Cancel. Decided: one line, "Submitted" or
 * "Cancelled" and the target.
 */
export function SecureInputApproval({
  state,
  secureInput: si,
}: {
  state: ApprovalState;
  secureInput: NonNullable<ApprovalBlockProps["secureInput"]>;
}): JSX.Element {
  const t = useDesignT();
  if (state.kind === "decided") {
    const submitted = state.decision === "approved";
    const word = secureInputDecidedWord(state.decision, si.target, t);
    return (
      <div className="cb-tool-line" data-part="tool-line" data-decision={state.decision}>
        <Icon name={submitted ? "check" : "x"} size={12} />
        <span className="cb-tool-label">
          {word}{" "}
          <span className="cb-faint" data-part="tool-key">
            {[si.target, state.when].filter(Boolean).join(" · ")}
          </span>
        </span>
      </div>
    );
  }
  const busy = state.busy === true;
  const title = fillCopy(t("hitl.secureInput.head"), { target: si.target });
  const incomplete = si.fields.some((f) => f.value === "");
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings its own border and legend layout
    <div
      className="cb-hcard"
      data-part="approval-block"
      data-pending="true"
      data-secure-input="true"
      role="group"
      aria-label={title}
    >
      <div className="cb-hcard-head">
        <span className="cb-hcard-dot" aria-hidden="true" />
        <strong className="cb-hcard-strong">{title}</strong>
      </div>
      <div className="cb-hcard-person" data-part="person-fields">
        <span className="cb-muted cb-small" data-part="person-note">
          {t("hitl.secureInput.note")}
        </span>
        {si.fields.map((f) => (
          <PersonFieldRow
            key={f.path}
            label={f.label}
            description={f.description}
            multiline={f.multiline}
            value={f.value}
            error={f.error}
            disabled={busy}
            onChange={f.onChange}
          />
        ))}
      </div>
      <ApprovalFooter subject={si.target}>
        <div className="cb-hcard-actions">
          <Button
            data-approval-grant=""
            variant="primary"
            disabled={busy || incomplete || si.submitDisabled === true}
            onClick={si.onSubmit}
          >
            {t("hitl.secureInput.submit")}
          </Button>
          <Button disabled={busy} onClick={si.onCancel}>
            {t("hitl.secureInput.cancel")}
          </Button>
        </div>
      </ApprovalFooter>
    </div>
  );
}
