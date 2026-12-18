import { createHmac, randomBytes } from "node:crypto";
import type { Agent, Dispatcher } from "undici";
import { type LinkedSignal, linkSignals } from "../linked-signal.js";
import { untilAborted } from "../until-aborted.js";
import { proxyAgent } from "./proxy.js";
import { type NetPolicy, normalizeHost } from "./public-address.js";
import {
  InterceptedDispatcher,
  pinnedAgent,
  type SafeFetchOptions,
  safeFetch,
  testResolvedRoute,
  urlPort,
} from "./safe-fetch.js";

const MAX_CLIENTS = 64;
const MAX_CLIENTS_PER_TENANT = 16;
const BODY_PROGRESS_TIMEOUT_MS = 5 * 60_000;
const IDLE_MS = 30_000;

type ObserveWait = (queued: boolean, seconds: number) => void;

// Let Undici own admission, including H2 multiplexing. A cold connection alone is not a queue.
// Inspect the queue synchronously after dispatch. Once queued, the time until the request
// starts can include connection setup, but never upstream response or body time.
function measuredDispatcher(agent: Agent, observe: ObserveWait): Dispatcher {
  return new InterceptedDispatcher(agent, (dispatch) => (opts, handler) => {
    const start = performance.now();
    let queued = false;
    let recorded = false;
    const accepted = dispatch(opts, {
      ...handler,
      onRequestStart(controller, context) {
        const first = !recorded;
        recorded = true;
        const wait = first && queued ? (performance.now() - start) / 1000 : 0;
        // Undici can dequeue an already cancelled fetch. Its start handler
        // aborts synchronously before sending anything in that case.
        handler.onRequestStart?.call(this, controller, context);
        if (first && !controller.aborted) observe(queued, wait);
      },
    });
    // A queued request always leaves the dispatcher busy: an accepted one started or is connecting.
    // Building the stats walks every client, so only a busy dispatcher pays for it.
    if (!recorded && !accepted) {
      const stats = agent.stats[String(opts.origin)];
      // A single Client also counts a connecting request and a deferred H2 body as pending.
      // Require backpressure and an earlier request before counting a wait there.
      if (stats)
        queued = "queued" in stats ? stats.queued > 0 : stats.pending > 0 && stats.size > 1;
    }
    return accepted;
  });
}

type Entry = {
  agent: Agent;
  dispatcher: Dispatcher;
  route: string;
  users: number;
  authorities: readonly AbortSignal[];
  orgs: readonly (string | undefined)[];
  partition: readonly (string | undefined)[];
  tenant: string;
  pooled: boolean;
  drained?: true;
  stop: AbortController;
  dispose(): void;
  idle?: NodeJS.Timeout | undefined;
};

/** One per revision. Creation requires safeFetch's freshly checked route. */
export class PinnedClientPool {
  private readonly entries = new Map<string, Entry>();
  private readonly draining = new Set<Entry>();
  private readonly oneShot = new Set<Entry>();
  private readonly routeKey = randomBytes(32);
  private epoch = new AbortController();
  private closed = false;

  constructor(
    private readonly idleMs = IDLE_MS,
    private readonly connections = 1,
    private readonly bodyProgressMs = BODY_PROGRESS_TIMEOUT_MS,
    private readonly observeWait?: ObserveWait,
  ) {}

  private destroy(origin: string, entry: Entry) {
    if (this.entries.get(origin) === entry) this.entries.delete(origin);
    entry.dispose();
    entry.stop.abort(new Error("Egress client retired"));
    this.draining.delete(entry);
    this.oneShot.delete(entry);
    clearTimeout(entry.idle);
    void entry.agent.destroy().catch(() => {});
  }

  private retire(origin: string, entry: Entry) {
    if (entry.users === 0) {
      this.destroy(origin, entry);
      return;
    }
    this.entries.delete(origin);
    clearTimeout(entry.idle);
    this.draining.add(entry);
    void entry.agent
      .close()
      .catch(() => {})
      .finally(() => {
        entry.drained = true;
        if (entry.users === 0 && this.draining.has(entry)) this.destroy(origin, entry);
      });
  }

  revokeOrg(org: string) {
    this.revokeWhere((_partition, orgs) => orgs.includes(org));
  }

  revokeWhere(
    matches: (
      partition: readonly (string | undefined)[],
      orgs: readonly (string | undefined)[],
    ) => boolean,
  ) {
    for (const [key, entry] of this.entries) {
      if (matches(entry.partition, entry.orgs)) this.destroy(key, entry);
    }
    for (const entries of [this.draining, this.oneShot]) {
      for (const entry of entries) {
        if (matches(entry.partition, entry.orgs)) this.destroy("", entry);
      }
    }
  }

