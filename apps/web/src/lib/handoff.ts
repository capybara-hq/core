"use client";

import { useMemo } from "react";
import { apiFetch } from "./api";
import { safeReturnTo } from "./auth-sources";
import { parseLinkError } from "./identities";
import { useOpenExternalCapability } from "./shell";

/** Error codes placed on the callback URL's `oauth_error` parameter (the UI renders its own copy). */
const OAUTH_ERROR_CODES = new Set([
  "state_invalid",
  "session_mismatch",
  "access_denied",
  "provider_error",
  "token_exchange_failed",
  "issuer_mismatch",
  "connector_unavailable",
]);

export type ConnectResult = { kind: "connected" } | { kind: "error"; code: string };

const RESULT_PARAMS = ["connected", "oauth_error"] as const;

/**
 * Parses the OAuth callback result (`connected=<connectorId>` or `oauth_error=<code>`) and returns
 * the query string without those parameters. Unknown error codes map to `unknown`.
 */
export function parseConnectResult(search: string): {
  result: ConnectResult | null;
  cleanedSearch: string;
} {
  const params = new URLSearchParams(search);
  const error = params.get("oauth_error");
  const connected = params.get("connected");
  let result: ConnectResult | null = null;
  if (error !== null) {
    result = { kind: "error", code: OAUTH_ERROR_CODES.has(error) ? error : "unknown" };
  } else if (connected !== null) {
    result = { kind: "connected" };
  }
  for (const k of RESULT_PARAMS) params.delete(k);
  const rest = params.toString();
  return { result, cleanedSearch: rest === "" ? "" : `?${rest}` };
}

/**
 * A shell's browser handoff (spec 2026-11-28-shell-external-authorization-design.md): in a native
 * shell, connector OAuth and login linking finish in the system browser. The start routes answer
 * a single-use `handoffUrl` instead of the provider's address; the web opens it through
 * `openExternal@1` and waits in the external authorization dialog.
 */

/** The request body's `handoff` part: the shell's own scheme, when it names one. */
export interface HandoffRequest {
  returnScheme?: string;
}

/** The browser handoff a shell offers, or undefined in a browser. */
export interface BrowserHandoff {
  /** The shell's own URL scheme (the done page links back through `<scheme>://open?url=`). */
  returnScheme?: string;
  /** Opens a URL in the system browser. Call it only from event-driven code (a click's work). */
  openExternal(url: string): Promise<void>;
}

/** The body part a start sends with a handoff. */
export const handoffRequest = (h: BrowserHandoff): HandoffRequest =>
  h.returnScheme === undefined ? {} : { returnScheme: h.returnScheme };

/**
 * The browser handoff of the shell the page runs in: defined exactly while the shell offers
 * `openExternal@1` (detected only through `window.capybaraShell`). Keeps its reference while the
 * capability object does.
 */
export function useBrowserHandoff(): BrowserHandoff | undefined {
  const cap = useOpenExternalCapability();
  return useMemo(() => {
    if (cap === undefined || typeof cap.open !== "function") return undefined;
    const scheme = typeof cap.returnScheme === "string" ? cap.returnScheme : undefined;
    return {
      ...(scheme === undefined ? {} : { returnScheme: scheme }),
      openExternal: (url: string) => cap.open(url),
    };
  }, [cap]);
}

/** Only http(s) addresses are opened or navigated to (never `javascript:` and the like). */
export function isHttpUrl(u: string): boolean {
  try {
    const p = new URL(u).protocol;
    return p === "https:" || p === "http:";
  } catch {
    return false;
  }
}

/** A site path (one leading `/`, same origin), as the kernel's `isSafeReturnPath` reads it. */
const isSitePath = (p: string): boolean => safeReturnTo(p) === p;

/** Where the handoff page may send the browser: an http(s) address or a site path, nothing else. */
export const isHandoffLocation = (u: string): boolean => isHttpUrl(u) || isSitePath(u);

