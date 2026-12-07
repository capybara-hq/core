"use client";

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "../i18n/navigation";
import {
  reauthenticationMethods,
  saveReauthContinuation,
  takeReauthContinuation,
} from "../lib/reauthentication";
import { useErrorMessage } from "../lib/use-error-message";
import { ReauthenticateDialog } from "./ReauthenticateDialog";
import { useSession } from "./shell/session";

export function useDestructiveStepUp({
  path,
  operation,
  orgId,
  searchKeys = [],
  resume = true,
  run,
  onError,
}: {
  path: string;
  operation: string;
  orgId?: string;
  searchKeys?: readonly string[];
  resume?: boolean;
  run(target: string): Promise<void>;
  onError(message: string, cause?: unknown): void;
}) {
  const accountId = useSession().me.account.id;
  const t = useTranslations("reauthentication");
  const message = useErrorMessage();
  const router = useRouter();
  const params = useSearchParams();
  const attempt = params.get("reauthAttempt");
  const verified = params.get("reauth") === "ok" && !params.has("error");
  const scopeKey = JSON.stringify([accountId, path, operation, orgId]);
  const mountedScope = useRef<string>(undefined);
  const handled = useRef<string>(undefined);
  const running = useRef(false);
  const [pending, setPending] = useState<{
    scopeKey: string;
    target: string;
    methods: string[];
  }>();

  useEffect(() => {
    mountedScope.current = scopeKey;
    return () => {
      mountedScope.current = undefined;
    };
  }, [scopeKey]);

  const submit = useCallback(
    async (target: string, retry = false) => {
      if (mountedScope.current !== scopeKey || running.current) return;
      running.current = true;
      try {
        await run(target);
      } catch (cause) {
        const methods = retry ? undefined : reauthenticationMethods(cause);
        if (mountedScope.current !== scopeKey) return;
        if (methods === undefined) onError(message(cause), cause);
        else setPending({ scopeKey, target, methods });
      } finally {
        running.current = false;
      }
    },
    [message, onError, run, scopeKey],
  );

  useEffect(() => {
    if (!resume || attempt === null || handled.current === attempt) return;
    handled.current = attempt;
    const scope = { accountId, path, operation, ...(orgId !== undefined && { orgId }) };
    const saved = takeReauthContinuation(attempt, scope);
    if (saved === undefined) return;
    router.replace(saved.search === "" ? path : `${path}?${saved.search}`);
    if (verified && typeof saved.draft === "string") void submit(saved.draft, true);
    else onError(t("ssoFailed"));
  }, [accountId, attempt, onError, operation, orgId, path, resume, router, submit, t, verified]);

  const active = pending?.scopeKey === scopeKey ? pending : undefined;
  const dialog =
    active === undefined ? null : (
      <ReauthenticateDialog
        methods={active.methods}
        onClose={() => setPending(undefined)}
        onVerified={() => {
          if (mountedScope.current !== scopeKey) return;
          setPending(undefined);
          void submit(active.target, true);
        }}
        prepareSsoReturn={() => {
          const original = new URLSearchParams();
          for (const key of searchKeys) {
            const value = params.get(key);
            if (value !== null) original.set(key, value);
          }
          return saveReauthContinuation(
            { accountId, path, operation, ...(orgId !== undefined && { orgId }) },
            { search: original.toString(), draft: active.target },
          );
        }}
      />
    );
  return { submit, dialog };
}
