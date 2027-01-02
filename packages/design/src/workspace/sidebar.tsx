import { Fragment, type KeyboardEvent, type Ref, useRef, useState } from "react";
import { guardActivation, guardRowActivation, isCompositionKey } from "../controls/activation";
import { initialOf } from "../display/initial";
import type { DragDismiss } from "../overlays/drag";
import { useLongPress } from "../overlays/long-press";
import { useDesignT } from "../provider";
import { ConversationsFilterBar } from "../shell/sidebar-conversations-helpers";
import { useCollapsed, useRoving } from "../shell/sidebar-navigation";
import { useSizeClass } from "../shell/size-class";
import { formatWorkspaceCopy } from "./copy";
import {
  ActivityMark,
  HitArea,
  ToolGlyph,
  WaitingMark,
  WorkspaceAvatar,
  WorkspaceBrandMark,
  WorkspaceIcon,
} from "./glyphs";
import { WorkspaceMenu } from "./overlays";
import type {
  WorkspaceBotItem,
  WorkspaceConversationGroup,
  WorkspaceConversationItem,
  WorkspaceNavItem,
  WorkspaceSidebarProps,
} from "./types";

function activateRow(event: KeyboardEvent<HTMLElement>, onActivate: () => void) {
  if (event.target !== event.currentTarget) return;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    onActivate();
  }
}

function SidebarIconButton({
  icon,
  label,
  className,
  onClick,
}: {
  icon: "x" | "search" | "panel-left" | "plus" | "archive" | "monitor-smartphone" | "settings";
  label: string;
  className?: string | undefined;
  onClick?: ((e: React.MouseEvent<HTMLButtonElement>) => void) | undefined;
}) {
  return (
    <button
      type="button"
      data-part="icon-button"
      className={className ? `cb-ws-ib ${className}` : "cb-ws-ib"}
      aria-label={label}
      title={label}
      onKeyDownCapture={guardActivation}
      onClick={onClick}
    >
      <WorkspaceIcon name={icon} size={16} />
      <HitArea />
    </button>
  );
}

function ConversationRow({ item }: { item: WorkspaceConversationItem }) {
  const t = useDesignT();
  const [menuOpen, setMenuOpen] = useState(false);
  const press = useLongPress(() => setMenuOpen(true));
  const live = item.status === "run" || item.status === "wait";
  const colored = live || Boolean(item.unread);

  return (
    // biome-ignore lint/a11y/useSemanticElements: row contains nested action buttons and matches V2 div[role=button]
    <div
      {...press}
      data-rove={item.id}
      data-part="conversation-row"
      data-cap-part="sidebar.item"
      className="cb-ws-row"
      data-sub="true"
      aria-current={item.active ? "page" : undefined}
      data-active={item.active ? "true" : undefined}
      data-live={live ? "true" : undefined}
      data-unread={item.unread ? "true" : undefined}
      data-menu-open={menuOpen ? "true" : undefined}
      role="button"
      tabIndex={0}
      onKeyDownCapture={guardRowActivation}
      onKeyDown={(e) => activateRow(e, item.onSelect)}
      onClick={item.onSelect}
    >
      <HitArea />
      {item.tool ? (
        <ToolGlyph tool={item.tool} colored={colored} />
      ) : (
        <WorkspaceIcon name={item.icon ?? "channel"} size={16} />
      )}
      <span data-part="label" className="cb-ws-lbl cb-ws-cut">
        {item.title}
      </span>
      <span className="cb-ws-end">
        <span className="cb-ws-rest">
          {item.status ? <ActivityMark status={item.status} /> : (item.time ?? null)}
        </span>
        <span className="cb-ws-acts">
          {item.menuItems && item.menuItems.length > 0 ? (
            <WorkspaceMenu
              open={menuOpen}
              onOpenChange={setMenuOpen}
              items={item.menuItems}
              label={t("ws.row.more")}
              trigger={
                <button
                  type="button"
                  data-part="icon-button"
                  className="cb-ws-ib"
                  aria-label={t("ws.row.more")}
                  title={t("ws.row.more")}
                  onKeyDownCapture={guardActivation}
                  onClick={(e) => e.stopPropagation()}
                >
                  <WorkspaceIcon name="more-horizontal" size={16} />
                  <HitArea />
                </button>
              }
            />
          ) : null}
          {item.onArchive ? (
            <button
              type="button"
              data-part="icon-button"
              className="cb-ws-ib cb-ws-act-hide"
              aria-label={t("ws.row.archive")}
              title={t("ws.row.archive")}
              onKeyDownCapture={guardActivation}
              onClick={(e) => {
                e.stopPropagation();
                item.onArchive?.();
              }}
            >
              <WorkspaceIcon name="archive" size={16} />
              <HitArea />
            </button>
          ) : null}
        </span>
      </span>
    </div>
  );
}

