import { Transform, type TransformCallback } from "node:stream";
import type { FastifyRequest } from "fastify";
import { normalizeGitRepo } from "../automations/grant-rules.js";
import { productName } from "../config/product-name.js";
import type { KernelConfig } from "../config/schema.js";
import { gitAskedNote, gitPolicyDeniedNote, gitUnattendedNote } from "../tools/git-asks.js";
import type { GitPushDecision } from "../tools/git-push-policy.js";

/** The route prefix. */
export const GIT_GATEWAY_PREFIX = "/git/v1/";

/** The smart-HTTP services. */
export type GitService = "git-upload-pack" | "git-receive-pack";

/** A parsed gateway path. */
export interface GitGatewayTarget {
  host: string;
  /** `<owner>/<repo>` as written (validated), for the upstream URL. */
  path: string;
  /** `<owner>/<repo>` normalized (lower case, no `.git`), for policy and allowlists. */
  repo: string;
  /** `info/refs` (GET, with `service`) or the service endpoint itself (POST). */
  endpoint: "info/refs" | GitService;
  service: GitService;
}

/**
 * Test seam (`KernelAppOptions.overrides`): the upstream origin of a git host (default
 * `https://<host>`), e.g. a loopback fake for `github.com`. Production validation is unchanged:
 * the fake is reached through the same `safeFetch` rules (loopback http only under
 * `tools.oauthAllowInsecureLoopback`).
 */
export const GIT_UPSTREAM_ORIGIN = Symbol("GIT_UPSTREAM_ORIGIN");
export type GitUpstreamOrigin = (host: string) => string;

const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
const SEGMENT_RE = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * Parses `/git/v1/<host>/<owner>/<repo>[.git]/<endpoint>` with its query: GET `info/refs` with
 * `service=git-upload-pack|git-receive-pack` and nothing else in the query, or POST
 * `git-upload-pack` / `git-receive-pack` without a query. Anything else (dumb HTTP, other paths,
 * other methods) is null (404).
 */
export function parseGitGatewayPath(method: string, url: string): GitGatewayTarget | null {
  const q = url.indexOf("?");
  const pathname = q >= 0 ? url.slice(0, q) : url;
  const query = q >= 0 ? url.slice(q + 1) : "";
  if (!pathname.startsWith(GIT_GATEWAY_PREFIX)) return null;
  const parts = pathname.slice(GIT_GATEWAY_PREFIX.length).split("/");
  const parsed = parseEndpoint(method, parts, query);
  if (parsed === null) return null;
  const [host, owner, name] = parsed.head;
  if (host === undefined || owner === undefined || name === undefined) return null;
  if (!HOST_RE.test(host)) return null;
  if (!SEGMENT_RE.test(owner) || !SEGMENT_RE.test(name)) return null;
  const bare = name.replace(/\.git$/i, "");
  // one `.git` suffix only: `app.git.git` would be decided as `app` but requested as `app.git`
  if (/\.git$/i.test(bare)) return null;
  const repo = normalizeGitRepo(`${owner}/${bare}`);
  if (repo === null) return null;
  return {
    host,
    path: `${owner}/${bare}`,
    repo,
    endpoint: parsed.endpoint,
    service: parsed.service,
  };
}

function parseEndpoint(
  method: string,
  parts: string[],
  query: string,
): { endpoint: GitGatewayTarget["endpoint"]; service: GitService; head: string[] } | null {
  if (parts.length === 5 && parts[3] === "info" && parts[4] === "refs") {
    if (method !== "GET") return null;
    const params = new URLSearchParams(query);
    const svc = params.get("service");
    if (
      [...params.keys()].length !== 1 ||
      (svc !== "git-upload-pack" && svc !== "git-receive-pack")
    ) {
      return null;
    }
    return { endpoint: "info/refs", service: svc, head: parts.slice(0, 3) };
  }
  if (parts.length === 4 && (parts[3] === "git-upload-pack" || parts[3] === "git-receive-pack")) {
    if (method !== "POST" || query !== "") return null;
    return { endpoint: parts[3], service: parts[3], head: parts.slice(0, 3) };
  }
  return null;
}

