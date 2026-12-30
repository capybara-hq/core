"use client";

import { Button, Checkbox, Dialog, Stack, Text, useNow } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

type Props = {
  review: {
    reviewId: string;
    deadline: number;
    deviceId: string;
    deviceName: string;
    service: string;
    conversations: readonly { id: string; title: string | null }[];
  };
  serviceName(service: string): string;
  onConfirm(reviewId: string): void;
  onCancel(reviewId: string): void;
};

// The owner must acknowledge exactly the review displayed, even when a
// refresh preserves the opaque ID but replaces the visible conversation list.
export function RestartReviewDialog(props: Props) {
  const serviceLabel = props.serviceName(props.review.service);
  return (
    <Review
      key={JSON.stringify([props.review, serviceLabel])}
      {...props}
      serviceLabel={serviceLabel}
    />
  );
}

function Review({ review, onConfirm, onCancel, serviceLabel }: Props & { serviceLabel: string }) {
  const t = useTranslations("devices.restartReview");
  const [checked, setChecked] = useState(false);
  const [closed, setClosed] = useState(false);
  const decided = useRef(false);
  const now = useNow(1000);
  const { reviewId, deadline, deviceName, deviceId, service, conversations } = review;
  const valid =
    service === "local-agents.agents" &&
    !!serviceLabel.trim() &&
    !!deviceId &&
    !!deviceName.trim() &&
    !!reviewId &&
    conversations.length > 0 &&
    Number.isSafeInteger(deadline) &&
    now < deadline;
  useEffect(() => {
    if (!valid && !decided.current) {
      decided.current = true;
      setClosed(true);
      onCancel(reviewId);
    }
  }, [valid, onCancel, reviewId]);
  function decide(confirm: boolean) {
    if (decided.current) return;
    decided.current = true;
    setClosed(true);
    if (confirm && checked && valid && Date.now() < deadline) onConfirm(reviewId);
    else onCancel(reviewId);
  }
  if (closed || !valid) return null;
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  const rows = conversations.map(({ id, title }) => {
    const label = title?.trim() || t("untitled");
    const normalized = label.normalize().replace(/\s+/gu, " ");
    if (seen.has(normalized)) ambiguous.add(normalized);
    seen.add(normalized);
    return { id, label, normalized };
  });
  return (
    <Dialog
      open
      initialFocus="cancel"
      onOpenChange={(open) => {
        if (!open) decide(false);
      }}
      title={t("title")}
      footer={
        <>
          <Button variant="ghost" onClick={() => decide(false)}>
            {t("cancel")}
          </Button>
          <Button variant="primary" disabled={!checked} onClick={() => decide(true)}>
            {t("confirm")}
          </Button>
        </>
      }
    >
      <Stack gap={16}>
        <Stack gap={8}>
          <Text variant="small" tone="muted" pre>
            {t("device", { name: deviceName, service: serviceLabel })}
          </Text>
          <Text variant="small" tone="muted" pre>
            {deviceId}
          </Text>
        </Stack>
        <Text variant="prose">{t("effect", { count: conversations.length })}</Text>
        <Stack gap={8}>
          {rows.map(({ id, label, normalized }) => (
            <Stack gap={4} key={id}>
              <Text pre>{label}</Text>
              {ambiguous.has(normalized) && (
                <Text variant="small" tone="muted" pre>
                  {id}
                </Text>
              )}
            </Stack>
          ))}
        </Stack>
        <Text variant="prose">{t("limitation")}</Text>
        <Checkbox checked={checked} onChange={setChecked} label={t("acknowledge")} />
      </Stack>
    </Dialog>
  );
}
