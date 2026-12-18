import { Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";

/** Keep each ID complete even on narrow screens. Names can be reused across enrollments. */
export function DeviceIdentity({
  orgId,
  deviceId,
  machineId,
  machineRole = "current",
}: {
  orgId: string;
  deviceId: string;
  machineId: string;
  /** `"predecessor"` labels the machine ID as the machine being replaced. */
  machineRole?: "current" | "predecessor";
}) {
  const t = useTranslations("deviceIdentity");
  return (
    <Stack gap={8}>
      {(
        [
          [t("orgId"), orgId],
          [t("deviceId"), deviceId],
          [machineRole === "predecessor" ? t("predecessorMachineId") : t("machineId"), machineId],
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
