import { Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";

/** Keep each ID complete even on narrow screens. Names can be reused across enrollments. */
export function DeviceIdentity({
  orgId,
  deviceId,
  machineId,
}: {
  orgId: string;
  deviceId: string;
  machineId: string;
}) {
  const t = useTranslations("deviceLink");
  return (
    <Stack gap={8}>
      {(
        [
          [t("orgId"), orgId],
          [t("deviceId"), deviceId],
          [t("machineId"), machineId],
        ] as const
      ).map(([label, id]) => (
        <Stack key={label} gap={4}>
          <Text variant="small" tone="muted">
            {label}
          </Text>
          <Text pre>{id}</Text>
        </Stack>
      ))}
    </Stack>
  );
}
