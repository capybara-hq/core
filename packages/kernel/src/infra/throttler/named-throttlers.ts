import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";

/** The counting window of every credential throttler, ms (first attempt starts it). */
export const CREDENTIAL_WINDOW_MS = 900_000;

/** Deployment-wide quota shared across the Nest API routes. */
export const API_DEFAULT_THROTTLER = {
  name: "api-default",
  ttl: 60_000,
  message: "Too many requests; try again later",
} as const;

/** A named throttler: a limit over a tracker, answering 429 `auth.rate_limited` with `message`. */
export interface NamedThrottler {
  name: string;
  limit: number;
  ttl: number;
  /** The 429 message (today's text of the route that used the limiter). */
  message: string;
  /** The 429 error code; default `auth.rate_limited` (the credential routes'). */
  code?: "auth.rate_limited" | "rate_limited";
  /** The credential group: throttlers of one group are reserved together (one Redis hash tag). */
  group: string;
  /** What a successful attempt does to this counter: delete it, or give one attempt back. */
  onSuccess: "clear" | "refund";
  getTracker: (req: FastifyRequest) => string;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** Logins are normalized the way local accounts are (no format check): case / space variants share a count. */
const loginHash = (login: string) => sha256(login.normalize("NFKC").trim().toLowerCase());

const bodyLogin = (req: FastifyRequest): string => {
  const b = req.body;
  const login = typeof b === "object" && b !== null ? (b as { login?: unknown }).login : undefined;
  return typeof login === "string" ? login : "";
};

/** The client address: Fastify's `request.ip`, which already honors `http.trustProxy`. */
const ip = (req: FastifyRequest) => req.ip;

const principalAccountId = (req: FastifyRequest): string => {
  const p = (req as { principal?: { account?: { id?: string } } }).principal;
  return p?.account?.id ?? "";
};

const routeToken = (req: FastifyRequest): string =>
  String((req.params as { token?: unknown } | undefined)?.token ?? "");

const LOGIN_MSG = "Too many failed login attempts; try again later";

/**
 * Every rate limit of the kernel today, as named throttlers (spec §2.4). The credential routes
 * reserve theirs through `CredentialThrottler` inside the handler (one group per route, all or
 * nothing); a plain per-route limit would opt in with `@Throttled(...names)`.
 *
 * | route | names (reserved via `CredentialThrottler`) |
 * |---|---|
 * | `POST /api/v1/auth/login`, `POST /api/v1/auth/sso/link` | `login`, `login-ip`, `login-account` |
 * | `PUT /api/v1/me/password`, `POST /api/v1/auth/reauth` | `change-password`, `change-password-ip` |
 * | `POST /api/v1/setup` | `setup-token`, `setup-ip` |
 * | `POST /api/v1/invitations/:token/accept` | `invitation`, `invitation-ip` |
 * | `GET /api/v1/device/pending/:userCode`, `GET /api/v1/device/providers`, `POST /api/v1/device/confirm`, `POST /api/v1/device/deny` | `device-code-account` |
 * | `GET /api/v1/s/:code`, `…/content`, `…/text`, `…/inline`, `…/html`, `POST …/embed-token/:plugin/:previewerId`, `GET …/previews/:plugin/:previewerId` | `share-open` |
 *
 * `POST /api/v1/orgs/:orgId/ui/client/reports` and `POST /api/v1/admin/ui/client/reports` opt in to
 * `client-reports` with `@Throttled` (20 per minute per account: a crash loop in a browser must
 * not flood the table).
 *
 * `POST /api/v1/device/authorize` (and `authorize-local`) and `POST /api/v1/device/token` opt in to
 * `device-authorize-ip` and `device-token-ip` with `@Throttled` (every request counts; neither checks a guessable
 * credential: the device code is 32 random bytes); `POST /api/v1/device/logout` and
 * `POST /api/v1/device/finish` share `device-token-ip` (the machine credential is 32 random bytes too). `POST /api/v1/app-auth/token` opts in to
 * `app-auth-token-ip` the same way (the one-time code is 32 random bytes).
 * `GET /api/v1/auth/sso/:plugin/start` (public) and `POST /api/v1/auth/sso/:plugin/start` opt in to
 * `sso-start-ip` the same way (every start costs an identity extension call and a Redis state).
 * `POST /api/v1/orgs/:orgId/files/:id/finalize` opts in to `file-finalize` (60 per minute per
 * account: each finalize reads a whole upload and copies it).
 * `POST …/guides/:guideId/checks/:checkId/run` opts in to `setup-check` (setup guides v2 §10.3: each run may call a third party).
 *
 * `device-stream-ip` is not a Nest route limit either: the gateway's raw viewer route
 * `GET /device/stream` reserves it before the upgrade (429 `rate_limited`).
 *
 * Extension routes are limited per route and caller by `extensions/routes/rate-limits.ts`
 * (plan task 3.2b), not by a named throttler.
 */
export const NAMED_THROTTLERS: readonly NamedThrottler[] = [
  // (login, IP): 10; an attacker filling one login from one IP leaves the owner's other IPs alone (R25)
  {
    name: "login",
    group: "login",
    onSuccess: "clear",
    limit: 10,
    ttl: CREDENTIAL_WINDOW_MS,
    message: LOGIN_MSG,
    getTracker: (req) => `${loginHash(bodyLogin(req))}:${sha256(ip(req))}`,
  },
  // client IP across logins (credential stuffing): 50
  {
    name: "login-ip",
    group: "login",
    onSuccess: "refund",
    limit: 50,
    ttl: CREDENTIAL_WINDOW_MS,
    message: LOGIN_MSG,
    getTracker: ip,
  },
  // one login across IPs (distributed guessing): 100
  {
    name: "login-account",
    group: "login",
    onSuccess: "clear",
    limit: 100,
    ttl: CREDENTIAL_WINDOW_MS,
    message: LOGIN_MSG,
    getTracker: (req) => loginHash(bodyLogin(req)),
  },
  {
    name: "change-password",
    group: "change-password",
    onSuccess: "clear",
    limit: 10,
    ttl: CREDENTIAL_WINDOW_MS,
    message: "Too many failed password attempts; try again later",
    getTracker: (req) => sha256(principalAccountId(req)),
  },
  {
    name: "change-password-ip",
    group: "change-password",
    onSuccess: "refund",
    limit: 50,
    ttl: CREDENTIAL_WINDOW_MS,
    message: "Too many failed password attempts; try again later",
    getTracker: ip,
  },
  {
    name: "setup-token",
    group: "setup",
    onSuccess: "clear",
    limit: 100,
    ttl: CREDENTIAL_WINDOW_MS,
    message: "Too many setup attempts; try again later",
    getTracker: () => sha256("token"),
  },
  {
    name: "setup-ip",
    group: "setup",
    onSuccess: "refund",
    limit: 10,
    ttl: CREDENTIAL_WINDOW_MS,
    message: "Too many setup attempts; try again later",
    getTracker: ip,
  },
  {
    name: "invitation",
    group: "invitation",
    onSuccess: "clear",
    limit: 10,
    ttl: CREDENTIAL_WINDOW_MS,
    message: "Too many invitation attempts; try again later",
    getTracker: (req) => sha256(routeToken(req)),
  },
  {
    name: "invitation-ip",
    group: "invitation",
    onSuccess: "refund",
    limit: 20,
    ttl: CREDENTIAL_WINDOW_MS,
    message: "Too many invitation attempts; try again later",
    getTracker: ip,
  },
  // device sign-in codes issued per client address (each one holds Redis state for its TTL): 20.
  // Opted in with @Throttled, which counts every request before the handler: group and onSuccess
  // are unused (they matter only to CredentialThrottler).
  {
    name: "device-authorize-ip",
    group: "device-authorize",
    onSuccess: "clear",
    limit: 20,
    ttl: CREDENTIAL_WINDOW_MS,
    message: "Too many device sign-in attempts; try again later",
    getTracker: ip,
  },
  // device token polls per client address (@Throttled like device-authorize-ip): 600, one login
  // polls up to 120 times (600 s / 5 s), so several machines behind one NAT address fit
  {
    name: "device-token-ip",
    group: "device-token",
    onSuccess: "clear",
    limit: 600,
    ttl: CREDENTIAL_WINDOW_MS,
    message: "Too many device sign-in polls; try again later",
    getTracker: ip,
  },
  // Count failed credentials per address. Valid machines share no failure budget.
  {
    name: "device-connect-ip",
    group: "device-connect",
    onSuccess: "refund",
    limit: 120,
    ttl: 60_000,
    code: "rate_limited",
    message: "Too many device connection attempts. Try again later.",
    getTracker: ip,
  },
  // device stream viewer upgrades per client address (`GET /device/stream`, a raw gateway route
  // reserving through CredentialThrottler before the upgrade): every attempt costs a ticket
  // GETDEL, so an unauthenticated flood is bounded; a panel reconnects a few times a minute
  {
    name: "device-stream-ip",
    group: "device-stream",
    onSuccess: "refund",
    limit: 120,
    ttl: 60_000,
    code: "rate_limited",
    message: "Too many device stream connections; try again later",
    getTracker: ip,
  },
  // native-app sign-in code exchanges per client address (@Throttled like device-token-ip): 60.
  // The code is 32 random bytes and dies at its first try, so this only bounds the load
  {
    name: "app-auth-token-ip",
    group: "app-auth-token",
    onSuccess: "clear",
    limit: 60,
    ttl: CREDENTIAL_WINDOW_MS,
    message: "Too many app sign-in attempts; try again later",
    getTracker: ip,
  },
  // third-party sign-in starts per client address (@Throttled on GET and POST `sso/:plugin/start`):
  // 120 a minute. Each start writes a sign-in state to Redis and asks the identity extension for
  // its authorize URL (an isolated call when the extension is isolated), and the GET is public;
  // a person starts a sign-in a few times at most, so many people behind one NAT address fit
  {
    name: "sso-start-ip",
    group: "sso-start",
    onSuccess: "clear",
    limit: 120,
    ttl: 60_000,
    message: "Too many sign-in attempts; try again in a minute",
    getTracker: ip,
  },
  // user codes tried per signed-in person (guessing another machine's code): 10, refunded on success
  {
    name: "device-code-account",
    group: "device-code",
    onSuccess: "refund",
    limit: 10,
    ttl: CREDENTIAL_WINDOW_MS,
    message: "Too many device code attempts; try again later",
    getTracker: (req) => sha256(principalAccountId(req)),
  },
  // client code crash reports per signed-in account (counted before the handler): 20 / minute
  {
    name: "client-reports",
    group: "client-reports",
    onSuccess: "clear",
    limit: 20,
    ttl: 60_000,
    message: "Too many client reports; try again later",
    getTracker: (req) => sha256(principalAccountId(req)),
  },
  // setup check runs per signed-in person (setup guides v2 §10.5): 30 a minute, every request
  // counts (@Throttled); a cached answer costs no third-party call but still counts, as the page
  // asks at most once per row and stale result. The edge of the route (with `retry-after`): the
  // budget shared with the Platform tool's setup.check is SetupChecksService's own counter
  {
    name: "setup-check",
    group: "setup-check",
    onSuccess: "clear",
    limit: 30,
    ttl: 60_000,
    message: "Too many setup check runs; try again in a minute",
    code: "rate_limited",
    getTracker: (req) => sha256(principalAccountId(req)),
  },
  // public share link lookups per client address (file sharing spec §3): 30 misses in 10 minutes.
  // Reserved via CredentialThrottler before the lookup; a live share refunds the attempt, so only
  // unknown, revoked, expired or refused codes count (codes cannot be enumerated)
  {
    name: "share-open",
    group: "share-open",
    onSuccess: "refund",
    limit: 30,
    ttl: 600_000,
    code: "rate_limited",
    message: "Too many share link requests; try again later",
    getTracker: ip,
  },
  // file upload finalizes per signed-in person (file library spec §3): 60 a minute, every request
  // counts (@Throttled); each one reads a whole upload into memory and copies it
  {
    name: "file-finalize",
    group: "file-finalize",
    onSuccess: "clear",
    limit: 60,
    ttl: 60_000,
    message: "Too many file uploads finished at once; try again in a minute",
    code: "rate_limited",
    getTracker: (req) => sha256(principalAccountId(req)),
  },
];

/** The storage key of a named throttler's counter for a tracker (shared by the guard and success paths). */
export const throttlerKey = (name: string, tracker: string) => sha256(`${name}:${tracker}`);
