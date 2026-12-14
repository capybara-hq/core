"use client";

import {
  Badge,
  CodeBlock,
  formatBytes,
  ItemList,
  ItemListItem,
  Stack,
  Text,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { Fragment } from "react";
import type { PackageWarning } from "../lib/admin-extensions";
import { labelLocale } from "../lib/extension-label";
import { type PermissionGroup, type PermissionItem, ROUTE_LIMITS } from "../lib/extensions";

/**
 * 插件权限审阅（只读）：后台安装确认页、插件详情的权限标签、组织插件设置与应用审阅共用（预检 F-T）。
 * 敏感判定全在内核（分组 `sensitive`、逐项 `entries[].sensitive` 与原因码），这里只渲染：
 *
 * - 按类别分组：one ItemList row per category (hairlines, never cards: the review sits in a card,
 *   a Sheet or a Dialog); only the 「敏感」 mark after a sensitive group's title is yellow (warn);
 *   its reasons are muted meta lines and its items the plain muted list in the row's body;
 * - network access lists declared destinations independently from raw egress.
 * - 给了 `added` / `removed`（升级、相对已批准快照）时列出新增（a sensitive one carries the mark and its
 *   reason）/ 减少的权限键；
 * - 给了 `warnings`（迁移里的破坏性语句、DO 块）时逐条列出，同样算敏感：the last row, its hint a warn
 *   line with the `circle-alert` icon, its body each statement's place and its (borderless) code;
 * - given `clientFiles` (the build's files, client extensions spec §5.4), the 客户端代码 row lists
 *   each file with its size and the total under the group's key; client components have their own
 *   row (界面组件), apart from views and embeds.
 */
export function PermissionReview({
  plugin,
  groups,
  added = [],
  removed = [],
  warnings = [],
  clientFiles,
}: {
  plugin: string;
  groups: PermissionGroup[];
  added?: PermissionItem[];
  removed?: string[];
  warnings?: PackageWarning[];
  /** The client build's files with their sizes (the `client` group's row lists them). */
  clientFiles?: { path: string; bytes: number }[];
}) {
  const t = useTranslations("extensions");
  const locale = labelLocale(useLocale());
  const label = (category: string) =>
    t.has(`category.${category}`) ? t(`category.${category}`) : category;
  function itemText(item: PermissionItem): string {
    switch (item.reason) {
      case "client_code":
        return t("review.clientItem");
      case "device_loopback_ports":
        return t("review.loopbackItem");
      case "device_site_access":
        return t("review.siteAccessItem");
      case "device_host_service":
        return t("review.hostServiceItem", { service: item.value.replace(/^host:/, "") });
      case "raw_egress":
        return item.purpose
          ? t("review.rawEgressPurpose", { purpose: item.purpose[locale] })
          : t("review.rawEgressItem");
      default:
        return item.value;
    }
  }
  const reasonText = (item: PermissionItem): string | null => {
    if (item.reason === undefined) return null;
    const key = `review.reason.${item.reason}`;
    return t.has(key) ? t(key) : item.reason;
  };
  /** 一组里敏感项的原因（去重，按出现顺序）。 */
  const reasonsOf = (g: PermissionGroup): string[] => [
    ...new Set(
      g.entries.flatMap((e) => {
        const r = e.sensitive ? reasonText(e) : null;
        return r === null ? [] : [r];
      }),
    ),
  ];
  return (
    <section aria-label={t("permissionsLabel", { plugin })}>
      <Stack gap={12}>
        {groups.length === 0 && <Text tone="muted">{t("review.none")}</Text>}
        {/* One row per category, split by hairlines, never a card (spec §6.33 "A review row"):
            the review sits in a card, a Sheet or a Dialog, which is the one box */}
        {(groups.length > 0 || warnings.length > 0) && (
          // The section is named "<plugin> 的权限"; the list inside it is just "权限" (no
          // duplicate accessible name).
          <ItemList label={t("permissions")}>
            {groups.map((g) => {
              const meta = [
                ...reasonsOf(g),
                ...(g.category === "network" ? [t("review.network")] : []),
              ];
              return (
                <ItemListItem
                  key={g.category}
                  title={label(g.category)}
                  {...(g.sensitive && { marks: <Badge tone="warn">{t("sensitive")}</Badge> })}
                  {...(meta.length > 0 && {
                    meta: meta.map((r) => (
                      <Text key={r} variant="small" tone="muted">
                        {r}
                      </Text>
                    )),
                  })}
                >
                  {g.entries.length > 0 && (
                    <Stack gap={4}>
                      {g.entries.map((e) => (
                        <Fragment key={e.value}>
                          <Text variant="small" tone="muted">
                            {`· ${itemText(e)}`}
                          </Text>
                          {e.emailVerifiedRequireAny && (
                            <EmailRule rule={e.emailVerifiedRequireAny} />
                          )}
                          {e.route && <RouteFacts route={e.route} />}
                        </Fragment>
                      ))}
                      {g.category === "client" && clientFiles !== undefined && (
                        <ClientFiles files={clientFiles} />
                      )}
                    </Stack>
                  )}
                </ItemListItem>
              );
            })}
            {/* The danger block: a row whose meta is a warn line, its body each statement's
                place and its code (borderless inside the box) */}
            {warnings.length > 0 && (
              <ItemListItem
                title={t("review.warnings")}
                marks={<Badge tone="warn">{t("sensitive")}</Badge>}
                meta={
                  <Text variant="small" tone="warn" icon="circle-alert">
                    {t("review.warningsHint")}
                  </Text>
                }
              >
                {warnings.map((w) => (
                  <Stack key={`${w.file}:${w.line}`} gap={4}>
                    <Text variant="small" tone="warn">
                      {`${t(`review.warning.${w.kind}`)} · ${t("review.at", { file: w.file, line: w.line })}`}
                    </Text>
                    <CodeBlock language="sql" text={w.statement} />
                  </Stack>
                ))}
              </ItemListItem>
            )}
          </ItemList>
        )}
        {(added.length > 0 || removed.length > 0) && (
          <Stack gap={8}>
            {added.length > 0 && (
              <Stack gap={4}>
                <Text variant="small" tone="muted">
                  {t("review.added")}
                </Text>
                {added.map((a) => {
                  const r = a.sensitive ? reasonText(a) : null;
                  return (
                    <Stack key={a.value} direction="row" gap={8} align="center">
                      <Text variant="small">
                        {r === null ? `+ ${a.value}` : `+ ${a.value} · ${r}`}
                      </Text>
                      {a.sensitive && <Badge tone="warn">{t("sensitive")}</Badge>}
                    </Stack>
                  );
                })}
              </Stack>
            )}
            {removed.length > 0 && (
              <Stack gap={4}>
                <Text variant="small" tone="muted">
                  {t("review.removed")}
                </Text>
                {removed.map((k) => (
                  <Text key={k} variant="small" tone="muted">
                    {k}
                  </Text>
                ))}
              </Stack>
            )}
          </Stack>
        )}
      </Stack>
    </section>
  );
}

/**
 * The reviewed conditions of an identity policy's `emailVerifiedRequireAny` (the kernel sends them
 * on the identity exchange entry): the super admin approves this rule, so each condition is shown.
 */
function EmailRule({ rule }: { rule: NonNullable<PermissionItem["emailVerifiedRequireAny"]> }) {
  const t = useTranslations("extensions.review");
  const separator = useLocale().startsWith("zh") ? "、" : ", ";
  return (
    <>
      <Text variant="small" tone="muted">
        {t("emailRule")}
      </Text>
      {rule.map((condition) => {
        const text =
          "claimPresent" in condition
            ? t("emailRuleClaim", { claim: condition.claimPresent })
            : t("emailRuleDomain", { domains: condition.emailDomain.join(separator) });
        return (
          <Text key={text} variant="small" tone="muted">
            {text}
          </Text>
        );
      })}
    </>
  );
}

/**
 * What the kernel enforces on a route besides its access (plan task 3.2c): the embed pages that
 * may call it, its response mode, extra request headers and declared limits. Bound to the reviewed
 * revision; shown so the reviewer sees them, though changing them needs no approval of its own.
 */
function RouteFacts({ route }: { route: NonNullable<PermissionItem["route"]> }) {
  const t = useTranslations("extensions.review");
  const separator = useLocale().startsWith("zh") ? "、" : ", ";
  const limits = ROUTE_LIMITS.flatMap((name) => {
    const value = route.limits?.[name];
    if (value === undefined) return [];
    const shown =
      name === "requestBytes" || name === "responseBytes" || name === "messageBytes"
        ? formatBytes(value)
        : String(value);
    return [t(`routeLimit.${name}`, { value: shown })];
  });
  const mode = (m: string) =>
    m === "stream" || m === "websocket" ? t(`routeResponse.${m}`) : t("routeResponse.unary");
  const changed = route.responseChanged;
  const lines = [
    ...(route.surfaces ? [t("routeSurfaces", { surfaces: route.surfaces.join(separator) })] : []),
    ...(route.response && !changed ? [t(`routeResponse.${route.response}`)] : []),
    ...(route.headers ? [t("routeHeaders", { headers: route.headers.join(separator) })] : []),
    ...(limits.length > 0 ? [t("routeLimits", { limits: limits.join(separator) })] : []),
  ];
  return (
    <>
      {changed && (
        // a changed response mode is no new permission, but the reviewer should see it
        <Stack direction="row" gap={4} align="center">
          <Badge tone="warn">{t("routeResponseChangedMark")}</Badge>
          <Text variant="small">
            {t("routeResponseChanged", {
              from: mode(changed.from),
              to: mode(route.response ?? "unary"),
            })}
          </Text>
        </Stack>
      )}
      {lines.map((line) => (
        <Text key={line} variant="small" tone="muted">
          {line}
        </Text>
      ))}
    </>
  );
}

/** The files of a client build with their sizes and the total. */
export function ClientFiles({ files }: { files: { path: string; bytes: number }[] }) {
  const t = useTranslations("extensions.review");
  const total = files.reduce((n, f) => n + f.bytes, 0);
  return (
    <>
      {files.map((f) => (
        <Text key={f.path} variant="small" tone="muted">
          {`· ${f.path} · ${formatBytes(f.bytes)}`}
        </Text>
      ))}
      <Text variant="small" tone="muted">
        {t("clientTotal", { files: files.length, size: formatBytes(total) })}
      </Text>
    </>
  );
}
