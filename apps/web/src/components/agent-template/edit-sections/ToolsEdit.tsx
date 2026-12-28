"use client";

import {
  FormSection,
  Stack,
  Subsection,
  Text,
  ToolPolicyList,
  type ToolPolicyRow,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import {
  BUILTIN_TOOLS,
  IMAGE_TOOL_PURPOSE,
  type TightenedPolicy,
  WEB_TOOL_POINTS,
} from "../../../lib/agents";
import { labelLocale } from "../../../lib/extension-label";
import { availableExtensionPointsQuery, extensionToolsQuery } from "../../../lib/query/agents";
import { retryOnMountOf } from "../../../lib/query/client";
import { purposeAvailabilityQuery } from "../../../lib/query/settings";
import {
  extensionToolKey,
  parseToolKey,
  toolDisplayName,
  toolTooltip,
} from "../../../lib/tool-key";
import { sameJson } from "../../agent/definition-parts";
import { useSectionDraft } from "../../agent/useSectionDraft";
import { useTemplatePage, useTemplateSave, withDefinition } from "../frame";
import { useToolName } from "../labels";
import { EditFrame } from "./shared";

/**
 * Tools (tools default-on spec §9): an agent created from the template has every tool the org
 * offers, so every checkbox means on / off and starts checked; unchecking writes the key to the
 * template's `disallowedTools`. Rows are the builtins, the tools of the extensions enabled in the
 * org (by group), and any other key the template turns off (kept unticked; ticking drops it), each
 * with its tightened policy (`ToolPolicyList`). A save never writes the old `tools` allowlist.
 */
export function ToolsEdit() {
  const t = useTranslations("agents.templatePage");
  const tf = useTranslations("agents.form");
  const lang = labelLocale(useLocale());
  const { orgId, template, definition } = useTemplatePage();
  const toolName = useToolName();
  const save = useTemplateSave();
  const extQ = extensionToolsQuery(orgId);
  const ext = useQuery({ ...extQ, retryOnMount: retryOnMountOf(extQ.queryKey) });
  const pointsQ = availableExtensionPointsQuery(orgId);
  const points = useQuery({ ...pointsQ, retryOnMount: retryOnMountOf(pointsQ.queryKey) });
  const availQ = purposeAvailabilityQuery(orgId);
  const avail = useQuery({ ...availQ, retryOnMount: retryOnMountOf(availQ.queryKey) });
  const imageMapped =
    avail.data?.purposes.find((p) => p.purpose === IMAGE_TOOL_PURPOSE)?.available === true;
  const saved = {
    off: definition.disallowedTools ?? [],
    policies: definition.toolPolicies ?? {},
  };
  const draft = useSectionDraft(saved);
  const d = draft.draft;
  const available = new Set(
    (points.data?.points ?? []).filter((p) => p.available).map((p) => p.point),
  );
  const builtins = BUILTIN_TOOLS.filter((name) => {
    if (name === "GenerateImage") return imageMapped || saved.off.includes(name);
    const point = WEB_TOOL_POINTS[name];
    return point === undefined || available.has(point) || saved.off.includes(name);
  });
  const groups = (ext.data?.extensions ?? []).map((e) => ({
    plugin: e.plugin,
    name: e.displayName[lang],
    tools: e.tools.map((x) => ({
      key: extensionToolKey(e.plugin, x.name),
      label: toolDisplayName(x),
      tooltip: toolTooltip(x),
      switchedOff: x.switchedOff,
    })),
  }));
  const listed = new Set<string>([
    ...builtins,
    ...groups.flatMap((g) => g.tools.map((x) => x.key)),
  ]);
  // keys the template turns off that this org does not list (another org's extension, a
  // connector key): kept off; ticking one drops it from the template
  const others = [...new Set([...saved.off, ...d.off])].filter((k) => !listed.has(k));
  const check = (keys: string[], on: boolean) => {
    save.begin();
    draft.set((cur) => ({
      ...cur,
      off: on ? cur.off.filter((x) => !keys.includes(x)) : [...new Set([...cur.off, ...keys])],
    }));
  };
  const setPolicy = (key: string, v: string) => {
    save.begin();
    draft.set((cur) => {
      const policies = { ...cur.policies };
      if (v === "") delete policies[key];
      else policies[key] = v as TightenedPolicy;
      return { ...cur, policies };
    });
  };
  const policyOptions = [
    { value: "", label: tf("policy.default") },
    { value: "ask", label: tf("policy.ask") },
    { value: "deny", label: tf("policy.deny") },
  ];
  /** A row: its display name, the key (and description) as the hover text of a non-builtin. */
  const row = (key: string, label: string, note?: string, tooltip?: string): ToolPolicyRow => {
    const checked = !d.off.includes(key);
    return {
      id: key,
      label,
      ...(tooltip !== undefined ? { tooltip } : {}),
      checked,
      policy: checked ? (d.policies[key] ?? "") : "",
      ...(note !== undefined && checked ? { note: { text: note, tone: "warn" as const } } : {}),
    };
  };
  const list = (label: string, rows: ToolPolicyRow[]) => (
    <ToolPolicyList
      label={label}
      policyOptions={policyOptions}
      disabled={save.pending}
      rows={rows}
      onCheck={(key, on) => check([key], on)}
      onCheckAll={(keys, on) => check(keys, on)}
      onPolicy={setPolicy}
    />
  );
  const unsaved = [
    !sameJson([...d.off].sort(), [...saved.off].sort()),
    !sameJson(d.policies, saved.policies),
  ].filter(Boolean).length;

  async function onSave() {
    if (save.pending) return;
    const off = [...new Set(d.off)];
    const r = await save.send(
      withDefinition(template, {
        // tools default-on: no allowlist; the template turns off what is unticked
        tools: undefined,
        disallowedTools:
          off.length === 0 && definition.disallowedTools === undefined ? undefined : off,
        // a policy stays with its tool, on or off
        toolPolicies:
          Object.keys(d.policies).length === 0 && definition.toolPolicies === undefined
            ? undefined
            : d.policies,
      }),
    );
    if (r.saved) draft.reset();
  }

  return (
    <EditFrame
      save={save}
      unsaved={unsaved}
      errors={0}
      onSave={() => void onSave()}
      onDiscard={draft.reset}
    >
      <FormSection id="tools" title={t("sections.tools")} description={t("tools.hint")}>
        <Subsection variant="divided" title={tf("builtinLabel")}>
          {list(
            tf("builtinLabel"),
            builtins.map((name) => row(name, tf(`builtin.${name}`))),
          )}
        </Subsection>
        <Subsection variant="divided" title={tf("extensionToolsLabel")}>
          {groups.length === 0 && ext.data !== undefined ? (
            <Text variant="small" tone="faint">
              {tf("noExtensionTools")}
            </Text>
          ) : null}
          {ext.isError ? (
            <Text variant="small" tone="faint">
              {tf("extensionToolsUnreadable")}
            </Text>
          ) : null}
          {groups.map((g) => (
            <Stack key={g.plugin} gap={4}>
              <Text variant="small">{g.name}</Text>
              {list(
                g.name,
                g.tools.map((x) =>
                  row(
                    x.key,
                    x.label,
                    x.switchedOff ? tf("extensionToolOffInOrg") : undefined,
                    x.tooltip,
                  ),
                ),
              )}
            </Stack>
          ))}
        </Subsection>
        {others.length > 0 ? (
          <Subsection variant="divided" title={t("tools.others")}>
            {list(
              t("tools.others"),
              others.map((key) =>
                parseToolKey(key)?.kind === "builtin"
                  ? row(key, toolName(key))
                  : row(
                      key,
                      t("tools.unavailable", { tool: toolName(key) }),
                      undefined,
                      toolTooltip({ key }),
                    ),
              ),
            )}
            <Text variant="small" tone="faint">
              {t("tools.othersHint")}
            </Text>
          </Subsection>
        ) : null}
      </FormSection>
    </EditFrame>
  );
}
