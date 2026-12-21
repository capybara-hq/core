import { Callout, Stack, Text, versionLabel } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { StorageObservation } from "../../lib/admin-isolation";

export function PersonalModeNotice({ storage }: { storage: StorageObservation | undefined }) {
  const t = useTranslations("admin.overview.isolation");
  return (
    <Callout tone="warn">
      <Stack gap={4}>
        <Text>{t("personalModeTitle")}</Text>
        <Text variant="prose">{t("personalModeBody")}</Text>
        {storage && (
          <Text variant="prose" tone={storage.state === "verified" ? "ink" : "fail"}>
            {storage.state === "verified"
              ? t("storageVerified", { version: versionLabel(storage.version) })
              : t("storageUnavailable")}
          </Text>
        )}
      </Stack>
    </Callout>
  );
}
