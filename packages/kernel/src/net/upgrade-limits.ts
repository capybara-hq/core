import { NetDeniedError } from "./public-address.js";

/**
 * Caps on extensions' upgraded connections (`ctx.net.websocket`, `ctx.net.upgrade`; plan task
 * 3.1c), replica-local by design: each replica bounds what it holds itself. None of them applies
 * to plain `ctx.net.fetch` requests, which never reach this module.
 *
 * - concurrency: per extension (`perExtension`, across its instances and orgs), per org
 *   (`perOrg`, across extensions), per (extension, org) when a super admin lowered it through the
 *   capacity override `maxUpgrades` (never above `perOrg`), and per private endpoint alias
 *   (`limits.maxConnections`). The per instance and org cap is counted by the instance itself
 *   (`ctx/net.ts`). Past any of them a new connection is refused with `egress.upgrade_limit`,
 *   before any I/O;
 * - bytes: a token bucket per extension on bytes in and out together
 *   (`bytesPerMinutePerExtension`): a connection that finds it empty waits (backpressure: reads
 *   pause, sends wait), nothing is dropped.
 */

/** `net.upgrades` (config/schema.ts), the defaults and ceilings of upgraded connections. */
export type UpgradeLimitsConfig = {
  handshakeTimeoutMs: number;
  idleSeconds: number;
  pingSeconds: number;
  maxMessageBytes: number;
  perInstancePerOrg: number;
  perExtension: number;
  perOrg: number;
  bytesPerMinutePerExtension: number;
};

export const UPGRADE_LIMIT_DEFAULTS: UpgradeLimitsConfig = {
  handshakeTimeoutMs: 10_000,
  idleSeconds: 300,
  pingSeconds: 30,
  maxMessageBytes: 1024 * 1024,
  perInstancePerOrg: 16,
  perExtension: 32,
  perOrg: 64,
  bytesPerMinutePerExtension: 64 * 1024 * 1024,
};

/** What one new connection is counted against. */
export type UpgradeReservation = {
  plugin: string;
  /** The org it is made for; none for the deployment's own connections (no per-org cap). */
  orgId?: string | undefined;
  alias?: string | undefined;
  /** The alias's `limits.maxConnections`. */
  aliasMax?: number | undefined;
  /** The (extension, org) capacity override `maxUpgrades`. */
  orgOverride?: number | undefined;
  host: string;
};

/**
 * A token bucket on bytes: holds at most one minute's worth, refills continuously. A `take` larger
 * than what is left goes into debt and reports how long to wait, so one large message is never
 * starved and the rate still holds on average.
 */
export class ByteBucket {
  private tokens: number;
  private at: number;

  constructor(
    private perMinute: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.tokens = perMinute;
    this.at = now();
  }

  /** Applies a new rate (a config change); the balance is kept, capped at the new size. */
  setRate(perMinute: number): void {
    if (perMinute === this.perMinute) return;
    this.refill();
    this.perMinute = perMinute;
    this.tokens = Math.min(this.tokens, perMinute);
  }

  /** Takes `bytes` and returns how many milliseconds the caller should wait (0: none). */
  take(bytes: number): number {
    this.refill();
    this.tokens -= bytes;
    return this.tokens >= 0 ? 0 : Math.ceil(-this.tokens / (this.perMinute / 60_000));
  }

  private refill(): void {
    const now = this.now();
    this.tokens = Math.min(
      this.perMinute,
      this.tokens + ((now - this.at) * this.perMinute) / 60_000,
    );
    this.at = now;
  }
}

/** The replica's counts of open upgraded connections and the per-extension byte buckets. */
export class UpgradeLimiter {
  private readonly extensions = new Map<string, number>();
  private readonly orgs = new Map<string, number>();
  private readonly extensionOrgs = new Map<string, number>();
  private readonly aliases = new Map<string, number>();
  private readonly buckets = new Map<string, ByteBucket>();

  /**
   * Counts one new connection, or throws `egress.upgrade_limit` naming the cap that is reached.
   * Returns its release (idempotent).
   */
  reserve(r: UpgradeReservation, cfg: UpgradeLimitsConfig): () => void {
    const extOrg = r.orgId === undefined ? undefined : JSON.stringify([r.plugin, r.orgId]);
    const refuse = (what: string) => {
      throw new NetDeniedError(
        "egress.upgrade_limit",
        r.host,
        `Too many upgraded connections: ${what}. Close an open connection and retry, or ask a super admin to raise net.upgrades.`,
      );
    };
    if ((this.extensions.get(r.plugin) ?? 0) >= cfg.perExtension) {
      refuse(`the extension holds ${cfg.perExtension} on this replica (net.upgrades.perExtension)`);
    }
    if (r.orgId !== undefined && (this.orgs.get(r.orgId) ?? 0) >= cfg.perOrg) {
      refuse(`the organization holds ${cfg.perOrg} on this replica (net.upgrades.perOrg)`);
    }
    if (extOrg !== undefined && r.orgOverride !== undefined) {
      const cap = Math.min(r.orgOverride, cfg.perOrg);
      if ((this.extensionOrgs.get(extOrg) ?? 0) >= cap) {
        refuse(
          `the extension holds ${cap} for this organization (its capacity override maxUpgrades)`,
        );
      }
    }
    if (r.alias !== undefined && r.aliasMax !== undefined) {
      if ((this.aliases.get(r.alias) ?? 0) >= r.aliasMax) {
        refuse(
          `the private endpoint ${r.alias} admits ${r.aliasMax} at a time (limits.maxConnections)`,
        );
      }
    }
    const bump = (map: Map<string, number>, key: string | undefined, by: number) => {
      if (key === undefined) return;
      const next = (map.get(key) ?? 0) + by;
      if (next <= 0) map.delete(key);
      else map.set(key, next);
    };
    const apply = (by: number) => {
      bump(this.extensions, r.plugin, by);
      bump(this.orgs, r.orgId, by);
      bump(this.extensionOrgs, extOrg, by);
      bump(this.aliases, r.alias, by);
    };
    apply(1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      apply(-1);
    };
  }

  /** The extension's byte bucket at the configured rate. */
  bucket(plugin: string, cfg: UpgradeLimitsConfig): ByteBucket {
    let bucket = this.buckets.get(plugin);
    if (bucket === undefined) {
      bucket = new ByteBucket(cfg.bytesPerMinutePerExtension);
      this.buckets.set(plugin, bucket);
    } else bucket.setRate(cfg.bytesPerMinutePerExtension);
    return bucket;
  }

  /** Open connections counted for the extension (tests and diagnostics). */
  openFor(plugin: string): number {
    return this.extensions.get(plugin) ?? 0;
  }
}
