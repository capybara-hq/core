import type { ReactNode } from "react";
import { Tooltip } from "../../display/tooltip";
import { Icon } from "../../icons/icon";
import { LinkPendingMark, useDesignLink, useDesignT } from "../../provider";
import { RailTip } from "./rail-tip";

/**
 * The org switcher with the org settings' gear (workspace nav spec, item #54): the full sidebar
 * draws one row, the switcher then the gear; the rail keeps the initial with the gear under it,
 * as the admin block keeps its back button.
 */
export function OrgBlock({
  switcher,
  settingsHref,
  current,
  rail,
}: {
  switcher: ReactNode;
  settingsHref: string;
  current: boolean;
  rail: boolean;
}) {
  const t = useDesignT();
  const Link = useDesignLink();
  const label = t("sidebar.orgSettings");
  const gear = (
    <Link
      href={settingsHref}
      className={rail ? "cb-sidebar-back" : "cb-btn cb-icon-btn cb-sidebar-org-settings"}
      data-part="org-settings"
      data-desktop-only=""
      {...(rail ? {} : { "data-variant": "ghost", "data-density": "dense" })}
      aria-label={label}
      title={label}
      {...(current ? { "aria-current": "page" as const } : {})}
    >
      <Icon name="settings" size={rail ? 14 : 16} />
      <LinkPendingMark />
    </Link>
  );
  if (!rail) {
    return (
      <div className="cb-sidebar-org-row">
        {switcher}
        {gear}
      </div>
    );
  }
  return (
    <div className="cb-sidebar-context">
      {switcher}
      <RailTip label={label}>{gear}</RailTip>
    </div>
  );
}

/**
 * The admin context's block (layered shell spec §4): static, the shield in the accent tint. The
 * full sidebar draws one row: the shield, the Admin console label and the way back to the
 * workspace as a dense link at its end. The rail keeps the shield, with the back button under it.
 */
export function AdminBlock({
  back,
  rail,
}: {
  back: { href: string; slug: string | null };
  rail: boolean;
}) {
  const t = useDesignT();
  const Link = useDesignLink();
  const backLabel = back.slug === null ? t("sidebar.back") : `${t("sidebar.back")} ~/${back.slug}`;
  const shield = (
    <span className="cb-sidebar-org-initial" data-tone="accent" aria-hidden="true">
      <Icon name="admin" size={14} />
    </span>
  );
  if (!rail) {
    return (
      <div className="cb-sidebar-org" data-part="context-block" data-static="true">
        {shield}
        <span className="cb-sidebar-org-text">
          <span className="cb-sidebar-org-name">{t("sidebar.admin")}</span>
        </span>
        <Link
          href={back.href}
          className="cb-sidebar-admin-back"
          data-part="back"
          aria-label={backLabel}
          title={backLabel}
        >
          <Icon name="arrow-left" size={14} />
          <span>{t("sidebar.back")}</span>
          <LinkPendingMark />
        </Link>
      </div>
    );
  }
  return (
    <div className="cb-sidebar-context">
      <div className="cb-sidebar-org" data-part="context-block" data-static="true">
        {shield}
        <span className="cb-sr-only">{t("sidebar.admin")}</span>
      </div>
      <RailTip label={backLabel}>
        <Link href={back.href} className="cb-sidebar-back" data-part="back" aria-label={backLabel}>
          <Icon name="arrow-left" size={14} />
          <LinkPendingMark />
        </Link>
      </RailTip>
    </div>
  );
}

/** The workspace and setup link to the admin console. */
export function AdminEntry({ href, rail }: { href: string; rail: boolean }) {
  const t = useDesignT();
  const Link = useDesignLink();
  const label = t("sidebar.admin");
  const link = (
    <Link
      href={href}
      className="cb-sidebar-item"
      data-part="admin-entry"
      data-desktop-only=""
      aria-label={label}
    >
      <Icon name="admin" />
      <LinkPendingMark />
    </Link>
  );
  if (rail) {
    return (
      <div className="cb-sidebar-admin">
        <RailTip label={label}>{link}</RailTip>
      </div>
    );
  }
  return (
    <Tooltip content={label} side="top" sideOffset={5}>
      {link}
    </Tooltip>
  );
}
