import type {
  ChannelWebhookRequest,
  ChannelWebhookResponse,
  ChannelWebhookResult,
  InboundEvent,
  Logger,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Redis } from "ioredis";
import { ApiError, type ErrorCode, errorBody } from "../errors.js";
import { ExtensionUnloadedError, type InflightEntry } from "../extensions/inflight.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { LockService } from "../infra/lock/lock.service.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import { ChannelConnections } from "./connections.service.js";
import { ChannelInbound } from "./inbound.js";

/**
 * Deadline of one webhook request: connection lookups, the plugin's `webhook.handle` and handing
 * its events to `onEvent` (platform ack deadlines are a few seconds). Past it the kernel answers 503.
 */
export const WEBHOOK_HANDLE_TIMEOUT_MS = 10_000;
/** How long a connection's decrypted runtime (plugin + config) is reused across requests. */
export const WEBHOOK_RUNTIME_CACHE_MS = 5_000;
/** The timings of {@link ChannelWebhooks}. */
export interface ChannelWebhookTimings {
  /** The deadline of one request (ms), default {@link WEBHOOK_HANDLE_TIMEOUT_MS}. */
  handleTimeoutMs: number;
  /** How long a connection's runtime is reused (ms; 0 disables the cache), default {@link WEBHOOK_RUNTIME_CACHE_MS}. */
  runtimeCacheMs: number;
}
/** Optional provider: {@link ChannelWebhookTimings} that replace some defaults (tests). */
export const CHANNEL_WEBHOOK_TIMINGS = Symbol("CHANNEL_WEBHOOK_TIMINGS");
/** Most connections whose runtime is cached in one process. */
export const WEBHOOK_RUNTIME_CACHE_MAX = 1_000;

/** How long a connection's last accepted webhook is remembered (`capybara:webhook-received`). */
export const WEBHOOK_SEEN_TTL_SECONDS = 7 * 24 * 3600;
/** When the gateway last accepted a verified webhook for the connection (ISO time, TTL 7 days). */
export const webhookSeenKey = (connectionId: string) => `capk:channel-webhook-seen:${connectionId}`;
/** The minute gate of {@link webhookSeenKey}: the marker is written at most once a minute. */
const webhookSeenMinuteKey = (connectionId: string, minute: number) =>
  `capk:channel-webhook-seen-min:${connectionId}:${minute}`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Headers every webhook response carries; a plugin cannot override them (the body is never meant to
 * be rendered or sniffed by a browser).
 */
export const WEBHOOK_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'",
};

/** Response headers a plugin may not set (the HTTP server owns framing, cookies and the above). */
const DROPPED_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "content-length",
  "keep-alive",
  "set-cookie",
  "transfer-encoding",
  ...Object.keys(WEBHOOK_SECURITY_HEADERS),
]);

const jsonError = (status: number, code: ErrorCode, message: string): ChannelWebhookResponse => ({
  status,
  headers: { "content-type": "application/json; charset=utf-8" },
  body: JSON.stringify(errorBody(code, message)),
});

/**
 * The one answer for an unknown connection, a connection not in webhook mode, a disabled one, or
 * one whose plugin is off for its org: the response never reveals whether the connection exists.
 */
const notFound = () =>
  jsonError(404, "channel.webhook_not_found", "No webhook is registered at this address");

const retryLater = () =>
  jsonError(503, "channel.webhook_retry", "The event could not be accepted; retry later");

/** Thrown by {@link raceAbort} when the request's deadline (or the platform hanging up) wins. */
class WebhookDeadline extends Error {}

/** Settles with `p`, or rejects with {@link WebhookDeadline} once `signal` aborts (whatever `p` does). */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(new WebhookDeadline());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new WebhookDeadline());
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

type Runtime = Awaited<ReturnType<ChannelConnections["runtime"]>>;

