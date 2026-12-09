"use client";

import { Callout, DetailPage, FormSection, ProviderList } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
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
  const status = useTranslations("admin.extensions.status");
  const locale = labelLocale(useLocale());
  const path = usePagePath("admin", { label: entry("storage") });
  const read = usePageQuery(platformStorageQuery());
  const extensions = usePageQuery(adminExtensionsQuery());
  const header = { path, title: entry("storage"), description: t("description.storage") };
  if (read.kind === "loading")
    return (
      <DetailPage header={header}>
        <FormSection id="store" title={t("providers")} loading={{ providers: 1 }} />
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
  const enabled = state?.status === "enabled";
  // One row of facts (provider list design 2026-12-10 §3.5): the extension's state, the
  // registration on the answering replica, the backend's connectivity; no switch (the active
  // store has no free toggle).
  return (
    <DetailPage header={header}>
      <FormSection id="store" title={t("providers")} flush>
        <ProviderList
          label={t("providers")}
          rows={[
            {
              id: extension,
              mark: { text: name, image: state?.icon ?? null },
              title: name,
              href: configurationHref,
              meta: [
                state === undefined
                  ? t("storage.extensionUnknown")
                  : enabled
                    ? t("storage.extensionEnabled")
                    : {
                        text: t("storage.extensionStatus", { status: status(state.status) }),
                        tone: "warn",
                      },
                t("storage.registered"),
                t("storage.backendUnchecked"),
              ],
              // the extension's state not known (its read failed): no state word to claim
              ...(state === undefined
                ? {}
                : {
                    state: enabled
                      ? { label: t("available") }
                      : { label: t("unavailable"), tone: "warn" as const },
                  }),
              actions: [{ label: t("storage.configuration"), href: configurationHref }],
            },
          ]}
        />
      </FormSection>
    </DetailPage>
  );
}
