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

/** The consent request is already in this site's URL. Store only its binding and expiry. */
export function saveReauthContinuation(accountId: string, returnTo: string): string {
  const id = crypto.randomUUID();
  sessionStorage.setItem(
    CONTINUATION,
    JSON.stringify({ id, accountId, returnTo, expiresAt: Date.now() + CONTINUATION_MAX_AGE_MS }),
  );
  return `${returnTo}${returnTo.includes("?") ? "&" : "?"}reauthAttempt=${id}`;
}

export function takeReauthContinuation(id: string, accountId: string, returnTo: string): boolean {
  try {
    const raw = sessionStorage.getItem(CONTINUATION);
    if (raw === null) return false;
    const state = JSON.parse(raw);
    if (state?.id !== id) return false;
    sessionStorage.removeItem(CONTINUATION);
    return (
      state.accountId === accountId &&
      state.returnTo === returnTo &&
      typeof state.expiresAt === "number" &&
      state.expiresAt > Date.now()
    );
  } catch {
    return false;
  }
}

export function clearReauthContinuation(): void {
  try {
    sessionStorage.removeItem(CONTINUATION);
  } catch {
    // If storage is blocked, no continuation can be resumed.
  }
}