  reset() {
    this.epoch.abort(new Error("Egress client retired"));
    this.epoch = new AbortController();
    for (const [origin, entry] of this.entries) this.destroy(origin, entry);
    for (const entry of this.draining) this.destroy("", entry);
    for (const entry of this.oneShot) this.destroy("", entry);
  }

  close() {
    this.closed = true;
    this.reset();
  }

  private canPool(tenant: string): boolean {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.tenant === tenant) count++;
    }
    for (const entry of this.draining) {
      if (entry.tenant === tenant) count++;
    }
    if (count < MAX_CLIENTS_PER_TENANT && this.entries.size + this.draining.size < MAX_CLIENTS) {
      return true;
    }
    // An org may recycle its own idle clients. Saturation leaves other tenants' clients in place.
    const idle = [...this.entries].find(
      ([, entry]) => entry.tenant === tenant && entry.users === 0,
    );
    if (!idle) return false;
    this.destroy(...idle);
    return true;
  }

  /** Push reads and classifies its bounded response within the streaming checkout. */
  async fetch<T>(
    url: string,
    init: RequestInit & { signal: AbortSignal },
    policy: NetPolicy,
    options: Omit<SafeFetchOptions, "acquireDispatcher" | "retry" | "wrapBody">,
    consume: (response: Response) => Promise<T>,
  ): Promise<T> {
    // The epoch outlives the request: a linked signal, detached when the request ends.
    const link = linkSignals([this.epoch.signal, init.signal]);
    const { signal } = link;
    try {
      const response = await this.fetchResponse(url, { ...init, signal }, policy, options);
      try {
        const result = await untilAborted(consume(response), signal);
        signal.throwIfAborted();
        return result;
      } finally {
        await response.body?.cancel().catch(() => {});
      }
    } finally {
      link.dispose();
    }
  }

  /**
   * Each request checks the route before leasing a dispatcher for the life of its body.
   * `shared` is the caller's own linked signal for this request (`init.signal` is its signal): the
   * pool follows the epoch and the authorities on it instead of linking another, and disposes it
   * once the request lets go of the dispatcher (its body finished, was cancelled or abandoned, or
   * the request failed).
   */
  async fetchResponse(
    url: string,
    init: RequestInit & { signal: AbortSignal },
    policy: NetPolicy,
    options: Omit<SafeFetchOptions, "acquireDispatcher" | "retry" | "wrapBody">,
    partition: readonly (string | undefined)[] = [],
    authorities: readonly AbortSignal[] = [],
    orgs: readonly [string | undefined, string | undefined] = [undefined, undefined],
    shared?: LinkedSignal,
  ): Promise<Response> {
    // The epoch, the authorities and the client outlive the request: one linked signal for the
    // request and its body, detached by `release` (linked-signal.ts).
    let link: LinkedSignal;
    if (shared === undefined) {
      link = linkSignals([this.epoch.signal, init.signal, ...authorities]);
    } else {
      link = shared;
      if (init.signal !== shared.signal) link.follow(init.signal);
      link.follow(this.epoch.signal);
      for (const authority of authorities) link.follow(authority);
    }
    const { signal } = link;
    const org = orgs[1] ?? orgs[0];
    const tenant = org === undefined ? "platform" : `org:${org}`;
    const key = JSON.stringify([tenant, ...partition, checkedOrigin(url)]);
    const before = this.entries.get(key);
    let checkout: Entry | undefined;
    let tracked = false;
    let detached = false;
    const release = () => {
      if (!detached) {
        detached = true;
        link.dispose();
      }
      const entry = checkout;
      checkout = undefined;
      if (!entry || --entry.users !== 0) return;
      if (!entry.pooled || entry.drained) this.destroy(key, entry);
      else if (this.entries.get(key) === entry) {
        entry.idle = setTimeout(() => this.destroy(key, entry), this.idleMs);
        entry.idle.unref();
      }
    };
    try {
      signal.throwIfAborted();
      if (this.closed) throw new Error("Egress client retired");
      const response = await safeFetch(url, { ...init, signal }, policy, {
        ...options,
        acquireDispatcher: ({ ips, proxyUrl, port }) => {
          signal.throwIfAborted();
          const route =
            proxyUrl === undefined
              ? JSON.stringify([[...new Set(ips)].sort(), port ?? null])
              : createHmac("sha256", this.routeKey).update(proxyUrl).digest("hex");
          let entry = this.entries.get(key);
          if (
            entry &&
            (entry.route !== route ||
              entry.agent.destroyed ||
              authorities.length !== entry.authorities.length ||
              authorities.some((authority, index) => entry?.authorities[index] !== authority))
          ) {
            this.retire(key, entry);
            entry = undefined;
          }
          if (!entry) {
            const pooled = this.canPool(tenant);
            const stop = new AbortController();
            const target = new URL(url);
            const testCa =
              options.testResolution?.ca !== undefined &&
              testResolvedRoute(
                options.testResolution,
                normalizeHost(target.hostname),
                urlPort(target),
              ) !== undefined
                ? options.testResolution.ca
                : undefined;
            const transport = {
              allowH2: true,
              connections: pooled ? this.connections : 1,
              signal: stop.signal,
              ...(testCa !== undefined && { ca: testCa }),
              ...(port !== undefined && proxyUrl === undefined && { port }),
            };
            const agent =
              proxyUrl === undefined
                ? (options.dispatcherFor?.(ips) ?? pinnedAgent(ips, transport))
                : (options.proxyDispatcherFor?.(proxyUrl) ?? proxyAgent(proxyUrl, transport));
            const created: Entry = {
              agent,
              dispatcher:
                pooled && this.observeWait ? measuredDispatcher(agent, this.observeWait) : agent,
              route,
              users: 0,
              authorities,
              orgs,
              partition,
              tenant,
              pooled,
              stop,
              dispose: () => {
                for (const authority of authorities) authority.removeEventListener("abort", revoke);
              },
            };
            const revoke = () => this.destroy(key, created);
            for (const authority of authorities) {
              authority.addEventListener("abort", revoke, { once: true });
            }
            if (pooled) this.entries.set(key, created);
            else this.oneShot.add(created);
            entry = created;
          }
          clearTimeout(entry.idle);
          entry.users++;
          checkout = entry;
          return entry.dispatcher;
        },
        // The checkout lasts as long as the body: the one Response safeFetch builds reads it here.
        wrapBody: (body) => {
          tracked = true;
          return trackBody(body, signal, release, this.bodyProgressMs);
        },
      });
      // The body also ends when its client is destroyed.
      if (checkout) link.follow(checkout.stop.signal);
      if (!tracked) {
        signal.throwIfAborted();
        release();
      }
      return response;
    } catch (error) {
      // A failed address check retires the old route, unless a newer check replaced it or
      // only this caller was aborted.
      if (checkout === undefined && !signal.aborted && before && this.entries.get(key) === before) {
        this.retire(key, before);
      }
      release();
      throw error;
    }
  }
}

