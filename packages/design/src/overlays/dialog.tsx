import * as RD from "@radix-ui/react-dialog";
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { FIELDS } from "../controls/a11y";
import { overlayKeys } from "../controls/activation";
import { Button, IconButton } from "../controls/index";
import { Input } from "../controls/inputs";
import { Icon } from "../icons/icon";
import { BoxScope } from "../layout/box";
import { useHaptics } from "../native";
import { useDesignT } from "../provider";
import { useClassForm } from "../shell/class-forms";
import { useFocusReturn } from "./focus-return";
import { FIRST_FOCUSABLE, focusOnOpen } from "./quiet-focus";
import { useOverlayHistory } from "./use-overlay-history";

export type DialogProps = {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  /** 480 / 640 for ordinary dialogs; 760 / 1060 wide ones (§6.7). */
  size?: 480 | 640 | 760 | 1060;
  /** Below 600, fill the viewport with the modal Dialog instead of centring it (§6.7). */
  compactForm?: "fullscreen";
  /** Refuse dismissals and keep the compact Back entry while a submission is pending. */
  closeBlocked?: boolean;
  footer: ReactNode;
  /**
   * Where focus starts: from 600 up by default the first field of the body when the dialog asks
   * for input, else the primary action; below 600 the close (§6.59); `cancel` (a dangerous
   * dialog) always starts on Cancel.
   */
  initialFocus?: "primary" | "cancel" | undefined;
  /**
   * A dangerous dialog (paired with `initialFocus="cancel"`): marked `data-danger`; the frame and
   * title stay ordinary, only its destructive button is red (spec §6.7).
   */
  danger?: boolean;
  /** The id of the element that describes the dialog (its `aria-describedby`). */
  describedBy?: string | undefined;
  /**
   * The body. The dialog is drawn anew when the window crosses 600 while it is open (a rotation:
   * the sheet becomes the centred dialog), so the body and the footer keep no state of their own
   * (an uncontrolled field's text would be lost): it lives with the caller (responsive spec §5.3).
   */
  children?: ReactNode;
};

/** Never skip a disabled Cancel and land on a destructive action. */
function cancelButton(footer: HTMLElement | null): HTMLElement | undefined {
  const cancel = footer?.querySelector<HTMLElement>("button, a[href]") ?? undefined;
  return cancel === undefined || cancel.matches(":disabled") ? undefined : cancel;
}

/**
 * Where a dialog's focus starts (spec §6.7): `cancel` on the footer's first button; otherwise the
 * body's first field when it asks for input, else the primary (or destructive) action, else the
 * last button.
 */
function focusTarget(
  body: HTMLElement | null,
  footer: HTMLElement | null,
  initialFocus: DialogProps["initialFocus"],
): HTMLElement | undefined {
  if (initialFocus === "cancel") return cancelButton(footer);
  const buttons = Array.from(
    footer?.querySelectorAll<HTMLElement>("button:not(:disabled), a[href]") ?? [],
  );
  // A dialog that asks for input starts on its first field (spec §6.7)
  return (
    body?.querySelector<HTMLElement>(FIELDS) ??
    buttons.find((b) =>
      ["primary", "danger-solid"].includes(b.getAttribute("data-variant") ?? ""),
    ) ??
    buttons[buttons.length - 1]
  );
}

// Register before the portal's children. When a resize makes both layers compact in one
// commit, a hook in Dialog itself would run after a nested Select and take the first Back.
function DialogHistory({
  open,
  onOpenChange,
  closeBlocked = false,
}: Pick<DialogProps, "open" | "onOpenChange" | "closeBlocked">) {
  useOverlayHistory(
    open,
    () => onOpenChange(false),
    () => closeBlocked,
  );
  return null;
}

