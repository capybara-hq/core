import { createHash } from "node:crypto";
import type { Agent } from "undici";
import { proxyAgent } from "./proxy.js";
import type { NetPolicy } from "./public-address.js";
import { pinnedAgent, type SafeFetchOptions, safeFetch } from "./safe-fetch.js";

const MAX_CLIENTS = 64;
const IDLE_MS = 30_000;

type Entry = {
  agent: Agent;
  route: string;
  users: number;
  idle?: NodeJS.Timeout | undefined;
};

/** One per revision. Creation requires safeFetch's freshly checked route. */
export class PinnedClientPool {
  private readonly entries = new Map<string, Entry>();
  private epoch = 0;
  private closed = false;

  constructor(private readonly idleMs = IDLE_MS) {}

  private destroy(origin: string, entry: Entry) {
    if (this.entries.get(origin) === entry) this.entries.delete(origin);
    clearTimeout(entry.idle);
    void entry.agent.destroy().catch(() => {});
  }

  reset() {
    this.epoch++;
    for (const [origin, entry] of this.entries) this.destroy(origin, entry);
  }

  close() {
    this.closed = true;
    this.reset();
  }

  /** Consume the bounded response within the checkout so idle eviction cannot interrupt it. */
  async fetch<T>(
    url: string,
    init: RequestInit & { signal: AbortSignal },
    policy: NetPolicy,
    options: Omit<SafeFetchOptions, "acquireDispatcher" | "retry">,
    consume: (response: Response) => Promise<T>,
  ): Promise<T> {
    const origin = new URL(url).origin;
    const epoch = this.epoch;
    const before = this.entries.get(origin);
    let checkout: Entry | undefined;
    const assertCurrent = () => {
      init.signal.throwIfAborted();
      if (this.closed || epoch !== this.epoch) throw new Error("Egress client retired");
    };
    assertCurrent();
    try {
      const response = await safeFetch(url, init, policy, {
        ...options,
        acquireDispatcher: ({ ips, proxyUrl }) => {
          assertCurrent();
          const route =
            proxyUrl === undefined
              ? JSON.stringify([...new Set(ips)].sort())
              : createHash("sha256").update(proxyUrl).digest("hex");
          let entry = this.entries.get(origin);
          if (entry && (entry.route !== route || entry.agent.destroyed)) {
            this.destroy(origin, entry);
            entry = undefined;
          }
          if (!entry) {
            if (this.entries.size >= MAX_CLIENTS) {
              const idle = [...this.entries].find(([, item]) => item.users === 0);
              if (!idle) throw new Error("Egress client capacity exhausted");
              this.destroy(...idle);
            }
            const agent =
              proxyUrl === undefined
                ? (options.dispatcherFor?.(ips) ?? pinnedAgent(ips, { allowH2: true }))
                : (options.proxyDispatcherFor?.(proxyUrl) ??
                  proxyAgent(proxyUrl, { allowH2: true }));
            entry = { agent, route, users: 0 };
            this.entries.set(origin, entry);
          }
          clearTimeout(entry.idle);
          entry.users++;
          checkout = entry;
          return entry.agent;
        },
      });
      try {
        assertCurrent();
        const result = await consume(response);
        assertCurrent();
        return result;
      } finally {
        await response.body?.cancel().catch(() => {});
      }
    } catch (error) {
      // A failed address check must retire the previously checked route. Preserve a newer
      // check's replacement, and leave a shared client alive on an individual caller abort.
      if (
        checkout === undefined &&
        epoch === this.epoch &&
        !init.signal.aborted &&
        before &&
        this.entries.get(origin) === before
      ) {
        this.destroy(origin, before);
      }
      throw error;
    } finally {
      if (checkout && --checkout.users === 0 && this.entries.get(origin) === checkout) {
        const entry = checkout;
        entry.idle = setTimeout(() => this.destroy(origin, entry), this.idleMs);
        entry.idle.unref();
      }
    }
  }
}