/**
 * Whether the ticket's repository allowlist admits `repo` (normalized). Entries are
 * `<owner>/<repo>`, `<owner>/*` or `*`, compared case-insensitively; no list admits every one.
 */
export function repoAllowed(repos: readonly string[] | undefined, repo: string): boolean {
  if (repos === undefined) return true;
  return repos.some((entry) => {
    const e = entry
      .trim()
      .toLowerCase()
      .replace(/\.git$/, "");
    if (e === "*") return true;
    if (e.endsWith("/*")) return repo.startsWith(e.slice(0, -1));
    return e === repo;
  });
}

/** Request headers relayed upstream (spec §5.3); `user-agent` is suffixed. */
export const FORWARD_REQUEST = [
  "content-type",
  "content-encoding",
  "accept",
  "git-protocol",
] as const;
/**
 * Response headers relayed downstream. `content-encoding` is not among them: the fetch below
 * decodes compressed answers, so the bytes sent on are identity-encoded.
 */
export const FORWARD_RESPONSE = ["content-type", "cache-control", "expires", "pragma"] as const;

/** The Redis counter of a run's relayed bytes. */
export const gitBytesKey = (runId: string) => `git-bytes:${runId}`;
/** The Redis counter of an org's open gateway requests. */
export const gitConcurrencyKey = (orgId: string) => `git-conc:${orgId}`;
/** The byte counter lives a day after the run's last transfer (runs end long before). */
export const BYTES_TTL_SECONDS = 24 * 60 * 60;
/**
 * The concurrency counter's TTL, refreshed by every request: a replica that died holding slots
 * frees them at the latest this long after the org's last request.
 */
export const CONCURRENCY_TTL_SECONDS = 15 * 60;
/** Bytes counted locally before they are added to the Redis counter. */
export const BYTES_FLUSH = 256 * 1024;

/**
 * Texts git prints (`remote: …`); every answer prefixes them with the platform name
 * (`<platform.name>: …`, read per request: the field is hot).
 */
export const TICKET_REFUSED =
  "the git ticket is not valid (expired, revoked, or the task has ended). Run the command again from the agent's task.";
export const TOO_MANY =
  "too many git transfers are running in this organization; try again shortly.";
export const BYTES_EXCEEDED =
  "this task reached its git transfer limit (tools.git.maxBytesPerRun).";
export const NOT_AN_ENDPOINT = "not a git smart-HTTP endpoint.";
export const reconnect = (host: string) =>
  `${host} refused the connection's credential. Reconnect it under Settings → Connectors, then run the command again.`;
/** An org-owned input is missing (the connector is needs_config): not the member's to reconnect. */
export const orgUnconfigured = (host: string) =>
  `the connector that serves ${host} needs to be configured by an organization admin under Settings → Connectors before it can be used.`;
export const repoRefused = (repo: string) => `this task may not use the repository ${repo}.`;
export const upstreamFailed = (host: string, detail: string) =>
  `the request to ${host} failed (${detail}).`;
export const BAD_PUSH = (why: string) => `the push could not be read (${why}).`;
export const notConnected = (host: string) =>
  `you have no connection that can reach ${host}. Connect one under Settings → Connectors, then run the command again.`;

export class GitBytesExceeded extends Error {
  constructor() {
    super("git transfer limit reached");
    this.name = "GitBytesExceeded";
  }
}

/** Minimal interface of a byte meter used by {@link Transfer} and {@link meterStream}. */
export interface TransferMeter {
  readonly moved: number;
  readonly exceeded: boolean;
  add(n: number): Promise<void>;
  flush(): Promise<void>;
}

/**
 * The guards of one authenticated request, from the moment it holds an org slot: the idle timer
 * (any byte either way resets it; when it fires, {@link ac} aborts, which cuts the upstream call
 * and destroys the request), the byte meter, and the slot itself, held until the response is over
 * (the drain of a refused push's pack happens before the answer). In-flight transfers are
 * not tracked by `GracefulShutdown`: a replica that stops cuts them with its connections, and the
 * slots they held fall back to the counter's TTL.
 */
