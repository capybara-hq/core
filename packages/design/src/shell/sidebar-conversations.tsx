import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useNow, useTimeZone } from "../clock";
import { Button, IconButton, Input } from "../controls/index";
import { Avatar, type AvatarValue } from "../display/avatar";
import { daysAgo, formatDateTime, formatListTime } from "../display/date-time";
import { EmptyState } from "../display/empty-state";
import { Segmented } from "../display/tabs";
import { type Locale, messages } from "../i18n";
import { Icon } from "../icons/icon";
import { Dialog, Menu, type MenuItem, useLongPress } from "../overlays/index";
import { LinkPendingMark, useDesignLink, useDesignLocale, useDesignT } from "../provider";

import { ConversationHeader } from "./sidebar-conversation-header";
import { type RenameDraft, SidebarList, startRename } from "./sidebar-list";
import { useCollapsed, useRoving } from "./sidebar-navigation";
import { SidebarTitle, useActionLabels, useSidebarStatus } from "./sidebar-status";
import { useHydrated } from "./use-media-query";

export { useRoving };

/** What a conversation is doing: a state dot shows only for `running` (ok) and `waiting` (warn). */
export type SidebarActivity = "running" | "waiting" | null;

type PendingActions = readonly ("approval" | "question" | "unknown")[];

export type SidebarConversation = {
  id: string;
  /** null until the conversation has a title: shown as `untitledLabel(startedAt)`. */
  title: string | null;
  startedAt: Date;
  updatedAt: Date;
  agentName: string;
  agentAvatar?: AvatarValue;
  href: string;
  activity: SidebarActivity;
  /** Keep the reported activity for filtering when execution is unconfirmed. */
  suppressRunning?: boolean;
  /** The caller removes expired observations. Absence does not imply a stopped process. */
  localProcess?:
    | { state: "stopped"; resume: "attempt" | "new_conversation" | "unknown" }
    | { state: "running" | "idle" };
  unread?: boolean;
  pendingActions?: PendingActions;
  /** Warm the route once per mounted row when it first becomes visible. */
  onVisible?(href: string): void;
};

export type SidebarGroup = {
  /** Opaque and scoped. Never use a display name or filesystem path. */
  key: string;
  title: string;
  kind: "folder" | "device" | "unbound";
  /** All matching conversations, including unloaded pages. */
  count: number;
  /** Server summary includes matching actions beyond the loaded page. */
  pendingActions?: PendingActions;
  conversations: SidebarConversation[];
  /** The group has more conversations than it shows: a "Show more" row calls `onMore`. */
  more: boolean;
  /** How many more there are, when known: the row reads "Show N more". */
  moreCount?: number;
  onMore(): void;
  /** The group's plus button: start a draft at this location. */
  onNew?(): void;
};

/** The conversation filter: a title substring (case-insensitive) and a state. */
export type SidebarFilter = { q: string; state: "all" | "running" | "waiting" };

export type SidebarConversations = {
  /** Register a mounted list and return its cleanup. Keep this callback stable. */
  onListMount?(): () => void;
  state: "loading" | "ready" | "error";
  /** The conversations to list: the archived ones while `archived.open`. */
  groups: SidebarGroup[];
  /** Expanded pages are absent until rechecked for this viewer. */
  rechecking?: boolean;
  activeId?: string;
  /** More groups than shown: a "More groups" row calls `onMoreGroups`. */
  moreGroups: boolean;
  onMoreGroups(): void;
  onRetry(): void;
  allHref?: string;
  onRefresh?(): Promise<unknown>;
  refreshing?: boolean;
  /** Reference and catalog only. Overrides remembered collapsed groups. */
  collapsed?: string[];
  /** Scope saved groups to org, account and view. Defaults to browser-wide. */
  scope?: string;
  /** Filter loaded rows immediately while the matching kernel query is in flight. */
  filter: SidebarFilter & { onChange(f: SidebarFilter): void };
  /** The archived list swaps the list in place (`open`); its entry shows when `count` > 0. */
  archived: { count: number; open: boolean; onOpenChange(open: boolean): void };
  onRename(id: string, title: string): Promise<void>;
  onArchive(id: string, archived: boolean): Promise<void>;
  onDelete(id: string): Promise<void>;
  /** The filter drawn open (the reference set and the catalog only). */
  filterOpen?: boolean;
};

