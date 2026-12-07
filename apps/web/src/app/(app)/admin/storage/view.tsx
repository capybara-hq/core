"use client";

import {
  Callout,
  DetailPage,
  FormSection,
  ItemList,
  ItemListItem,
  KeyValue,
  LinkButton,
  StatusMark,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { ExtensionStatusMark } from "../../../../components/AdminExtensionParts";
import { NoAccess } from "../../../../components/NoAccess";
import { usePagePath } from "../../../../components/shell/path";
import { extensionLabel, labelLocale } from "../../../../lib/extension-label";
import { adminExtensionsQuery } from "../../../../lib/query/admin";
import { platformStorageQuery } from "../../../../lib/query/capability-admin";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useAdmin } from "../../../../lib/query/workspace";

export default function PlatformStorageView() {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <PlatformStorageRead />;
}

function PlatformStorageRead() {
  const t = useTranslations("platformCapability");
  const entry = useTranslations("capabilityEntry");
  const common = useTranslations("common");
  const locale = labelLocale(useLocale());
  const path = usePagePath("admin", { label: entry("storage") });
  const read = usePageQuery(platformStorageQuery());
  const extensions = usePageQuery(adminExtensionsQuery());
  const header = { path, title: entry("storage"), description: t("description.storage") };
  if (read.kind === "loading")
    return (
      <DetailPage header={header}>
        <FormSection id="store" title={t("providers")} loading={{ items: [{ lines: 2 }] }} />
      </DetailPage>
    );
  if (read.kind !== "ready") {
    const unavailable = read.kind === "error" && read.code === "storage.unavailable";
    return (
      <DetailPage header={header}>
        <FormSection id="store" title={t("providers")}>
          <Callout
            tone={unavailable ? "warn" : "fail"}
            {...(read.kind === "error"
              ? { action: { label: common("retry"), onSelect: read.retry } }
              : {})}
            {...(unavailable
              ? { actions: [{ label: entry("extensions"), href: "/admin/plugins/extensions" }] }
              : {})}
          >
            {t(unavailable ? "storage.unregistered" : "loadFailed")}
          </Callout>
        </FormSection>
      </DetailPage>
    );
  }
  const { extension, configurationHref } = read.data;
  const state =
    extensions.kind === "ready"
      ? extensions.data.extensions.find((row) => row.name === extension)
      : undefined;
  const name = extensionLabel(state ?? { name: extension }, locale);
  return (
    <DetailPage header={header}>
      <FormSection id="store" title={t("providers")}>
        <ItemList label={t("providers")}>
          <ItemListItem
            title={name}
            mark={{ text: name, image: state?.icon ?? null }}
            href={configurationHref}
            marks={<StatusMark status="success" label={t("storage.registered")} />}
            actions={
              <LinkButton density="dense" href={configurationHref}>
                {t("storage.configuration")}
              </LinkButton>
            }
          >
            <KeyValue
              rows={[
                {
                  k: t("storage.extensionState"),
                  v:
                    state === undefined ? (
                      t("storage.stateUnknown")
                    ) : (
                      <ExtensionStatusMark status={state.status} />
                    ),
                },
                { k: t("storage.backend"), v: t("storage.backendUnchecked") },
              ]}
            />
          </ItemListItem>
        </ItemList>
      </FormSection>
    </DetailPage>
  );
}
