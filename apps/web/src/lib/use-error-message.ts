"use client";

import { formatDateTime, useTimeZone } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useCallback } from "react";
import { ApiClientError } from "./api";
import { budgetFailure, isBudgetError } from "./model-budgets";

/**
 * 把 API 错误翻译成界面文案：以错误码为 key 查 `errors.*`（如 `auth.invalid_credentials`
 * → `errors.auth.invalid_credentials`），未登记的错误码显示通用文案。
 * A code whose copy is an object of reasons (`skill.project_unavailable`) reads the entry named by
 * the error's first detail `reason`, else its `default`.
 * 返回的函数在语言不变时引用稳定，可放进 effect 的依赖。
 */
function wildcardHost(error: ApiClientError): string | null {
  for (const detail of error.rawDetails) {
    const host = (detail as { publicSuffixWildcard?: unknown } | null)?.publicSuffixWildcard;
    if (typeof host === "string") return host;
  }
  return null;
}

function resolveObjectCopyKey(
  code: string,
  entries: Record<string, unknown>,
  error: unknown,
): string | null {
  const reason = error instanceof ApiClientError ? reasonOf(error) : undefined;
  if (reason !== undefined && typeof entries[reason] === "string") return `${code}.${reason}`;
  if (typeof entries.default === "string") return `${code}.default`;
  return null;
}

export function useErrorMessage(): (error: unknown) => string {
  const t = useTranslations("errors");
  const zone = useTimeZone();
  return useCallback(
    (error: unknown) => {
      const code = error instanceof ApiClientError ? error.code : "unknown";
      if (!t.has(code)) return t("unknown");
      if (code === "validation_failed" && error instanceof ApiClientError) {
        const host = wildcardHost(error);
        if (host !== null) return t("publicSuffixWildcard", { host });
      }
      if (isBudgetError(code) && error instanceof ApiClientError) {
        const d = budgetFailure(error.rawDetails[0]);
        return [
          t(code),
          d.scope && t(`budgetContext.${d.scope}`),
          d.constraint && t(`budgetContext.${d.constraint}`),
          d.resetAt && t("budgetContext.reset", { at: formatDateTime(d.resetAt, "full", zone) }),
        ]
          .filter(Boolean)
          .join(" ");
      }
      const copy: unknown = t.raw(code);
      if (typeof copy === "string") {
        if (code === "handoff.account_mismatch" && error instanceof ApiClientError) {
          const login = handoffOwner(error);
          return login ? t(code, { login }) : t("handoff.unnamedAccount");
        }
        return t(code);
      }
      if (copy !== null && typeof copy === "object") {
        const key = resolveObjectCopyKey(code, copy as Record<string, unknown>, error);
        if (key !== null) return t(key);
      }
      return t("unknown");
    },
    [t, zone],
  );
}

/**
 * The `{login}` of `handoff.account_mismatch`: the ticket's account, by its login, else its email
 * (an account without a login), else its display name.
 */
function handoffOwner(e: ApiClientError): string {
  const d = e.rawDetails[0] as
    | { login?: unknown; displayName?: unknown; email?: unknown }
    | undefined;
  for (const v of [d?.login, d?.email, d?.displayName]) {
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return "";
}

/** The `reason` of an error's first detail, if any. */
function reasonOf(e: ApiClientError): string | undefined {
  const d = (e.rawDetails[0] ?? e.details[0]) as { reason?: unknown } | undefined;
  return typeof d?.reason === "string" ? d.reason : undefined;
}
