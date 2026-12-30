"use client";

import { AuthPage, Button, KeyValue, Stack, versionLabel } from "@capybara-hq/design";
import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { FormError } from "../../../../components/form-error";
import { ReauthenticateDialog } from "../../../../components/ReauthenticateDialog";
import { useRouter } from "../../../../i18n/navigation";
import { ApiClientError } from "../../../../lib/api";
import {
  type AuthorizeAppBody,
  appClientOf,
  authorizeApp,
  authorizeRequest,
} from "../../../../lib/app-auth";
import { loginPathFor } from "../../../../lib/auth-sources";
import { navigateBrowser } from "../../../../lib/browser";
import { usePreferences } from "../../../../lib/preferences";
import { platformMetaQuery } from "../../../../lib/query/app-auth";
import { retryOnMountOf } from "../../../../lib/query/client";
import { useAppMutation } from "../../../../lib/query/mutation";
import { maybeMeQuery } from "../../../../lib/query/shell";
import {
  reauthenticationMethods,
  saveReauthContinuation,
  takeReauthContinuation,
} from "../../../../lib/reauthentication";
import type { Me } from "../../../../lib/session";
import { useErrorMessage } from "../../../../lib/use-error-message";

type Query = Readonly<Record<string, string | undefined>>;

const AUTHORIZE_PATH = "/apps/authorize";

function consentSearch(request: AuthorizeAppBody): string {
  return new URLSearchParams({
    client: request.client,
    redirect_uri: request.redirectUri,
    code_challenge: request.codeChallenge,
    code_challenge_method: request.codeChallengeMethod,
    state: request.state,
    name: request.name,
    app_version: request.appVersion,
  }).toString();
}

function useConsentKeyWidth(): "10ch" | "11ch" {
  return useLocale() === "zh" ? "10ch" : "11ch";
}

function accountLabel({ email, displayName }: Me["account"]) {
  if (email === null) return displayName;
  const at = email.lastIndexOf("@");
  if (at <= 0) return email;
  return (
    <span title={email}>
      {email.slice(0, at)}
      <wbr />
      {email.slice(at)}
    </span>
  );
}

const needsLogin = (e: unknown) => e instanceof ApiClientError && e.status === 401;

/** The errors whose copy names the app that asked (`appAuth.clients.<client>.<key>`). */
const CLIENT_ERRORS: Readonly<Partial<Record<string, "redirectUriInvalid" | "codeInvalid">>> = {
  "app_auth.redirect_uri_invalid": "redirectUriInvalid",
  "app_auth.code_invalid": "codeInvalid",
};

/**
 * `/apps/authorize`: the one confirmation before a Capybara app (`client`: the desktop app, desktop
 * client spec §6.5, or the mobile app, mobile spec §4.3) is signed in. The Sign in and Cancel
 * buttons post the kernel's authorize route (Cancel with `deny`); the page navigates only to the
 * redirect the kernel returned, never to the query's `redirect_uri`, and not at all when the
 * kernel refused. An unknown `client` is an invalid link.
 */
export default function AppAuthorizeView({ query }: { query: Query }) {
  const original = authorizeRequest(query);
  const attempt = query.reauthAttempt;
  const router = useRouter();
  const meQ = maybeMeQuery();
  const me = useQuery({
    ...meQ,
    retryOnMount: retryOnMountOf(meQ.queryKey),
    enabled: attempt !== undefined || original !== null,
  });
  const accountId = me.data?.account.id;
  const handledReturn = useRef<string>(undefined);
  const [restored, setRestored] = useState<{
    id: string;
    accountId: string;
    request: AuthorizeAppBody;
    succeeded: boolean;
  }>();
  useEffect(() => {
    if (attempt === undefined || accountId === undefined || handledReturn.current === attempt) {
      return;
    }
    handledReturn.current = attempt;
    const saved = takeReauthContinuation(attempt, { accountId, path: AUTHORIZE_PATH });
    const request =
      saved === undefined
        ? null
        : authorizeRequest(Object.fromEntries(new URLSearchParams(saved.search)));
    if (original === null && request !== null) {
      setRestored({
        id: attempt,
        accountId,
        request,
        succeeded: query.reauth === "ok" && query.error === undefined,
      });
    } else {
      router.replace(
        original === null ? AUTHORIZE_PATH : `${AUTHORIZE_PATH}?${consentSearch(original)}`,
      );
    }
  }, [accountId, attempt, original, query.error, query.reauth, router]);

  const resume =
    original === null &&
    restored !== undefined &&
    restored.id === attempt &&
    restored.accountId === accountId
      ? restored
      : undefined;
  const request = original ?? resume?.request ?? null;
  const t = useTranslations("appAuth");
  const keyWidth = useConsentKeyWidth();
  const preferences = usePreferences();
  if (request === null) {
    if (attempt !== undefined && me.isPending) {
      return (
        <AuthPage
          title={t("invalidTitle")}
          preferences={preferences}
          loading={{ fields: [{ control: "key-value", rows: 3, keyWidth }], buttons: 2 }}
        />
      );
    }
    const client = appClientOf(query);
    return (
      <AuthPage
        title={t("invalidTitle")}
        subtitle={client === null ? t("invalidHint") : t(`clients.${client}.invalidHint`)}
        result={{ tone: "danger" }}
        preferences={preferences}
      />
    );
  }
  return <Consent request={request} resume={resume} me={me} />;
}

