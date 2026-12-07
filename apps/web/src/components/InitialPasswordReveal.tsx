"use client";

import { Button, SecretReveal, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ApiClientError } from "../lib/api";
import { type RevealCall, revealInitialPassword } from "../lib/approvals";
import { useAppMutation } from "../lib/query/mutation";
import { FormError } from "./form-error";
import { useDestructiveStepUp } from "./use-destructive-step-up";

/**
 * Under an `accounts.create` tool row, for the run's person: a button that reads
 * the account's generated initial password once (the kernel deletes it as it answers) and shows it
 * in a secret field. The password lives only in this component's state: never in the query cache,
 * the conversation or the tool result (Platform tool spec §14.5 item 2).
 */
export function InitialPasswordReveal({ orgId, call }: { orgId: string; call: RevealCall }) {
  const t = useTranslations("approval.initialPassword");
  const [shown, setShown] = useState<{ login: string | null; password: string } | null>(null);
  const [error, setError] = useState<string>();
  // read already or expired (404): nothing left to show, so the button goes
  const [gone, setGone] = useState(false);
  // nothing cached reads the password: there is nothing to invalidate
  const { mutateAsync, isPending } = useAppMutation({
    fn: () => revealInitialPassword(orgId, call),
    invalidates: () => [],
  });

  const stepUp = useDestructiveStepUp({
    path: `/chat/${encodeURIComponent(call.conversationId)}`,
    operation: JSON.stringify(["initial-password", call.conversationId, call.runId, call.callId]),
    orgId,
    run: async () => {
      setError(undefined);
      const r = await mutateAsync();
      setShown({ login: r.login, password: r.password });
    },
    onError: (message, cause) => {
      setError(message);
      if (cause instanceof ApiClientError && cause.status === 404) setGone(true);
    },
  });

  if (shown !== null) {
    return (
      <Stack gap={8}>
        <SecretReveal label={t("label", { login: shown.login ?? "" })} value={shown.password} />
        <Text variant="prose" tone="muted">
          {t("hint")}
        </Text>
      </Stack>
    );
  }
  return (
    <Stack gap={8} align="start">
      {!gone && (
        <Button onClick={() => void stepUp.submit(call.callId)} loading={isPending}>
          {t("show")}
        </Button>
      )}
      {error !== undefined && <FormError message={error} />}
      {stepUp.dialog}
    </Stack>
  );
}
