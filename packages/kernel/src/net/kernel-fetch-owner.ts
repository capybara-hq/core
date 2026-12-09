import { PinnedClientPool } from "./pinned-client-pool.js";
import type { NetPolicy } from "./public-address.js";
import { retryTransient, type SafeFetchOptions } from "./safe-fetch.js";

/** `safeFetch`'s signature: a kernel call site takes `o.fetch ?? safeFetch`. */
export type KernelFetch = (
  url: string,
  init: RequestInit & { signal: AbortSignal },
  policy: NetPolicy,
  opts?: SafeFetchOptions,
) => Promise<Response>;

// Low-frequency operational traffic: a few overlapping bodies per origin (icons, heads) at most.
const CONNECTIONS_PER_ORIGIN = 4;

/**
 * Reuses checked connections for the kernel's own requests (catalog, packages, Git sources,
 * bootstrap, CLI) within one owner: a service with a single credential context, or a bounded
 * operation. Every attempt runs `safeFetch`'s checks before it leases a client, retries keep
 * their budget, and connection state stays in this replica. `close()` aborts the owner's
 * requests and retry waits and destroys its clients; a closed owner refuses new requests.
 */
export class KernelFetchOwner {
  private readonly pool = new PinnedClientPool(undefined, CONNECTIONS_PER_ORIGIN);
  private readonly stop = new AbortController();

  /** `org`: the org the owner acts for (its clients count against that org); none: the platform. */
  constructor(private readonly org?: string) {}

  readonly fetch: KernelFetch = (url, init, policy, opts = {}) => {
    const { retry, acquireDispatcher: _owned, ...options } = opts;
    if (this.stop.signal.aborted) return Promise.reject(this.stop.signal.reason);
    // abort-any(rare): once per kernel catalog, package or bootstrap download
    const signal = AbortSignal.any([init.signal, this.stop.signal]);
    return retryTransient(
      () =>
        this.pool.fetchResponse(
          url,
          { ...init, signal },
          policy,
          options,
          [],
          [],
          [this.org, undefined],
        ),
      signal,
      retry,
    );
  };

  get closed(): boolean {
    return this.stop.signal.aborted;
  }

  close(): void {
    if (this.stop.signal.aborted) return;
    this.stop.abort(new Error("Egress owner closed"));
    this.pool.close();
  }
}

/** Runs `work` with an operation owner closed when it settles. */
export async function withFetchOwner<T>(
  work: (fetch: KernelFetch) => Promise<T>,
  owners?: FetchOwners,
): Promise<T> {
  if (owners) return owners.run(work);
  const owner = new KernelFetchOwner();
  try {
    return await work(owner.fetch);
  } finally {
    owner.close();
  }
}

/**
 * A Nest service's transport: one service owner (single credential context, created on first use)
 * and the operation owners it starts; `close()` from the service's `onModuleDestroy`.
 */
export class FetchOwners {
  private service: KernelFetchOwner | undefined;
  private readonly live = new Set<KernelFetchOwner>();
  private stopped = false;

  /** The service owner's fetch. */
  readonly fetch: KernelFetch = (url, init, policy, opts) => {
    if (this.stopped) return Promise.reject(new Error("Egress owner closed"));
    this.service ??= new KernelFetchOwner();
    return this.service.fetch(url, init, policy, opts);
  };

  /** One operation owner for `work`, closed when it settles (or when the service stops). */
  async run<T>(work: (fetch: KernelFetch) => Promise<T>): Promise<T> {
    if (this.stopped) throw new Error("Egress owner closed");
    const owner = new KernelFetchOwner();
    this.live.add(owner);
    try {
      return await work(owner.fetch);
    } finally {
      this.live.delete(owner);
      owner.close();
    }
  }

  close(): void {
    this.stopped = true;
    this.service?.close();
    this.service = undefined;
    for (const owner of this.live) owner.close();
    this.live.clear();
  }
}
