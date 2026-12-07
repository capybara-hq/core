"use client";

import type { ItemListRow } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { AdminProvider, OrgModelProvider } from "../lib/models";

export function useModelServiceStatus() {
  const t = useTranslations("models.serviceStatus");
  const te = useTranslations("extensions");
  return (provider: AdminProvider | OrgModelProvider): NonNullable<ItemListRow["status"]> => {
    if (provider.available === false) return { label: t("platformPaused"), tone: "accent" };
    switch (provider.status) {
      case "ok":
        return { label: t("modelCount", { count: provider.models.length }) };
      case "org_configured":
        return { label: t("orgConfigured") };
      case "needs_config":
        return { label: te("needsConfig"), tone: "accent" };
      case "error":
        return { label: t("connectionFailed"), tone: "fail" };
    }
  };
}
