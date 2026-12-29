"use client";

import {
  Button,
  Callout,
  CopyField,
  Field,
  RadioGroup,
  Stack,
  SwitchField,
  Text,
  Textarea,
  useToast,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { ApiClientError } from "../lib/api";
import { labelLocale } from "../lib/extension-label";
import {
  firstInvalidTenant,
  type LoginSource,
  type LoginSourcePatch,
  tenantsOf,
  updateLoginSource,
} from "../lib/login-sources";
import { loginSourceChangeKeys, loginSourcesQuery } from "../lib/query/admin";
import { retryOnMountOf } from "../lib/query/client";
import { useAppMutation } from "../lib/query/mutation";
import { useErrorMessage } from "../lib/use-error-message";

/**
 * The sign-in parts of an identity source (login extensions spec §3), drawn by its 登录 capability
 * section on the extension page and by the 登录 Sheet on 部署设置 › 登录方式 (multi-capability
 * extension pages spec §4): the switch "show on the sign-in page" (off while the deployment config
 * is invalid or the extension is not running, with the hint), unlinked accounts (the link page or a
 * new account), trusted tenants (one tenant per line, named and checked by the source's tenant
 * declaration, with the trust warning) and the callback URL to register at the identity provider.
 * The switch and the radio save at once; the tenants with their own button. Every write
 * invalidates the methods, the login page's sources and the audit log. They draw no box: the
 * section or the Sheet holds them.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */

/** An identity source's entry in the login methods, as its section reads it. */
export type LoginSourceRead =
  | { kind: "loading" }
  | { kind: "error"; error: unknown; retry: () => void }
  /**
   * Not in the methods list yet: an extension waiting for its deployment config is not loaded, so
   * only the switch shows, off, with the hint.
   */
  | { kind: "pending" }
  /** Not in the list and not waiting for config (not running): nothing to draw. */
  | { kind: "none" }
  | { kind: "ready"; source: LoginSource };

/** The identity source `plugin`'s entry in the login methods. */
export function useLoginSource(plugin: string, pendingConfig: boolean): LoginSourceRead {
  const q = loginSourcesQuery();
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  if (read.isPending) return { kind: "loading" };
  if (read.isError) return { kind: "error", error: read.error, retry: () => void read.refetch() };
  const source = read.data.items.find((s) => s.plugin === plugin);
  if (source !== undefined) return { kind: "ready", source };
  return pendingConfig ? { kind: "pending" } : { kind: "none" };
}

/** A login source's state word for its section head: shown, waiting for config, or not shown. */
export function useLoginMark(): (
  read: LoginSourceRead,
) => { status: "success" | "waiting" | "queued"; label: string } | null {
  const t = useTranslations("loginSources.section.mark");
  return (read) => {
    if (read.kind === "pending") return { status: "waiting", label: t("needsConfig") };
    if (read.kind !== "ready") return null;
    const s = read.source;
    if (s.enabled) return { status: "success", label: t("shown") };
    if (s.needsConfig) return { status: "waiting", label: t("needsConfig") };
    return { status: "queued", label: t("hidden") };
  };
}

/** The failed read of the methods, with a retry. */
export function LoginSourceError({ error, retry }: { error: unknown; retry: () => void }) {
  const tc = useTranslations("common");
  const errorMessage = useErrorMessage();
  return (
    <Callout tone="fail" action={{ label: tc("retry"), onSelect: retry }}>
      {errorMessage(error)}
    </Callout>
  );
}

/** One write of a login source with its toast (and the tenants' server error). */
function useLoginWrite(source: LoginSource) {
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [serverError, setServerError] = useState<string | null>(null);
  const update = useAppMutation({
    fn: (patch: LoginSourcePatch) => updateLoginSource(source.plugin, patch),
    invalidates: () => loginSourceChangeKeys(),
  });
  const save = (patch: LoginSourcePatch, done: string, onDone?: () => void) =>
    update.mutate(patch, {
      onSuccess: () => {
        setServerError(null);
        onDone?.();
        toast.success(done);
      },
      onError: (e) => {
        if (e instanceof ApiClientError && e.code === "login_sources.invalid_tenant") {
          setServerError(errorMessage(e));
        }
        toast.error(errorMessage(e));
      },
    });
  return { save, pending: update.isPending, serverError, setServerError };
}

/**
 * "Show on the sign-in page": turning off is always allowed; turning on waits for a valid
 * deployment config and a running extension. `source` null: waiting for the config, off.
 */
export function LoginSwitch({ source }: { source: LoginSource | null }) {
  const t = useTranslations("loginSources.section");
  if (source === null) {
    return (
      <Stack gap={4}>
        <SwitchField label={t("show")} checked={false} disabled onChange={() => {}} />
        <Text variant="small" tone="muted">
          {t("needsConfig")}
        </Text>
      </Stack>
    );
  }
  return <LoginSwitchOf key={source.plugin} source={source} />;
}

function LoginSwitchOf({ source }: { source: LoginSource }) {
  const t = useTranslations("loginSources.section");
  const lang = labelLocale(useLocale());
  const write = useLoginWrite(source);
  const name = source.label[lang];
  const switchOff = write.pending || (!source.enabled && (source.needsConfig || !source.available));
  return (
    <Stack gap={4}>
      <SwitchField
        label={t("show")}
        checked={source.enabled}
        disabled={switchOff}
        onChange={(on) =>
          write.save({ enabled: on }, on ? t("turnedOn", { name }) : t("turnedOff", { name }))
        }
      />
      {(() => {
        let note: string | null = null;
        if (source.needsConfig) {
          note = t("needsConfig");
        } else if (!source.available) {
          note = t("unavailable");
        }
        return note === null ? null : (
          <Text variant="small" tone="muted">
            {note}
          </Text>
        );
      })()}
    </Stack>
  );
}

/** Unlinked accounts and trusted tenants (saved at once / with their own button). */
export function LoginSettings({ source }: { source: LoginSource }) {
  return <LoginSettingsOf key={source.plugin} source={source} />;
}

function LoginSettingsOf({ source }: { source: LoginSource }) {
  const t = useTranslations("loginSources.section");
  const lang = labelLocale(useLocale());
  const write = useLoginWrite(source);
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const tenantLabel = source.tenant?.label[lang] ?? t("tenants.defaultTenant");
  const text = draft ?? source.trustedTenants.join("\n");
  const tenants = tenantsOf(text);
  const invalid = firstInvalidTenant(source.tenant, tenants);
  let fieldError: string | null;
  if (invalid === null) {
    fieldError = draft === undefined ? null : write.serverError;
  } else if (invalid.reason === "pattern") {
    fieldError = t("tenants.invalidPattern", { tenant: invalid.tenant, label: tenantLabel });
  } else {
    fieldError = t("tenants.neverTrusted", { tenant: invalid.tenant });
  }
  const dirty = draft !== undefined && tenants.join("\n") !== source.trustedTenants.join("\n");
  const help = source.tenant?.help?.[lang];
  return (
    <Stack gap={16}>
      <RadioGroup
        label={t("signUp.label")}
        variant="card"
        value={source.signUp}
        disabled={write.pending}
        onChange={(v) => write.save({ signUp: v as LoginSource["signUp"] }, t("saved"))}
        options={(["link", "create"] as const).map((v) => ({
          value: v,
          label: t(`signUp.${v}`),
          description: t(`signUp.${v}Hint`),
        }))}
      />
      <Stack gap={8}>
        <Field
          label={t("tenants.label", { tenant: tenantLabel })}
          help={help === undefined ? t("tenants.help") : `${help} ${t("tenants.help")}`}
          {...(fieldError === null ? {} : { error: fieldError })}
        >
          <Textarea
            rows={3}
            value={text}
            {...(source.tenant?.placeholder !== undefined && {
              placeholder: source.tenant.placeholder,
            })}
            onChange={(e) => {
              write.setServerError(null);
              setDraft(e.target.value);
            }}
          />
        </Field>
        <Callout tone="warn">{t("tenants.warning")}</Callout>
        <Stack direction="row" gap={8}>
          <Button
            variant="default"
            disabled={!dirty || invalid !== null || write.pending}
            onClick={() =>
              write.save({ trustedTenants: tenants }, t("saved"), () => setDraft(undefined))
            }
          >
            {t("tenants.save")}
          </Button>
        </Stack>
      </Stack>
    </Stack>
  );
}

/** The callback URL to register at the identity provider (or why there is none). */
export function LoginCallback({ source }: { source: LoginSource }) {
  const t = useTranslations("loginSources.section");
  return source.callbackUrl === null ? (
    <Text variant="small" tone="muted">
      {t("callback.missing")}
    </Text>
  ) : (
    <CopyField label={t("callback.label")} value={source.callbackUrl} help={t("callback.help")} />
  );
}