function GroupHeader({
  group,
  onToggle,
  collapsed,
}: {
  group: WorkspaceConversationGroup;
  onToggle?: (() => void) | undefined;
  collapsed: boolean;
}) {
  const t = useDesignT();
  const [menuOpen, setMenuOpen] = useState(false);

  const activate = onToggle ?? group.onNewSession;
  if (!activate && !group.menuItems?.length)
    return (
      <div data-part="group-label" className="cb-ws-row" data-kind="folder">
        <WorkspaceIcon name={group.icon} size={16} />
        <span data-part="label" className="cb-ws-lbl cb-ws-cut">
          {group.label}
        </span>
      </div>
    );
  return (
    // biome-ignore lint/a11y/useSemanticElements: group header contains nested action buttons and matches V2 div[role=button]
    <div
      data-part="group-label"
      className="cb-ws-row"
      data-kind="folder"
      data-menu-open={menuOpen ? "true" : undefined}
      role="button"
      tabIndex={0}
      onKeyDownCapture={guardRowActivation}
      onKeyDown={(e) => {
        if (activate) activateRow(e, activate);
      }}
      aria-expanded={onToggle ? !collapsed : undefined}
      onClick={activate}
    >
      <HitArea />
      <WorkspaceIcon name={group.icon} size={16} />
      <span data-part="label" className="cb-ws-lbl cb-ws-cut">
        {group.label}
      </span>
      <span className="cb-ws-end">
        <span className="cb-ws-acts">
          {group.menuItems && group.menuItems.length > 0 ? (
            <WorkspaceMenu
              open={menuOpen}
              onOpenChange={setMenuOpen}
              items={group.menuItems}
              label={t("ws.row.more")}
              trigger={
                <button
                  type="button"
                  data-part="icon-button"
                  className="cb-ws-ib"
                  aria-label={t("ws.row.more")}
                  title={t("ws.row.more")}
                  onKeyDownCapture={guardActivation}
                  onClick={(e) => e.stopPropagation()}
                >
                  <WorkspaceIcon name="more-horizontal" size={16} />
                  <HitArea />
                </button>
              }
            />
          ) : null}
          {group.onNewSession ? (
            <button
              type="button"
              data-part="icon-button"
              className="cb-ws-ib cb-ws-act-paired"
              aria-label={t("ws.row.newSession")}
              title={t("ws.row.newSession")}
              onKeyDownCapture={guardActivation}
              onClick={(e) => {
                e.stopPropagation();
                group.onNewSession?.();
              }}
            >
              <WorkspaceIcon name="plus" size={16} />
              <HitArea />
            </button>
          ) : null}
        </span>
      </span>
    </div>
  );
}

