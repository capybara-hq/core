"use client";

import { Button, ItemList, ItemListItem, Subsection, Text } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import type { OrgOverrideView } from "../lib/extensions";
import { type ConfigNode, itemText, type ObjectNode } from "./config-form/model";

type DiffText = ReturnType<typeof useTranslations<"extensions.overrides">>;

function fieldAt(tree: ObjectNode, path: string) {
  let field: ConfigNode | undefined = tree;
  const labels = path.split(".").map((key) => {
    field =
      field?.kind === "object" ? field.children.find((child) => child.key === key) : undefined;
    return field?.label ?? key;
  });
  return { title: labels.join(" · "), field };
}

function optionLabel(field: ConfigNode | undefined, value: unknown) {
  return field?.kind === "scalar"
    ? field.options?.find((option) => option.value === value)?.label
    : undefined;
}

/** Summarize config values using the same localized field and option labels as the form. */
function formatValue(
  value: unknown,
  field: ConfigNode | undefined,
  t: DiffText,
  separator: string,
) {
  if (value === undefined || value === null) return t("notSet");
  const option = optionLabel(field, value);
  if (option !== undefined) return option;
  if (typeof value === "boolean") return t(value ? "yes" : "no");
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every((item) => typeof item === "string")) {
      const itemField = field?.kind === "array" ? field.item : undefined;
      return value.map((item) => optionLabel(itemField, item) ?? item).join(separator);
    }
    const names = value
      .map(
        (item) => itemText("{id}", item) || itemText("{name}", item) || itemText("{label}", item),
      )
      .filter(Boolean);
    const count = t("items", { count: value.length });
    return names.length > 0 ? t("itemsWithNames", { count, names: names.join(separator) }) : count;
  }
  if (typeof value === "object") return t("fields", { count: Object.keys(value).length });
  return String(value);
}

/** The org and platform values from the config view, with only a set/unset status for secrets. */
export function OrgOverrideDiff({
  view,
  tree,
  busy,
  onTake,
}: {
  view: OrgOverrideView;
  tree: ObjectNode;
  busy: boolean;
  onTake(path: string): void;
}) {
  const t = useTranslations("extensions.overrides");
  const separator = useLocale() === "zh" ? "、" : ", ";
  const fields = view.fields.filter((field) => field.secret || field.differs);
  return (
    <Subsection title={t("compare")} description={t("compareHint")}>
      {fields.length === 0 ? (
        <Text variant="prose" tone="muted">
          {t("same")}
        </Text>
      ) : (
        <ItemList label={t("compare")}>
          {fields.map((entry) => {
            const { title, field } = fieldAt(tree, entry.path);
            const show = (side: typeof entry.org) =>
              entry.secret
                ? t(side?.set === true ? "configured" : "unconfigured")
                : formatValue(side?.value, field, t, separator);
            return (
              <ItemListItem
                key={entry.path}
                title={title}
                {...(!entry.secret && entry.platform.value != null
                  ? {
                      actions: (
                        <Button density="dense" disabled={busy} onClick={() => onTake(entry.path)}>
                          {t("take")}
                        </Button>
                      ),
                    }
                  : {})}
                meta={[
                  <Text key="org" variant="small">
                    {t("orgValue", { value: show(entry.org) })}
                  </Text>,
                  <Text key="platform" variant="small" tone="muted">
                    {t("platformValue", { value: show(entry.platform) })}
                  </Text>,
                ]}
              />
            );
          })}
        </ItemList>
      )}
    </Subsection>
  );
}
