import * as RD from "@radix-ui/react-dialog";
import * as RM from "@radix-ui/react-dropdown-menu";
import { cloneElement, type ReactElement, type ReactNode, useRef, useState } from "react";
import { activationKeys, overlayKeys } from "../controls/activation";
import { useFocusReturn, useTriggerFallback } from "../overlays/focus-return";
import { useDesignT } from "../provider";
import { formatWorkspaceCopy } from "./copy";
import { ToolGlyph, WorkingMark, WorkspaceAvatar, WorkspaceIcon } from "./glyphs";
import type {
  WorkspaceEffortChoice,
  WorkspaceMenuEntry,
  WorkspaceSearchItem,
  WorkspaceToastState,
} from "./types";

const COLLISION_PADDING = 8;

/** Dropdown menu built on Radix with IME/Escape protection and trigger focus restoration. */
export function WorkspaceMenu({
  trigger,
  items,
  effortHeading,
  effortChoices,
  open,
  onOpenChange,
  label,
}: {
  trigger: ReactElement<Record<string, unknown>>;
  items: WorkspaceMenuEntry[];
  effortHeading?: string | undefined;
  effortChoices?: WorkspaceEffortChoice[] | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  label?: string | undefined;
}) {
  const [own, setOwn] = useState(false);
  const isOpen = open ?? own;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const fallback = useTriggerFallback(triggerRef, isOpen);

  const setOpen = (next: boolean) => {
    if (open === undefined) setOwn(next);
    onOpenChange?.(next);
  };

  return (
    <RM.Root open={isOpen} onOpenChange={setOpen}>
      <RM.Trigger ref={triggerRef} asChild onKeyDownCapture={overlayKeys.onKeyDownCapture}>
        {cloneElement(trigger, { "data-cb-trigger": "menu" })}
      </RM.Trigger>
      <RM.Portal>
        <RM.Content
          {...overlayKeys}
          className="cb-ws-menu"
          sideOffset={6}
          align="start"
          collisionPadding={COLLISION_PADDING}
          aria-label={label}
          onCloseAutoFocus={fallback.restore}
        >
          {items.map((entry) => {
            if (entry.kind === "separator") {
              return <RM.Separator key={entry.id} className="cb-ws-menu-sep" />;
            }
            if (entry.kind === "heading") {
              return (
                <RM.Label key={entry.id} className="cb-ws-mh">
                  {entry.label}
                </RM.Label>
              );
            }
            return (
              <RM.Item
                key={entry.id}
                data-part="menu-item"
                className="cb-ws-mi"
                data-danger={entry.danger ? "true" : undefined}
                onSelect={() => entry.onSelect()}
              >
                {entry.avatar ? <WorkspaceAvatar preset={entry.avatar} size={18} /> : null}
                {entry.tool ? <ToolGlyph tool={entry.tool} colored /> : null}
                {entry.icon ? <WorkspaceIcon name={entry.icon} size={16} /> : null}
                <span className="cb-ws-sp cb-ws-cut">{entry.label}</span>
                {entry.checked ? <WorkspaceIcon name="check" size={14} /> : null}
              </RM.Item>
            );
          })}
          {effortChoices && effortChoices.length > 0 ? (
            <>
              <RM.Separator className="cb-ws-menu-sep" />
              {effortHeading ? <RM.Label className="cb-ws-mh">{effortHeading}</RM.Label> : null}
              <div data-part="segmented" className="cb-ws-seg">
                {effortChoices.map((choice) => (
                  <button
                    key={choice.id}
                    type="button"
                    data-part="segment"
                    data-active={choice.active ? "true" : undefined}
                    onClick={() => {
                      choice.onSelect();
                      setOpen(false);
                    }}
                  >
                    {choice.label}
                  </button>
                ))}
              </div>
            </>
          ) : null}
        </RM.Content>
      </RM.Portal>
    </RM.Root>
  );
}