/** Localized untitled label and compact date. Components pass `useTimeZone()`. */
export function untitledLabel(startedAt: Date, locale: Locale, timeZone?: string): string {
  // The compact date form of dense lists (spec §2.2).
  const at = formatDateTime(startedAt, "compact", timeZone);
  return `${messages[locale]["sidebar.untitled"]} · ${at}`;
}

/** Loading: three groups of skeleton bars (widths in %), as the reference set draws them. */
const SKELETON = [
  [64, 88, 72],
  [56, 80],
  [60, 76],
] as const;

const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));

/** Filterable location groups, swapped in place for the archive (spec §6.13). */
export function Conversations({
  c,
  newHref,
}: {
  c: SidebarConversations;
  /** The empty list's New conversation link. */
  newHref?: string;
}) {
  const t = useDesignT();
  const locale = useDesignLocale();
  // During hydration CSS may hide the temporary full panel behind a rail or closed drawer.
  const register = useHydrated() ? c.onListMount : undefined;
  useLayoutEffect(() => register?.(), [register]);
  const f = c.filter;
  const filtering = f.q.trim() !== "" || f.state !== "all";
  const known =
    c.state === "ready" && !c.moreGroups && !filtering ? c.groups.map((g) => g.key) : null;
  const [collapsed, toggleGroup] = useCollapsed(c.collapsed, known, c.scope);
  // Height motion only after the viewer toggles a group: the remembered state applies without it.
  const [motion, setMotion] = useState(false);
  const [filterOpen, setFilterOpen] = useState(c.filterOpen ?? filtering);
  const [renaming, setRenaming] = useState<RenameDraft | null>(null);
  const [deleting, setDeleting] = useState<SidebarConversation | null>(null);
  const toggle = (key: string) => {
    setMotion(true);
    toggleGroup(key);
  };
  const timeZone = useTimeZone();
  const textOf = (x: SidebarConversation) =>
    x.title ?? untitledLabel(x.startedAt, locale, timeZone);
  const q = f.q.trim().toLocaleLowerCase();
  const matches = (x: SidebarConversation) =>
    (q === "" || textOf(x).toLocaleLowerCase().includes(q)) &&
    (f.state === "all" || x.activity === f.state);
  const groups = c.groups
    .map((g) => (filtering ? { ...g, conversations: g.conversations.filter(matches) } : g))
    .filter((g) => !filtering || g.conversations.length > 0);
  const archivedList = c.archived.open;

  // A rename whose row left the list (filtered out, another view) ends.
  const shownIds = groups.flatMap((g) => g.conversations.map((x) => x.id));
  const renamingShown = renaming !== null && shownIds.includes(renaming.id);
  // biome-ignore lint/correctness/useExhaustiveDependencies: ends a rename when its row goes away
  useEffect(() => {
    if (renaming !== null && !renamingShown && !c.rechecking) setRenaming(null);
  }, [renamingShown, c.rechecking]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a view or filter change ends a rename
  useEffect(() => {
    setRenaming(null);
  }, [archivedList, f.q, f.state, c.scope]);

  const keys: string[] = [];
  // The way back from the archived list is there in every state (loading, error too).
  if (archivedList) keys.push("ab");
  if (c.state === "ready") {
    for (const g of groups) {
      keys.push(`t:${g.key}`);
      if (!archivedList && g.kind !== "unbound" && g.onNew) keys.push(`n:${g.key}`);
      if (!collapsed.has(g.key)) {
        keys.push(...g.conversations.map((x) => `c:${x.id}`));
        if (g.more) keys.push(`m:${g.key}`);
      }
    }
    if (c.moreGroups) keys.push("mg");
  }
  const roving = useRoving(c.activeId === undefined ? undefined : `c:${c.activeId}`);
  const tab = (key: string) => roving.tabIndexOf(key, keys);
  const holder = roving.holderOf(keys);

  const closeFilter = () => {
    setFilterOpen(false);
    if (filtering) f.onChange({ q: "", state: "all" });
  };

  let body: ReactNode;
  if (c.state === "loading") {
    body = (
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
  } else if (c.state === "error") {
    body = (
      <div className="cb-sidebar-error" role="alert">
        <span className="cb-sidebar-error-text">
          <Icon name="circle-alert" size={14} />
          {t("sidebar.loadFailed")}
        </span>
        <span className="cb-sidebar-retry" data-part="retry">
          <Button variant="ghost" density="dense" onClick={c.onRetry}>
            <Icon name="refresh" size={14} />
            {t("sidebar.retry")}
          </Button>
        </span>
      </div>
    );
  } else if (groups.length === 0) {
    body = (
      <div
        className="cb-sidebar-empty"
        data-part="empty-hint"
        data-state={filtering ? "no-match" : undefined}
      >
        {filtering ? (
          <EmptyState
            size="panel"
            text={t("sidebar.noMatch")}
            action={{
              label: t("sidebar.clearFilter"),
              variant: "default",
              onSelect: () => f.onChange({ q: "", state: "all" }),
            }}
          />
        ) : archivedList ? (
          <EmptyState size="panel" text={t("sidebar.archivedEmpty")} />
        ) : (
          <EmptyState
            size="panel"
            text={t("sidebar.empty")}
            {...(newHref !== undefined
              ? { action: { label: t("sidebar.new"), variant: "default", href: newHref } }
              : {})}
          />
        )}
      </div>
    );
  } else {
    body = (
      <>
        {groups.map((g) => (
          <Group
            key={g.key}
            g={g}
            activeId={c.activeId}
            collapsed={collapsed.has(g.key)}
            archived={archivedList}
            onToggle={() => toggle(g.key)}
            tab={tab}
            holder={holder}
            renaming={renaming}
            onRenameStart={setRenaming}
            onRenameEnd={() => setRenaming(null)}
            c={c}
            onDelete={setDeleting}
          />
        ))}
        {c.moreGroups ? (
          <button
            type="button"
            className="cb-sidebar-more"
            data-part="more"
            data-rove="mg"
            tabIndex={tab("mg")}
            onClick={c.onMoreGroups}
          >
            {t("sidebar.moreGroups")}
          </button>
        ) : null}
      </>
    );
  }
  const count = c.archived.count;
  return (
    <section
      className="cb-sidebar-convs"
      data-part="conversations"
      aria-label={t("sidebar.conversations")}
      aria-busy={c.state === "loading" ? true : undefined}
      data-motion={motion ? "on" : undefined}
      onKeyDown={roving.onKeyDown}
      onFocus={roving.onFocus}
    >
      <ConversationHeader
        c={c}
        filtering={filtering}
        open={filterOpen}
        toggle={() => (filterOpen ? closeFilter() : setFilterOpen(true))}
      />
      {filterOpen ? (
        <div className="cb-sidebar-filter" data-part="filter">
          <Input
            density="dense"
            aria-label={t("sidebar.filterQuery")}
            placeholder={t("sidebar.filterQuery")}
            prefix={<Icon name="search" size={14} />}
            value={f.q}
            onChange={(e) => f.onChange({ q: e.target.value, state: f.state })}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                closeFilter();
              }
            }}
          />
          <Segmented
            density="dense"
            fill
            label={t("sidebar.filterState")}
            value={f.state}
            options={[
              { value: "all", label: t("sidebar.stateAll") },
              { value: "running", label: t("sidebar.stateRunning") },
              { value: "waiting", label: t("sidebar.stateWaiting") },
            ]}
            onChange={(v) => f.onChange({ q: f.q, state: v as SidebarFilter["state"] })}
          />
        </div>
      ) : null}
      {archivedList ? (
        <button
          type="button"
          className="cb-sidebar-archived"
          data-part="archived-back"
          data-rove="ab"
          tabIndex={tab("ab")}
          aria-label={fill(t("sidebar.archivedBack"), { n: count })}
          onClick={() => c.archived.onOpenChange(false)}
        >
          <Icon name="arrow-left" size={14} />
          <span className="cb-sidebar-label">{fill(t("sidebar.archived"), { n: count })}</span>
        </button>
      ) : null}
      <SidebarList scope={c.scope} rechecking={!!c.rechecking}>
        {body}
      </SidebarList>
      {!archivedList && count > 0 && c.state === "ready" ? (
        <button
          type="button"
          className="cb-sidebar-archived"
          data-part="archived-entry"
          aria-label={fill(t("sidebar.archived"), { n: count })}
          onClick={() => c.archived.onOpenChange(true)}
        >
          <Icon name="archive" size={14} />
          <span className="cb-sidebar-label">{t("sidebar.archiveLabel")}</span>
          {count}
        </button>
      ) : null}
      <DeleteConfirm
        target={deleting}
        text={deleting ? textOf(deleting) : ""}
        onClose={() => setDeleting(null)}
        onDelete={c.onDelete}
      />
    </section>
  );
}

