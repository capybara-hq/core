import { Fragment, type ReactNode } from "react";
import { Button, IconButton, LinkButton } from "../controls/index";
import { SkeletonBox, SkeletonText } from "../display/skeleton";
import { Tabs } from "../display/tabs";
import { Icon } from "../icons/icon";
import { Menu, type MenuItem, menuActions, menuLone } from "../overlays/index";
import { LinkPendingMark, useDesignLink, useDesignT } from "../provider";
import { ClassForms, type useClassForm } from "./class-forms";
import { DesktopOnly, menuWithoutDesktopOnly, withoutDesktopOnly } from "./desktop-only";
import { DragFill } from "./drag-fill";
import type { HeaderAction, PageHeaderProps } from "./page-header";

export function isPrimaryHeaderAction(a: HeaderAction): boolean {
  return "variant" in a && a.variant === "primary";
}

export function normalizeHeaderActions(
  rawActions: HeaderAction[] | undefined,
  handoff: boolean | null,
): { actions: HeaderAction[]; folded: MenuItem[] } {
  // No menu of one (spec §6.7): a menu action with one safe item is that item, with none it is
  // dropped; a lone destructive item stays in its menu.
  // The native touch shell gets no desktop-only action (§6.72), nor a desktop-only menu item
  const offered = withoutDesktopOnly(rawActions ?? [], handoff).map((a) =>
    "menu" in a ? { ...a, menu: menuWithoutDesktopOnly(a.menu, handoff) } : a,
  );
  const given = offered.flatMap((a): HeaderAction[] => {
    if (!("menu" in a)) return [a];
    if (menuActions(a.menu).length === 0) return [];
    const only = menuLone(a.menu);
    if (only === undefined) return [a];
    const keep = a.desktopOnly === true || only.desktopOnly === true ? { desktopOnly: true } : {};
    return [
      only.href !== undefined
        ? { label: only.label, variant: "default", href: only.href, ...keep }
        : { label: only.label, variant: "default", onSelect: () => only.onSelect?.(), ...keep },
    ];
  });
  // The primary action is rightmost (spec §4.2), whatever order the page gives.
  const actions = [
    ...given.filter((a) => !isPrimaryHeaderAction(a)),
    ...given.filter(isPrimaryHeaderAction),
  ];
  const folded: MenuItem[] = [];
  for (const a of actions) {
    if (isPrimaryHeaderAction(a)) continue;
    const only = a.desktopOnly === true ? { desktopOnly: true } : {};
    if ("menu" in a) folded.push(...a.menu.map((i) => (i === "separator" ? i : { ...i, ...only })));
    else if (a.href !== undefined) folded.push({ label: a.label, href: a.href, ...only });
    else {
      folded.push({
        label: a.label,
        onSelect: () => a.onSelect?.(),
        ...(a.variant === "danger" ? { danger: true } : {}),
        ...(a.loading || a.disabled ? { disabled: true } : {}),
        ...only,
      });
    }
  }
  return { actions, folded };
}

export function isFirstLevelPath(
  level: "first" | "deeper" | null | undefined,
  segmentsLength: number,
  loadingTitle: boolean | undefined,
): boolean {
  if (level === "first") return true;
  if (level === "deeper") return segmentsLength <= 1;
  return segmentsLength <= 1 || (segmentsLength === 2 && loadingTitle !== true);
}

function ActionButtonContent({
  action,
  primary,
}: {
  action: Extract<HeaderAction, { variant: string }>;
  primary: boolean;
}) {
  if (primary) {
    return (
      <>
        <span
          className="cb-pageheader-primary-icon"
          data-implicit={action.icon ? undefined : "true"}
        >
          <Icon name={action.icon ?? "plus"} size={14} />
        </span>
        <span className="cb-pageheader-primary-label">{action.label}</span>
      </>
    );
  }
  return (
    <>
      {action.icon ? <Icon name={action.icon} size={14} /> : null}
      {action.label}
    </>
  );
}

function gateDesktopOnly(a: HeaderAction, handoff: boolean | null, node: ReactNode): ReactNode {
  if (a.desktopOnly === true && handoff === null) {
    return <DesktopOnly key={`desktop-only-${a.label}`}>{node}</DesktopOnly>;
  }
  return node;
}

function renderHeaderAction(a: HeaderAction, primary = false): ReactNode {
  if ("menu" in a) {
    return (
      <Menu
        key={a.label}
        items={a.menu}
        trigger={
          <IconButton
            label={a.label}
            icon={<Icon name="more-horizontal" />}
            density="default"
            variant="default"
          />
        }
      />
    );
  }
  if (a.href !== undefined) {
    return (
      <LinkButton
        key={a.label}
        href={a.href}
        variant={a.variant}
        density="default"
        {...(a.shortcut !== undefined ? { shortcut: a.shortcut } : {})}
      >
        <ActionButtonContent action={a} primary={primary} />
      </LinkButton>
    );
  }
  return (
    <Button
      key={a.label}
      variant={a.variant}
      density="default"
      {...(a.shortcut !== undefined ? { shortcut: a.shortcut } : {})}
      {...(a.loading ? { loading: true } : {})}
      {...(a.disabled ? { disabled: true } : {})}
      {...(a.onSelect ? { onClick: a.onSelect } : {})}
    >
      <ActionButtonContent action={a} primary={primary} />
    </Button>
  );
}

