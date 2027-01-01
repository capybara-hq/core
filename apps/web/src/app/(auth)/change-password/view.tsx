"use client";

import { AuthPage, Button, Field, Input, Stack } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type FormEvent, useLayoutEffect, useRef, useState } from "react";
import { FormError } from "../../../components/form-error";
import { navigateBrowser } from "../../../lib/browser";
import { usePreferences } from "../../../lib/preferences";
import { useAppMutation } from "../../../lib/query/mutation";
import { resetSession } from "../../../lib/query/workspace";
import { HOME_PATH } from "../../../lib/routes";
import { changePassword } from "../../../lib/session";
import { useErrorMessage } from "../../../lib/use-error-message";

/** The kernel's lower bound of a password (`validatePassword`). */
const MIN_LENGTH = 12;

/**
 * `/change-password` (AuthPage): the initial password, the new one twice. Saved, the cache is
 * dropped (the session read still says a change is due) and home loads as a new document.
 */
export default function ChangePasswordView() {
  const t = useTranslations("changePassword");
  const qc = useQueryClient();
  const preferences = usePreferences();
  const errorMessage = useErrorMessage();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const keyboardSubmit = useRef<HTMLButtonElement | null>(null);

  // The inline error can push the focused button below a short viewport.
  useLayoutEffect(() => {
    if (pending) {
      if (!keyboardSubmit.current) return;
      // A deliberate interaction supersedes the original focus, even if it ends on the body.
      const cancel = () => {
        keyboardSubmit.current = null;
      };
      document.addEventListener("focusin", cancel, true);
      document.addEventListener("pointerdown", cancel, true);
      return () => {
        document.removeEventListener("focusin", cancel, true);
        document.removeEventListener("pointerdown", cancel, true);
      };
    }
    const button = keyboardSubmit.current;
    keyboardSubmit.current = null;
    if (error === undefined || !button) return;
    // The busy button is disabled during a save. Restore only focus lost to the document.
    if (document.activeElement === document.body) button.focus({ preventScroll: true });
    if (button !== document.activeElement) return;
    const rect = button.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > window.innerHeight) {
      button.scrollIntoView({ block: "nearest" });
    }
  }, [error, pending]);

  // the page loads a new document afterwards: nothing to invalidate
  const { mutateAsync } = useAppMutation({
    fn: (v: { current: string; next: string }) => changePassword(v.current, v.next),
    invalidates: () => [],
  });

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (next.length < MIN_LENGTH) return setError(t("tooShort"));
    if (next !== again) return setError(t("mismatch"));
    setPending(true);
    setError(undefined);
    try {
      await mutateAsync({ current, next });
    } catch (err) {
      setError(errorMessage(err));
      setPending(false);
      return;
    }
    void resetSession(qc, () => navigateBrowser(HOME_PATH));
  }

  return (
    <AuthPage title={t("title")} subtitle={t("subtitle")} preferences={preferences}>
      <form method="post" onSubmit={onSubmit}>
        <Stack gap={16}>
          <Field label={t("current")}>
            <Input
              name="current-password"
              type="password"
              autoComplete="current-password"
              required
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </Field>
          <Field label={t("next")}>
            <Input
              name="new-password"
              type="password"
              autoComplete="new-password"
              required
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
          </Field>
          <Field label={t("confirm")}>
            <Input
              name="confirm-password"
              type="password"
              autoComplete="new-password"
              required
              value={again}
              onChange={(e) => setAgain(e.target.value)}
            />
          </Field>
          {error !== undefined && <FormError message={error} />}
          <Button
            type="submit"
            variant="primary"
            density="prominent"
            loading={pending}
            onClick={(event) => {
              keyboardSubmit.current =
                event.detail === 0 && document.activeElement === event.currentTarget
                  ? event.currentTarget
                  : null;
            }}
          >
            {t("submit")}
          </Button>
        </Stack>
      </form>
    </AuthPage>
  );
}