function Consent({
  request,
  resume,
  me,
}: {
  request: AuthorizeAppBody;
  resume: { id: string; succeeded: boolean } | undefined;
  me: UseQueryResult<Me | null>;
}) {
  const t = useTranslations("appAuth");
  const keyWidth = useConsentKeyWidth();
  const tc = useTranslations("common");
  const tr = useTranslations("reauthentication");
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const preferences = usePreferences();
  const metaQ = platformMetaQuery();
  const meta = useQuery({ ...metaQ, retryOnMount: retryOnMountOf(metaQ.queryKey) });
  const [returned, setReturned] = useState(false);
  const [error, setError] = useState<string>();
  const [reauthMethods, setReauthMethods] = useState<string[]>();
  const handledReturn = useRef<string>(undefined);
  const search = consentSearch(request);
  const here = `${AUTHORIZE_PATH}?${search}`;

  const { isPending, mutateAsync, variables } = useAppMutation({
    fn: (deny: boolean) => authorizeApp(deny ? { ...request, deny: true } : request),
    invalidates: () => [],
  });

  const answer = useCallback(
    async (deny: boolean, retry = false) => {
      if (isPending) return;
      setError(undefined);
      try {
        const r = await mutateAsync(deny);
        setReturned(true);
        navigateBrowser(r.redirect);
      } catch (e) {
        const methods = reauthenticationMethods(e);
        if (!deny && !retry && methods !== undefined) {
          setReauthMethods(methods);
        } else if (needsLogin(e)) {
          router.replace(loginPathFor(here));
        } else {
          const key = e instanceof ApiClientError ? CLIENT_ERRORS[e.code] : undefined;
          setError(key === undefined ? errorMessage(e) : t(`clients.${request.client}.${key}`));
        }
      }
    },
    [errorMessage, here, isPending, mutateAsync, request.client, router, t],
  );

  useEffect(() => {
    if (resume === undefined || handledReturn.current === resume.id) return;
    handledReturn.current = resume.id;
    router.replace(here);
    if (resume.succeeded) void answer(false, true);
    else setError(tr("ssoFailed"));
  }, [answer, here, resume, router, tr]);

  const signedOut = me.data === null;
  useEffect(() => {
    if (signedOut) router.replace(loginPathFor(here));
  }, [signedOut, router, here]);
  if (signedOut) return null;

  if (me.data === undefined || me.data === null) {
    if (me.error) {
      return (
        <AuthPage
          title={t("invalidTitle")}
          subtitle={errorMessage(me.error)}
          result={{ tone: "danger" }}
          preferences={preferences}
        >
          <Button variant="primary" density="prominent" onClick={() => void me.refetch()}>
            {tc("retry")}
          </Button>
        </AuthPage>
      );
    }
    return (
      <AuthPage
        title={t("invalidTitle")}
        preferences={preferences}
        loading={{ fields: [{ control: "key-value", rows: 3, keyWidth }], buttons: 2 }}
      />
    );
  }
  const account = me.data.account;

  if (returned) {
    return (
      <AuthPage
        title={t("doneTitle")}
        subtitle={t("doneHint")}
        result={{ tone: "success" }}
        preferences={preferences}
      />
    );
  }

  const platform = meta.data?.name ?? tc("appName");
  return (
    <AuthPage
      title={t(`clients.${request.client}.title`, { platform })}
      subtitle={t(`clients.${request.client}.subtitle`)}
      preferences={preferences}
    >
      <Stack gap={16}>
        <KeyValue
          wrap
          keyWidth={keyWidth}
          rows={[
            { k: t("account"), v: accountLabel(account) },
            { k: t(`clients.${request.client}.machine`), v: request.name },
            { k: t("appVersion"), v: versionLabel(request.appVersion) },
          ]}
        />
        {error !== undefined && <FormError message={error} />}
        <Stack gap={8}>
          <Button
            variant="primary"
            density="prominent"
            loading={isPending && variables === false}
            disabled={isPending}
            onClick={() => void answer(false)}
          >
            {t("confirm")}
          </Button>
          <Button
            density="prominent"
            loading={isPending && variables === true}
            disabled={isPending}
            onClick={() => void answer(true)}
          >
            {t("cancel")}
          </Button>
        </Stack>
      </Stack>
      {reauthMethods !== undefined && (
        <ReauthenticateDialog
          methods={reauthMethods}
          onClose={() => setReauthMethods(undefined)}
          onVerified={() => {
            setReauthMethods(undefined);
            void answer(false, true);
          }}
          prepareSsoReturn={() =>
            saveReauthContinuation({ accountId: account.id, path: AUTHORIZE_PATH }, { search })
          }
        />
      )}
    </AuthPage>
  );
}