function slotBoxes(n: number): ReactNode {
  if (n === 0) return null;
  return Array.from({ length: n }, (_, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
    <SkeletonBox key={i} part="default" width={72} />
  ));
}

export function PageHeaderActions({
  actions,
  folded,
  controls,
  hasControls,
  actionSlots,
  compactSlots,
  primaryForm,
  hasShell,
  form,
  handoff,
}: {
  actions: HeaderAction[];
  folded: MenuItem[];
  controls: ReactNode;
  hasControls: boolean;
  actionSlots: number;
  compactSlots: number;
  primaryForm: NonNullable<PageHeaderProps["primaryForm"]>;
  hasShell: boolean;
  form: ReturnType<typeof useClassForm>;
  handoff: boolean | null;
}) {
  const t = useDesignT();
  if (actions.length > 0 || hasControls) {
    const rest = actions.filter((a) => !isPrimaryHeaderAction(a));
    const primaries = actions.filter(isPrimaryHeaderAction);
    const secondaries: ReactNode =
      rest.length === 0 ? null : (
        <ClassForms
          key="secondaries"
          compact={
            hasShell && form !== null
              ? null
              : renderHeaderAction({ label: t("shell.moreActions"), menu: folded })
          }
          wide={rest.map((a) => gateDesktopOnly(a, handoff, renderHeaderAction(a)))}
        />
      );
    const primaryNodes = primaries.map((a) =>
      gateDesktopOnly(
        a,
        handoff,
        <span
          key={`primary-${a.label}`}
          className="cb-pageheader-primary"
          data-head-primary="true"
          data-form={primaryForm}
        >
          {renderHeaderAction(a, true)}
        </span>,
      ),
    );
    return (
      <div className="cb-pageheader-actions" data-part="page-header-actions">
        {hasControls ? <div data-part="page-header-controls">{controls}</div> : null}
        {[secondaries, ...primaryNodes]}
      </div>
    );
  }
  if (actionSlots > 0) {
    return (
      <div
        className="cb-pageheader-actions"
        data-part="page-header-action-slots"
        data-form={primaryForm}
      >
        <ClassForms compact={slotBoxes(compactSlots)} wide={slotBoxes(actionSlots)} />
      </div>
    );
  }
  return null;
}

export function PageHeaderPath({ segments }: { segments: { label: string; href?: string }[] }) {
  const t = useDesignT();
  const Link = useDesignLink();
  if (segments.length === 0) return null;
  return (
    <nav className="cb-pageheader-path" data-part="path" aria-label={t("shell.path")}>
      {segments.map((c, i) => {
        const last = i === segments.length - 1;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional (labels may repeat)
          <Fragment key={`${i}-${c.label}`}>
            {i > 0 ? (
              <span className="cb-pageheader-path-sep" aria-hidden="true">
                /
              </span>
            ) : null}
            {c.href !== undefined && !last ? (
              <Link href={c.href} className="cb-pageheader-path-seg">
                {c.label}
                <LinkPendingMark />
              </Link>
            ) : (
              <span
                className="cb-pageheader-path-seg"
                data-current={last ? "true" : undefined}
                aria-current={last ? "page" : undefined}
              >
                {c.label}
              </span>
            )}
          </Fragment>
        );
      })}
      <DragFill />
    </nav>
  );
}

export function PageHeaderAvatar({
  avatar,
  hasAvatar,
  loadingAvatar,
}: {
  avatar: ReactNode;
  hasAvatar: boolean;
  loadingAvatar: boolean | undefined;
}) {
  if (hasAvatar) {
    return (
      <span className="cb-pageheader-avatar" data-part="page-header-avatar">
        {avatar}
      </span>
    );
  }
  if (loadingAvatar) {
    return (
      <span className="cb-pageheader-avatar" data-part="page-header-avatar">
        <SkeletonBox part="block" width={40} height={40} />
      </span>
    );
  }
  return null;
}

export function PageHeaderTabs({
  tabItems,
  activeTab,
  tabSlots,
  searchSlot,
}: {
  tabItems: NonNullable<PageHeaderProps["tabs"]>;
  activeTab: string | undefined;
  tabSlots: number;
  searchSlot: ReactNode;
}) {
  const t = useDesignT();
  let tabsNode: ReactNode = null;
  if (tabItems.length > 0) {
    tabsNode = (
      <Tabs
        look="segmented-compact"
        label={t("shell.pageViews")}
        items={tabItems.map(({ onSelect: _o, ...it }) => it)}
        value={activeTab ?? tabItems[0]?.id ?? ""}
        onChange={(id) => tabItems.find((x) => x.id === id)?.onSelect?.()}
      />
    );
  } else if (tabSlots > 0) {
    tabsNode = (
      <div className="cb-pageheader-tab-slots" data-part="page-header-tab-slots">
        {Array.from({ length: tabSlots }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
          <SkeletonText key={i} width={56} />
        ))}
      </div>
    );
  }
  return (
    <div className="cb-pageheader-tabs" data-part="page-header-tabs">
      {tabsNode}
      {searchSlot}
    </div>
  );
}