function checkedOrigin(url: string): string | undefined {
  // safeFetch owns the public error contract for invalid URLs.
  return URL.parse(url)?.origin;
}

const abandonedBodies = new FinalizationRegistry<() => void>((cancel) => cancel());

class BodyCheckout {
  private readonly progressTimer: NodeJS.Timeout;
  private finished = false;
  private failure?: { reason: unknown };

  constructor(
    readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly signal: AbortSignal,
    private readonly release: () => void,
    progressMs: number,
  ) {
    this.progressTimer = setTimeout(() => {
      this.fail(new Error("Egress response stopped making progress"));
    }, progressMs);
    this.progressTimer.unref();
    if (signal.aborted) this.abort();
    else signal.addEventListener("abort", this.abort, { once: true });
  }

  private readonly abort = () => this.fail(this.signal.reason);

  private fail(reason: unknown) {
    this.failure = { reason };
    void this.cancel(reason).catch(() => {});
  }

  assertReadable() {
    if (this.failure) throw this.failure.reason;
  }

  recordProgress(bytes: number) {
    if (bytes > 0) this.progressTimer.refresh();
  }

  watch(body: ReadableStream<Uint8Array>) {
    if (!this.finished) {
      abandonedBodies.register(body, () => this.fail(new Error("Egress response abandoned")), this);
    }
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.progressTimer);
    this.signal.removeEventListener("abort", this.abort);
    abandonedBodies.unregister(this);
    this.release();
  }

  async cancel(reason: unknown) {
    const result = this.reader.cancel(reason);
    this.finish();
    await result;
  }
}

function trackBody(
  source: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  release: () => void,
  progressMs: number,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const checkout = new BodyCheckout(reader, signal, release, progressMs);
  const body = new ReadableStream<Uint8Array>(
    {
      // A plain promise chain: an async pull costs extra ticks on every chunk.
      pull(controller) {
        const failed = (error: unknown) => {
          controller.error(error);
          checkout.finish();
        };
        try {
          checkout.assertReadable();
        } catch (error) {
          failed(error);
          return;
        }
        return reader.read().then(({ done, value }) => {
          // any throw here (a failed checkout, a closed controller) still ends the checkout
          try {
            checkout.assertReadable();
            if (done) {
              controller.close();
              checkout.finish();
            } else {
              checkout.recordProgress(value.byteLength);
              controller.enqueue(value);
            }
          } catch (error) {
            failed(error);
          }
        }, failed);
      },
      cancel: (reason) => checkout.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  // Track the body so a reader or a response wrapped by a credential sanitizer keeps its checkout.
  // The held cleanup only references the original reader and never the wrapper stream.
  checkout.watch(body);
  return body;
}