/**
 * Redeems a handoff ticket in this signed-in browser (`POST /api/v1/auth/handoffs/redeem`, session
 * and CSRF header): the kernel starts the ticket's flow here and answers where to go next.
 */
export const redeemHandoff = (ticket: string) =>
  apiFetch<{ location: string }>("/api/v1/auth/handoffs/redeem", {
    method: "POST",
    body: JSON.stringify({ ticket }),
  });

/** The result a handoff flow's callback appended to the done page's address. */
export type HandoffResult = { kind: "ok" } | { kind: "error"; code: string };

/** What the done page (`/handoff/done`) was given: what was authorized, where to return, how. */
export type HandoffDone = (
  | { kind: "connector"; orgId: string; connectorId: string }
  | { kind: "identity-link"; plugin: string }
) & {
  /** The site path the shell started from; absent when missing or not a safe site path. */
  returnTo?: string;
  /** The scheme the shell named (still to be checked against the platform's `appSchemes`). */
  scheme?: string;
  result: HandoffResult;
};

/**
 * Reads the done page's query (the kernel's `handoffDonePath` plus the callback's result): a
 * connector's `connected` / `oauth_error` through {@link parseConnectResult} (neither reads as an
 * unknown error), a link's `error` through {@link parseLinkError} (absent = linked). Null when the
 * query names no known kind or misses its ids.
 */
export function parseHandoffDone(search: string): HandoffDone | null {
  const q = new URLSearchParams(search);
  const one = (k: string) => {
    const v = q.get(k);
    return v === null || v === "" ? undefined : v;
  };
  const rawReturn = one("returnTo");
  const scheme = one("scheme");
  const common = {
    ...(rawReturn !== undefined && isSitePath(rawReturn) ? { returnTo: rawReturn } : {}),
    ...(scheme === undefined ? {} : { scheme }),
  };
  const kind = one("kind");
  if (kind === "connector") {
    const orgId = one("org");
    const connectorId = one("connector");
    if (orgId === undefined || connectorId === undefined) return null;
    const r = parseConnectResult(search).result;
    let result: HandoffResult;
    if (r === null) {
      result = { kind: "error", code: "unknown" };
    } else if (r.kind === "connected") {
      result = { kind: "ok" };
    } else {
      result = { kind: "error", code: r.code };
    }
    return { kind, orgId, connectorId, ...common, result };
  }
  if (kind === "identity-link") {
    const plugin = one("plugin");
    if (plugin === undefined) return null;
    const code = parseLinkError(one("error"));
    const result: HandoffResult = code === null ? { kind: "ok" } : { kind: "error", code };
    return { kind, plugin, ...common, result };
  }
  return null;
}

/**
 * The result parameters the app's page reads, as the normal (non-handoff) return would carry
 * them: `connected=<id>` / `oauth_error=<code>` for a connector, `error=<code>` for a failed link.
 */
export function handoffResultParams(done: HandoffDone): URLSearchParams {
  const p = new URLSearchParams();
  if (done.kind === "connector") {
    if (done.result.kind === "ok") p.set("connected", done.connectorId);
    else p.set("oauth_error", done.result.code);
  } else if (done.result.kind === "error") {
    p.set("error", done.result.code);
  }
  return p;
}

/**
 * The link back into the native app: `<scheme>://open?url=<returnTo on origin, result params set>`,
 * only for a scheme the platform lists (`appSchemes`, derived from `auth.appRedirectUris`), so a
 * crafted done address cannot point it anywhere else. Null otherwise.
 */
export function appDeepLink(
  scheme: string | undefined,
  appSchemes: readonly string[],
  origin: string,
  returnTo: string,
  resultParams: URLSearchParams,
): string | null {
  if (scheme === undefined || !appSchemes.includes(scheme)) return null;
  let target: URL;
  try {
    target = new URL(returnTo, origin);
  } catch {
    return null;
  }
  // each result parameter replaces one already there; a fragment stays after the query
  for (const [k, v] of resultParams) target.searchParams.set(k, v);
  return `${scheme}://open?url=${encodeURIComponent(target.toString())}`;
}
