"use client";
import { Button, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

// Waiting can reveal an action. It cannot authorize a probe or prove a restart.
export function RestartRetry({
  busy,
  onRetry,
  immediate = false,
}: {
  immediate?: boolean;
  busy: boolean;
  onRetry(): void;
}) {
  const t = useTranslations("devices.restartFlow");
  const [delayed, setDelayed] = useState(immediate);
  useEffect(() => {
    if (busy || delayed) return;
    const timer = window.setTimeout(() => setDelayed(true), 15000);
    return () => window.clearTimeout(timer);
  }, [busy, delayed]);
  if (!delayed) return null;
  return (
    <Stack gap={8}>
      {!immediate && (
        <div role="status">
          <Text variant="small" tone="muted">
            {t("noEvidence")}
          </Text>
        </div>
      )}
      <Button
        disabled={busy}
        onClick={() => {
          setDelayed(false);
          onRetry();
        }}
      >
        {t("retryEvidence")}
      </Button>
    </Stack>
  );
}
