import { type FocusEvent, type MouseEvent, useLayoutEffect, useRef } from "react";
import { IconButton } from "../controls/index";
import { Icon } from "../icons/icon";
import { useDesignLink, useDesignT } from "../provider";
import type { SidebarConversations } from "./sidebar-conversations";

/** The entry and return action replace each other. Hand focus over only when
 * the departing button requested the switch and the viewer was still there. */
export function useArchiveNavigation({ open, onOpenChange }: SidebarConversations["archived"]) {
  const button = useRef<HTMLButtonElement>(null);
  const filter = useRef<HTMLButtonElement>(null);
  const requested = useRef<boolean | null>(null);
  useLayoutEffect(() => {
    const transfer = requested.current === open;
    requested.current = null;
    if (transfer && document.activeElement === document.body) {
      (button.current ?? filter.current)?.focus({ preventScroll: true });
    }
  }, [open]);
  return {
    filter,
    trigger: {
      ref: button,
      onClick(event: MouseEvent<HTMLButtonElement>) {
        requested.current = document.activeElement === event.currentTarget ? !open : null;
        onOpenChange(!open);
      },
      onBlur(event: FocusEvent<HTMLButtonElement>) {
        if (event.relatedTarget) requested.current = null;
      },
    },
  };
}

export function ConversationHeader({
  c,
  archive,
  filtering,
  open,
  toggle,
}: {
  c: SidebarConversations;
  archive: ReturnType<typeof useArchiveNavigation>;
  filtering: boolean;
  open: boolean;
  toggle(): void;
}) {
  const Link = useDesignLink();
  const t = useDesignT();
  return (
    <div className="cb-sidebar-convs-head">
      {c.allHref ? (
        <Link
          className="cb-sidebar-section-label"
          href={c.allHref}
          aria-label={t("sidebar.all")}
          title={t("sidebar.all")}
        >
          {t("sidebar.conversations")}
        </Link>
      ) : (
        <span className="cb-sidebar-section-label" aria-hidden="true">
          {t("sidebar.conversations")}
        </span>
      )}
      {!c.archived.open && c.archived.count > 0 && c.state === "ready" ? (
        <IconButton
          density="dense"
          label={t("sidebar.archiveLabel")}
          icon={<Icon name="archive" size={14} />}
          part="archived-entry"
          {...archive.trigger}
        />
      ) : null}
      {c.onRefresh ? (
        <IconButton
          density="dense"
          label={t("sidebar.refresh")}
          icon={<Icon name="refresh" size={14} />}
          aria-busy={c.refreshing || undefined}
          aria-disabled={c.refreshing || undefined}
          onClick={() => {
            if (!c.refreshing) void c.onRefresh?.();
          }}
        />
      ) : null}
      <IconButton
        density="dense"
        ref={archive.filter}
        label={t("sidebar.filter")}
        icon={<Icon name="filter" size={14} />}
        aria-expanded={open}
        data-active={filtering ? "true" : undefined}
        onClick={toggle}
      />
    </div>
  );
}