/**
 * Channel webhook inbound (F8 / F9), gateway role only. The gateway route
 * `POST /channels/webhook/:connectionId` hands every request here; the kernel applies no auth, so
 * everything a request can do goes through the plugin's `webhook.handle`, which verifies the
 * signature, decrypts and checks timestamps:
 * - unknown connection, not in webhook mode, not active or plugin off for the org → uniform 404
 *   `channel.webhook_not_found` (the connection row is read on every request);
 * - plugin not loaded on this replica, being disabled / upgraded, or stored config no longer valid →
 *   503 `extension.unavailable`.
 *   Deliberate tradeoff: during a rolling upgrade the platform retries and reaches a replica that
 *   has the plugin. It is only reachable with the UUID of an existing webhook-mode connection
 *   (the URL the platform already has), so it reveals nothing to a guesser;
 * - `respond` → written back (minus framing / cookie headers);
 * - `events` → each goes through the same `onEvent` as the long connection (dedupe by `messageId` /
 *   `eventId`, durable enqueue); the plugin's `ack` is written only after every one resolved, and
 *   any rejection answers 503 `channel.webhook_retry` so the platform redelivers;
 * - `reject` → that status (400 / 401 / 403), nothing enqueued;
 * - plugin throws or returns something else → 500 `internal`;
 * - the whole request (connection lookups, handle, onEvent) has one deadline ({@link WEBHOOK_HANDLE_TIMEOUT_MS}): a
 *   plugin that ignores its `signal` or an enqueue stuck on Redis answers 503 `channel.webhook_retry`
 *   when it passes (late work is not cancelled; dedupe makes the redelivery safe).
 * - `webhook.handle` counts toward the plugin instance's in-flight calls: a disable or upgrade waits
 *   for it (`extensionHost.drainSeconds`) before `dispose`; past that the call is aborted → 503
 *   `channel.webhook_retry`.
 * Every response carries {@link WEBHOOK_SECURITY_HEADERS}.
 * - An accepted `events` result (every event handed to `onEvent`) sets the marker
 *   {@link webhookSeenKey} (the setup check `capybara:webhook-received`), at most once a minute per
 *   connection (`LockService.lease`, `SET NX` with a 60 s TTL, on a minute key), in Redis with a TTL, never in PG; a Redis error
 *   never fails the request.
 *
 * The decrypted runtime (plugin implementation + config) is cached per connection for a few seconds
 * (bounded, process local), so unauthenticated requests stay cheap before the signature check. It is
 * a read-through cache only: the kernel calls {@link invalidate} on `channel.changed` (config rotation,
 * mode switch, deletion…) and {@link invalidateAll} when a plugin instance changes; a generation
 * counter keeps a fetch that started before `invalidateAll` from storing the old plugin instance.
 */
@Injectable()
export class ChannelWebhooks {
  private readonly runtimes = new Map<
    string,
    { orgId: string; value: Runtime; expiresAt: number }
  >();
  /** Bumped by {@link invalidateAll}: a fetch started before the bump is not stored. */
  private generation = 0;
  /** The deadline of one request. */
  private readonly handleTimeoutMs: number;
  /** How long a connection's runtime is reused; 0 disables the cache. */
  private readonly runtimeCacheMs: number;

  constructor(
    @Inject(ChannelConnections)
    private readonly connections: Pick<ChannelConnections, "row" | "runtime">,
    @Inject(ChannelInbound) private readonly inbound: Pick<ChannelInbound, "onEvent">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<Logger, "warn">,
    /** The minute gate of the seen marker (`SET NX` with a TTL). */
    @Inject(LockService) private readonly locks: Pick<LockService, "lease">,
    @Inject(REDIS) private readonly redis: Pick<Redis, "set">,
    @Optional() @Inject(CHANNEL_WEBHOOK_TIMINGS) timings: Partial<ChannelWebhookTimings> = {},
  ) {
    this.handleTimeoutMs = timings.handleTimeoutMs ?? WEBHOOK_HANDLE_TIMEOUT_MS;
    this.runtimeCacheMs = timings.runtimeCacheMs ?? WEBHOOK_RUNTIME_CACHE_MS;
  }

  /** Drops the cached runtime of one connection (on `channel.changed`). */
  invalidate(connectionId: string): void {
    this.runtimes.delete(connectionId);
  }

  /** Drops every cached runtime (a plugin was replaced, revoked or reloaded). */
  invalidateAll(): void {
    this.generation++;
    this.runtimes.clear();
  }

  async handle(
    connectionId: string,
    request: ChannelWebhookRequest,
    signal: AbortSignal,
  ): Promise<ChannelWebhookResponse> {
    return secure(await this.respond(connectionId, request, signal));
  }

