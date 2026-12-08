import { createHash } from "node:crypto";
import type { Agent } from "undici";
import { untilAborted } from "../until-aborted.js";
import { proxyAgent } from "./proxy.js";
import type { NetPolicy } from "./public-address.js";
import { pinnedAgent, type SafeFetchOptions, safeFetch } from "./safe-fetch.js";

const MAX_CLIENTS = 64;
const IDLE_MS = 30_000;

type Entry = {
  agent: Agent;
  route: string;
  users: number;
  authorities: readonly AbortSignal[];
  orgs: readonly (string | undefined)[];
  stop: AbortController;
  dispose(): void;
  idle?: NodeJS.Timeout | undefined;
};

/** One per revision. Creation requires safeFetch's freshly checked route. */
export class PinnedClientPool {
  private readonly entries = new Map<string, Entry>();
  private readonly draining = new Set<Entry>();
  private epoch = new AbortController();
  private closed = false;

  constructor(
    private readonly idleMs = IDLE_MS,
    private readonly connections = 1,
  ) {}

  private destroy(origin: string, entry: Entry) {
    if (this.entries.get(origin) === entry) this.entries.delete(origin);
    entry.dispose();
    entry.stop.abort(new Error("Egress client retired"));
    this.draining.delete(entry);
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
        this.draining.delete(entry);
        entry.dispose();
      });
  }

  revokeOrg(org: string) {
    for (const [key, entry] of this.entries) {
      if (entry.orgs.includes(org)) this.destroy(key, entry);
    }
    for (const entry of this.draining) {
      if (entry.orgs.includes(org)) this.destroy("", entry);
    }
  }

  reset() {
    this.epoch.abort(new Error("Egress client retired"));
    this.epoch = new AbortController();
    for (const [origin, entry] of this.entries) this.destroy(origin, entry);
    for (const entry of this.draining) this.destroy("", entry);
  }

  close() {
    this.closed = true;
    this.reset();
  }

  /** Push reads and classifies its bounded response within the streaming checkout. */
  async fetch<T>(
    url: string,
    init: RequestInit & { signal: AbortSignal },
    policy: NetPolicy,
    options: Omit<SafeFetchOptions, "acquireDispatcher" | "retry">,
    consume: (response: Response) => Promise<T>,
  ): Promise<T> {
    const signal = AbortSignal.any([this.epoch.signal, init.signal]);
    const response = await this.fetchResponse(url, { ...init, signal }, policy, options);
    try {
      const result = await untilAborted(consume(response), signal);
      signal.throwIfAborted();
      return result;
    } finally {
      await response.body?.cancel().catch(() => {});
    }
  }

  /** Each request checks the route before leasing a dispatcher for the life of its body. */
  async fetchResponse(
    url: string,
    init: RequestInit & { signal: AbortSignal },
    policy: NetPolicy,
    options: Omit<SafeFetchOptions, "acquireDispatcher" | "retry">,
    partition: readonly (string | undefined)[] = [],
    authorities: readonly AbortSignal[] = [],
    orgs: readonly (string | undefined)[] = [],
  ): Promise<Response> {
    const signal = AbortSignal.any([this.epoch.signal, init.signal, ...authorities]);
    const key = JSON.stringify([...partition, checkedOrigin(url)]);
    const before = this.entries.get(key);
    let checkout: Entry | undefined;
    const release = () => {
      const entry = checkout;
      checkout = undefined;
      if (entry && --entry.users === 0 && this.entries.get(key) === entry) {
        entry.idle = setTimeout(() => this.destroy(key, entry), this.idleMs);
        entry.idle.unref();
      }
    };
    signal.throwIfAborted();
    if (this.closed) throw new Error("Egress client retired");
    try {
      const response = await safeFetch(url, { ...init, signal }, policy, {
        ...options,
        acquireDispatcher: ({ ips, proxyUrl }) => {
          signal.throwIfAborted();
          const route =
            proxyUrl === undefined
              ? JSON.stringify([...new Set(ips)].sort())
              : createHash("sha256").update(proxyUrl).digest("hex");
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
            if (this.entries.size + this.draining.size >= MAX_CLIENTS) {
              const idle = [...this.entries].find(([, item]) => item.users === 0);
              if (!idle) throw new Error("Egress client capacity exhausted");
              this.destroy(...idle);
            }
            const stop = new AbortController();
            const transport = { allowH2: true, connections: this.connections, signal: stop.signal };
            const agent =
              proxyUrl === undefined
                ? (options.dispatcherFor?.(ips) ?? pinnedAgent(ips, transport))
                : (options.proxyDispatcherFor?.(proxyUrl) ?? proxyAgent(proxyUrl, transport));
            const created: Entry = {
              agent,
              route,
              users: 0,
              authorities,
              orgs,
              stop,
              dispose: () => {
                for (const authority of authorities) authority.removeEventListener("abort", revoke);
              },
            };
            const revoke = () => this.destroy(key, created);
            for (const authority of authorities) {
              authority.addEventListener("abort", revoke, { once: true });
            }
            this.entries.set(key, created);
            entry = created;
          }
          clearTimeout(entry.idle);
          entry.users++;
          checkout = entry;
          return entry.agent;
        },
      });
      const streamSignal = checkout ? AbortSignal.any([signal, checkout.stop.signal]) : signal;
      if (!response.body) {
        release();
        streamSignal.throwIfAborted();
        return response;
      }
      return trackBody(response, streamSignal, release);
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

function trackBody(response: Response, signal: AbortSignal, release: () => void): Response {
  const reader = response.body?.getReader();
  if (!reader) return response;
  let abort: () => void;
  const finish = () => {
    signal.removeEventListener("abort", abort);
    release();
  };
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        abort = () => {
          controller.error(signal.reason);
          finish();
          void reader.cancel(signal.reason).catch(() => {});
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (signal.aborted) return;
          if (done) {
            controller.close();
            finish();
          } else controller.enqueue(value);
        } catch (error) {
          controller.error(error);
          finish();
        }
      },
      async cancel(reason) {
        finish();
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
