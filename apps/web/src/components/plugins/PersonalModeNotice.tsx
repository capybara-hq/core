import { Callout, Stack, Text, versionLabel } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { StorageObservation } from "../../lib/admin-isolation";

export function PersonalModeNotice({
  storage,
  review = false,
}: {
  storage: StorageObservation | undefined;
  review?: boolean;
}) {
  const t = useTranslations("admin.overview.isolation");
  return (
    <Callout tone="warn">
      <Stack gap={4}>
        <Text>{t("personalModeTitle")}</Text>
        <Text variant="prose">{t("personalModeBody")}</Text>
        {storage && (
          <Text variant="prose" tone={storage.state === "unavailable" ? "fail" : "ink"}>
            {storage.state === "verified"
              ? t("storageVerified", { version: versionLabel(storage.version) })
              : t(storage.state === "unavailable" ? "storageUnavailable" : "storageUnverified")}
          </Text>
        )}
        {review && storage && <Text variant="prose">{t("storageBoundary")}</Text>}
      </Stack>
    </Callout>
  );
}