  /**
   * Records that a verified webhook arrived for the connection: the minute gate first (`NX`), then
   * the marker, both with a TTL. Failures are logged and swallowed (the platform got its ack).
   */
  private async markSeen(connectionId: string): Promise<void> {
    try {
      const minute = Math.floor(Date.now() / 60_000);
      if (!(await this.locks.lease(webhookSeenMinuteKey(connectionId, minute), "1", 60_000)))
        return;
      await this.redis.set(
        webhookSeenKey(connectionId),
        new Date().toISOString(),
        "EX",
        WEBHOOK_SEEN_TTL_SECONDS,
      );
    } catch (err) {
      this.log.warn("cannot record the channel webhook marker", { connectionId, err });
    }
  }

  private async runtime(
    connectionId: string,
    orgId: string,
    deadline: AbortSignal,
  ): Promise<Runtime> {
    const ttl = this.runtimeCacheMs;
    const now = Date.now();
    const hit = this.runtimes.get(connectionId);
    if (hit?.orgId === orgId && hit.expiresAt > now) return hit.value;
    const generation = this.generation;
    const value = await raceAbort(this.connections.runtime(connectionId), deadline);
    // A plugin instance changed while fetching: use the value once, keep no stale instance
    if (ttl > 0 && generation === this.generation) {
      this.runtimes.delete(connectionId);
      while (this.runtimes.size >= WEBHOOK_RUNTIME_CACHE_MAX) {
        const oldest = this.runtimes.keys().next().value;
        if (oldest === undefined) break;
        this.runtimes.delete(oldest);
      }
      this.runtimes.set(connectionId, { orgId, value, expiresAt: now + ttl });
    }
    return value;
  }

