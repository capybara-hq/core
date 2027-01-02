import * as RD from "@radix-ui/react-dialog";
import * as RM from "@radix-ui/react-dropdown-menu";
import { Command, useCommandState } from "cmdk";
import {
  cloneElement,
  type ReactElement,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { activationKeys, overlayKeys } from "../controls/activation";
import { movedOverList } from "../controls/active-option";
import { useFocusReturn, useTriggerFallback } from "../overlays/focus-return";
import { commandScore } from "../overlays/palette";
import { useDesignT } from "../provider";
import { formatWorkspaceCopy } from "./copy";
import { HitArea, ToolGlyph, WorkingMark, WorkspaceAvatar, WorkspaceIcon } from "./glyphs";
import type {
  WorkspaceEffortChoice,
  WorkspaceMenuEntry,
  WorkspaceSearchItem,
  WorkspaceToastState,
} from "./types";

const COLLISION_PADDING = 8;

const ROW_SELECTOR =
  '[data-part="conversation-row"], [data-part="group-label"], [data-part="agent-row"]';

/** Trace from a menu item inside `[data-cap-part="menu"]` to its trigger element. */
function menuTriggerOrigin(): HTMLElement | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return null;
  let menu = active.closest('[data-cap-part="menu"]');
  const seen = new Set<Element>();
  while (menu && !seen.has(menu)) {
    seen.add(menu);
    const id = menu.getAttribute("aria-labelledby");
    const trigger = id ? document.getElementById(id) : null;
    if (!trigger) break;
    menu = trigger.closest('[data-cap-part="menu"]');
    if (
      trigger.dataset.cbTrigger === "menu" ||
      (!menu && trigger.matches('button[aria-haspopup="menu"]'))
    ) {
      return trigger;
    }
  }
  return active;
}

const searchFilter = (_value: string, query: string, keywords?: string[]): number => {
  const [label = "", search = ""] = keywords ?? [];
  return commandScore({ label, search }, query);
};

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

  const activeEffort = effortChoices?.find((c) => c.active)?.id ?? "";

  return (
    <RM.Root open={isOpen} onOpenChange={setOpen}>
      <RM.Trigger ref={triggerRef} asChild onKeyDownCapture={overlayKeys.onKeyDownCapture}>
        {cloneElement(trigger, { "data-cb-trigger": "menu" })}
      </RM.Trigger>
      <RM.Portal>
        <RM.Content
          {...overlayKeys}
          data-cap-part="menu"
          className="cb-ws-menu"
          sideOffset={6}
          align="start"
          collisionPadding={COLLISION_PADDING}
          aria-label={label}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            overlayKeys.onKeyDown(e);
            if (e.key === " ") e.stopPropagation();
          }}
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
                {entry.avatar !== undefined ? (
                  <WorkspaceAvatar avatar={entry.avatar} name={entry.label} size={18} />
                ) : null}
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
              <RM.RadioGroup
                value={activeEffort}
                data-part="segmented"
                className="cb-ws-seg"
                onKeyDown={(e) => {
                  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                  const radios = [
                    ...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
                  ];
                  const idx = radios.indexOf(e.target as HTMLElement);
                  if (idx < 0) return;
                  const next = radios[idx + (e.key === "ArrowRight" ? 1 : -1)];
                  if (!next) return;
                  e.preventDefault();
                  e.stopPropagation();
                  next.focus({ preventScroll: true });
                }}
              >
                {effortChoices.map((choice) => (
                  <RM.RadioItem
                    key={choice.id}
                    value={choice.id}
                    data-part="segment"
                    data-active={choice.active ? "true" : undefined}
                    onSelect={() => choice.onSelect()}
                  >
                    {choice.label}
                  </RM.RadioItem>
                ))}
              </RM.RadioGroup>
            </>
          ) : null}
        </RM.Content>
      </RM.Portal>
    </RM.Root>
  );
}

