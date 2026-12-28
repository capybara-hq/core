import { IconButton } from "../controls/index";
import { Icon } from "../icons/icon";
import { useDesignLink, useDesignT } from "../provider";
import type { SidebarConversations } from "./sidebar-conversations";

export function ConversationHeader({
  c,
  filtering,
  open,
  toggle,
}: {
  c: SidebarConversations;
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
          onClick={() => c.archived.onOpenChange(true)}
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
        label={t("sidebar.filter")}
        icon={<Icon name="filter" size={14} />}
        aria-expanded={open}
        data-active={filtering ? "true" : undefined}
        onClick={toggle}
      />
    </div>
  );
}
