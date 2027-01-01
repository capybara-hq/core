"use client";

import {
  Badge,
  type Column,
  DataTable,
  DateTime,
  type HeaderAction,
  KeyValue,
  type ListScope,
  type MenuItem,
  ObjectCard,
  ObjectMark,
  Stack,
  Text,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { Link, useRouter, useSearchParams } from "../i18n/navigation";
import { useClientPaging } from "../lib/client-paging";
import {
  COMPONENT_ROUTES,
  type ComponentVersion,
  componentDescription,
  componentName,
  isOrgRow,
  moveTo,
  type PlatformComponent,
  type PlatformComponentKind,
  setComponentDisabled,
  setComponentShown,
  shareBlockOf,
} from "../lib/components";
import { lockWhileRunning } from "../lib/header-actions";
import { adminOrgsQuery, deploymentSettingsQuery } from "../lib/query/admin";
import { retryOnMountOf } from "../lib/query/client";
import { componentChangeKeys } from "../lib/query/components";
import { useAppMutation } from "../lib/query/mutation";
import { useUrlParam } from "../lib/url-tab";
import { useErrorMessage } from "../lib/use-error-message";
import {
  ComponentDisableDialog,
  ComponentScopeDialog,
  ComponentUploadDialog,
} from "./ComponentScopeDialog";
import { useScopeLabel } from "./PluginsHead";

/** The platform default theme's id (a section: null while it loads or failed). */
export function usePlatformDefaultTheme(): string | null {
  const sq = deploymentSettingsQuery();
  return useQuery({ ...sq, retryOnMount: retryOnMountOf(sq.queryKey) }).data?.uiTheme?.id ?? null;
}

/** The deployment's orgs by id (a section: empty while it loads or failed). */
function useOrgNames(): (id: string) => string {
  const oq = adminOrgsQuery();
  const orgs = useQuery({ ...oq, retryOnMount: retryOnMountOf(oq.queryKey) }).data?.orgs ?? [];
  return (id) => orgs.find((o) => o.id === id)?.name ?? id;
}

/**
 * A component's scope as text: the effective scope (指定组织 with the org names) and whether it
 * follows its plugin (跟随插件) or is its own (单独设置).
 */
export function useComponentScopeText(): (c: PlatformComponent) => string {
  const t = useTranslations("adminComponents");
  const scopeLabel = useScopeLabel();
  return (c) => {
    const scope = scopeLabel({ scope: c.scope, scopeOrgs: c.orgs, offCount: c.offCount ?? 0 });
    return c.scopeMode === "follow" && c.itemId !== null
      ? t("scopeFollow", { scope })
      : t("scopeOwn", { scope });
  };
}

/** The 来自 cell: the plugin, linking to its admin page, or 平台 for a component of none. */
export function ComponentFrom({ c }: { c: PlatformComponent }) {
  const t = useTranslations("adminComponents");
  if (c.plugin === null) return t("from.none");
  if (c.itemId === null) return c.plugin;
  return <Link href={`/admin/plugins/${encodeURIComponent(c.itemId)}`}>{c.plugin}</Link>;
}

/** Whether the platform owns it (else an org: its own item, promoted or of a plugin it uploaded). */
export const platformOwned = (c: PlatformComponent): boolean => c.owner.kind === "platform";

/** The reason text of a share block. */
export function useShareBlockText(): (c: PlatformComponent) => string | null {
  const t = useTranslations("adminComponents.share");
  return (c) => {
    const b = shareBlockOf(c);
    return b === null ? null : t(b);
  };
}

/** The 归属 text: 平台, or the owning org's name. */
export function useOwnerText(): (c: PlatformComponent) => string {
  const t = useTranslations("adminComponents");
  return (c) => (c.owner.kind === "platform" ? t("owner.platform") : c.owner.name);
}

/**
 * The state chips of a component: 平台默认主题 (the theme `uiTheme` names), 内置, 已停用,
 * 插件已停用.
 */
export function StateBadges({
  c,
  platformDefault = false,
}: {
  c: PlatformComponent;
  platformDefault?: boolean;
}) {
  const t = useTranslations("adminComponents.state");
  return (
    <>
      {platformDefault && <Badge>{t("platformDefault")}</Badge>}
      {c.builtin && <Badge>{t("builtin")}</Badge>}
      {c.disabled && <Badge tone="warn">{t("disabled")}</Badge>}
      {c.pluginStopped && <Badge tone="warn">{t("pluginStopped")}</Badge>}
    </>
  );
}

/**
 * The admin list of one kind's platform components (spec §9): name (linking to its detail), 来自,
 * 归属, 范围, 版本 and how many orgs use it. `rows` null: loading. `platformDefault`: the theme
 * that is the platform default (marked). Paged on the client; `resetKey` (the owner tab) goes back
 * to page 1 when it changes.
 */
export function ComponentsTable({
  kind,
  rows,
  platformDefault = null,
  resetKey,
  hasComponents,
}: {
  kind: PlatformComponentKind;
  rows: PlatformComponent[] | null;
  platformDefault?: string | null;
  resetKey?: string;
  hasComponents: boolean;
}) {
  const paged = useClientPaging(rows ?? [], resetKey === undefined ? {} : { resetKey });
  const t = useTranslations("adminComponents");
  const locale = useLocale();
  const scopeText = useComponentScopeText();
  const ownerText = useOwnerText();
  const blockText = useShareBlockText();
  // A connector template reads by its display name with its plugin's mark, its id under it
  const marked = kind === "connector_template";
  const columns: Column<PlatformComponent>[] = [
    {
      key: "name",
      header: t("columns.name"),
      cell: (c) => {
        const href = `${COMPONENT_ROUTES[kind]}/${encodeURIComponent(c.id)}`;
        const label = componentName(c, locale);
        const badges = <StateBadges c={c} platformDefault={c.id === platformDefault} />;
        if (!marked) {
          return (
            <Stack direction="row" gap={8} align="center">
              <Link href={href}>{label}</Link>
              {badges}
            </Stack>
          );
        }
        return (
          <Stack direction="row" gap={8} align="center">
            <ObjectMark size={24} text={label} image={c.icon ?? null} />
            <Stack gap={0}>
              <Stack direction="row" gap={8} align="center" wrap>
                <Link href={href}>{label}</Link>
                {badges}
              </Stack>
              {label !== c.name && (
                <Text variant="small" tone="muted">
                  {c.name}
                </Text>
              )}
            </Stack>
          </Stack>
        );
      },
    },
    { key: "from", header: t("columns.from"), tone: "muted", cell: (c) => <ComponentFrom c={c} /> },
    {
      key: "owner",
      header: t("columns.owner"),
      cell: (c) => {
        const blocked = blockText(c);
        return blocked === null ? (
          ownerText(c)
        ) : (
          <Stack gap={0}>
            <Text>{ownerText(c)}</Text>
            <Text variant="small" tone="muted">
              {blocked}
            </Text>
          </Stack>
        );
      },
    },
    { key: "scope", header: t("columns.scope"), cell: (c) => scopeText(c) },
    {
      key: "version",
      header: t("columns.version"),
      tone: "muted",
      cell: (c) => versionLabel(c.version),
    },
    {
      key: "orgs",
      header: t("columns.orgs"),
      tone: "muted",
      cell: (c) => t("orgsUsing", { n: c.onIn.length }),
    },
  ];
  return (
    <DataTable
      label={t(`titles.${kind}`)}
      columns={columns}
      rows={paged.rows}
      paging={paged.paging}
      rowKey={(c) => c.id}
      {...(marked ? { rowHeight: "roomy" as const } : {})}
      state={rows === null ? "loading" : "ready"}
      empty={{ title: hasComponents ? t(`emptyTab.${kind}`) : t(`empty.${kind}`) }}
    />
  );
}

/**
 * One platform component as a card (ruling P4-17, the admin 智能体模板 list): the initial square,
 * the name (the whole card opens its detail), the description, the meta line source · owner ·
 * scope · v (内置 plain, 已停用 / 插件已停用 in `warn`), the primary 查看 and ⋯ with the detail's
 * 对其他组织显示, 设置范围 and 停用 / 启用 (each opening the detail's dialog with its preview);
 * 上传新版本 stays on the detail.
 */
export function ComponentCard({ c, orgId }: { c: PlatformComponent; orgId: string | null }) {
  const t = useTranslations("adminComponents");
  const scopeText = useComponentScopeText();
  const ownerText = useOwnerText();
  const { menu, dialog } = useComponentActions(c, orgId, { inList: true });
  const href = `${COMPONENT_ROUTES[c.kind]}/${encodeURIComponent(c.id)}`;
  const description = componentDescription(c, useLocale());
  return (
    <>
      <ObjectCard
        title={c.name}
        href={href}
        {...(description !== null ? { description } : {})}
        meta={[
          c.plugin ?? (platformOwned(c) ? t("from.none") : t("from.org")),
          ownerText(c),
          scopeText(c),
          versionLabel(c.version),
          ...(c.builtin ? [t("state.builtin")] : []),
          ...(c.disabled ? [{ label: t("state.disabled"), tone: "warn" as const }] : []),
          ...(c.pluginStopped ? [{ label: t("state.pluginStopped"), tone: "warn" as const }] : []),
        ]}
        primary={{ label: t("view"), href }}
        menu={menu}
      />
      {dialog}
    </>
  );
}

/** Keep the loading keys aligned with the translated labels in all component details. */
export function useComponentFactWidth() {
  return useLocale() === "zh" ? "8ch" : "14ch";
}

/** The detail's facts, a KeyValue in its single column: 来自, 归属, 范围, 在用组织, 版本, 状态. */
export function ComponentFacts({ c }: { c: PlatformComponent }) {
  const keyWidth = useComponentFactWidth();
  const t = useTranslations("adminComponents");
  const scopeText = useComponentScopeText();
  const ownerText = useOwnerText();
  let stateText = t("detail.stateOn");
  if (c.disabled) {
    stateText = t("state.disabled");
  } else if (c.pluginStopped) {
    stateText = t("state.pluginStopped");
  }
  return (
    <KeyValue
      wrap
      keyWidth={keyWidth}
      rows={[
        { k: t("detail.fields.from"), v: <ComponentFrom c={c} /> },
        { k: t("detail.fields.owner"), v: ownerText(c) },
        { k: t("detail.fields.scope"), v: scopeText(c) },
        { k: t("detail.fields.orgs"), v: String(c.onIn.length) },
        { k: t("detail.fields.version"), v: versionLabel(c.version) },
        { k: t("detail.fields.state"), v: stateText },
      ]}
    />
  );
}

/** 版本: each version, with where it came from (its plugin's version, or updated on its own). */
export function ComponentVersions({ versions }: { versions: ComponentVersion[] | null }) {
  const t = useTranslations("adminComponents.detail");
  const columns: Column<ComponentVersion>[] = [
    { key: "version", header: t("versionColumns.version"), cell: (v) => versionLabel(v.version) },
    {
      key: "origin",
      header: t("versionColumns.origin"),
      cell: (v) =>
        v.updatedOnOwn || v.catalogVersion === null ? (
          <Badge tone="warn">{t("origin.own")}</Badge>
        ) : (
          t("origin.plugin", { version: versionLabel(v.catalogVersion) })
        ),
    },
    {
      key: "created",
      header: t("versionColumns.created"),
      tone: "muted",
      cell: (v) => <DateTime value={v.createdAt} />,
    },
  ];
  return (
    <DataTable
      label={t("tabs.versions")}
      columns={columns}
      rows={versions ?? []}
      rowKey={(v) => v.version}
      state={versions === null ? "loading" : "ready"}
      empty={{ title: "—" }}
    />
  );
}

/** 组织: who the scope gives it to, and the orgs it is on in now. */
export function ComponentOrgs({ c }: { c: PlatformComponent }) {
  const t = useTranslations("adminComponents.detail");
  const locale = useLocale();
  const nameOf = useOrgNames();
  return (
    <Stack gap={8}>
      <Text variant="prose" tone="muted">
        {t(`orgsHint.${c.scope}`, { n: c.onIn.length })}
      </Text>
      <Text>
        {c.onIn.length === 0 ? t("noOrgs") : c.onIn.map(nameOf).join(locale === "zh" ? "、" : ", ")}
      </Text>
    </Stack>
  );
}

type ComponentDialogKind = "scope" | "disable" | "upload" | null;

function renderComponentActionDialog(
  open: ComponentDialogKind,
  c: PlatformComponent,
  orgId: string | null,
  onClose: () => void,
  stay: boolean,
): ReactNode {
  if (open === "scope") {
    return <ComponentScopeDialog component={c} orgId={orgId} onClose={onClose} stay={stay} />;
  }
  if (open === "disable") {
    return <ComponentDisableDialog component={c} orgId={orgId} onClose={onClose} />;
  }
  if (open === "upload") {
    return <ComponentUploadDialog component={c} orgId={orgId} onClose={onClose} />;
  }
  return null;
}

function buildComponentMenu(args: {
  canShow: boolean;
  canScope: boolean;
  canDisable: boolean;
  disabled: boolean;
  showLabel: string;
  scopeLabel: string;
  enableLabel: string;
  disableLabel: string;
  showPending: boolean;
  enablePending: boolean;
  onShow(): void;
  onScope(): void;
  onEnable(): void;
  onDisable(): void;
}): MenuItem[] {
  const menu: MenuItem[] = [];
  if (args.canShow) {
    menu.push({ label: args.showLabel, disabled: args.showPending, onSelect: args.onShow });
  }
  if (args.canScope) {
    menu.push({ label: args.scopeLabel, onSelect: args.onScope });
  }
  if (args.canDisable) {
    menu.push(
      args.disabled
        ? { label: args.enableLabel, disabled: args.enablePending, onSelect: args.onEnable }
        : { label: args.disableLabel, danger: true, onSelect: args.onDisable },
    );
  }
  return menu;
}

/**
 * The detail head's actions and the dialog they open: 设置范围, 停用 / 启用 and 上传新版本 (a skill
 * or agent template) of a platform component. An org-owned one (phase 3): 设置范围 and 向其他组织显示
 * when its org shares it (showing or associating an org row promotes it, and the page moves to the
 * platform id it answers with, ruling P3-23); otherwise 设置范围 only narrows (ruling P3-16); 停用
 * stays for a platform row (ruling P3-49); never 上传新版本, its org uploads versions (P3-48).
 */
export function useComponentActions(
  c: PlatformComponent,
  orgId: string | null,
  opts: { inList?: boolean; platformDefault?: boolean } = {},
): { actions: HeaderAction[]; menu: MenuItem[]; dialog: ReactNode } {
  // From a list (`inList`, the admin cards) a promotion moves nowhere: the list is read again
  const t = useTranslations("adminComponents.detail");
  const ts = useTranslations("adminComponents.share");
  const toast = useToast();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const [open, setOpen] = useState<ComponentDialogKind>(null);
  const enable = useAppMutation({
    fn: () => setComponentDisabled(c.kind, c.id, { disabled: false }),
    invalidates: () => componentChangeKeys(orgId),
  });
  const show = useAppMutation({
    fn: () => setComponentShown(c.kind, c.id, true),
    invalidates: () => componentChangeKeys(orgId),
  });
  const close = () => setOpen(null);
  const onEnable = () => {
    if (enable.isPending) return;
    void enable.mutateAsync(undefined).then(
      () => toast.success(t("enabledToast", { name: c.name })),
      (e: unknown) => toast.error(errorMessage(e)),
    );
  };
  const onShow = () => {
    if (show.isPending) return;
    void show.mutateAsync(undefined).then(
      (r) => {
        toast.success(ts("shownToast", { name: c.name }));
        if (opts.inList !== true) moveTo(router, c, r);
      },
      (e: unknown) => toast.error(errorMessage(e)),
    );
  };
  const scopeAction: HeaderAction = {
    label: t("actions.scope"),
    variant: "default",
    onSelect: () => setOpen("scope"),
  };
  const disableAction: HeaderAction = c.disabled
    ? {
        label: t("actions.enable"),
        variant: "default",
        loading: enable.isPending,
        onSelect: onEnable,
      }
    : { label: t("actions.disable"), variant: "default", onSelect: () => setOpen("disable") };
  const uploadAction: HeaderAction = {
    label: t("actions.upload"),
    icon: "upload",
    variant: "primary",
    onSelect: () => setOpen("upload"),
  };
  const showAction: HeaderAction = {
    label: ts("show"),
    variant: "default",
    loading: show.isPending,
    onSelect: onShow,
  };
  const platform = platformOwned(c);
  const shared = !platform && shareBlockOf(c) === null;
  // A builtin plugin's component keeps its scope and stays on (the kernel refuses both with 409
  // plugin.builtin), though it takes a new version; an org row has no deployment disable
  // The platform default theme stays `all` and on (409 theme.platform_default): neither is offered,
  // the detail says why (roles everywhere: no refused actions)
  const pinned = c.builtin || opts.platformDefault === true;
  const canShow = shared && c.scope === "named" && !c.shownToOthers;
  const canScope = !pinned && (platform || shared || !isOrgRow(c));
  const canDisable = !pinned && !isOrgRow(c);
  const canUpload = platform && (c.kind === "skill" || c.kind === "agent_template");
  const actions: HeaderAction[] = [
    ...(canShow ? [showAction] : []),
    ...(canScope ? [scopeAction] : []),
    ...(canDisable ? [disableAction] : []),
    // a new version on its own: skills and agent templates (a theme comes with its plugin)
    ...(canUpload ? [uploadAction] : []),
  ];
  // The same actions as a card's ⋯ menu (ruling P4-17): 上传新版本 stays on the detail, and 停用
  // is the menu's destructive item, last. A running call disables its item (and the call guards
  // itself), so it never fires twice.
  const menu = buildComponentMenu({
    canShow,
    canScope,
    canDisable,
    disabled: c.disabled,
    showLabel: ts("show"),
    scopeLabel: t("actions.scope"),
    enableLabel: t("actions.enable"),
    disableLabel: t("actions.disable"),
    showPending: show.isPending,
    enablePending: enable.isPending,
    onShow,
    onScope: () => setOpen("scope"),
    onEnable,
    onDisable: () => setOpen("disable"),
  });
  const dialog = renderComponentActionDialog(open, c, orgId, close, opts.inList === true);
  return { actions: lockWhileRunning(actions), menu, dialog };
}

function parseOwner(raw: string | null): "all" | "platform" | "org" {
  return raw === "platform" || raw === "org" ? raw : "all";
}

/** The 全部 / 平台 / 组织创建 tabs of a component list, with their counts and filtered rows. */
export function useOwnerTabs(rows: PlatformComponent[] | null): {
  items: { id: string; label: string; count?: number; onSelect(): void }[];
  active: string;
  rows: PlatformComponent[] | null;
} {
  const t = useTranslations("adminComponents.tabs");
  const initial = parseOwner(useSearchParams().get("owner"));
  const [active, setActive] = useUrlParam("owner", initial, parseOwner, "all");
  const platform = rows?.filter(platformOwned) ?? null;
  const org = rows?.filter((c) => !platformOwned(c)) ?? null;
  const count = (r: PlatformComponent[] | null) => (r === null ? {} : { count: r.length });
  return {
    items: [
      { id: "all", label: t("all"), ...count(rows), onSelect: () => setActive("all") },
      {
        id: "platform",
        label: t("platform"),
        ...count(platform),
        onSelect: () => setActive("platform"),
      },
      { id: "org", label: t("org"), ...count(org), onSelect: () => setActive("org") },
    ],
    active,
    rows: { all: rows, platform, org }[active],
  };
}

/**
 * The All / Platform / Org-created owner choice of a template list, a `ListPage` `scope` (chips on
 * a compact window, a Segmented on a wide one), and the rows it leaves.
 */
export function useOwnerFilter(rows: PlatformComponent[] | null): {
  scope: ListScope;
  rows: PlatformComponent[] | null;
} {
  const t = useTranslations("adminComponents.tabs");
  const tabs = useOwnerTabs(rows);
  return {
    scope: {
      label: t("label"),
      value: tabs.active,
      onChange: (id) => tabs.items.find((i) => i.id === id)?.onSelect(),
      options: tabs.items.map(({ id, label, count }) => ({
        value: id,
        label,
        ...(count !== undefined ? { count } : {}),
      })),
    },
    rows: tabs.rows,
  };
}

/** The detail's notes: org-owned (and why it is not shared), disabled, plugin stopped, builtin. */
export function ComponentNotes({
  c,
  platformDefault = false,
}: {
  c: PlatformComponent;
  platformDefault?: boolean;
}) {
  const t = useTranslations("adminComponents.detail");
  const blocked = useShareBlockText()(c);
  return (
    <>
      {platformDefault && (
        <Text variant="prose" tone="muted">
          {t("platformDefaultNote")}
        </Text>
      )}
      {c.owner.kind === "org" && (
        <Text variant="prose" tone="muted">
          {t("orgOwnedNote", { org: c.owner.name })}
        </Text>
      )}
      {blocked !== null && <Text tone="warn">{blocked}</Text>}
      {c.builtin && (
        <Text variant="prose" tone="muted">
          {t("builtinNote")}
        </Text>
      )}
      {c.disabled && <Text tone="warn">{t("disabledNote")}</Text>}
      {c.pluginStopped && <Text tone="warn">{t("pluginStoppedNote")}</Text>}
    </>
  );
}
