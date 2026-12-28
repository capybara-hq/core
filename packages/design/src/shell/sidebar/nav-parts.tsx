import { Fragment, type ReactNode, useId, useState } from "react";
import { Icon } from "../../icons/icon";
import type { IconName } from "../../icons/paths";
import { Menu, type MenuItem } from "../../overlays/index";
import { LinkPendingMark, useDesignLink, useDesignT } from "../../provider";
import { morePlacement } from "../sidebar-overlay";
import { useSizeClass } from "../size-class";
import { RailTip } from "./rail-tip";
import type { SetupStep, SidebarNavGroup, SidebarNavItem, SidebarToggle } from "./types";

/** A labelled group of navigation items (the admin context's groups in the full sidebar). */
export function NavGroup({ label, children }: { label: string; children: ReactNode }) {
  const id = `cb-nav-group-${useId().replace(/[^\w-]/g, "")}`;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is a form control group
    <div className="cb-sidebar-nav-group" role="group" aria-labelledby={id}>
      <span className="cb-sidebar-nav-group-label" data-part="nav-group-label" id={id}>
        {label}
      </span>
      {children}
    </div>
  );
}

/** Renders the admin context's grouped navigation in full or rail form. */
export function AdminNavGroups({
  groups,
  rail,
  renderItem,
}: {
  groups: SidebarNavGroup[];
  rail: boolean;
  renderItem: (item: SidebarNavItem) => ReactNode;
}) {
  return groups.map((g, at) => {
    if (rail) {
      return (
        <Fragment key={g.id}>
          {at > 0 ? (
            <span
              className="cb-sidebar-nav-divider"
              data-part="nav-group-divider"
              aria-hidden="true"
            />
          ) : null}
          {g.items.map(renderItem)}
        </Fragment>
      );
    }
    return (
      <NavGroup key={g.id} label={g.label}>
        {g.items.map(renderItem)}
      </NavGroup>
    );
  });
}

/** The rail's Conversations button: toggles the side sheet. */
export function RailConversationsButton({
  sessions,
  tabIndex,
}: {
  sessions: SidebarToggle;
  tabIndex: number;
}) {
  const t = useDesignT();
  return (
    <RailTip label={t("sidebar.conversations")}>
      <button
        type="button"
        className="cb-sidebar-item"
        data-part="conversations-button"
        data-nav-pill=""
        data-rove="conversations"
        tabIndex={tabIndex}
        aria-label={t("sidebar.conversations")}
        aria-expanded={sessions.open}
        aria-haspopup="dialog"
        onClick={sessions.onToggle}
      >
        <Icon name="chats" size={16} />
      </button>
    </RailTip>
  );
}

/**
 * The work context's More flyout: opens to the right of the sidebar (Enter / Space / ArrowRight
 * open it, Escape closes it and returns focus); active while the current page is one of its items.
 */
export function MoreMenu({
  more,
  moreExtensions,
  activeNav,
  tabIndex,
  rail,
  initialOpen,
}: {
  more: SidebarNavItem[];
  moreExtensions: SidebarNavItem[];
  activeNav: string;
  tabIndex: number;
  rail: boolean;
  initialOpen?: boolean | undefined;
}) {
  const t = useDesignT();
  const placement = morePlacement(useSizeClass());
  const [moreOpen, setMoreOpen] = useState(initialOpen ?? false);
  const activeInMore = [...more, ...moreExtensions].some((n) => n.id === activeNav);
  const moreLabel = t("sidebar.moreGroup");
  const toMenu = (n: SidebarNavItem): MenuItem => ({
    label: n.label,
    href: n.href,
    icon: n.icon,
    ...(n.desktopOnly ? { desktopOnly: true } : {}),
    ...(n.id === activeNav ? { current: true } : {}),
  });
  // The org's plugin pages first, one separator, then the built-in items (maintainer decision
  // 2026-11-29, option B).
  const moreItems: MenuItem[] = [
    ...moreExtensions.map(toMenu),
    ...(more.length > 0 && moreExtensions.length > 0 ? ["separator" as const] : []),
    ...more.map(toMenu),
  ];
  const moreTrigger = (
    <button
      type="button"
      className="cb-sidebar-item"
      data-part="more-toggle"
      data-nav-other=""
      data-rove="more"
      data-active={activeInMore ? "true" : undefined}
      tabIndex={tabIndex}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          setMoreOpen(true);
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          // ArrowUp / ArrowDown belong to the nav's roving focus (it handles the bubbling event);
          // prevented here so the Radix trigger does not open the flyout as well.
          e.preventDefault();
        }
      }}
      {...(rail ? { "aria-label": moreLabel, title: moreLabel } : {})}
    >
      <Icon name="more-horizontal" />
      {rail ? null : (
        <>
          <span className="cb-sidebar-label">{moreLabel}</span>
          <Icon name="chevron-right" size={12} />
        </>
      )}
    </button>
  );
  return (
    <Menu
      items={moreItems}
      {...placement}
      label={moreLabel}
      open={moreOpen}
      onOpenChange={setMoreOpen}
      // Drawn open for the reference set: it must not lock the rest of the page.
      {...(initialOpen ? { modal: false } : {})}
      trigger={moreTrigger}
    />
  );
}

