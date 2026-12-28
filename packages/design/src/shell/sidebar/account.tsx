import { type ReactNode, useState } from "react";
import { Avatar } from "../../display/avatar";
import { Menu, type MenuItem } from "../../overlays/index";
import { useDesignT } from "../../provider";
import type { PreferenceBarProps } from "../preference-bar";
import { NATIVE_DRAWER_SECTIONS, type SidebarProps } from "./types";

/**
 * The work context's account menu while a native strip shows (mobile layout spec §4.3): its first
 * item is More with the navigation entries that are not strip sections (Skills, Connectors,
 * Devices, the extension pages). Only then: a hidden menu item would still take the menu's arrow
 * keys.
 */
export function withNativeMore(
  account: SidebarProps["account"],
  p: SidebarProps,
  t: ReturnType<typeof useDesignT>,
): SidebarProps["account"] {
  const ctx = p.context;
  if (p.nativeNav !== true || ctx.kind !== "work" || account.menu.length === 0) return account;
  const sections = NATIVE_DRAWER_SECTIONS;
  const entries = [
    ...[...ctx.primary, ...(ctx.primaryExtensions ?? [])].filter((n) => !sections.includes(n.id)),
    ...ctx.more,
    ...(ctx.moreExtensions ?? []),
  ];
  if (entries.length === 0) return account;
  const more: MenuItem = {
    label: t("sidebar.moreGroup"),
    submenu: entries.map((n) => ({
      label: n.label,
      href: n.href,
      icon: n.icon,
      ...(n.desktopOnly ? { desktopOnly: true } : {}),
      ...(n.id === p.activeNav ? { current: true } : {}),
    })),
  };
  return { ...account, menu: [more, ...account.menu] };
}

/** The rail's account menu: the theme switch as its first item. */
export function withTheme(
  account: SidebarProps["account"],
  theme: PreferenceBarProps["theme"] | undefined,
): SidebarProps["account"] {
  if (!theme || account.menu.length === 0) return account;
  const item: MenuItem =
    theme.value === "dark"
      ? { label: `${theme.label}: ${theme.lightLabel}`, onSelect: () => theme.onChange("light") }
      : { label: `${theme.label}: ${theme.darkLabel}`, onSelect: () => theme.onChange("dark") };
  return { ...account, menu: [item, "separator", ...account.menu] };
}

export function Account({
  account,
  rail,
  trailing,
}: {
  account: SidebarProps["account"];
  rail: boolean;
  trailing?: ReactNode;
}) {
  const t = useDesignT();
  const [menuOpen, setMenuOpen] = useState(account.menuOpen ?? false);
  const text = account.name;
  const status = account.status;
  // The system status (only when not ok): a dot on the row, its text in the row's name and at the
  // top of the menu.
  const dot = status ? (
    <span
      className="cb-sidebar-dot"
      data-part="account-status-dot"
      data-tone={status.tone}
      aria-hidden="true"
    />
  ) : null;
  const content = (
    <>
      <Avatar
        shape="circle"
        size={24}
        name={account.name}
        value={account.avatarUrl ? { kind: "image", src: account.avatarUrl } : null}
      />
      {rail ? null : <span className="cb-sidebar-label">{text}</span>}
      {dot}
      {/* the static row has no aria-label: the status joins its accessible text */}
      {status && account.menu.length === 0 ? (
        <span className="cb-sr-only"> · {status.text}</span>
      ) : null}
    </>
  );
  // Without menu items (the session is loading) nothing opens, so it is not a button.
  if (account.menu.length === 0) {
    return (
      <div className="cb-sidebar-foot">
        <span
          className="cb-sidebar-account"
          data-part="account"
          data-static="true"
          title={status ? `${text} · ${status.text}` : text}
        >
          {content}
        </span>
        {trailing}
      </div>
    );
  }
  return (
    <div className="cb-sidebar-foot">
      <Menu
        items={account.menu}
        head={
          status ? (
            <>
              <span className="cb-sidebar-dot" data-tone={status.tone} aria-hidden="true" />
              {status.text}
            </>
          ) : undefined
        }
        foot={account.footnote ? account.footnote : undefined}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        // Drawn open for the reference set: it neither locks the page nor takes the focus (the
        // sidebar page's checks expect the open More menu to hold it).
        {...(account.menuOpen ? { modal: false, autoFocus: false } : {})}
        trigger={
          <button
            type="button"
            className="cb-sidebar-account"
            data-part="account"
            aria-label={`${t("shell.account")}: ${text}${status ? ` · ${status.text}` : ""}`}
            title={text}
          >
            {content}
          </button>
        }
      />
      {trailing}
    </div>
  );
}
