import type { ReactElement } from "react";
import { IconButton } from "../../controls/index";
import { Tooltip } from "../../display/tooltip";
import { Icon } from "../../icons/icon";
import { useDesignLink, useDesignT } from "../../provider";
import { RailTip } from "./rail-tip";
import {
  COLLAPSE_SHORTCUT,
  countText,
  railCountText,
  type SidebarProps,
  type SidebarToggle,
  type SidebarVariant,
} from "./types";

function InboxButton({
  inbox,
  active,
  rail,
  railTooltip,
}: {
  inbox: { href: string; count?: number; countMore?: boolean };
  active: boolean;
  rail: boolean;
  railTooltip?: string | undefined;
}) {
  const t = useDesignT();
  const Link = useDesignLink();
  const pending = (inbox.count ?? 0) > 0 ? countText(inbox) : null;
  const inboxLabel = t("sidebar.inbox");
  const inboxName =
    pending === null
      ? inboxLabel
      : t("shell.navCount").replace("{label}", inboxLabel).replace("{n}", pending);
  const link = (
    <Link
      href={inbox.href}
      className="cb-btn cb-icon-btn cb-sidebar-inbox"
      data-part="inbox"
      data-nav-section="inbox"
      data-variant="ghost"
      data-density="default"
      aria-label={inboxName}
      title={inboxName}
      {...(active ? { "aria-current": "page" as const } : {})}
    >
      <Icon name="inbox" />
      {pending === null ? null : (
        <span className="cb-sidebar-badge" data-part="inbox-badge" aria-hidden="true">
          {rail ? railCountText(inbox) : pending}
        </span>
      )}
    </Link>
  );
  if (!rail) return link;
  return (
    <RailTip label={inboxLabel} open={railTooltip === "inbox"}>
      {link}
    </RailTip>
  );
}

/**
 * Search (opens the command palette) and the inbox (a link with a count badge while something is
 * pending): icon buttons in the brand row, rail icons at the top of the rail (web order §2.1).
 */
export function BrandTools({ p, rail }: { p: SidebarProps; rail: boolean }) {
  const t = useDesignT();
  const ctx = p.context;
  const inbox = ctx.kind === "work" ? ctx.inbox : undefined;
  const search = `${t("shell.searchShort")} ⌘K`;
  const searchButton: ReactElement = (
    <IconButton
      label={search}
      icon={<Icon name="search" />}
      part="search"
      data-nav-pill=""
      onClick={p.onOpenCommands}
    />
  );
  return (
    <>
      {rail ? (
        <RailTip label={search} open={p.railTooltip === "search"}>
          {searchButton}
        </RailTip>
      ) : (
        // In the brand row the native title is the tooltip.
        searchButton
      )}
      {inbox ? (
        <InboxButton
          inbox={inbox}
          active={p.activeNav === "inbox"}
          rail={rail}
          railTooltip={p.railTooltip}
        />
      ) : null}
    </>
  );
}

function CollapseButton({
  p,
  variant,
  inDrawer,
}: {
  p: SidebarProps;
  variant: SidebarVariant;
  inDrawer?: (() => void) | undefined;
}) {
  const t = useDesignT();
  if (inDrawer) {
    return (
      <IconButton
        label={t("sidebar.hide")}
        icon={<Icon name="panel-left" />}
        part="drawer-close"
        onClick={inDrawer}
      />
    );
  }
  if (variant === "full" && p.onCollapsedChange) {
    return (
      <IconButton
        label={t("shell.railCollapse")}
        title={`${t("shell.railCollapse")} ${COLLAPSE_SHORTCUT}`}
        icon={<Icon name="panel-left" />}
        part="collapse-toggle"
        onClick={() => p.onCollapsedChange?.(true)}
      />
    );
  }
  return null;
}

/** Top-right controls in the full sidebar's brand row. */
export function BrandRowTools({
  p,
  variant,
  inDrawer,
}: {
  p: SidebarProps;
  variant: SidebarVariant;
  inDrawer?: (() => void) | undefined;
}) {
  return (
    <span className="cb-sidebar-top-tools">
      {p.context.kind === "work" ? <BrandTools p={p} rail={false} /> : null}
      <CollapseButton p={p} variant={variant} inDrawer={inDrawer} />
    </span>
  );
}

/** Top controls in the collapsed / medium rail panel. */
export function RailTools({
  p,
  responsive,
  mediumRail,
  drawer,
}: {
  p: SidebarProps;
  responsive?: boolean | undefined;
  mediumRail?: boolean | undefined;
  drawer?: SidebarToggle | undefined;
}) {
  const t = useDesignT();
  const showDrawerToggle = Boolean(drawer && (responsive || mediumRail));
  const showExpandToggle = !mediumRail || Boolean(responsive);
  return (
    <div className="cb-sidebar-rail-tools">
      {showDrawerToggle && drawer ? (
        // The medium rail's sidebar toggle: opens the full sidebar as a drawer (before
        // hydration drawn beside the expand button, CSS keeps the one for the width).
        <Tooltip content={`${t("sidebar.show")} ${COLLAPSE_SHORTCUT}`}>
          <IconButton
            label={t("sidebar.show")}
            icon={<Icon name="panel-left" />}
            part="drawer-toggle"
            aria-expanded={drawer.open}
            aria-haspopup="dialog"
            data-rail-for={responsive ? "medium" : undefined}
            onClick={drawer.onToggle}
          />
        </Tooltip>
      ) : null}
      {showExpandToggle ? (
        <Tooltip content={`${t("sidebar.expand")} ${COLLAPSE_SHORTCUT}`}>
          <IconButton
            label={t("sidebar.expand")}
            icon={<Icon name="panel-left" />}
            part="expand-toggle"
            data-rail-for={responsive ? "expanded" : undefined}
            onClick={() => p.onCollapsedChange?.(false)}
          />
        </Tooltip>
      ) : null}
      {p.context.kind === "work" ? <BrandTools p={p} rail /> : null}
    </div>
  );
}