const STEP_MARK: Record<SetupStep["state"], IconName> = {
  done: "check",
  todo: "circle",
  waiting: "clock",
};

function setupStepStateText(s: SetupStep, t: ReturnType<typeof useDesignT>): string {
  if (s.state === "waiting") return s.reason ?? t("sidebar.stepWaiting");
  return t(s.state === "done" ? "sidebar.stepDone" : "sidebar.stepTodo");
}

function SetupStepLabel({
  label,
  reason,
  rail,
}: {
  label: string;
  reason: string | null;
  rail: boolean;
}) {
  if (rail) return null;
  if (reason !== null) {
    return (
      <span className="cb-sidebar-step-text">
        <span className="cb-sidebar-label">{label}</span>
        <span className="cb-sidebar-step-reason" data-part="step-reason">
          {reason}
        </span>
      </span>
    );
  }
  return <span className="cb-sidebar-label">{label}</span>;
}

/** One step item of the setup context's navigation (web-SSR spec §4). */
export function SetupStepRow({
  step: s,
  activeNav,
  rail,
  railTooltip,
  tabIndex,
}: {
  step: SetupStep;
  activeNav: string;
  rail: boolean;
  railTooltip?: string | undefined;
  tabIndex: number;
}) {
  const t = useDesignT();
  const Link = useDesignLink();
  const name = t("sidebar.stepName")
    .replace("{label}", s.label)
    .replace("{state}", setupStepStateText(s, t));
  const reason = !rail && s.state === "waiting" && s.reason ? s.reason : null;
  const common = {
    className: "cb-sidebar-item",
    "data-part": "step-item",
    "data-rove": s.id,
    "data-state": s.state,
    "aria-label": name,
    ...(s.optional ? { "data-optional": "true" } : {}),
  };
  const body = (
    <>
      <span className="cb-sidebar-step-mark" data-part="step-mark" data-state={s.state}>
        <Icon
          name={s.state === "todo" ? (s.icon ?? STEP_MARK.todo) : STEP_MARK[s.state]}
          size={16}
        />
      </span>
      <SetupStepLabel label={s.label} reason={reason} rail={rail} />
    </>
  );
  const node =
    s.state === "waiting" || s.href === undefined ? (
      // Not a link: nothing to do here yet (the reason says who acts). A disabled link that stays
      // a roving stop, so its name and reason can be read; an <a> without href has no link role.
      // biome-ignore lint/a11y/useSemanticElements: a disabled link has no href, so no <a>
      <span
        {...common}
        tabIndex={tabIndex}
        role="link"
        aria-disabled="true"
        data-reason={reason !== null ? "true" : undefined}
      >
        {body}
      </span>
    ) : (
      <Link
        href={s.href}
        {...common}
        tabIndex={tabIndex}
        {...(s.id === activeNav ? { "aria-current": "page" as const } : {})}
      >
        {body}
        <LinkPendingMark />
      </Link>
    );
  if (!rail) return node;
  return (
    <RailTip label={name} open={railTooltip === s.id}>
      {node}
    </RailTip>
  );
}

/** Optional setup steps section: divider in rail, labelled group in full sidebar. */
export function SetupOptionalSection({
  steps,
  rail,
  renderStep,
}: {
  steps: SetupStep[];
  rail: boolean;
  renderStep: (step: SetupStep) => ReactNode;
}) {
  const t = useDesignT();
  const groupId = `cb-setup-later-${useId().replace(/[^\w-]/g, "")}`;
  if (steps.length === 0) return null;
  if (rail) {
    return (
      <>
        <span className="cb-sidebar-step-divider" data-part="step-divider" aria-hidden="true" />
        {steps.map(renderStep)}
      </>
    );
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is a form control group
    <div className="cb-sidebar-step-group" role="group" aria-labelledby={groupId}>
      <span className="cb-sidebar-step-group-label" data-part="step-group-label" id={groupId}>
        {t("sidebar.setupLater")}
      </span>
      {steps.map(renderStep)}
    </div>
  );
}
