"use client";

import { Button, Skeleton, Stack, Subsection } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect } from "react";
import { configPoints, pointName, sectionIdOf } from "../../lib/capability-sections";
import { capabilityOfPoint } from "../../lib/extension-capabilities";
import { extensionChangeKeys } from "../../lib/query/admin";
import { keys } from "../../lib/query/keys";
import { type DeploymentConfigParts, useDeploymentConfig } from "../ExtensionDeploymentConfig";
import { useCapabilityLabel } from "../ExtensionTabs";
import { FormError } from "../form-error";
import {
  type CapabilityContext,
  CapabilityFields,
  CapabilityFrame,
  CapabilityGuides,
  type CapabilityParts,
} from "./capability-frame";
import { CAPABILITY_PANELS } from "./capability-panels";

export type { CapabilityContext, CapabilityParts };

/**
 * One capability of an extension (multi-capability extension pages spec §1, §4): the section of
 * platform extension page that holds what the capability does and who owns its settings, its
 * kernel-owned state (`CAPABILITY_PANELS`), its own deployment fields with their own save, its
 * setup guides, and where it is used or managed. The same parts draw the capability's Sheet (`useCapabilityConfig`
 * with `sheet`: the 登录 Sheet on 部署设置, the model service Sheet on 模型), so the page and the
 * Sheet never drift.
 *
 * Section ids: `capability-<point name>` (`capability-identity-source`), `capability-config`.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */

/** The section's title (渠道, 登录, 通讯录, 模型服务, 配置; another point by its name). (english-comments-ok: zh UI label) */
export function useCapabilityTitle(): (groupId: string) => string {
  const t = useTranslations("extensionCapability.title");
  const capabilityLabel = useCapabilityLabel();
  return (id) => {
    if (id === "config") return t(id);
    const name = pointName(id);
    return t.has(name) ? t(name) : capabilityLabel(capabilityOfPoint(id));
  };
}

/** Capability names as one list in the reader's language (`A, B and C`; zh joins with its own marks). */
export function useCapabilityList(): (names: readonly string[]) => string {
  const locale = useLocale() === "zh" ? "zh" : "en";
  return (names) =>
    new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(names);
}

/**
 * The section's sentence: what the capability does, then who owns its settings once, when every
 * field drawn has one level (仅平台 / 组织可覆盖). 配置 names the capabilities that read its fields
 * (their hints, else every point the extension provides), or says they are the extension's
 * settings when it provides no point.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export function useCapabilityDescription(): (
  ctx: Pick<CapabilityContext, "group" | "schema" | "label"> & { provides: readonly string[] },
  level: DeploymentConfigParts["level"],
) => string {
  const t = useTranslations("extensionCapability");
  const title = useCapabilityTitle();
  const list = useCapabilityList();
  return ({ group, schema, label, provides }, level) => {
    const id = group.id;
    let description: string;
    if (id === "config") {
      const hinted = configPoints(schema, group.fields);
      const points = hinted.length > 0 ? hinted : provides;
      description =
        points.length > 0
          ? t("description.config", { capabilities: list(points.map(title)) })
          : t("description.configNone");
    } else {
      const name = pointName(id);
      description = t.has(`description.${name}`)
        ? t(`description.${name}`, { name: label })
        : t("description.other", { point: title(id) });
    }
    if (level === null) return description;
    return t("join", { description, level: t(`level.${level}`) });
  };
}

/**
 * The org tab's sentence of a section: what the capability does for the org (the platform owns
 * a login entirely; a directory adds and removes the org's members).
 */
export function useOrgCapabilityDescription(): (
  ctx: Pick<CapabilityContext, "group" | "schema" | "label"> & { provides: readonly string[] },
) => string {
  const t = useTranslations("extensionCapability");
  const describe = useCapabilityDescription();
  return (ctx) => {
    const name = pointName(ctx.group.id);
    return t.has(`orgDescription.${name}`)
      ? t(`orgDescription.${name}`, { name: ctx.label })
      : describe(ctx, null);
  };
}

/** The title of the section that draws a top-level key (a save's issues on other sections). */
export function sectionOfIn(
  groups: readonly { id: string; fields: readonly string[] }[],
  titleOf: (groupId: string) => string,
): (key: string) => string | undefined {
  return (key) => {
    const g = groups.find((x) => x.fields.includes(key));
    return g === undefined ? undefined : titleOf(g.id);
  };
}