function BotRow({ bot }: { bot: WorkspaceBotItem }) {
  const t = useDesignT();
  const [menuOpen, setMenuOpen] = useState(false);
  const count = bot.sessionTotal ?? bot.sessions?.length ?? 0;
  const open = Boolean(bot.expanded);
  const showStatus = Boolean(bot.status) && !(open && bot.status === "run");
  const restMark = showStatus && bot.status ? <ActivityMark status={bot.status} /> : null;
  const restText = bot.status ? null : (bot.time ?? null);

  return (
    <>
      {/* biome-ignore lint/a11y/useSemanticElements: agent row contains nested action buttons and matches V2 div[role=button] */}
      <div
        data-part="agent-row"
        className="cb-ws-bot"
        data-active={bot.active ? "true" : undefined}
        data-open={open ? "true" : undefined}
        data-menu-open={menuOpen ? "true" : undefined}
        role="button"
        tabIndex={0}
        aria-label={formatWorkspaceCopy(t("ws.bot.ariaLabel"), {
          name: bot.name,
          summary: bot.summary,
        })}
        onKeyDownCapture={guardRowActivation}
        onKeyDown={(e) => activateRow(e, bot.onSelect)}
        onClick={bot.onSelect}
      >
        <WorkspaceAvatar avatar={bot.avatar} name={bot.name} size={38} />
        <div className="cb-ws-bot-body">
          <div data-part="agent-name" className="cb-ws-bot-nm cb-ws-cut">
            {bot.name}
          </div>
          <div
            data-part="agent-summary"
            className="cb-ws-bot-ln cb-ws-cut"
            data-hot={bot.status ? "true" : undefined}
          >
            {bot.summary}
          </div>
        </div>
        <div className="cb-ws-end">
          <span>
            <span className="cb-ws-rest">{restMark ?? restText}</span>
            <span className="cb-ws-acts">
              {bot.menuItems && bot.menuItems.length > 0 ? (
                <WorkspaceMenu
                  open={menuOpen}
                  onOpenChange={setMenuOpen}
                  items={bot.menuItems}
                  label={t("ws.row.more")}
                  trigger={
                    <button
                      type="button"
                      data-part="icon-button"
                      className="cb-ws-ib"
                      aria-label={t("ws.row.more")}
                      title={t("ws.row.more")}
                      onKeyDownCapture={guardActivation}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <WorkspaceIcon name="more-horizontal" size={16} />
                      <HitArea />
                    </button>
                  }
                />
              ) : null}
              {bot.onNewChat ? (
                <button
                  type="button"
                  data-part="icon-button"
                  className="cb-ws-ib cb-ws-act-paired"
                  aria-label={t("ws.bot.newChat")}
                  title={t("ws.bot.newChat")}
                  onKeyDownCapture={guardActivation}
                  onClick={(e) => {
                    e.stopPropagation();
                    bot.onNewChat?.();
                  }}
                >
                  <WorkspaceIcon name="plus" size={16} />
                  <HitArea />
                </button>
              ) : null}
            </span>
          </span>
          {count > 0 ? (
            <button
              type="button"
              data-part="agent-toggle"
              className="cb-ws-cnt"
              aria-expanded={open}
              aria-label={formatWorkspaceCopy(t("ws.bot.sessionsCount"), { n: count })}
              onKeyDownCapture={guardActivation}
              onClick={(e) => {
                e.stopPropagation();
                bot.onToggleExpand?.();
              }}
            >
              {count}
              <WorkspaceIcon name="chevron-right" size={12} />
              <HitArea />
            </button>
          ) : (
            <span />
          )}
        </div>
      </div>
      {count > 0 && bot.sessions ? (
        <div className="cb-ws-tree" data-open={open ? "true" : undefined} inert={!open}>
          <div>
            {bot.sessions.map((session) => (
              <ConversationRow key={session.id} item={session} />
            ))}
            {bot.afterSessions}
          </div>
        </div>
      ) : null}
    </>
  );
}

