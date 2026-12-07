import { ApiClientError, apiFetch } from "./api";

const CONTINUATION = "capybara:reauth-continuation";
const CONTINUATION_MAX_AGE_MS = 10 * 60 * 1000;

export function reauthenticationMethods(error: unknown): string[] | undefined {
  if (
    !(error instanceof ApiClientError) ||
    error.status !== 403 ||
    error.code !== "auth.reauth_required"
  ) {
    return undefined;
  }
  const details = error.rawDetails[0] as { methods?: unknown } | undefined;
  return Array.isArray(details?.methods)
    ? details.methods.filter((method): method is string => typeof method === "string")
    : [];
}

export function verifyCurrentPassword(password: string): Promise<{ ok: true }> {
  return apiFetch("/api/v1/auth/reauth", {
    method: "POST",
    body: JSON.stringify({ password }),
  });
}

export function startSsoReauthentication(
  plugin: string,
  returnTo: string,
): Promise<{ location: string }> {
  return apiFetch(`/api/v1/auth/sso/${encodeURIComponent(plugin)}/start`, {
    method: "POST",
    body: JSON.stringify({ intent: "reauth", returnTo }),
  });
}

type ContinuationScope = { accountId: string; returnTo: string; orgId?: string };

/** Stores the binding and any draft fields needed to resume the operation in this tab. */
export function saveReauthContinuation(scope: ContinuationScope, draft?: unknown): string {
  const id = crypto.randomUUID();
  sessionStorage.setItem(
    CONTINUATION,
    JSON.stringify({ id, ...scope, draft, expiresAt: Date.now() + CONTINUATION_MAX_AGE_MS }),
  );
  return `${scope.returnTo}${scope.returnTo.includes("?") ? "&" : "?"}reauthAttempt=${id}`;
}

export function takeReauthContinuation(
  id: string,
  scope: ContinuationScope,
): { draft: unknown } | undefined {
  try {
    const raw = sessionStorage.getItem(CONTINUATION);
    if (raw === null) return undefined;
    const state = JSON.parse(raw);
    if (state?.id !== id) return undefined;
    sessionStorage.removeItem(CONTINUATION);
    if (
      state.accountId !== scope.accountId ||
      state.returnTo !== scope.returnTo ||
      state.orgId !== scope.orgId ||
      typeof state.expiresAt !== "number" ||
      state.expiresAt <= Date.now()
    ) {
      return undefined;
    }
    return { draft: state.draft };
  } catch {
    return undefined;
  }
}

export function clearReauthContinuation(): void {
  try {
    sessionStorage.removeItem(CONTINUATION);
  } catch {
    // If storage is blocked, no continuation can be resumed.
  }
}
