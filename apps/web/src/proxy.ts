import { type NextRequest, NextResponse } from "next/server";
import { loginPathFor } from "./lib/auth-sources";
import { clientScopeOf, safeUiCookieFor } from "./lib/client-extensions";
import { DIRECT_ORIGIN_ENV, parseDirectOrigin } from "./lib/connect-origin";
import { credentialQueryRedirect, handleFormPost, isNativeFormPost } from "./lib/form-post";
import {
  CSP_HEADER,
  documentHost,
  documentPolicy,
  NONCE_HEADER,
  newNonce,
  PATH_HEADER,
  SESSION_STATE_HEADER,
  SIGN_IN_HEADER,
} from "./lib/headers";
import { trustedPeer } from "./lib/peer";
import { isHandoffPath, isPublicPath, isSharePath, LINK_PAGE_PATH } from "./lib/routes";
import { ACCESS_COOKIE, serverNeedsSetup } from "./lib/server-setup";
import { accessTokenExpiresSoon, renewSession, setCookieValue } from "./lib/session-renewal";
import {
  isDocumentRequest,
  SIGN_IN_SEEN_COOKIE,
  signInMarker,
  signInSeenCookie,
} from "./lib/sign-in-state";

/**
 * A client host shim file (`CLIENT_HOST_PREFIX` of `lib/headers.ts`, written by
 * `scripts/gen-client-host.mjs`); any other path there is a page like the rest.
 */
const CLIENT_HOST_SHIM = /^\/_capybara\/client-host\/[^/]+\/[a-z-]+\.mjs$/;

