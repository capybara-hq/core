"use client";

import { Button, Dialog, SecretReveal, Stack, Text, useToast } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ApiClientError, clientError } from "../lib/api";
import { type RevealCall, revealInitialPassword } from "../lib/approvals";
import { useAppMutation } from "../lib/query/mutation";
import { FormError } from "./form-error";
import { useDestructiveStepUp } from "./use-destructive-step-up";

const INITIAL_PASSWORD_OPERATION = "initial-password";

const conversationPath = (id: string) => `/chat/${encodeURIComponent(id)}`;

function readRevealCall(conversationId: string, target: string): RevealCall {
  const ids: unknown = JSON.parse(target);
  if (
    !Array.isArray(ids) ||
    ids.length !== 2 ||
    typeof ids[0] !== "string" ||
    ids[0].length === 0 ||
    typeof ids[1] !== "string" ||
    ids[1].length === 0
  ) {
    throw clientError("account.initial_password_unavailable");
  }
  return { conversationId, runId: ids[0], callId: ids[1] };
}

type ShownPassword = { login: string | null; password: string };

function useInitialPassword(orgId: string) {
  const [shown, setShown] = useState<ShownPassword | null>(null);
  const { mutateAsync, isPending } = useAppMutation({
    fn: async (call: RevealCall) => {
      const { login, password } = await revealInitialPassword(orgId, call);
      setShown({ login, password });
    },
    invalidates: () => [],
  });
  return { shown, clear: () => setShown(null), reveal: mutateAsync, isPending };
}

function InitialPasswordValue({ shown }: { shown: ShownPassword }) {
  const t = useTranslations("approval.initialPassword");
  return (
    <Stack gap={8}>
      <SecretReveal label={t("label", { login: shown.login ?? "" })} value={shown.password} />
      <Text variant="prose" tone="muted">
        {t("hint")}
      </Text>
    </Stack>
  );
}

/**
 * Under an `accounts.create` tool row, for the run's person: a button that reads
 * the account's generated initial password once (the kernel deletes it as it answers) and shows it
 * in a secret field. The password lives in the reveal UI state: never in the query or mutation cache,
 * the conversation or the tool result (Platform tool spec §14.5 item 2).
 */
export function InitialPasswordReveal({ orgId, call }: { orgId: string; call: RevealCall }) {
  const t = useTranslations("approval.initialPassword");
  const { shown, reveal, isPending } = useInitialPassword(orgId);
  const [error, setError] = useState<string>();
  // read already or expired (404): nothing left to show, so the button goes
  const [gone, setGone] = useState(false);
  const stepUp = useDestructiveStepUp({
    path: conversationPath(call.conversationId),
    operation: INITIAL_PASSWORD_OPERATION,
    orgId,
    resume: false,
    run: async (target) => {
      setError(undefined);
      await reveal(readRevealCall(call.conversationId, target));
    },
    onError: (message, cause) => {
      setError(message);
      if (cause instanceof ApiClientError && cause.status === 404) setGone(true);
    },
  });

  if (shown !== null) return <InitialPasswordValue shown={shown} />;
  return (
    <Stack gap={8} align="start">
      {!gone && (
        <Button
          onClick={() => void stepUp.submit(JSON.stringify([call.runId, call.callId]))}
          loading={isPending}
        >
          {t("show")}
        </Button>
      )}
      {error !== undefined && <FormError message={error} />}
      {stepUp.dialog}
    </Stack>
  );
}

/** The conversation route owns SSO returns even when the original call is outside the log window. */
export function InitialPasswordContinuation({
  orgId,
  conversationId,
}: {
  orgId: string;
  conversationId: string;
}) {
  const t = useTranslations("approval.initialPassword");
  const toast = useToast();
  const { shown, clear, reveal } = useInitialPassword(orgId);
  useDestructiveStepUp({
    path: conversationPath(conversationId),
    operation: INITIAL_PASSWORD_OPERATION,
    orgId,
    run: (target) => reveal(readRevealCall(conversationId, target)),
    onError: (message) => toast.error(message),
  });

  return shown === null ? null : (
    <Dialog
      open
      title={t("title")}
      footer={null}
      onOpenChange={(open) => {
        if (!open) clear();
      }}
    >
      <InitialPasswordValue shown={shown} />
    </Dialog>
  );
}
