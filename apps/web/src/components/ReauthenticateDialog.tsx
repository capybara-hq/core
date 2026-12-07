"use client";

import { Button, Dialog, Field, Input, Stack, Text } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useId, useRef, useState } from "react";
import { navigateBrowser } from "../lib/browser";
import { authSourcesQuery } from "../lib/query/auth";
import { useAppMutation } from "../lib/query/mutation";
import { startSsoReauthentication, verifyCurrentPassword } from "../lib/reauthentication";
import { useErrorMessage } from "../lib/use-error-message";
import { FormError } from "./form-error";

export function ReauthenticateDialog({
  methods,
  onClose,
  onVerified,
  prepareSsoReturn,
}: {
  methods: readonly string[];
  onClose(): void;
  onVerified(): void;
  prepareSsoReturn(): { returnTo: string; discard(): void };
}) {
  const t = useTranslations("reauthentication");
  const tc = useTranslations("common");
  const locale = useLocale();
  const errorMessage = useErrorMessage();
  const form = useId();
  const description = useId();
  const [password, setPassword] = useState("");
  const submittedPassword = useRef("");
  const [error, setError] = useState<string>();
  const [navigating, setNavigating] = useState(false);
  const supportsPassword = methods.includes("password");
  const providers = methods.filter((method) => method !== "password");
  const sources = useQuery({ ...authSourcesQuery(), enabled: providers.length > 0 });
  const verify = useAppMutation({
    fn: () => {
      const value = submittedPassword.current;
      submittedPassword.current = "";
      return verifyCurrentPassword(value);
    },
    invalidates: () => [],
  });
  const sso = useAppMutation({
    fn: ({ plugin, returnTo }: { plugin: string; returnTo: string }) =>
      startSsoReauthentication(plugin, returnTo),
    invalidates: () => [],
  });
  const busy = verify.isPending || sso.isPending || navigating;

  async function submitPassword() {
    if (busy || password === "") return;
    setError(undefined);
    submittedPassword.current = password;
    setPassword("");
    try {
      await verify.mutateAsync(undefined);
      onVerified();
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }

  async function submitSso(plugin: string) {
    if (busy) return;
    setError(undefined);
    let continuation: ReturnType<typeof prepareSsoReturn> | undefined;
    try {
      continuation = prepareSsoReturn();
      const { returnTo } = continuation;
      const { location } = await sso.mutateAsync({ plugin, returnTo });
      navigateBrowser(location);
      setNavigating(true);
    } catch (cause) {
      continuation?.discard();
      setError(errorMessage(cause));
    }
  }

  return (
    <Dialog
      open
      closeBlocked={busy}
      title={t("title")}
      describedBy={description}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {tc("cancel")}
          </Button>
          {supportsPassword && (
            <Button
              variant="primary"
              type="submit"
              form={form}
              disabled={busy || password === ""}
              loading={verify.isPending}
            >
              {t("verify")}
            </Button>
          )}
        </>
      }
    >
      <Stack gap={12}>
        <div id={description}>
          <Text tone="muted">{t("description")}</Text>
        </div>
        {methods.length === 0 && <Text>{t("unavailable")}</Text>}
        {supportsPassword && (
          <form
            id={form}
            method="post"
            onSubmit={(event) => {
              event.preventDefault();
              void submitPassword();
            }}
          >
            <Field label={t("password")}>
              <Input
                type="password"
                autoComplete="current-password"
                value={password}
                disabled={busy}
                maxLength={256}
                onChange={(event) => setPassword(event.target.value)}
              />
            </Field>
          </form>
        )}
        {providers.map((plugin) => {
          const label = sources.data?.find((source) => source.plugin === plugin)?.label;
          return (
            <Button
              key={plugin}
              variant={supportsPassword ? "secondary" : "primary"}
              disabled={busy}
              loading={sso.isPending && sso.variables?.plugin === plugin}
              onClick={() => void submitSso(plugin)}
            >
              {t("continueSso", { provider: label?.[locale === "zh" ? "zh" : "en"] ?? plugin })}
            </Button>
          );
        })}
        {error !== undefined && <FormError message={error} />}
      </Stack>
    </Dialog>
  );
}