function SessionHeading({
  tools,
  empty,
  count,
  onNew,
  compact,
}: {
  tools: WorkspaceSidebarProps["sessionTools"];
  empty: boolean | undefined;
  count: number | undefined;
  onNew: WorkspaceSidebarProps["onNewSession"];
  compact: boolean;
}) {
  const t = useDesignT();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLFieldSetElement>(null);
  const focusFilter = useRef(false);
  const active = !!tools && (!!tools.filter.q || tools.filter.state !== "all");
  const close = () => {
    tools?.filter.onChange({ q: "", state: "all" });
    setOpen(false);
    trigger.current?.focus();
  };
  const title = t("ws.section.sessions");
  const menu = tools && (
    <WorkspaceMenu
      label={t("ws.sessions.menu")}
      onCloseAutoFocus={(event) => {
        if (!focusFilter.current) return;
        focusFilter.current = false;
        event.preventDefault();
        bar.current?.querySelector("input")?.focus();
      }}
      trigger={
        <button
          type="button"
          ref={trigger}
          className={compact ? "cb-ws-session-title" : "cb-ws-ib"}
          aria-label={t("ws.sessions.menu")}
          title={t("ws.sessions.menu")}
          onKeyDownCapture={guardActivation}
        >
          {compact ? title : <WorkspaceIcon name="more-horizontal" size={16} />}
          <HitArea />
        </button>
      }
      items={[
        {
          kind: "item",
          id: "filter",
          label: t("sidebar.filter"),
          onSelect: () => {
            focusFilter.current = true;
            setOpen(true);
          },
        },
        { kind: "item", id: "refresh", label: t("sidebar.refresh"), onSelect: tools.onRefresh },
        { kind: "separator", id: "separator" },
        { kind: "item", id: "other", label: tools.otherLabel, onSelect: tools.onOther },
      ]}
    />
  );
  return (
    <>
      <div data-part="convlist-section-label" className="cb-ws-sec">
        {compact && tools ? menu : title} {count === undefined ? null : <i>{count}</i>}
        <span className="cb-ws-sp" />
        <span className="cb-ws-acts">
          {!compact && menu}
          <SidebarIconButton icon="plus" label={t("ws.row.newSession")} onClick={onNew} />
        </span>
      </div>
      {tools && (open || active) && (
        <fieldset
          className="cb-ws-filter"
          ref={bar}
          data-filtered={active || undefined}
          aria-label={t("sidebar.filter")}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || isCompositionKey(event.nativeEvent)) return;
            event.preventDefault();
            event.stopPropagation();
            close();
          }}
        >
          <ConversationsFilterBar
            filter={tools.filter}
            suffix={<SidebarIconButton icon="x" label={t("sidebar.clearFilter")} onClick={close} />}
          />
          <p>{t("ws.sessions.filterScope")}</p>
          {tools.noResults && (
            <p role="status" className="cb-ws-empty">
              {t("ws.sessions.noResults")}
            </p>
          )}
        </fieldset>
      )}
      {empty && !open && (
        <p data-part="empty" className="cb-ws-empty">
          {t("ws.sessions.empty")}
        </p>
      )}
    </>
  );
}

function NavRow({ item }: { item: WorkspaceNavItem }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: nav item matches approved V2 div[role=button] reference
    <div
      data-part="nav-item"
      data-cap-part="sidebar.item"
      className="cb-ws-row"
      data-kind="nav"
      aria-current={item.active ? "page" : undefined}
      data-active={item.active ? "true" : undefined}
      role="button"
      tabIndex={0}
      onKeyDownCapture={guardRowActivation}
      onKeyDown={(e) => activateRow(e, item.onSelect)}
      onClick={item.onSelect}
    >
      <HitArea />
      <WorkspaceIcon name={item.icon} size={16} />
      <span data-part="label" className="cb-ws-lbl">
        {item.label}
      </span>
      <span className="cb-ws-end">
        {item.badge && item.badge > 0 ? (
          <span data-part="nav-count" className="cb-ws-num">
            {Math.min(99, item.badge)}
            {item.badge > 99 || item.countMore ? "+" : ""}
          </span>
        ) : (
          (item.shortcut ?? null)
        )}
      </span>
    </div>
  );
}