/** The section's deployment fields, their save, and what a save invalidates. */
export function useCapabilityConfig(
  ctx: CapabilityContext,
  opts: { sheet?: boolean } = {},
): DeploymentConfigParts {
  const qc = useQueryClient();
  const titleOf = useCapabilityTitle();
  const { extension: p, group, groups } = ctx;
  // A directory merges the org copies into its per-org sync rows (spec §2)
  const directory = pointName(group.id) === "directory";
  // A Sheet whose capability holds every field draws the whole config (with 清空配置 beside its (english-comments-ok: zh UI label)
  // save, as the page's 运行状态 offers it) (english-comments-ok: zh UI label)
  const all =
    opts.sheet === true &&
    groups.length > 0 &&
    groups.every((g) => g === group || g.fields.length === 0);
  return useDeploymentConfig({
    name: p.name,
    drainSeconds: ctx.drainSeconds,
    pending: p.status === "pending_config",
    enabled: p.configurable && group.fields.length > 0,
    sheet: opts.sheet === true,
    ...(!all && { fields: group.fields, sectionOf: sectionOfIn(groups, titleOf) }),
    noCopies: directory,
    copiesSpanSections: groups.filter((g) => g.fields.length > 0).length > 1,
    // A save changes the extension's state, the org's readiness, the platform guide checks and
    // the login methods (an identity source may start or stop waiting for its config).
    onChanged: () => {
      for (const queryKey of [
        ...(p.name === "device-e2b" ? [keys.deployment().e2bTemplate()] : []),
        keys.deployment().extensions(),
        keys.deployment().catalog(),
        keys.deployment().adminModels(),
        ...extensionChangeKeys(ctx.orgId),
        keys.deployment().deploymentChecksOf(p.name),
        keys.deployment().loginSources(),
      ])
        void qc.invalidateQueries({ queryKey });
    },
  });
}

/**
 * The page section of one capability: its panel when the point has one, else the generic body
 * (the fields, then the org copies). Unsaved edits report through `onDirty` (the tab's leave
 * guard watches every section).
 */
export function ExtensionCapabilitySection({
  onDirty,
  ...ctx
}: CapabilityContext & {
  onDirty(sectionId: string, dirty: boolean): void;
}) {
  const config = useCapabilityConfig(ctx);
  const titleOf = useCapabilityTitle();
  const describe = useCapabilityDescription();
  const id = sectionIdOf(ctx.group.id);
  const dirty = config.dirty;
  useEffect(() => onDirty(id, dirty), [id, dirty, onDirty]);
  // leaving the tab takes its edits along: the guard has nothing left to hold
  useEffect(() => () => onDirty(id, false), [id, onDirty]);
  const parts: CapabilityParts = {
    ...ctx,
    config,
    title: titleOf(ctx.group.id),
    description: describe({ ...ctx, provides: ctx.extension.provides }, config.level),
  };
  const Panel = CAPABILITY_PANELS[pointName(ctx.group.id)]?.platform ?? GenericSection;
  return <Panel {...parts} />;
}

/** A section without a panel (a model provider, 配置, a point the web does not know). (english-comments-ok: zh UI label) */
function GenericSection(parts: CapabilityParts) {
  return (
    <CapabilityFrame parts={parts}>
      <CapabilityFields config={parts.config} />
      {parts.config.copies}
      <CapabilityGuides guides={parts.guides} extension={parts.extension.name} />
    </CapabilityFrame>
  );
}

/**
 * The generic Sheet body of a capability (the model service Sheet): the notice, the fields as a
 * divided region, the org copies; the save goes in the Sheet's footer.
 */
export function CapabilitySheetBody({
  config,
  title,
}: {
  config: DeploymentConfigParts;
  title: string;
}) {
  return (
    <>
      {config.notice}
      {config.form !== null && (
        <Subsection title={title} variant="divided">
          {config.form}
        </Subsection>
      )}
      {config.copies}
    </>
  );
}

/**
 * A Sheet's fields while the deployment config is not read yet: a skeleton, or the failure with
 * 重试 (the Sheet groups its fields by the config's schema, so nothing else can draw before it).
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export function ConfigReadState({ failed, retry }: { failed: boolean; retry(): void }) {
  const t = useTranslations("admin.extensions");
  if (!failed) return <Skeleton rows={4} />;
  return (
    <Stack gap={8}>
      <FormError message={t("loadFailed")} />
      <Stack direction="row">
        <Button density="dense" onClick={retry}>
          {t("retry")}
        </Button>
      </Stack>
    </Stack>
  );
}
