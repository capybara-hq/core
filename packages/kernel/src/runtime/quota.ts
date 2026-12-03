import type { Redis } from "ioredis";
import type { SettingsService } from "../identity/settings.js";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
import type { LeaseHandle, LockService } from "../infra/lock/lock.service.js";

/** 组织配额租约的默认时长（毫秒）：持有方每 `leaseMs / 3` 续租一次。 */
export const ORG_QUOTA_LEASE_MS = 60_000;

/** 运行配额的键前缀（`capk:org-runs:<orgId>`）；评测运行用 {@link EVAL_QUOTA_PREFIX}。 */
export const RUN_QUOTA_PREFIX = "capk:org-runs:";
/** 评测运行的组织并发配额（C7）：`capk:org-evals:<orgId>`，成员为评测任务的 jobId。 */
export const EVAL_QUOTA_PREFIX = "capk:org-evals:";

/** 毫秒级当前时间取 Redis 服务器时钟，各副本一致。 */
const NOW = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

const EXTEND = `
for _, key in ipairs(KEYS) do
  redis.call('ZADD', key, now + lease, ARGV[1])
  redis.call('PEXPIRE', key, lease * 2)
end
return 1
`;

// Check capacity in every applicable set before writing either lease.
const TRY_ENTER = `${NOW}
local lease = tonumber(ARGV[2])
for i, key in ipairs(KEYS) do
  redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
  if not redis.call('ZSCORE', key, ARGV[1]) and redis.call('ZCARD', key) >= tonumber(ARGV[2+i]) then
    return 0
  end
end
${EXTEND}`;

const RENEW = `${NOW}
local lease = tonumber(ARGV[2])
for _, key in ipairs(KEYS) do
  redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
  if not redis.call('ZSCORE', key, ARGV[1]) then return 0 end
end
${EXTEND}`;

const LEAVE = `
for _, key in ipairs(KEYS) do redis.call('ZREM', key, ARGV[1]) end
return 1
`;

interface MemberQuota {
  accountId: string;
  limit: number;
}

/** Redis sorted sets shared by all replicas, scored by lease expiry in server milliseconds. */
export class OrgQuota {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix: string = RUN_QUOTA_PREFIX,
    private readonly locks?: LockService,
  ) {}

  private key(orgId: string): string {
    return `${this.keyPrefix}${orgId}`;
  }

  private keys(orgId: string, member?: MemberQuota): string[] {
    const orgKey = this.key(orgId);
    // The legacy org key is untagged. Its complete name is the member key's cluster hash tag.
    return member ? [orgKey, `capk:member-runs:{${orgKey}}:${member.accountId}`] : [orgKey];
  }

  async tryEnter(
    orgId: string,
    runId: string,
    limit: number,
    leaseMs = ORG_QUOTA_LEASE_MS,
    member?: MemberQuota,
  ): Promise<boolean> {
    const keys = this.keys(orgId, member);
    return (
      Number(
        await this.redis.eval(
          TRY_ENTER,
          keys.length,
          ...keys,
          runId,
          leaseMs,
          limit,
          member?.limit ?? 0,
        ),
      ) === 1
    );
  }

  async renew(
    orgId: string,
    runId: string,
    leaseMs = ORG_QUOTA_LEASE_MS,
    member?: MemberQuota,
  ): Promise<boolean> {
    const keys = this.keys(orgId, member);
    return Number(await this.redis.eval(RENEW, keys.length, ...keys, runId, leaseMs)) === 1;
  }

  async leave(orgId: string, runId: string, member?: MemberQuota): Promise<void> {
    const keys = this.keys(orgId, member);
    await this.redis.eval(LEAVE, keys.length, ...keys, runId);
  }

  /**
   * Takes a slot ({@link tryEnter}) and keeps it while held: renewed every `leaseMs / 3` by the
   * lock service's watchdog; `release()` leaves. Undefined when either applicable limit is full.
   * A slot that could not be renewed (it expired meanwhile) aborts `lost` with one WARN; the
   * holder may go on (the slot is a fair-share limit, not mutual exclusion).
   */
  async enter(
    orgId: string,
    runId: string,
    limit: number,
    leaseMs = ORG_QUOTA_LEASE_MS,
    member?: MemberQuota,
  ): Promise<LeaseHandle | undefined> {
    const locks = this.locks;
    if (!locks) throw new Error("OrgQuota.enter needs the lock service");
    const sentAt = Date.now();
    if (!(await this.tryEnter(orgId, runId, limit, leaseMs, member))) return undefined;
    return locks.keepAlive(
      `${this.key(orgId)}/${runId}`,
      leaseMs,
      {
        renew: () => this.renew(orgId, runId, leaseMs, member),
        release: () => this.leave(orgId, runId, member),
      },
      sentAt,
    );
  }
}

/** The organization run quota (`capk:org-runs:<orgId>`). */
export const RUN_QUOTA = Symbol("RUN_QUOTA");
/** The organization eval quota (`capk:org-evals:<orgId>`). */
export const EVAL_QUOTA = Symbol("EVAL_QUOTA");

/**
 * 组织的运行并发上限：部署设置 `runConcurrencyOverrides[orgId]`，没有则用 `runtime.orgConcurrency`
 * （热更新字段，每次经 `config()` 读当前值）。
 */
export async function orgRunLimit(
  settings: Pick<SettingsService, "get">,
  config: Pick<KernelConfigService, "get">,
  orgId: string,
): Promise<number> {
  const { runConcurrencyOverrides } = await settings.get();
  return runConcurrencyOverrides[orgId] ?? config.get().runtime.orgConcurrency;
}