/** Keep a single focus trap and the caller's form mounted across width changes. */
export function Dialog({
  open,
  onOpenChange,
  title,
  size = 480,
  footer,
  danger,
  initialFocus = danger ? "cancel" : "primary",
  describedBy,
  closeBlocked = false,
  compactForm,
  children,
}: DialogProps) {
  const compact = useClassForm() === "compact";
  const fullscreen = compact && compactForm === "fullscreen";
  const focusReturn = useFocusReturn();
  const contentRef = useRef<HTMLDivElement>(null);
  const t = useDesignT();
  const footerRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  return (
    <RD.Root
      open={open}
      onOpenChange={(next) => {
        if (next || !closeBlocked) onOpenChange(next);
      }}
    >
      <DialogHistory
        open={compact && open}
        onOpenChange={onOpenChange}
        closeBlocked={closeBlocked}
      />
      <RD.Portal>
        <RD.Overlay className="cb-scrim" />
        <RD.Content
          ref={contentRef}
          className="cb-dialog"
          data-cap-part="dialog"
          data-size={fullscreen ? undefined : size}
          data-compact-form={fullscreen ? "fullscreen" : undefined}
          data-part="dialog"
          data-danger={danger ? "true" : undefined}
          aria-modal="true"
          aria-describedby={describedBy}
          {...overlayKeys}
          onCloseAutoFocus={focusReturn.restore}
          onOpenAutoFocus={(e) => {
            focusReturn.capture();
            if (compact && !fullscreen) {
              // Opening a touch form should not summon the keyboard or select a destructive action.
              e.preventDefault();
              const cancel =
                initialFocus === "cancel" ? cancelButton(footerRef.current) : undefined;
              focusOnOpen(
                cancel ?? contentRef.current?.querySelector<HTMLElement>(FIRST_FOCUSABLE),
              );
              return;
            }
            const target = focusTarget(bodyRef.current, footerRef.current, initialFocus);
            if (target) {
              e.preventDefault();
              target.focus();
            }
          }}
        >
          <DialogFrame
            title={<RD.Title className="cb-dialog-title">{title}</RD.Title>}
            close={
              <RD.Close asChild>
                <IconButton
                  label={t("overlay.close")}
                  icon={<Icon name="x" size={14} />}
                  density="dense"
                />
              </RD.Close>
            }
            footer={footer}
            bodyRef={bodyRef}
            footerRef={footerRef}
          >
            {children}
          </DialogFrame>
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}

function DialogFrame({
  title,
  close,
  bodyRef,
  footerRef,
  footer,
  children,
}: {
  title: ReactNode;
  close: ReactNode;
  bodyRef?: Ref<HTMLDivElement>;
  footerRef?: Ref<HTMLDivElement>;
  footer: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <div className="cb-dialog-head" data-part="dialog-head">
        {title}
        {close}
      </div>
      <BoxScope kind="dialog">
        <div className="cb-dialog-body" data-part="dialog-body" ref={bodyRef}>
          {children}
        </div>
        <div className="cb-dialog-foot" data-part="dialog-footer" ref={footerRef}>
          {footer}
        </div>
      </BoxScope>
    </>
  );
}

/** Static compact Dialog inside a reference block. The live form is modal and uses a portal. */
export function FullscreenDialogReference({
  title,
  footer,
  children,
}: Pick<DialogProps, "title" | "footer" | "children">) {
  const t = useDesignT();
  return (
    <div className="cb-dialog" data-part="dialog" data-compact-form="fullscreen" data-reference>
      <DialogFrame
        title={<h2 className="cb-dialog-title">{title}</h2>}
        close={
          <IconButton
            label={t("overlay.close")}
            icon={<Icon name="x" size={14} />}
            density="dense"
          />
        }
        footer={footer}
      >
        {children}
      </DialogFrame>
    </div>
  );
}

export type ConfirmDialogProps = {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  /**
   * Marks the action as dangerous: focus starts on Cancel, the confirm button is `danger-solid`,
   * and confirming plays the `warning` haptic. Unlike {@link DangerConfirm}, it does not ask the
   * person to type a confirmation name.
   */
  danger?: boolean;
  /** Keeps the confirm button disabled while the caller is not ready to confirm yet. */
  confirmDisabled?: boolean;
  onConfirm(): void | Promise<void>;
};

/**
 * A lighter confirmation dialog (no typed name): Cancel + confirm action, with loading and inline
 * error handling. With `danger`, focus starts on Cancel and the confirm button is red.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  danger = false,
  confirmDisabled = false,
  onConfirm,
}: ConfirmDialogProps) {
  const t = useDesignT();
  const descId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const session = useRef(0);
  useEffect(() => {
    session.current += 1;
    if (open) return;
    setBusy(false);
    setError(null);
  }, [open]);
  const haptics = useHaptics();
  const disabled = confirmDisabled || busy;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      danger={danger}
      initialFocus={danger ? "cancel" : "primary"}
      describedBy={descId}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("overlay.cancel")}
          </Button>
          <Button
            variant={danger ? "danger-solid" : "primary"}
            disabled={disabled}
            loading={busy}
            onClick={async () => {
              const current = session.current;
              if (danger) haptics("warning");
              setBusy(true);
              setError(null);
              try {
                await onConfirm();
              } catch (err) {
                if (session.current === current) {
                  setError(
                    err instanceof Error && err.message ? err.message : t("overlay.actionFailed"),
                  );
                }
              } finally {
                if (session.current === current) setBusy(false);
              }
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="cb-dialog-desc" id={descId}>
        {description}
      </div>
      {error ? (
        <div className="cb-dialog-error" role="alert">
          <Icon name="circle-x" size={14} />
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}

export type DangerConfirmProps = {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  description: ReactNode;
  confirmName: string;
  confirmLabel: string;
  /**
   * Keeps the confirm button disabled even once the name matches: the caller is not ready to
   * confirm yet (what the action does is still being read, or that read failed).
   */
  confirmDisabled?: boolean;
  onConfirm(): void | Promise<void>;
};

