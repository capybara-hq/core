import type { OrgNetworkPolicy } from "../../orgs/network-allowances.service.js";
import { recordNetworkPolicyRead } from "./metrics.js";

/** The orgs whose network policy one replica keeps (least recently used out). */
export const NETWORK_POLICY_CACHE_ORGS = 1_024;

/**
 * Each org's network policy for the isolated broker's `ctx.net` checks, per grant epoch (plan task
 * 2.7c). Every change to an org's allowances, and an org's deletion, advances the epoch at commit
 * (migrations 0234 and 0261). An entry is used only while it carries the replica's fresh epoch
 * (`GrantEpoch.fresh()`: read within `grantEpochMaxAgeMs`). At an unknown or stale epoch, or a
 * different one, the policy is read from PostgreSQL again, so a change reaches every replica within
 * the 5 s revocation bound and a cached answer never outlives the epoch it was read at. A read
 * that fails caches nothing.
 */
export class NetworkPolicyCache {
  private readonly entries = new Map<string, { epoch: string; policy: OrgNetworkPolicy }>();

  constructor(
    private readonly read: (orgId: string) => Promise<OrgNetworkPolicy>,
    private readonly epoch: () => string | undefined,
    private readonly maxOrgs = NETWORK_POLICY_CACHE_ORGS,
  ) {}

  async get(orgId: string): Promise<OrgNetworkPolicy> {
    const epoch = this.epoch();
    const cached = this.entries.get(orgId);
    if (epoch !== undefined && cached?.epoch === epoch) {
      // most recently used last
      this.entries.delete(orgId);
      this.entries.set(orgId, cached);
      recordNetworkPolicyRead("hit");
      return cached.policy;
    }
    recordNetworkPolicyRead("miss");
    const policy = await this.read(orgId);
    // Kept only when the epoch read before the query is still the fresh one: a change that
    // commits meanwhile advances it, and the next request reads again.
    if (epoch !== undefined && this.epoch() === epoch) {
      this.entries.delete(orgId);
      this.entries.set(orgId, { epoch, policy });
      if (this.entries.size > this.maxOrgs) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
    } else {
      this.entries.delete(orgId);
    }
    return policy;
  }

  /** How many orgs are cached (tests). */
  get size(): number {
    return this.entries.size;
  }
}