const locationIcons = { folder: "folder", device: "cpu", unbound: "inbox" } as const;

function Group({
  g,
  activeId,
  collapsed,
  archived,
  onToggle,
  tab,
  holder,
  renaming,
  onRenameStart,
  onRenameEnd,
  c,
  onDelete,
}: {
  g: SidebarGroup;
  activeId: string | undefined;
  collapsed: boolean;
  archived: boolean;
  onToggle(): void;
  tab(key: string): number;
  holder: string | undefined;
  renaming: RenameDraft | null;
  onRenameStart(draft: RenameDraft): void;
  onRenameEnd(): void;
  c: SidebarConversations;
  onDelete(x: SidebarConversation): void;
}) {
  const t = useDesignT();
  const countId = useId();
  const pending = archived ? undefined : g.pendingActions;
  const actions = useActionLabels(
    pending?.filter(
      (kind) => collapsed || !g.conversations.some((x) => x.pendingActions?.includes(kind)),
    ),
  );
  return (
    <div className="cb-sidebar-group">
      <div className="cb-sidebar-group-head">
        <button
          type="button"
          className="cb-sidebar-group-toggle"
          data-part="group-label"
          data-rove={`t:${g.key}`}
          tabIndex={tab(`t:${g.key}`)}
          aria-expanded={!collapsed}
          title={g.title}
          aria-label={g.title}
          aria-describedby={actions.length ? `${countId} ${countId}-actions` : countId}
          onClick={onToggle}
        >
          <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={12} />
          <Icon name={locationIcons[g.kind]} size={14} />
          <span className="cb-sidebar-label">{g.title}</span>
          <span className="cb-sidebar-count" id={countId} data-part="group-count">
            {g.count}
          </span>
          {actions.length > 0 && (
            <>
              <span className="cb-sidebar-action">{actions[0]}</span>
              <span id={`${countId}-actions`} className="cb-sr-only">
                {actions.join(" · ")}
              </span>
            </>
          )}
        </button>
        {archived || g.kind === "unbound" || !g.onNew ? null : (
          <IconButton
            density="dense"
            label={fill(t("sidebar.newAt"), { location: g.title })}
            icon={<Icon name="plus" size={14} />}
            data-rove={`n:${g.key}`}
            tabIndex={tab(`n:${g.key}`)}
            // starts a conversation: inside the compact drawer it is a pick (closes it, §6.52)
            data-drawer-pick="true"
            onClick={g.onNew}
          />
        )}
      </div>
      <div
        className="cb-sidebar-group-body"
        data-part="group-body"
        data-collapsed={collapsed ? "true" : undefined}
        inert={collapsed}
        aria-hidden={collapsed ? true : undefined}
      >
        <div className="cb-sidebar-group-rows">
          {g.conversations.map((x) => (
            <Row
              key={x.id}
              x={x}
              current={x.id === activeId}
              archived={archived}
              tab={tab}
              holder={holder}
              renaming={renaming?.id === x.id ? renaming : null}
              onRenameStart={() => onRenameStart(startRename(x.id))}
              onRenameEnd={onRenameEnd}
              c={c}
              onDelete={() => onDelete(x)}
            />
          ))}
          {g.more ? (
            <button
              type="button"
              className="cb-sidebar-more"
              data-part="more"
              data-rove={`m:${g.key}`}
              tabIndex={tab(`m:${g.key}`)}
              onClick={g.onMore}
            >
              {g.moreCount !== undefined
                ? fill(t("sidebar.moreN"), { n: g.moreCount })
                : t("sidebar.more")}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function RowTime({ updatedAt }: { updatedAt: Date }) {
  const now = useNow();
  const zone = useTimeZone();
  const locale = useDesignLocale();
  const t = useDesignT();
  const minutes = Math.floor((now - updatedAt.getTime()) / 60_000);
  function label() {
    if (minutes < 1) return t("sidebar.now");
    if (minutes < 60) return fill(t("sidebar.minutes"), { n: minutes });
    if (daysAgo(updatedAt, now, zone) === 0)
      return fill(t("sidebar.hours"), { n: Math.floor(minutes / 60) });
    return formatListTime(updatedAt, locale, now, zone);
  }
  return (
    <time className="cb-sidebar-time" dateTime={updatedAt.toISOString()}>
      {label()}
    </time>
  );
}

function Row({
  x,
  current,
  archived,
  tab,
  holder,
  renaming,
  onRenameStart,
  onRenameEnd,
  c,
  onDelete,
}: {
  x: SidebarConversation;
  current: boolean;
  archived: boolean;
  tab(key: string): number;
  holder: string | undefined;
  renaming: RenameDraft | null;
  onRenameStart(): void;
  onRenameEnd(): void;
  c: SidebarConversations;
  onDelete(): void;
}) {
  const t = useDesignT();
  const locale = useDesignLocale();
  const Link = useDesignLink();
  const timeZone = useTimeZone();
  const text = x.title ?? untitledLabel(x.startedAt, locale, timeZone);
  const actions = useActionLabels(archived ? undefined : x.pendingActions);
  const key = `c:${x.id}`;
  const descriptionId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const press = useLongPress(() => setMenuOpen(true));
  const rowRef = useRef<HTMLDivElement>(null);
  // A rename chosen from the menu keeps focus in the input (the menu would return it to ⋯).
  const keepFocus = useRef(false);
  const wasRenaming = useRef(renaming);
  const onVisible = useRef(x.onVisible);
  onVisible.current = x.onVisible;
  const hasVisible = x.onVisible !== undefined;
  const href = x.href;
  useEffect(() => {
    const el = rowRef.current;
    if (!hasVisible || el === null || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      onVisible.current?.(href);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [hasVisible, href]);
  useEffect(() => {
    // Back from the input: focus returns to the row.
    if (wasRenaming.current && !renaming)
      rowRef.current?.querySelector<HTMLElement>("[data-rove]")?.focus();
    wasRenaming.current = renaming;
  }, [renaming]);
  // The caller reports a failure (toast); the menu has nothing left to do with it.
  const archive = (to: boolean) => {
    c.onArchive(x.id, to).catch(() => {});
  };
  const items: MenuItem[] = archived
    ? [
        { label: t("sidebar.unarchive"), onSelect: () => archive(false) },
        { label: t("sidebar.delete"), danger: true, onSelect: onDelete },
      ]
    : [
        {
          label: t("sidebar.rename"),
          onSelect: () => {
            keepFocus.current = true;
            onRenameStart();
          },
        },
        { label: t("sidebar.archive"), onSelect: () => archive(true) },
        { label: t("sidebar.delete"), danger: true, onSelect: onDelete },
      ];
  const { description, hint, mark } = useSidebarStatus(x, archived);
  const timestamp = formatDateTime(x.updatedAt, "full", timeZone);
  const unread = x.unread ? t("sidebar.unread") : undefined;
  return (
    <div
      ref={rowRef}
      className="cb-sidebar-row"
      data-part="conversation-row"
      data-conversation-id={x.id}
      data-current={current ? "true" : undefined}
    >
      {renaming ? (
        <RenameInput
          draft={renaming}
          initial={x.title ?? ""}
          onCancel={onRenameEnd}
          onSave={async (title) => {
            await c.onRename(x.id, title);
            onRenameEnd();
          }}
        />
      ) : (
        <>
          <span className="cb-sr-only" id={descriptionId}>
            {[x.agentName, description, ...actions, unread, timestamp].filter(Boolean).join(" · ")}
          </span>
          <Link
            {...press}
            aria-label={text}
            aria-describedby={descriptionId}
            href={x.href}
            className="cb-sidebar-conv"
            data-part="conversation"
            data-cap-part="sidebar.item"
            data-rove={key}
            tabIndex={tab(key)}
            title={text}
            {...(current ? { "aria-current": "page" as const } : {})}
          >
            <span
              className="cb-sidebar-agent"
              title={hint ? `${x.agentName} · ${hint}` : x.agentName}
            >
              <Avatar name={x.agentName} value={x.agentAvatar ?? null} size={16} />
              {mark}
            </span>
            <SidebarTitle text={text} unread={unread} />
            {actions.length > 0 && <span className="cb-sidebar-action">{actions[0]}</span>}
            <LinkPendingMark />
          </Link>
          <Menu
            open={menuOpen}
            onOpenChange={setMenuOpen}
            density="dense"
            items={items}
            head={hint && <span className="cb-sidebar-stop-hint">{hint}</span>}
            {...(hint ? { label: hint } : {})}
            onCloseAutoFocus={(e) => {
              if (!keepFocus.current) return;
              keepFocus.current = false;
              e.preventDefault();
            }}
            trigger={
              <button
                type="button"
                className="cb-sidebar-row-menu"
                data-part="row-menu"
                aria-label={fill(t("sidebar.rowActions"), { title: text })}
                // Tab reaches the actions of the row holding the list's tab stop only.
                tabIndex={holder === key ? 0 : -1}
              >
                {!actions.length && <RowTime updatedAt={x.updatedAt} />}
                <Icon name="more-horizontal" size={14} />
              </button>
            }
          />
        </>
      )}
    </div>
  );
}

function RenameInput({
  draft,
  initial,
  onSave,
  onCancel,
}: {
  draft: RenameDraft;
  initial: string;
  onSave(title: string): Promise<void>;
  onCancel(): void;
}) {
  const t = useDesignT();
  const [value, setValue] = useState(draft.buffer.current?.value ?? initial);
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(!!draft.buffer.current?.saving);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (draft.buffer.current) {
      draft.buffer.current.saving?.catch(() => setBusy(false));
      return;
    }
    draft.buffer.current = { value: initial };
    const input = ref.current?.querySelector("input");
    input?.focus();
    input?.select();
  }, [draft, initial]);
  return (
    <div ref={ref} className="cb-sidebar-rename" data-part="rename">
      <Input
        density="dense"
        aria-label={t("sidebar.renameLabel")}
        value={value}
        invalid={invalid}
        // Read-only while saving, not disabled: focus stays in the input, also after a failure.
        readOnly={busy}
        aria-busy={busy || undefined}
        maxLength={200}
        onChange={(e) => {
          draft.buffer.current = { value: e.target.value };
          setValue(e.target.value);
          setInvalid(false);
        }}
        onKeyDown={(e) => {
          // An IME composition takes Enter and Escape for itself.
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          } else if (e.key === "Enter") {
            e.preventDefault();
            if (busy) return;
            const title = value.trim();
            if (title === "") {
              setInvalid(true);
              return;
            }
            setBusy(true);
            const saving = onSave(title);
            draft.buffer.current = { value, saving };
            saving.catch(() => {
              draft.buffer.current = { value };
              setBusy(false);
            });
          }
        }}
      />
    </div>
  );
}

/** The delete confirmation of a conversation row (the sidebar's and `ConversationList`'s). */
export function DeleteConfirm({
  target,
  text,
  onClose,
  onDelete,
}: {
  target: { id: string } | null;
  text: string;
  onClose(): void;
  onDelete(id: string): Promise<void>;
}) {
  const t = useDesignT();
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(o) => {
        if (!o && !busy) onClose();
      }}
      title={t("sidebar.deleteTitle")}
      danger
      initialFocus="cancel"
      footer={
        <>
          <Button variant="default" disabled={busy} onClick={onClose}>
            {t("overlay.cancel")}
          </Button>
          <Button
            variant="danger-solid"
            disabled={busy}
            onClick={() => {
              if (target === null) return;
              setBusy(true);
              onDelete(target.id).then(
                () => {
                  setBusy(false);
                  onClose();
                },
                () => setBusy(false),
              );
            }}
          >
            {t("sidebar.delete")}
          </Button>
        </>
      }
    >
      <p className="cb-sidebar-dialog-text">{fill(t("sidebar.deleteBody"), { title: text })}</p>
    </Dialog>
  );
}
