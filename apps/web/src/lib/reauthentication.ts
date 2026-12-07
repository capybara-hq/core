import { ApiClientError, apiFetch } from "./api";

const CONTINUATION_PREFIX = "capybara:reauth-continuation:";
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

type ContinuationScope = {
  accountId: string;
  path: string;
  operation?: string;
  orgId?: string;
};
type Continuation = { search: string; draft?: unknown };

/** Keeps the original request in this tab and sends only a short callback URL to the kernel. */
export function saveReauthContinuation(scope: ContinuationScope, continuation: Continuation) {
  const id = crypto.randomUUID();
  const key = CONTINUATION_PREFIX + id;
  sessionStorage.setItem(
    key,
    JSON.stringify({ ...scope, ...continuation, expiresAt: Date.now() + CONTINUATION_MAX_AGE_MS }),
  );
  return {
    returnTo: `${scope.path}?reauthAttempt=${id}`,
    discard() {
      try {
        sessionStorage.removeItem(key);
      } catch {
        // An inaccessible continuation cannot be resumed.
      }
    },
  };
}

export function takeReauthContinuation(
  id: string,
  scope: ContinuationScope,
): Continuation | undefined {
  try {
    const key = CONTINUATION_PREFIX + id;
    const raw = sessionStorage.getItem(key);
    if (raw === null) return undefined;
    const state = JSON.parse(raw);
    // A page can mount several reauthentication actions. Only the matching action takes this ID.
    if (state?.operation !== scope.operation) return undefined;
    sessionStorage.removeItem(key);
    if (
      state?.accountId !== scope.accountId ||
      state.path !== scope.path ||
      state.orgId !== scope.orgId ||
      typeof state.search !== "string" ||
      typeof state.expiresAt !== "number" ||
      state.expiresAt <= Date.now()
    ) {
      return undefined;
    }
    return { search: state.search, draft: state.draft };
  } catch {
    return undefined;
  }
}