/** Shared V2 272 px workspace sidebar. */
export function WorkspaceSidebar({
  brand,
  drag,
  organizationName,
  organizationMenu,
  onSearch,
  onCollapse,
  navItems,
  pinnedItems,
  pinnedBots,
  bots,
  botTotal = bots.length,
  sessionTools,
  scope,
  afterBots,
  afterGroups,
  botsEmpty,
  onCreateBot,
  emptyBotSummary,
  sessionCount,
  groups,
  sessionsEmpty,
  onNewSession,
  archivedCount,
  onOpenArchived,
  pendingNotice,
  memberName,
  accountMenu,
  computerMenu,
  onOpenSettings,
  inert,
  asideRef,
}: WorkspaceSidebarProps & {
  inert?: boolean | undefined;
  drag?: DragDismiss | undefined;
  asideRef?: Ref<HTMLElement> | undefined;
}) {
  const t = useDesignT();
  const compact = useSizeClass() === "compact";
  const [collapsed, toggle] = useCollapsed(
    undefined,
    null,
    scope ? `workspace.${scope}` : undefined,
  );

  const roving = useRoving(undefined);
  const pinnedTotal = (pinnedBots?.length ?? 0) + (pinnedItems?.length ?? 0);
  const memberInitial = initialOf(memberName);

  return (
    <aside
      ref={asideRef}
      {...drag?.handleProps}
      {...drag?.panelProps}
      data-cap-part="sidebar"
      data-context="work"
      data-part="sidebar"
      className="cb-ws-side"
      inert={inert || undefined}
      aria-hidden={inert || undefined}
    >
      <div data-part="brand-row" data-cap-part="sidebar.brand" className="cb-ws-top">
        {brand}
        <WorkspaceMenu
          items={
            compact
              ? organizationMenu.filter((n) => n.kind !== "item" || n.compact !== "hidden")
              : organizationMenu
          }
          label={t("ws.org.heading")}
          trigger={
            <button
              type="button"
              data-part="organization"
              className="cb-ws-org"
              onKeyDownCapture={guardActivation}
            >
              {brand ? null : <WorkspaceBrandMark />}
              <span className="cb-ws-cut">{organizationName}</span>
              <WorkspaceIcon name="chevron-down" size={14} />
              <HitArea />
            </button>
          }
        />
        <span className="cb-ws-sp cb-drag-fill" />
        <SidebarIconButton icon="search" label={t("ws.searchShortcut")} onClick={onSearch} />
        <SidebarIconButton icon="panel-left" label={t("ws.collapseSidebar")} onClick={onCollapse} />
      </div>

      {navItems.map((item) => (
        <NavRow key={item.id} item={item} />
      ))}

      {/* biome-ignore lint/a11y/noStaticElementInteractions: delegate arrow keys from conversation rows */}
      <div data-part="sidebar-scroll" className="cb-ws-scroll" onKeyDown={roving.onKeyDown}>
        {pinnedTotal > 0 ? (
          <>
            <div data-part="convlist-section-label" className="cb-ws-sec">
              {t("ws.section.pinned")} <i>{pinnedTotal}</i>
            </div>
            {pinnedBots?.map((bot) => (
              <BotRow key={`pin-bot-${bot.id}`} bot={bot} />
            ))}
            {pinnedItems?.map((item) => (
              <ConversationRow key={`pin-ses-${item.id}`} item={item} />
            ))}
          </>
        ) : null}

        <div data-part="convlist-section-label" className="cb-ws-sec">
          {t("ws.section.bots")} {botsEmpty || botTotal === null ? null : <i>{botTotal}</i>}
          <span className="cb-ws-sp" />
          <span className="cb-ws-acts">
            {onCreateBot && (
              <SidebarIconButton icon="plus" label={t("ws.bot.new")} onClick={onCreateBot} />
            )}
          </span>
        </div>

        {botsEmpty && onCreateBot ? (
          // biome-ignore lint/a11y/useSemanticElements: empty bot slot matches approved V2 div[role=button] reference
          <div
            data-part="agent-row"
            className="cb-ws-bot"
            role="button"
            tabIndex={0}
            onKeyDownCapture={guardRowActivation}
            onKeyDown={(e) => {
              if (onCreateBot) activateRow(e, onCreateBot);
            }}
            onClick={() => onCreateBot?.()}
          >
            <span className="cb-ws-slot">
              <WorkspaceIcon name="plus" size={16} />
            </span>
            <div>
              <div data-part="agent-name" className="cb-ws-bot-nm">
                {t("ws.bot.new")}
              </div>
              <div data-part="agent-summary" className="cb-ws-bot-ln">
                {emptyBotSummary ?? t("ws.bot.emptySummary")}
              </div>
            </div>
          </div>
        ) : (
          bots.map((bot) => <BotRow key={bot.id} bot={bot} />)
        )}
        {afterBots}

        <SessionHeading
          tools={sessionTools}
          empty={sessionsEmpty}
          compact={compact}
          count={sessionsEmpty ? undefined : sessionCount}
          onNew={onNewSession}
        />

        {!sessionsEmpty && (
          <>
            {groups.map((group) => (
              <Fragment key={group.id}>
                <GroupHeader
                  group={group}
                  onToggle={scope ? () => toggle(group.id) : undefined}
                  collapsed={collapsed.has(group.id)}
                />
                {!(scope && collapsed.has(group.id)) &&
                  group.items.map((item) => <ConversationRow key={item.id} item={item} />)}
                {!(scope && collapsed.has(group.id)) && group.afterItems}
              </Fragment>
            ))}
            {afterGroups}
            {archivedCount !== undefined ? (
              // biome-ignore lint/a11y/useSemanticElements: archived group row matches approved V2 div[role=button] reference
              <div
                data-part="group-label"
                className="cb-ws-row"
                data-kind="folder"
                role="button"
                tabIndex={0}
                onKeyDownCapture={guardRowActivation}
                onKeyDown={(e) => {
                  if (onOpenArchived) activateRow(e, onOpenArchived);
                }}
                onClick={() => onOpenArchived?.()}
              >
                <HitArea />
                <WorkspaceIcon name="archive" size={16} />
                <span data-part="label" className="cb-ws-lbl">
                  {t("ws.sessions.archived")}
                </span>
                <span className="cb-ws-end">
                  <span data-part="archive-count" className="cb-ws-rest">
                    {archivedCount}
                  </span>
                </span>
              </div>
            ) : null}
          </>
        )}
      </div>

      {pendingNotice ? (
        <button
          type="button"
          data-part="pending"
          className="cb-ws-ask"
          onKeyDownCapture={guardActivation}
          onClick={pendingNotice.onOpen}
        >
          <WaitingMark />
          <b>{formatWorkspaceCopy(t("ws.pending.count"), { n: pendingNotice.count })}</b>
          <span className="cb-ws-t3 cb-ws-cut">{pendingNotice.summary}</span>
          <span className="cb-ws-sp" />
          <span className="cb-ws-t3">
            <WorkspaceIcon name="chevron-right" size={14} />
          </span>
          <HitArea />
        </button>
      ) : null}

      <div data-part="account" className="cb-ws-foot">
        <WorkspaceMenu
          items={accountMenu}
          label={memberName}
          trigger={
            <button
              type="button"
              data-part="organization"
              className="cb-ws-org"
              data-weight="regular"
              onKeyDownCapture={guardActivation}
            >
              <span className="cb-ws-me">{memberInitial}</span>
              <span className="cb-ws-cut">{memberName}</span>
              <HitArea />
            </button>
          }
        />
        <span className="cb-ws-sp" />
        <WorkspaceMenu
          items={computerMenu}
          label={t("ws.footer.computer")}
          trigger={
            <button
              type="button"
              data-part="icon-button"
              className="cb-ws-ib"
              aria-label={t("ws.footer.computer")}
              title={t("ws.footer.computer")}
              onKeyDownCapture={guardActivation}
            >
              <WorkspaceIcon name="monitor-smartphone" size={16} />
              <HitArea />
            </button>
          }
        />
        <SidebarIconButton
          icon="settings"
          label={t("ws.footer.settings")}
          onClick={onOpenSettings}
        />
      </div>
    </aside>
  );
}

export function WorkspaceListControl({
  label,
  onClick,
}: {
  label: string;
  onClick?: (() => void) | undefined;
}) {
  if (!onClick)
    return (
      <p role="status" className="cb-ws-empty">
        {label}
      </p>
    );
  return (
    <button
      type="button"
      className="cb-ws-row cb-ws-list-control"
      onKeyDownCapture={guardActivation}
      onClick={onClick}
    >
      {label}
    </button>
  );
}