  private async respond(
    connectionId: string,
    request: ChannelWebhookRequest,
    signal: AbortSignal,
  ): Promise<ChannelWebhookResponse> {
    if (!UUID_RE.test(connectionId)) return notFound();
    // One deadline for the whole request (DB lookups, handle, onEvent); also aborts when the
    // platform hangs up
    // abort-any(short): roots are this request's controller and a 10 s timeout
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.handleTimeoutMs)]);
    try {
      return await this.respondBefore(connectionId, request, deadline);
    } catch (err) {
      if (!(err instanceof WebhookDeadline)) throw err;
      this.log.warn("channel webhook timed out; the platform will retry", { connectionId });
      return retryLater();
    }
  }

  private async respondBefore(
    connectionId: string,
    request: ChannelWebhookRequest,
    deadline: AbortSignal,
  ): Promise<ChannelWebhookResponse> {
    // org-filter: deployment-wide lookup of the connection addressed by an incoming webhook
    const row = await asPlatform("identify the connection receiving a channel webhook", () =>
      raceAbort(this.connections.row(connectionId), deadline),
    );
    if (
      row === undefined ||
      row.inboundMode !== "webhook" ||
      row.status !== "active" ||
      !row.pluginEnabled
    ) {
      this.invalidate(connectionId);
      return notFound();
    }
    return withOrgScope(row.orgId, () =>
      this.handleInOrg(connectionId, row.orgId, request, deadline),
    );
  }

  private async handleInOrg(
    connectionId: string,
    orgId: string,
    request: ChannelWebhookRequest,
    deadline: AbortSignal,
  ): Promise<ChannelWebhookResponse> {
    const loaded = await this.loadRuntimeOrResponse(connectionId, orgId, deadline);
    if ("response" in loaded) return loaded.response;
    const { runtime } = loaded;
    const webhook = runtime.channel.webhook;
    if (webhook === undefined) return notFound();

    // The call counts toward the plugin instance's in-flight work under the channel's `provides:`
    // key, so disabling or upgrading the plugin drains it before `dispose` (and aborts it past
    // extensionHost.drainSeconds), and withdrawing the channel registration aborts it.
    let inflight: InflightEntry | undefined;
    try {
      inflight = runtime.inflight?.enter(deadline);
    } catch (err) {
      if (!(err instanceof ExtensionUnloadedError)) throw err;
      // The cached runtime belongs to a revoked instance: the next request loads the new one
      this.invalidate(connectionId);
      return jsonError(503, "extension.unavailable", "The channel is not available right now");
    }
    const callSignal = inflight?.signal ?? deadline;
    try {
      const invoked = await this.invokeWebhook(connectionId, runtime, webhook, request, callSignal);
      if ("response" in invoked) return invoked.response;
      if (callSignal.aborted) return retryLater();
      return await this.handleWebhookResult(connectionId, invoked.result, callSignal);
    } finally {
      inflight?.leave();
    }
  }

  private async loadRuntimeOrResponse(
    connectionId: string,
    orgId: string,
    deadline: AbortSignal,
  ): Promise<{ runtime: Runtime } | { response: ChannelWebhookResponse }> {
    try {
      return { runtime: await this.runtime(connectionId, orgId, deadline) };
    } catch (err) {
      if (err instanceof WebhookDeadline) throw err;
      if (
        err instanceof ApiError &&
        (err.code === "channel.not_found" ||
          err.code === "extension.not_enabled" ||
          err.code === "channel.provider_paused")
      ) {
        return { response: notFound() };
      }
      this.log.warn("channel webhook cannot load its connection", {
        connectionId,
        code: err instanceof ApiError ? err.code : undefined,
      });
      return {
        response: jsonError(503, "extension.unavailable", "The channel is not available right now"),
      };
    }
  }

  private async invokeWebhook(
    connectionId: string,
    runtime: Runtime,
    webhook: NonNullable<Runtime["channel"]["webhook"]>,
    request: ChannelWebhookRequest,
    callSignal: AbortSignal,
  ): Promise<{ result: ChannelWebhookResult } | { response: ChannelWebhookResponse }> {
    try {
      const result = await raceAbort(
        Promise.resolve().then(() =>
          webhook.handle({ connectionId, config: runtime.config, request, signal: callSignal }),
        ),
        callSignal,
      );
      return { result };
    } catch (err) {
      if (err instanceof WebhookDeadline) {
        this.log.warn("channel webhook handler timed out; the platform will retry", {
          connectionId,
        });
        return { response: retryLater() };
      }
      // The kernel log redacts the connection's secrets (runtime() registered them)
      this.log.warn("channel webhook handler failed", { connectionId, err });
      return { response: jsonError(500, "internal", "Internal error") };
    }
  }

  private async handleWebhookResult(
    connectionId: string,
    result: ChannelWebhookResult,
    callSignal: AbortSignal,
  ): Promise<ChannelWebhookResponse> {
    if (result?.kind === "respond") return sanitize(result.response);
    if (result?.kind === "reject") return rejected(result.status);
    if (result?.kind === "events" && Array.isArray(result.events)) {
      for (const e of result.events as InboundEvent[]) {
        try {
          if (callSignal.aborted) return retryLater();
          await raceAbort(this.inbound.onEvent(connectionId, e), callSignal);
        } catch (err) {
          this.log.warn("channel webhook event not accepted; the platform will retry", {
            connectionId,
            ...(err instanceof WebhookDeadline ? { timedOut: true } : { err }),
          });
          return retryLater();
        }
      }
      await this.markSeen(connectionId);
      return callSignal.aborted ? retryLater() : sanitize(result.ack);
    }
    this.log.warn("channel webhook handler returned an invalid result", { connectionId });
    return jsonError(500, "internal", "Internal error");
  }
}

/** Generic codes for the statuses a plugin may reject with (same as the HTTP error filter's). */
const REJECT_CODES = { 400: "validation_failed", 401: "auth.required", 403: "forbidden" } as const;

function rejected(status: number): ChannelWebhookResponse {
  const s = status === 401 || status === 403 ? status : 400;
  return jsonError(s, REJECT_CODES[s], "Webhook request rejected");
}

/** The plugin's response with a valid status and only string headers it may set. */
function sanitize(r: ChannelWebhookResponse | undefined): ChannelWebhookResponse {
  const status =
    r !== undefined && Number.isInteger(r.status) && r.status >= 200 && r.status <= 599
      ? r.status
      : 500;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(r?.headers ?? {})) {
    if (typeof value === "string" && !DROPPED_HEADERS.has(name.toLowerCase())) {
      headers[name] = value;
    }
  }
  return {
    status,
    headers,
    ...(typeof r?.body === "string" && { body: r.body }),
  };
}

/** Adds {@link WEBHOOK_SECURITY_HEADERS}, replacing any same-named header whatever its case. */
function secure(r: ChannelWebhookResponse): ChannelWebhookResponse {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(r.headers ?? {})) {
    if (!(name.toLowerCase() in WEBHOOK_SECURITY_HEADERS)) headers[name] = value;
  }
  return { ...r, headers: { ...headers, ...WEBHOOK_SECURITY_HEADERS } };
}