/** The kernel's refresh-token cookie (`cap_rt`, Path=/, SameSite=Lax). */
const REFRESH_COOKIE = "cap_rt";
/** Marks a request redirected once after losing a refresh race to another web replica. */
const RETRY_COOKIE = "cap_retry";
const RETRY_SET = `${RETRY_COOKIE}=1; Path=/; Max-Age=10; HttpOnly; SameSite=Lax`;
const RETRY_CLEAR = `${RETRY_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
const SESSION_CLEARS = [
  `${ACCESS_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`,
  `${REFRESH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`,
];

/** The `name=value` pairs of a raw `cookie` header, values as sent. */
function parseCookies(header: string | null): [string, string][] {
  if (header === null) return [];
  const out: [string, string][] = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name !== "") out.push([name, part.slice(eq + 1).trim()]);
  }
  return out;
}

/** The first non-empty value of a cookie. */
const cookieValue = (pairs: [string, string][], name: string) =>
  pairs.find(([n, v]) => n === name && v !== "")?.[1];

/** The cookie header without the session cookies, plus `extra` ones. */
function withSession(pairs: [string, string][], extra: [string, string][]): string {
  return [...pairs.filter(([n]) => n !== ACCESS_COOKIE && n !== REFRESH_COOKIE), ...extra]
    .map(([n, v]) => `${n}=${v}`)
    .join("; ");
}

/**
 * A bodiless 303 of `lib/form-post.ts` as the proxy's NextResponse; its relative Location is
 * resolved against the request (Next's proxy adapter only takes an absolute one).
 */
function asNext(req: NextRequest, res: Response): NextResponse {
  const headers = new Headers(res.headers);
  const location = headers.get("location");
  if (location !== null) headers.set("location", new URL(location, req.nextUrl).toString());
  return new NextResponse(null, { status: res.status, headers });
}

function withCookies(res: NextResponse, setCookies: readonly string[]): NextResponse {
  for (const c of setCookies) res.headers.append("set-cookie", c);
  return res;
}

/**
 * Next's Proxy (formerly Middleware), for every page request (spec 2026-11-01-web-ssr §2.1):
 * 1. a request with `cap_rt` and without `cap_at` (or with one whose token expires within 30 s)
 *    renews the session at the kernel, and the new cookies go both ways (the forwarded request and
 *    the response);
 * 2. a protected page still without `cap_at` redirects to `/setup` (fresh deployment) or sign-in;
 * 3. the forwarded request carries `x-cap-path` (path + query), and `x-cap-session: unavailable`
 *    when the kernel could not be reached;
 * 4. the document CSP (client extensions spec §9.5, {@link documentPolicy}) with a fresh nonce goes
 *    on the forwarded request (Next takes the nonce from it and puts it on its own scripts; the
 *    layouts read `x-nonce`) and on the response. A client-sent nonce or policy never survives.
 * 5. `?safe-ui=1` sets the safe-mode session cookie, `?safe-ui=0` clears it (client extensions spec
 *    §10.1), so safe mode holds through client navigations and refreshes.
 * 6. the first workspace document of a sign-in carries `x-cap-sign-in: new` (the shell's
 *    `sign-in=new` token, client extensions spec §7.3), and the response records the session in
 *    `cap_seen` (`lib/sign-in-state.ts`).
 * 7. a share page (`/s/<code>`, file sharing design §6) answers with `referrer-policy:
 *    no-referrer` (the code never leaks to the hosts it loads from or links to) and
 *    `x-robots-tag: noindex`; the link page (`/login/link?ticket=…`) sends no referrer either
 *    (its ticket never leaks to the avatar host), nor do the browser handoff pages
 *    (`/handoff/<ticket>`, shell external authorization spec §2).
 * The client host shims (`/_capybara/client-host/<build>/<name>.mjs`) get step 4 only.
 * Before all that, a native form POST (the client JS did not load) is answered by
 * `lib/form-post.ts` (sign-in and setup run server side, other pages get a 303 back), and a GET of
 * a credential page with form fields in its query is redirected to the page without them.
 * `/api/*`, `/plugin-ui/*`, `/_next/*`, `/dev/ui/*`, `/icon.svg`, `/manifest.webmanifest`,
 * `/icon-512.png` and `/icon-maskable-512.png` never come here (`config`).
 */
type ProxySessionResult =
  | { earlyResponse: NextResponse }
  | {
      earlyResponse: null;
      signedIn: boolean;
      sessionToken: string | undefined;
      unavailable: boolean;
    };

async function resolveProxySession(
  req: NextRequest,
  headers: Headers,
  pairs: [string, string][],
  setCookies: string[],
): Promise<ProxySessionResult> {
  const hasRetry = pairs.some(([n]) => n === RETRY_COOKIE);
  const accessToken = cookieValue(pairs, ACCESS_COOKIE);
  const signedIn = accessToken !== undefined;
  const refreshToken = cookieValue(pairs, REFRESH_COOKIE);
  // Renew without cap_at, and also when cap_at outlived its token or is about to expire.
  const renew =
    refreshToken !== undefined &&
    (accessToken === undefined || accessTokenExpiresSoon(accessToken, Date.now()));

  if (!renew) {
    if (signedIn && hasRetry) setCookies.push(RETRY_CLEAR);
    return { earlyResponse: null, signedIn, sessionToken: accessToken, unavailable: false };
  }

  const renewal = await renewSession(refreshToken, {
    peer: trustedPeer(req.headers),
    userAgent: req.headers.get("user-agent") ?? undefined,
  });
  switch (renewal.kind) {
    case "renewed": {
      const rt = setCookieValue(renewal.setCookies, REFRESH_COOKIE) ?? refreshToken;
      headers.set(
        "cookie",
        withSession(pairs, [
          [ACCESS_COOKIE, renewal.accessToken],
          [REFRESH_COOKIE, rt],
        ]),
      );
      setCookies.push(...renewal.setCookies);
      if (hasRetry) setCookies.push(RETRY_CLEAR);
      return {
        earlyResponse: null,
        signedIn: true,
        sessionToken: renewal.accessToken,
        unavailable: false,
      };
    }
    case "race":
      // Another web replica rotated the token; the browser holds its cookies by now. Retry once.
      // With the marker: give up, keeping an expiring cap_at if there is one.
      if (!hasRetry) {
        return { earlyResponse: withCookies(NextResponse.redirect(req.nextUrl, 307), [RETRY_SET]) };
      }
      return { earlyResponse: null, signedIn, sessionToken: accessToken, unavailable: false };
    case "invalid": {
      const rest = withSession(pairs, []);
      if (rest === "") headers.delete("cookie");
      else headers.set("cookie", rest);
      // the kernel's clears carry its Secure attribute and the legacy-path cap_rt; ours are a fallback
      setCookies.push(...(renewal.setCookies.length > 0 ? renewal.setCookies : SESSION_CLEARS));
      return { earlyResponse: null, signedIn: false, sessionToken: undefined, unavailable: false };
    }
    case "unavailable":
      // An expiring cap_at still carries the request; without one the page renders "unavailable".
      if (!signedIn) {
        headers.set(SESSION_STATE_HEADER, "unavailable");
        return {
          earlyResponse: null,
          signedIn: false,
          sessionToken: accessToken,
          unavailable: true,
        };
      }
      return { earlyResponse: null, signedIn, sessionToken: accessToken, unavailable: false };
  }
}

function maybeMarkNewSignIn(
  req: NextRequest,
  pathname: string,
  sessionToken: string | undefined,
  pairs: [string, string][],
  headers: Headers,
  setCookies: string[],
): void {
  if (
    sessionToken === undefined ||
    req.method !== "GET" ||
    isPublicPath(pathname) ||
    !isDocumentRequest(req.headers) ||
    clientScopeOf(pathname) !== "org"
  ) {
    return;
  }
  const marker = signInMarker(sessionToken);
  if (marker !== null && cookieValue(pairs, SIGN_IN_SEEN_COOKIE) !== marker) {
    headers.set(SIGN_IN_HEADER, "new");
    setCookies.push(signInSeenCookie(marker, req.nextUrl.protocol === "https:"));
  }
}

export default async function proxy(req: NextRequest): Promise<NextResponse> {
  const { pathname, search } = req.nextUrl;
  if (isNativeFormPost(req)) return asNext(req, await handleFormPost(req, pathname, search));
  if (req.method === "GET") {
    const scrubbed = credentialQueryRedirect(pathname, search);
    if (scrubbed !== undefined) return asNext(req, scrubbed);
  }
  const headers = new Headers(req.headers);
  headers.delete(SESSION_STATE_HEADER);
  headers.delete(SIGN_IN_HEADER);
  headers.set(PATH_HEADER, `${pathname}${search}`);
  const nonce = newNonce();
  const policy = documentPolicy({
    nonce,
    host: documentHost(req.headers) ?? req.nextUrl.host,
    storeOrigin: parseDirectOrigin(process.env[DIRECT_ORIGIN_ENV]),
    dev: process.env.NODE_ENV !== "production",
  });
  headers.set(CSP_HEADER, policy);
  // Next falls back to the report-only header for the nonce: never let a client supply one
  headers.delete(`${CSP_HEADER}-report-only`);
  headers.set(NONCE_HEADER, nonce);

  // The client host shims are static files the signed-in page imports in parallel: no session
  // renewal (it would race the document's) and no sign-in redirect for them. They keep the CSP and
  // the nonce: a missing file falls through to the app's catch-all page, a document.
  if (req.method === "GET" && CLIENT_HOST_SHIM.test(pathname)) {
    const res = NextResponse.next({ request: { headers } });
    res.headers.set(CSP_HEADER, policy);
    return res;
  }

  const setCookies: string[] = [];
  // Safe mode for the browser session: `?safe-ui=1` sets the cookie, `?safe-ui=0` clears it.
  const safeCookie = safeUiCookieFor(search, req.nextUrl.protocol === "https:");
  if (safeCookie !== null) setCookies.push(safeCookie);

  const pairs = parseCookies(req.headers.get("cookie"));
  const session = await resolveProxySession(req, headers, pairs, setCookies);
  if (session.earlyResponse !== null) return session.earlyResponse;

  // The sign-in gate: an optimistic cookie check; server components still verify the session.
  if (!session.signedIn && !session.unavailable && !isPublicPath(pathname)) {
    const to =
      (await serverNeedsSetup()) === true ? "/setup" : loginPathFor(`${pathname}${search}`);
    return withCookies(NextResponse.redirect(new URL(to, req.nextUrl), 307), setCookies);
  }

  // The first workspace document of this sign-in: only documents of the workspace (the admin
  // console loads no org client code), so the sign-in stays new until the workspace renders.
  maybeMarkNewSignIn(req, pathname, session.sessionToken, pairs, headers, setCookies);

  const res = NextResponse.next({ request: { headers } });
  res.headers.set(CSP_HEADER, policy);
  if (isSharePath(pathname)) {
    res.headers.set("referrer-policy", "no-referrer");
    res.headers.set("x-robots-tag", "noindex");
  }
  if (pathname === LINK_PAGE_PATH || isHandoffPath(pathname)) {
    res.headers.set("referrer-policy", "no-referrer");
  }
  return withCookies(res, setCookies);
}

export const config = {
  // Every document. Skipped are only the paths a non-page route always answers: `/api/<x>` and
  // `/plugin-ui/<x>` (catch-all route handlers needing at least one segment), `/_next/<x>`, the
  // design catalog `/dev/ui` (optional catch-all, so `/dev/ui` itself too), the metadata icon
  // `/icon.svg`, the PWA manifest `/manifest.webmanifest` (`app/manifest.ts`) and the default app
  // icons `/icon-512.png` / `/icon-maskable-512.png` (`public/`): a signed-out browser reads those
  // three to install the app (mobile layout spec §10.2), exact names only. Any other path, the slash-less `/api`, `/plugin-ui`, `/_next` and dotted ones
  // (`/chat/x.y`, `/dev/x`, `/a/b.png`) included, can land in the (app) layout through a dynamic
  // segment or `[...rest]`, so it must get the CSP and a nonce the client cannot choose.
  matcher: [
    "/((?!api/|plugin-ui/|_next/|dev/ui(?:/|$)|icon\\.svg$|manifest\\.webmanifest$|icon-512\\.png$|icon-maskable-512\\.png$).*)",
  ],
};