export function DangerConfirm({
  open,
  onOpenChange,
  title,
  description,
  confirmName,
  confirmLabel,
  confirmDisabled = false,
  onConfirm,
}: DangerConfirmProps) {
  const t = useDesignT();
  const inputId = useId();
  const descId = useId();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 每次开 / 关递增：关闭后才结束的 onConfirm 不再改动下一次打开的状态
  const session = useRef(0);
  useEffect(() => {
    session.current += 1;
    if (open) return;
    setTyped("");
    setBusy(false);
    setError(null);
  }, [open]);
  const ready = typed === confirmName && !confirmDisabled;
  const haptics = useHaptics();
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      danger
      initialFocus="cancel"
      describedBy={descId}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("overlay.cancel")}
          </Button>
          <Button
            variant={ready ? "danger-solid" : "danger"}
            disabled={!ready}
            loading={busy}
            onClick={async () => {
              const current = session.current;
              // a destructive confirmation plays the `warning` haptic (a native shell's)
              haptics("warning");
              setBusy(true);
              setError(null);
              try {
                await onConfirm();
              } catch (err) {
                // 失败时保持对话框打开，在正文下方显示原因，用户可重试或取消
                if (session.current === current) {
                  setError(
                    err instanceof Error && err.message ? err.message : t("overlay.actionFailed"),
                  );
                }
              } finally {
                if (session.current === current) setBusy(false);
              }
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="cb-dialog-desc" id={descId}>
        {description}
      </div>
      <div className="cb-dialog-confirm">
        <label htmlFor={inputId}>
          {t("overlay.typeToConfirm")} <code>{confirmName}</code>
        </label>
        <Input
          id={inputId}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          autoComplete="off"
        />
      </div>
      {error ? (
        <div className="cb-dialog-error" role="alert">
          <Icon name="circle-x" size={14} />
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}