/** Modal dialog built on Radix with Escape/IME guard and row-aware focus restoration. */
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
  const focusReturn = useFocusReturn(false);
  const fallbackRow = useRef<HTMLElement | null>(null);
  const captured = useRef(false);

  const captureOrigin = () => {
    if (captured.current) return;
    captured.current = true;
    const origin = menuTriggerOrigin();
    fallbackRow.current = origin?.closest<HTMLElement>(ROW_SELECTOR) ?? null;
    focusReturn.capture();
  };

  useLayoutEffect(() => {
    if (open) {
      captured.current = false;
      captureOrigin();
    } else {
      captured.current = false;
    }
  });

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
            captureOrigin();
          }}
          onCloseAutoFocus={(event) => {
            const row = fallbackRow.current;
            fallbackRow.current = null;
            captured.current = false;
            focusReturn.restore(event);
            if (document.activeElement === document.body && row?.isConnected) {
              event.preventDefault();
              row.focus({ preventScroll: true });
            }
          }}
        >
          <RD.Title className="cb-sr-only">{label}</RD.Title>
          {children}
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}

function SearchPaletteInput({
  query,
  setQuery,
  items,
}: {
  query: string;
  setQuery(value: string): void;
  items: WorkspaceSearchItem[];
}) {
  const t = useDesignT();
  const selected = useCommandState((state) => state.value);
  const previous = useRef({ selected, query });
  const replaced = useRef(false);

  useLayoutEffect(() => {
    const old = previous.current;
    if (old.query !== query) replaced.current = false;
    else if (old.selected && !items.some((item) => item.id === old.selected)) {
      replaced.current = true;
    } else if (old.selected !== selected && old.selected) {
      replaced.current = false;
    }
    previous.current = { selected, query };
  }, [items, selected, query]);

  return (
    <Command.Input
      {...activationKeys}
      data-part="search"
      className="cb-ws-pin"
      aria-label={t("ws.search")}
      placeholder={t("ws.searchPlaceholder")}
      value={query}
      onValueChange={setQuery}
      onKeyDown={(e) => {
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) replaced.current = false;
        if (e.key === "Enter" && replaced.current) {
          replaced.current = false;
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    />
  );
}

/** Quick-find search palette reusing Palette's cmdk keyboard navigation and selection safety. */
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
      <Command className="cb-ws-pal-cmd" label={t("ws.search")} loop filter={searchFilter}>
        <SearchPaletteInput query={query} setQuery={setQuery} items={items} />
        <Command.List className="cb-ws-pal-list">
          <Command.Empty className="cb-ws-none">
            {formatWorkspaceCopy(t("ws.searchEmpty"), { query })}
          </Command.Empty>
          {items.map((item) => (
            <Command.Item
              key={item.id}
              value={item.id}
              keywords={[item.label, item.keywords ?? ""]}
              data-part="menu-item"
              className="cb-ws-mi"
              onPointerMoveCapture={(event) => {
                if (!movedOverList(event)) event.stopPropagation();
              }}
              onSelect={() => {
                item.onSelect();
                handleOpenChange(false);
              }}
            >
              {item.avatar !== undefined ? (
                <WorkspaceAvatar avatar={item.avatar} name={item.label} size={18} />
              ) : null}
              {item.tool ? <ToolGlyph tool={item.tool} colored /> : null}
              {item.icon ? <WorkspaceIcon name={item.icon} size={16} /> : null}
              <span className="cb-ws-sp cb-ws-cut">{item.label}</span>
              <span className="cb-ws-t3">{item.category}</span>
            </Command.Item>
          ))}
        </Command.List>
      </Command>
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
          <HitArea />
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
          <HitArea />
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
          <HitArea />
        </button>
        <button
          type="button"
          data-part="button"
          className="cb-ws-btn"
          data-variant="primary"
          onClick={submit}
        >
          {t("ws.dialog.save")}
          <HitArea />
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
