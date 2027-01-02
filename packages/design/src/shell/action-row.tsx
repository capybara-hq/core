import type { ReactNode } from "react";
import { Button, Checkbox } from "../controls/index";
import { useDesignT } from "../provider";

export type ButtonSpec = {
  label: string;
  onSelect(): void;
  shortcut?: string;
  approvalGrant?: boolean;
  approvalExpand?: boolean;
  loading?: boolean;
  disabled?: boolean;
};

/** One acknowledgement checkbox in the action row's info slot (spec §4.4). */
export type ConsentSpec = {
  label: string;
  checked: boolean;
  onChange(checked: boolean): void;
  disabled?: boolean;
};

export type ActionRowProps = {
  /** Unsaved changes; `0` reads "No unsaved changes", leaving it out shows nothing. */
  unsaved?: number;
  errors?: number;
  cancel?: { label: string; onSelect(): void; disabled?: boolean };
  secondary?: ButtonSpec;
  primary: ButtonSpec;
  /**
   * Acknowledgements the primary waits on, drawn as checkboxes in the info slot in ink; while
   * there are any, the unsaved / errors text is not shown (consent wins).
   */
  consent?: ConsentSpec[];
  /** A muted sentence in the info slot when there is no consent and no unsaved / errors text. */
  note?: string;
  context?: ReactNode;
};

function optional(b: ButtonSpec) {
  return {
    ...(b.approvalExpand ? { "data-approval-expand": "", "aria-expanded": false } : {}),
    ...(b.approvalGrant ? { "data-approval-grant": "" } : {}),
    ...(b.shortcut !== undefined ? { shortcut: b.shortcut } : {}),
    ...(b.loading !== undefined ? { loading: b.loading } : {}),
    ...(b.disabled !== undefined ? { disabled: b.disabled } : {}),
  };
}

/**
 * The action row (spec §4.4): at the page's bottom when a page has actions to submit. Left: an
 * accent dot + unsaved count · error count (`fail` text, no icon: the signed reference), or "No
 * unsaved changes";
 * right: cancel · secondary · primary (rightmost), all `default` density. Inside a template its
 * row lies in the content frame (the page's one width and side padding), so the primary ends where
 * the content ends. On compact (CSS, §4.4) the row is sticky above the bottom inset and the
 * keyboard and stacks: the primary fills the bottom line, the other actions share
 * the line above it. `consent` puts acknowledgement checkboxes in the info slot instead of the
 * unsaved / errors text (the row grows past its height only when a label wraps); `note` is a
 * muted sentence there when the row has nothing else to say.
 */
export function ActionRow({
  unsaved,
  errors = 0,
  cancel,
  secondary,
  primary,
  consent,
  note,
  context,
}: ActionRowProps) {
  const t = useDesignT();
  const consents = consent && consent.length > 0 ? consent : null;
  return (
    <section
      className="cb-actionrow"
      data-part="action-row"
      data-consent={consents ? "true" : undefined}
      aria-label={t("shell.pending")}
    >
      <div className="cb-actionrow-frame" data-part="action-row-frame">
        {context}
        <ActionRowInfo consents={consents} unsaved={unsaved} errors={errors} note={note} />
        <ActionRowButtons cancel={cancel} secondary={secondary} primary={primary} />
      </div>
    </section>
  );
}

function ActionRowInfo({
  consents,
  unsaved,
  errors,
  note,
}: {
  consents: ActionRowProps["consent"] | null;
  unsaved: number | undefined;
  errors: number;
  note: string | undefined;
}) {
  const t = useDesignT();
  const fill = (key: "shell.unsaved" | "shell.errors", n: number) => {
    if (n === 1) return t(key === "shell.unsaved" ? "shell.unsavedOne" : "shell.errorOne");
    return t(key).replace("{n}", () => String(n));
  };
  const dirty = !consents && (unsaved ?? 0) > 0;
  const failed = !consents && errors > 0;
  const clean = !consents && unsaved === 0 && errors === 0;
  const showNote = !consents && !dirty && !failed && !clean && note !== undefined && note !== "";
  return (
    <span className="cb-actionrow-info">
      {consents ? (
        <span className="cb-actionrow-consent" data-part="action-row-consent">
          {consents.map((c) => (
            <Checkbox
              key={c.label}
              label={c.label}
              checked={c.checked}
              onChange={c.onChange}
              {...(c.disabled ? { disabled: true } : {})}
            />
          ))}
        </span>
      ) : null}
      {dirty ? <span className="cb-actionrow-dot" aria-hidden="true" /> : null}
      {dirty || failed ? (
        <span className="cb-actionrow-text">
          {dirty ? (
            <span data-part="action-row-unsaved">{fill("shell.unsaved", unsaved ?? 0)}</span>
          ) : null}
          {dirty && failed ? " · " : null}
          {failed ? (
            <span className="cb-actionrow-errors" data-part="action-row-errors">
              {fill("shell.errors", errors)}
            </span>
          ) : null}
        </span>
      ) : null}
      {clean ? <span>{t("shell.clean")}</span> : null}
      {showNote ? (
        <span className="cb-actionrow-text" data-part="action-row-note">
          {note}
        </span>
      ) : null}
    </span>
  );
}

function ActionRowButtons({
  cancel,
  secondary,
  primary,
}: {
  cancel: ActionRowProps["cancel"];
  secondary: ActionRowProps["secondary"];
  primary: ActionRowProps["primary"];
}) {
  return (
    <span className="cb-actionrow-actions">
      {cancel || secondary ? (
        <span className="cb-actionrow-others" data-part="action-secondary">
          {cancel ? (
            <Button
              variant="default"
              density="default"
              {...(cancel.disabled ? { disabled: true } : {})}
              onClick={cancel.onSelect}
            >
              {cancel.label}
            </Button>
          ) : null}
          {secondary ? (
            <Button
              variant="default"
              density="default"
              {...optional(secondary)}
              onClick={secondary.onSelect}
            >
              {secondary.label}
            </Button>
          ) : null}
        </span>
      ) : null}
      <span className="cb-actionrow-primary" data-part="action-primary">
        <Button
          variant="primary"
          density="default"
          {...optional(primary)}
          onClick={primary.onSelect}
        >
          {primary.label}
        </Button>
      </span>
    </span>
  );
}