export class Transfer<M extends TransferMeter = TransferMeter> {
  readonly ac = new AbortController();
  private idle: NodeJS.Timeout | undefined;
  private open = true;
  constructor(
    readonly meter: M,
    private readonly idleMs: number,
    private readonly release: () => void,
  ) {}

  /** Resets the idle timer (a no-op once the transfer is over). */
  readonly touch = (): void => {
    if (this.idle !== undefined) clearTimeout(this.idle);
    this.idle = undefined;
    if (!this.open) return;
    this.idle = setTimeout(() => this.ac.abort(new Error("idle")), this.idleMs);
  };

  /** The response is over: stops the timer, flushes the meter and frees the slot (once). */
  drop(): void {
    if (!this.open) return;
    this.open = false;
    if (this.idle !== undefined) clearTimeout(this.idle);
    this.idle = undefined;
    void this.meter.flush().catch(() => {});
    this.release();
  }
}

/** A pass-through that counts bytes and resets the idle timer (backpressure kept). */
export function meterStream(meter: TransferMeter, touch: () => void): Transform {
  return new Transform({
    transform(chunk: Buffer, _enc, done: TransformCallback) {
      touch();
      meter.add(chunk.length).then(
        () => done(null, chunk),
        (e: unknown) => done(e as Error),
      );
    },
    flush(done: TransformCallback) {
      meter.flush().then(
        () => done(),
        (e: unknown) => done(e as Error),
      );
    },
  });
}

/**
 * What the `git.push` audit row of one receive-pack carries; `result` stays undefined for requests
 * that are not a push attempt (a fetch, an unreadable body, the allowed ref advertisement).
 */
export interface PushAudit {
  /** Ref names only. */
  refs: string[];
  /** `ok` | `empty` (no ref commands) | `refused:<reason>` | `upstream:<status>` | `error`. */
  result?: string;
}

/** What one request is logged with (never a ticket or a token). */
export interface LogFields {
  ticket?: string;
  host?: string;
  repo?: string;
  service?: string;
  [k: string]: unknown;
}

export const defaultOrigin: GitUpstreamOrigin = (host) => `https://${host}`;

export const contentTypeOf = (req: FastifyRequest): string =>
  String(req.headers["content-type"] ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase() ?? "";

/**
 * How the gateway prefixes what git prints (`remote: <platform.name>: …`), so a person reading the
 * output of git knows which side refused.
 */
export function gitSays(config: Pick<KernelConfig, "platform">): (message: string) => string {
  const name = productName(config);
  return (message) => `${name}: ${message}`;
}

/** The note a refused push carries (the model reads it in the command's output). */
export function refusalNote(repo: string, refs: string[], d: GitPushDecision): string {
  if (d.decision === "ask") return gitAskedNote(repo);
  if (d.reason === "unattended") return gitUnattendedNote(repo, refs);
  return gitPolicyDeniedNote(repo, refs);
}

/** Maps a push refusal decision to the outcome recorded for the exec's git ask. */
export function refusalOutcome(decision: GitPushDecision): "ask" | "unattended" | "denied" {
  if (decision.decision === "ask") return "ask";
  if (decision.reason === "unattended") return "unattended";
  return "denied";
}

/** Builds the upstream smart-HTTP URL and relayed request headers. */
export function buildUpstreamRequest(
  req: FastifyRequest,
  target: GitGatewayTarget,
  upstreamOrigin?: GitUpstreamOrigin,
): { url: string; headers: Headers } {
  const query = target.endpoint === "info/refs" ? `?service=${target.service}` : "";
  const url = `${(upstreamOrigin ?? defaultOrigin)(target.host)}/${target.path}.git/${target.endpoint}${query}`;
  const headers = new Headers();
  for (const name of FORWARD_REQUEST) {
    const v = req.headers[name];
    if (typeof v === "string") headers.set(name, v);
  }
  const ua = req.headers["user-agent"];
  headers.set(
    "user-agent",
    `${typeof ua === "string" ? `${ua.slice(0, 200)} ` : ""}capybara-git-gateway`,
  );
  return { url, headers };
}
