"use client";

import {
  Button,
  DateTime,
  ItemList,
  ItemListItem,
  Skeleton,
  Stack,
  Subsection,
  Text,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { extensionOrgOverridesQuery } from "../lib/query/admin";
import { retryOnMountOf } from "../lib/query/client";
import { FormError } from "./form-error";

/**
 * The orgs holding their own copy of an extension's overridable config (spec A §5.7), on the
 * extension's Config tab: when each copy was made, which overridable fields differ from the
 * platform and whether each secret is configured, never a value. Read only: the org admin
 * controls a copy.
 */
export function ExtensionOrgCopies({
  name,
  variant = "guide",
  fields,
  spansSections = false,
}: {
  name: string;
  /** `divided`: a region of the extension's Sheet. */
  variant?: "guide" | "divided";
  /**
   * One capability section's top-level fields: each copy shows only its differences in them
   * (multi-capability extension pages spec §2).
   */
  fields?: readonly string[];
  /**
   * The extension's overridable fields span several sections: one line says a copy covers every
   * overridable field, so the section's list does not read as a copy of its fields alone.
   */
  spansSections?: boolean;
}) {
  // the only section with fields holds the whole copy: nothing is filtered out
  const within = (path: string) =>
    fields === undefined || !spansSections || fields.includes(path.split(".")[0] ?? path);
  const t = useTranslations("admin.extensions.orgCopies");
  const q = extensionOrgOverridesQuery(name);
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  let body: React.ReactNode;
  if (read.data === undefined) {
    body = read.error ? (
      <Stack gap={8}>
        <FormError message={t("loadFailed")} />
        <Stack direction="row">
          <Button density="dense" onClick={() => void read.refetch()}>
            {t("retry")}
          </Button>
        </Stack>
      </Stack>
    ) : (
      <Skeleton rows={2} />
    );
  } else if (read.data.length === 0) {
    body = <ItemList label={t("title")} empty={t("empty")} />;
  } else {
    body = (
      <ItemList label={t("title")}>
        {read.data.map((o) => {
          const differing = o.differing.filter(within);
          const secrets = o.secrets.filter((x) => within(x.path));
          return (
            <ItemListItem
              key={o.orgId}
              title={o.orgName}
              meta={[
                <Text key="since" variant="small" tone="muted">
                  {t("since")} <DateTime value={o.createdAt} />
                </Text>,
                <Text key="diff" variant="small">
                  {differing.length > 0
                    ? t("differing", { fields: differing.join(", ") })
                    : t("noDiff")}
                </Text>,
                ...secrets.map((s) => (
                  <Text key={s.path} variant="small" tone="muted">
                    {t(s.set ? "set" : "unset", { path: s.path })}
                  </Text>
                )),
              ]}
            />
          );
        })}
      </ItemList>
    );
  }
  return (
    <Subsection title={t("title")} description={t("hint")} variant={variant}>
      {body}
      {spansSections && (
        <Text variant="small" tone="muted">
          {t("spansSections")}
        </Text>
      )}
    </Subsection>
  );
}
