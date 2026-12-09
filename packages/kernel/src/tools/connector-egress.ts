import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import { z } from "zod";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { PinnedClientPool } from "../net/pinned-client-pool.js";
import type { NetPolicy } from "../net/public-address.js";
import { type SafeFetchOptions, safeFetch } from "../net/safe-fetch.js";

const TOPIC = "egress.connector-fenced";
// Leave room before the 5 s keep-alive common on HTTP/1.1 servers that accept one-shot POSTs.
const POST_OWNER_IDLE_MS = 4_000;
const scopeSchema = z.object({
  orgId: z.string().min(1),
  connectorId: z.string().min(1).optional(),
  accountId: z.string().min(1).optional(),
});
const hintSchema = scopeSchema.extend({ replica: z.string() });

type Scope = z.infer<typeof scopeSchema>;
type Owner = "git-gateway" | "git-identity" | "oauth-setup" | "oauth-code" | "oauth-refresh";

export type ConnectorFetch = (
  url: string,
  init: RequestInit & { signal: AbortSignal },
  policy: NetPolicy,
  options?: Omit<SafeFetchOptions, "retry" | "acquireDispatcher">,
  credential?: readonly (string | undefined)[],
) => Promise<Response>;

type Pending = { scope: Scope; stop: AbortController };

function matches(scope: Scope, other: Scope): boolean {
  return (
    scope.orgId === other.orgId &&
    (scope.connectorId === undefined || scope.connectorId === other.connectorId) &&
    (scope.accountId === undefined || scope.accountId === other.accountId)
  );
}

/** Pools transport for checked connector operations without retaining their credentials or grants. */
@Injectable()
export class ConnectorEgress implements OnModuleDestroy {
  private readonly replica = randomUUID();
  private readonly key = randomBytes(32);
  private readonly owners = new Map<Owner, PinnedClientPool>();
  private readonly pending = new Set<Pending>();
  private subscription: Promise<(() => Promise<void>) | undefined> | undefined;
  private readonly offOrg: () => void;
  private stopped = false;

  constructor(
    @Inject(KERNEL_BUS)
    private readonly bus: Pick<ExtensionContext["bus"], "publish" | "subscribe">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
    @Inject(KernelEvents) events: Pick<KernelEvents, "on">,
  ) {
    this.offOrg = events.on("org.deleted", (scope) => this.fenceAfterCommit(scope));
  }

  private async subscribe(): Promise<boolean> {
    this.subscription ??= this.bus
      .subscribe(TOPIC, (data) => {
        const result = hintSchema.safeParse(data);
        if (result.success && result.data.replica !== this.replica) this.fence(result.data);
      })
      .catch(() => {
        this.log.warn("Connector egress could not subscribe to revocation hints");
        return undefined;
      });
    const pending = this.subscription;
    const subscribed = await pending;
    if (!subscribed && this.subscription === pending) this.subscription = undefined;
    return subscribed !== undefined && !this.stopped;
  }

  async run<T>(
    owner: Owner,
    scope: Scope,
    work: (fetch: ConnectorFetch) => Promise<T>,
  ): Promise<T> {
    if (this.stopped) throw new Error("Connector egress closed");
    if (!(await this.subscribe())) {
      if (this.stopped) throw new Error("Connector egress closed");
      return work(safeFetch);
    }
    let pool = this.owners.get(owner);
    if (!pool) {
      // HTTP/1.1 bodies overlap on independent sockets. A bounded pool also limits H2 sessions.
      pool = new PinnedClientPool(owner === "git-identity" ? undefined : POST_OWNER_IDLE_MS, 8);
      this.owners.set(owner, pool);
    }
    const client = pool;
    const stop = new AbortController();
    const pending = { scope, stop };
    const operation = scope.connectorId === undefined ? randomUUID() : undefined;
    this.pending.add(pending);
    try {
      return await work((url, init, policy, options = {}, credential = []) => {
        const authorization = new Headers(init.headers).get("authorization");
        const fingerprint = createHmac("sha256", this.key)
          .update(JSON.stringify([authorization, ...credential]))
          .digest("hex");
        // abort-any(short): roots are a per-transfer signal and a per-operation stop controller
        return client.fetchResponse(
          url,
          { ...init, signal: AbortSignal.any([init.signal, stop.signal]) },
          policy,
          options,
          [scope.connectorId, scope.accountId, operation, fingerprint],
          [],
          [scope.orgId, undefined],
        );
      });
    } finally {
      this.pending.delete(pending);
      if (operation !== undefined) {
        client.revokeWhere((partition) => partition[2] === operation);
      }
    }
  }

  fenceAfterCommit(scope: Scope): void {
    afterCommit(async () => {
      this.fence(scope);
      await this.bus.publish(TOPIC, { ...scope, replica: this.replica });
    });
  }

  private fence(scope: Scope) {
    for (const { scope: current, stop } of this.pending) {
      if (matches(scope, current)) stop.abort();
    }
    for (const pool of this.owners.values()) {
      pool.revokeWhere(([connectorId, accountId], [orgId]) =>
        orgId === undefined ? false : matches(scope, { orgId, connectorId, accountId }),
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    this.offOrg();
    for (const { stop } of this.pending) stop.abort();
    for (const pool of this.owners.values()) pool.close();
    this.owners.clear();
    await (await this.subscription)?.();
  }
}

/** Direct library callers can use the ordinary checked transport without a serving owner. */
export function withConnectorEgress<T>(
  egress: Pick<ConnectorEgress, "run"> | undefined,
  owner: Owner,
  scope: Scope,
  work: (fetch: ConnectorFetch) => Promise<T>,
): Promise<T> {
  return egress ? egress.run(owner, scope, work) : work(safeFetch);
}
