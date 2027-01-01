import { cloneElement, type ReactElement, type ReactNode, useEffect, useId, useRef } from "react";
import { Icon } from "../icons/icon";
import { useDesignT } from "../provider";

// On compact forms the sticky action row covers part of the template's own scrollport.
// Native nearest scrolling cannot see that overlap. Keep the field top in view as well.
function clearStickyActions(field: HTMLElement) {
  const frame = field.closest<HTMLElement>('[data-scroll="one"]');
  const bar = frame?.querySelector<HTMLElement>(':scope > [data-part="action-row"]');
  if (!frame || !bar || getComputedStyle(bar).position !== "sticky") return;
  const rect = field.getBoundingClientRect();
  const overlap = rect.bottom - bar.getBoundingClientRect().top;
  if (overlap <= 0) return;
  const floating = frame
    .closest('[data-part="shell-content"]')
    ?.querySelector(':scope > [data-part="floating-bar-slot"]');
  const navigation = frame.querySelector('[data-part="settings-nav"][data-sticky="true"]');
  const visibleTop = Math.max(
    frame.getBoundingClientRect().top,
    floating?.getBoundingClientRect().bottom ?? 0,
    navigation?.getBoundingClientRect().bottom ?? 0,
  );
  const room = rect.top - visibleTop;
  if (room > 0) frame.scrollTop += Math.min(overlap, room);
}

export function Field({
  label,
  required,
  optional,
  help,
  error,
  count,
  onReset,
  action,
  children,
}: {
  label: string;
  required?: boolean;
  optional?: boolean;
  help?: string;
  error?: string;
  count?: { value: number; max: number };
  onReset?: () => void;
  /**
   * A control that acts on the field's value (an 「添加」 button), drawn after the control on the
   * control's own line (spec §6.2); the help, error and count stay below both.
   */
  action?: ReactNode;
  children: ReactElement<Record<string, unknown>>;
}) {
  const t = useDesignT();
  const base = useId();
  const id = (children.props.id as string | undefined) ?? `${base}-control`;
  const field = useRef<HTMLDivElement>(null);
  // Keep the control and its validation message together at the edge of a scrolling form.
  useEffect(() => {
    const root = field.current;
    const active = root?.ownerDocument.activeElement;
    if (error && root && active?.id === id && root.contains(active)) {
      root.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      clearStickyActions(root);
    }
  }, [error, id]);
  const helpId = `${base}-help`;
  const errorId = `${base}-error`;
  const countId = `${base}-count`;
  let primaryDescribedBy: string | null = null;
  if (error) primaryDescribedBy = errorId;
  else if (help) primaryDescribedBy = helpId;
  const describedBy = [primaryDescribedBy, count ? countId : null].filter(Boolean).join(" ");
  const control = cloneElement(children, {
    id,
    "aria-describedby": describedBy || undefined,
    "aria-invalid": error ? true : undefined,
    "aria-required": required ? true : undefined,
  });
  return (
    <div
      ref={field}
      className="cb-field"
      data-part="field"
      data-state={error ? "error" : undefined}
    >
      <div className="cb-field-head">
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the label's own click; keys reach the control */}
        <label
          id={`${base}-label`}
          className="cb-field-label"
          data-part="field-label"
          htmlFor={id}
          // a Select is a button: not every browser focuses a button when its label is clicked
          onClick={(e) => {
            const control = e.currentTarget.ownerDocument.getElementById(id);
            if (control?.getAttribute("role") === "combobox" && control.tagName === "BUTTON")
              control.focus();
          }}
        >
          {label}
          {required ? (
            <span className="cb-field-req" aria-hidden="true">
              {" *"}
            </span>
          ) : null}
          {optional && !required ? (
            <span className="cb-field-opt"> {t("field.optional")}</span>
          ) : null}
        </label>
        {onReset ? (
          <button type="button" className="cb-field-reset" onClick={onReset}>
            {t("field.reset")}
          </button>
        ) : null}
      </div>
      {action ? (
        <div className="cb-field-control" data-part="field-control">
          {control}
          {action}
        </div>
      ) : (
        control
      )}
      {error ? (
        <div className="cb-field-error" data-part="field-error" id={errorId}>
          <Icon name="circle-alert" size={12} />
          <span>{error}</span>
        </div>
      ) : null}
      {!error && help ? (
        <div className="cb-field-help" id={helpId}>
          {help}
        </div>
      ) : null}
      {count ? (
        <div className="cb-field-count" id={countId}>
          {`${count.value.toLocaleString("en-US")} / ${count.max.toLocaleString("en-US")}`}
        </div>
      ) : null}
    </div>
  );
}
