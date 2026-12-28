"use client";

import { Button, Dialog, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { PermissionPreview } from "../../../lib/permissions";
import { fullAccessBody } from "./constants";

export function FullAccessDialog({
  askedPreview,
  deviceLabel,
  onCancel,
  onConfirm,
}: {
  askedPreview: PermissionPreview | null;
  deviceLabel: string | undefined;
  onCancel(): void;
  onConfirm(): void;
}) {
  const t = useTranslations("chat.permission");
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      title={
        askedPreview === null
          ? t("full.titleNoDevice")
          : t("full.title", { device: deviceLabel ?? "" })
      }
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            {t("full.cancel")}
          </Button>
          <Button variant="primary" onClick={onConfirm}>
            {t("full.confirm")}
          </Button>
        </>
      }
    >
      <Stack gap={8}>
        <Text variant="prose">
          {askedPreview === null ? t("full.bodyNoDevice") : fullAccessBody(askedPreview, t)}
        </Text>
        <Text variant="prose" tone="muted">
          {t("full.limits")}
        </Text>
      </Stack>
    </Dialog>
  );
}