/** Modal dialog built on Radix with Escape/IME guard and focus restoration. */
export function WorkspaceDialog({
  open,
  onOpenChange,
  label,
  className,
  children,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const focusReturn = useFocusReturn();
  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay data-part="backdrop" className="cb-ws-veil" />
        <RD.Content
          data-part="dialog"
          className={className ? `cb-ws-dlg ${className}` : "cb-ws-dlg"}
          aria-label={label}
          aria-describedby={undefined}
          {...overlayKeys}
          onOpenAutoFocus={() => {
            focusReturn.capture();
          }}
          onCloseAutoFocus={focusReturn.restore}
        >
          {children}
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}

/** Quick-find search palette opened via the search icon or Cmd/Ctrl+K. */
export function WorkspaceSearchDialog({
  open,
  onOpenChange,
  items,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  items: WorkspaceSearchItem[];
}) {
  const t = useDesignT();
  const [query, setQuery] = useState("");
  const trimmed = query.trim().toLowerCase();
  const matches = items
    .filter(
      (item) => !trimmed || `${item.label} ${item.keywords ?? ""}`.toLowerCase().includes(trimmed),
    )
    .slice(0, 8);

  const handleOpenChange = (next: boolean) => {
    if (!next) setQuery("");
    onOpenChange(next);
  };

  return (
    <WorkspaceDialog
      open={open}
      onOpenChange={handleOpenChange}
      label={t("ws.search")}
      className="cb-ws-pal"
    >
      <input
        data-part="search"
        className="cb-ws-pin"
        aria-label={t("ws.search")}
        placeholder={t("ws.searchPlaceholder")}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        {...activationKeys}
        onKeyDown={(e) => {
          if (e.key === "Enter" && matches[0]) {
            e.preventDefault();
            matches[0].onSelect();
            handleOpenChange(false);
          }
        }}
      />
      <div>
        {matches.length > 0 ? (
          matches.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              data-part="menu-item"
              className="cb-ws-mi"
              data-first={idx === 0 ? "true" : undefined}
              onClick={() => {
                item.onSelect();
                handleOpenChange(false);
              }}
            >
              {item.avatar ? <WorkspaceAvatar preset={item.avatar} size={18} /> : null}
              {item.tool ? <ToolGlyph tool={item.tool} colored /> : null}
              {item.icon ? <WorkspaceIcon name={item.icon} size={16} /> : null}
              <span className="cb-ws-sp cb-ws-cut">{item.label}</span>
              <span className="cb-ws-t3">{item.category}</span>
            </button>
          ))
        ) : (
          <p className="cb-ws-none">{formatWorkspaceCopy(t("ws.searchEmpty"), { query })}</p>
        )}
      </div>
    </WorkspaceDialog>
  );
}

/** Connect-a-computer dialog triggered from onboarding cards or computer menus. */
export function WorkspaceConnectDialog({
  open,
  onOpenChange,
  command,
  onCopyCommand,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  command: string;
  onCopyCommand(): void;
}) {
  const t = useDesignT();
  return (
    <WorkspaceDialog open={open} onOpenChange={onOpenChange} label={t("ws.dialog.connectTitle")}>
      <h2 data-part="heading">{t("ws.dialog.connectTitle")}</h2>
      <p data-part="prose" className="cb-ws-t3">
        {t("ws.dialog.connectBody")}
      </p>
      <div data-part="command" className="cb-ws-cmd">
        <code data-part="code-block" className="cb-ws-cut cb-ws-mono">
          {command}
        </code>
        <button
          type="button"
          data-part="icon-button"
          className="cb-ws-ib"
          aria-label={t("ws.thread.copy")}
          title={t("ws.thread.copy")}
          onClick={onCopyCommand}
        >
          <WorkspaceIcon name="copy" size={16} />
        </button>
      </div>
      <div data-part="status" className="cb-ws-status">
        <WorkingMark />
        {t("ws.dialog.connectWaiting")}
      </div>
      <div data-part="dialog-actions" className="cb-ws-fa">
        <span data-part="label" className="cb-ws-t3 cb-ws-sp">
          {t("ws.dialog.connectHint")}
        </span>
        <button
          type="button"
          data-part="button"
          className="cb-ws-btn"
          onClick={() => onOpenChange(false)}
        >
          {t("ws.dialog.later")}
        </button>
      </div>
    </WorkspaceDialog>
  );
}

/** Rename-conversation dialog with IME-guarded Enter submission. */
export function WorkspaceRenameDialog({
  open,
  onOpenChange,
  initialTitle,
  onSave,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  initialTitle: string;
  onSave(title: string): void;
}) {
  const t = useDesignT();
  const [draft, setDraft] = useState(initialTitle);

  const submit = () => {
    const next = draft.trim();
    if (next) onSave(next);
    onOpenChange(false);
  };

  return (
    <WorkspaceDialog open={open} onOpenChange={onOpenChange} label={t("ws.dialog.renameTitle")}>
      <h2 data-part="heading">{t("ws.dialog.renameTitle")}</h2>
      <input
        data-part="input"
        className="cb-ws-inp"
        aria-label={t("ws.dialog.renameLabel")}
        placeholder={t("ws.dialog.renameLabel")}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        {...activationKeys}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="cb-ws-fa">
        <button
          type="button"
          data-part="button"
          className="cb-ws-btn"
          onClick={() => onOpenChange(false)}
        >
          {t("ws.dialog.cancel")}
        </button>
        <button
          type="button"
          data-part="button"
          className="cb-ws-btn"
          data-variant="primary"
          onClick={submit}
        >
          {t("ws.dialog.save")}
        </button>
      </div>
    </WorkspaceDialog>
  );
}

/** Transient status toast with optional undo action. */
export function WorkspaceToast({ toast }: { toast: WorkspaceToastState | null | undefined }) {
  if (!toast) return null;
  return (
    <div className="cb-ws-toast" role="status">
      {toast.message}
      {toast.onUndo && toast.undoLabel ? (
        <button type="button" data-part="link" className="cb-ws-lk" onClick={toast.onUndo}>
          {toast.undoLabel}
        </button>
      ) : null}
    </div>
  );
}
