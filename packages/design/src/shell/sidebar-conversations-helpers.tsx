import type { ReactNode } from "react";
import { activationKeys } from "../controls/activation";
import { Button, Input } from "../controls/index";
import { EmptyState } from "../display/empty-state";
import { Segmented } from "../display/tabs";
import { Icon } from "../icons/icon";
import { useDesignT } from "../provider";
import type { SidebarConversations, SidebarFilter, SidebarGroup } from "./sidebar-conversations";

/** Loading: three groups of skeleton bars (widths in %), as the reference set draws them. */
const SKELETON = [
  [64, 88, 72],
  [56, 80],
  [60, 76],
] as const;

export function collectRovingKeys(
  archivedList: boolean,
  state: SidebarConversations["state"],
  groups: SidebarGroup[],
  collapsed: Set<string>,
  moreGroups: boolean | undefined,
): string[] {
  const keys: string[] = [];
  // The way back from the archived list is there in every state (loading, error too).
  if (archivedList) keys.push("ab");
  if (state !== "ready") return keys;
  for (const g of groups) {
    keys.push(`t:${g.key}`);
    if (!archivedList && g.kind !== "unbound" && g.onNew) keys.push(`n:${g.key}`);
    if (!collapsed.has(g.key)) {
      keys.push(...g.conversations.map((x) => `c:${x.id}`));
      if (g.more) keys.push(`m:${g.key}`);
    }
  }
  if (moreGroups) keys.push("mg");
  return keys;
}

export function ConversationsLoading() {
  return (
    <div className="cb-sidebar-loading">
      {SKELETON.map((group, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed skeleton
        <div key={i} className="cb-sidebar-skeleton-group">
          {group.map((w) => (
            <span key={w} className="cb-sidebar-skeleton" data-part="skeleton-bar" data-w={w} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function ConversationsError({ onRetry }: { onRetry: () => void }) {
  const t = useDesignT();
  return (
    <div className="cb-sidebar-error" role="alert">
      <span className="cb-sidebar-error-text">
        <Icon name="circle-alert" size={14} />
        {t("sidebar.loadFailed")}
      </span>
      <span className="cb-sidebar-retry" data-part="retry">
        <Button variant="ghost" density="dense" onClick={onRetry}>
          <Icon name="refresh" size={14} />
          {t("sidebar.retry")}
        </Button>
      </span>
    </div>
  );
}

export function ConversationsEmpty({
  filtering,
  archivedList,
  newHref,
  onClearFilter,
}: {
  filtering: boolean;
  archivedList: boolean;
  newHref: string | undefined;
  onClearFilter: () => void;
}) {
  const t = useDesignT();
  let content: ReactNode;
  if (filtering) {
    content = (
      <EmptyState
        size="panel"
        text={t("sidebar.noMatch")}
        action={{
          label: t("sidebar.clearFilter"),
          variant: "default",
          onSelect: onClearFilter,
        }}
      />
    );
  } else if (archivedList) {
    content = <EmptyState size="panel" text={t("sidebar.archivedEmpty")} />;
  } else {
    content = (
      <EmptyState
        size="panel"
        text={t("sidebar.empty")}
        {...(newHref !== undefined
          ? { action: { label: t("sidebar.new"), variant: "default", href: newHref } }
          : {})}
      />
    );
  }
  return (
    <div
      className="cb-sidebar-empty"
      data-part="empty-hint"
      data-state={filtering ? "no-match" : undefined}
    >
      {content}
    </div>
  );
}

export function ConversationsFilterBar({
  filter,
  onClose,
}: {
  filter: SidebarFilter & { onChange(f: SidebarFilter): void };
  onClose: () => void;
}) {
  const t = useDesignT();
  return (
    <div className="cb-sidebar-filter" data-part="filter">
      <Input
        density="dense"
        {...activationKeys}
        aria-label={t("sidebar.filterQuery")}
        placeholder={t("sidebar.filterQuery")}
        prefix={<Icon name="search" size={14} />}
        value={filter.q}
        onChange={(e) => filter.onChange({ q: e.target.value, state: filter.state })}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            e.preventDefault();
            onClose();
          }
        }}
      />
      <Segmented
        density="dense"
        fill
        label={t("sidebar.filterState")}
        value={filter.state}
        options={[
          { value: "all", label: t("sidebar.stateAll") },
          { value: "running", label: t("sidebar.stateRunning") },
          { value: "waiting", label: t("sidebar.stateWaiting") },
        ]}
        onChange={(v) => filter.onChange({ q: filter.q, state: v as SidebarFilter["state"] })}
      />
    </div>
  );
}
