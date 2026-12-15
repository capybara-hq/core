import type { ExtensionStatus } from "./admin-extensions";
import { apiFetch } from "./api";
import { auditSearchOf, type PlatformAuditFilters } from "./audit-filters";
import type { LocalizedName } from "./catalog";
import type { CompactionSettings, CompactionSettingsPatch } from "./compaction";
import type { PlatformBudgets } from "./model-budgets";
import type {
  DeviceNetworkMode,
  DeviceSandboxSource,
  DevicesNetworkView,
  DevicesOutsideSandboxView,
} from "./org-settings";
import { type NoFilters, type Page, type PagedArgs, pageQueryOf } from "./paged-url";
import type { DeviceProjectReach, PermissionProfile } from "./permissions";
import { DEFAULT_PLATFORM_NAME } from "./platform-icons";
import type { PlatformRetention } from "./retention";
import type { UiArrangementEntry } from "./ui";
import type { UsageCost } from "./usage-cost";

/**
 * 超级管理员后台（`/api/v1/admin/*`，内核 `admin/admin.controller.ts`）。只有超级管理员能调用，
 * 界面上的隐藏只是方便，最终由内核判定。
 */

/** The admin overview's numbers (`GET /admin/overview`, kernel `admin/overview.service.ts`). */
export interface AdminOverview {
  orgs: number;
  accounts: number;
  /**
   * What waits for a super admin: the platform inbox total plus the extensions, plugin updates and
   * model providers of {@link AdminAttention} (counted in full, not capped), every dead outbox
   * row and the run queue's lost-jobs item.
   */
  attentionTotal: number;
  /** An attention list could not be read: `attentionTotal` leaves its items out. */
  partial?: boolean;
}

/**
 * Why an extension needs a look: `config` (missing deployment config while `pending_config`, else
 * invalid), `load_failed`, `approval`, `dependency`, `conflict`, `converging`, `isolation`,
 * `bootstrap_pin_moved`.
 */
export type AttentionExtensionReason =
  | "config"
  | "load_failed"
  | "approval"
  | "dependency"
  | "conflict"
  | "converging"
  | "isolation"
  | "bootstrap_pin_moved";

/** What is wrong with a model provider: its model list failed, or no usable chat model. */
export type AttentionProviderProblem = "list_failed" | "no_chat_model";

/** An attention list (a source the kernel reads on its own). */
export type AttentionSource = "extensions" | "updates" | "providers" | "outbox" | "queue";

export interface AttentionExtension {
  name: string;
  displayName: LocalizedName | null;
  /** The plugin's icon URL, or null (the mark falls back to the initial). */
  icon: string | null;
  status: ExtensionStatus;
  reason: AttentionExtensionReason;
}

/** A platform plugin whose marketplace has a newer version than the newest imported one. */
export interface AttentionUpdate {
  itemId: string;
  name: string;
  displayName: LocalizedName | null;
  icon: string | null;
  version: string;
  marketplaceVersion: string;
  marketplaceId: string | null;
  /** The marketplace's name; null without one. */
  marketplaceName: string | null;
}

export interface AttentionProvider {
  /** The provider's plugin name. */
  plugin: string;
  displayName: LocalizedName | null;
  icon: string | null;
  problem: AttentionProviderProblem;
}

/**
 * Background work the kernel could not queue: how many outbox rows are dead, and since when (the
 * rows: `GET /admin/outbox/dead`).
 */
export interface AttentionOutboxDead {
  kind: "outbox_dead";
  count: number;
  oldestAt: string;
}

/**
 * The run queue lost background jobs (Redis lost data): how many were queued again and when the
 * last loss was. The item stays a week after the last loss.
 */
export interface AttentionQueueLostJobs {
  kind: "queue_lost_jobs";
  count: number;
  lastAt: string;
}

/**
 * `GET /admin/overview/attention`: what needs a super admin besides the inbox, each list capped
 * (the rest counted in `more`); `unavailable` names the lists the kernel could not read.
 */
export interface AdminAttention {
  extensions: AttentionExtension[];
  updates: AttentionUpdate[];
  providers: AttentionProvider[];
  /** At most one item, when some outbox rows are dead. */
  outbox: AttentionOutboxDead[];
  /** At most one item, when the run queue lost jobs in the last week. */
  queue: AttentionQueueLostJobs[];
  more: Record<AttentionSource, number>;
  unavailable: AttentionSource[];
}

/** A kernel role (`roles` in the kernel config). */
export type ReplicaRole = "api" | "worker" | "gateway";

/** A live kernel replica (`GET /admin/overview/health`). */
export interface AdminHealthReplica {
  /** The process id. */
  id: string;
  roles: ReplicaRole[];
  version: string;
  startedAt: string;
  /** The configured `http.replicaId`, null when unset. */
  httpReplicaId: string | null;
}

/** One kernel queue: counts only, never job data or a failure text. */
export interface AdminHealthQueue {
  name: string;
  waiting: number;
  active: number;
  delayed: number;
  /** Failed jobs still kept (each queue keeps the last 5000). */
  failed: number;
  /** Of those, the ones that failed in the last 24 hours. */
  failedLastDay: number;
}

/** A source the kernel could not read right now (its numbers are null). */
export type AdminHealthSource = "redis" | "database";

/**
 * An installed bootstrap plugin whose platform endpoint `ctx.net` would not admit (kernel
 * `net/private-endpoint-preflight.ts`): `kind` says why, `ctxNet` whether the installed version
 * already goes through ctx.net, `blocking` whether it is unreachable now. `env`: the lines to set
 * (empty when no setting fixes it).
 */
export interface AdminPrivateEndpointGap {
  plugin: string;
  kind: "missing" | "narrow" | "address" | "unresolved" | "undeclared";
  origin: string;
  alias: string;
  /** null: the kernel cannot tell (a URL field of any enabled plugin). */
  ctxNet: boolean | null;
  /** The config field holding the URL, for a URL field of any enabled plugin. */
  field?: string;
  blocking: boolean;
  message: string;
  env: string;
}

export interface AdminRetentionBlocker {
  workId: string;
  orgId: string | null;
  reason: string;
}

/**
 * `GET /admin/overview/health` (kernel `admin/health.service.ts`): the kernel version, the live
 * replicas and their roles, the kernel queues, and channel, device and sandbox counts. Each
 * source degrades on its own: a number the kernel could not read is null, `unavailable` names
 * the sources.
 */
export interface AdminHealth {
  retentionBlockers: AdminRetentionBlocker[] | null;
  privateEndpointGaps: AdminPrivateEndpointGap[] | null;
  /**
   * Dotted config paths of this replica whose invalid value fell back to the preset or default
   * (and unknown capacity keys that were dropped), sorted; empty when the config is clean. Absent
   * from a kernel older than the web app (a rolling upgrade).
   */
  configFallbacks?: string[];
  kernel: { version: string };
  /** Live replicas, oldest start first. */
  replicas: AdminHealthReplica[] | null;
  /** Live replicas per role (a replica with several roles counts in each). */
  roles: Record<ReplicaRole, number> | null;
  /** The kernel queues in a fixed order. */
  queues: AdminHealthQueue[] | null;
  channels: {
    online: number | null;
    offline: number | null;
    webhook: number | null;
    disabled: number | null;
    error: number | null;
  };
  /**
   * `dialIn`: devices of providers a machine signs in to; `online`: those whose machine a replica
   * holds now; `byProvider`: live devices per provider (null when the database did not answer).
   */
  devices: {
    online: number | null;
    dialIn: number | null;
    byProvider: { provider: string; devices: number }[] | null;
  };
  sandboxes: {
    running: number;
    suspended: number;
    /** Running instances per provider (most first). */
    byProvider: { provider: string; running: number }[];
  } | null;
  unavailable: AdminHealthSource[];
}

/** Tokens of one day; the four chat kinds do not overlap, `embedding` is `ctx.models.embed` input. */
export interface AdminUsageTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  embedding: number;
}

/** One calendar day of the usage week, in the answer's zone. */
export interface AdminUsageDay {
  /** `YYYY-MM-DD` in the answer's `tz`. */
  date: string;
  /** Runs created that day (sub-agent and eval replay runs included). */
  runs: number;
  tokens: AdminUsageTokens;
  images: number;
  cost: UsageCost;
}

/** One org's week: totals only (never per account, agent or conversation). */
export interface AdminUsageOrg {
  orgId: string;
  name: string;
  runs: number;
  /** Every token kind summed. */
  tokens: number;
  images: number;
  cost: UsageCost;
}

/**
 * `GET /admin/overview/usage?tz=` (kernel `admin/usage.service.ts`): runs, tokens and estimated
 * cost per calendar day in `tz` over today and the 6 days before (today last), and the 10 orgs
 * that used the most tokens, the rest summed in `otherOrgs`.
 */
export interface AdminUsageWeek {
  /** When the kernel computed the snapshot. Seeded views may omit it. */
  computedAt?: string;
  retentionCoverage: { usageIncompleteSince: string | null; runsIncompleteSince: string | null };
  from: string;
  to: string;
  tz: string;
  days: AdminUsageDay[];
  cost: UsageCost;
  orgs: AdminUsageOrg[];
  otherOrgs: { count: number; runs: number; tokens: number; images: number; cost: UsageCost };
}

/**
 * One audit event (`GET /admin/audit`: the platform's events or an org's; `GET /orgs/:orgId/audit`:
 * an org's): who (null: the kernel), whether through a token or their agent, the action and its
 * target, with the target's name when the kernel knows it (table pagination spec §3.1). Never the
 * event's detail.
 */
export interface AuditEvent {
  /** The event id (also the snapshot key `asOf`). */
  id: string;
  at: string;
  actor: { id: string; name: string | null; email: string | null; avatarUrl: string | null } | null;
  viaToken: boolean;
  viaAgent: boolean;
  action: string;
  target: string | null;
  /** The target's name when the kernel knows the kind of object; null otherwise. */
  targetLabel: string | null;
  /** The target is an object of a known kind that no longer exists. */
  targetDeleted: boolean;
}

/** A page of audit events, newest first, on a snapshot (table pagination spec §2.3). */
export interface AuditPage {
  items: AuditEvent[];
  page: number;
  size: number;
  total: number;
  totalCapped: boolean;
  asOf: string;
  newer: number;
}

/** Who acted in an audit log (the Actor filter's options), at most 200 accounts and tokens each. */
export interface AuditActors {
  accounts: { id: string; name: string | null; email: string | null; avatarUrl: string | null }[];
  /** The access tokens that acted (`actor=token:<id>`); `accountId` null for a service token. */
  tokens: { id: string; name: string; accountId: string | null }[];
  /** More accounts or tokens acted than listed. */
  truncated: boolean;
}

export interface AdminAccount {
  id: string;
  displayName: string;
  email: string | null;
  avatarUrl: string | null;
  status: "active" | "disabled";
  isSuperAdmin: boolean;
  createdAt: string;
}

export interface AdminOrg {
  id: string;
  slug: string;
  name: string;
  createdAt: string;
  memberCount: number;
}

/**
 * One org as the org directory gives it (`GET /admin/orgs/directory`): what the org filters,
 * pickers and names outside the orgs table need.
 */
export type AdminOrgRef = Pick<AdminOrg, "id" | "slug" | "name">;

/**
 * The deployment's defaults of the per-org limits (`GET /admin/orgs`): what an org without an
 * override gets. Sub-agent dispatches and tokens of 0 mean no limit.
 */
export interface LimitDefaults {
  runConcurrency: number;
  sandbox: { cpu: number; memoryMb: number };
  subagents: Required<SubagentLimitOverride>;
}

/** 一个组织的沙箱限额覆盖；未给的项用部署默认，只对之后新建的沙箱生效。 */
export interface SandboxLimitOverride {
  cpu?: number;
  memoryMb?: number;
}

/** One organization's sub-agent limits; values left out use the deployment's `subagents.*`. */
export interface SubagentLimitOverride {
  /** Levels of sub-agents below the root (1: no nesting). */
  maxDepth?: number;
  maxConcurrentPerConversation?: number;
  /** 0: no limit. */
  maxDispatchesPerRun?: number;
  /** 0: no limit. */
  maxTokensPerRun?: number;
}

/** Bounds of the kernel's `SUBAGENT_LIMIT_OVERRIDE` (dispatches and tokens also take 0: no limit). */
export const SUBAGENT_DEPTH = { min: 1, max: 5 } as const;
export const SUBAGENT_CONCURRENT = { min: 1, max: 20 } as const;
export const SUBAGENT_DISPATCHES = { min: 1, max: 500 } as const;
export const SUBAGENT_TOKENS = { min: 10_000, max: Number.MAX_SAFE_INTEGER } as const;

export type CustomPolicy = "allow" | "deny";

/** 部署设置（`GET /admin/settings`）。 */
export interface DeploymentSettings {
  retention: PlatformRetention;
  officialPublisherProof: "require" | "pin-only";
  modelBudgets?: PlatformBudgets;
  orgCreation: "anyone" | "super_admin";
  runConcurrencyOverrides: Record<string, number>;
  priceCurrency: string;
  sandboxLimitOverrides: Record<string, SandboxLimitOverride>;
  /** Absent from kernels before phase C. */
  subagentLimitOverrides?: Record<string, SubagentLimitOverride>;
  customConnectors: CustomPolicy;
  customSkills: CustomPolicy;
  /** The platform default theme (themes spec §7); `id` null: the built-in theme. */
  uiTheme?: { id: string | null };
  /**
   * The client code kill switch (client extensions spec §10.2): `enabled: false` stops every
   * plugin's client code; `disabled` names the plugins whose client code alone is stopped. Absent
   * from a kernel before client extensions (read as everything on).
   */
  clientExtensions?: ClientExtensionsSetting;
  /**
   * The platform's outside-sandbox ceiling and device network in effect, each with where it comes
   * from (kernel `DevicesOutsideSandboxView`, `DevicesNetworkView`): `env` / `file` / `nacos` are
   * the startup config (read-only here), `db` the admin console's choice, `default`.
   */
  devicesOutsideSandbox?: DevicesOutsideSandboxView;
  devicesNetwork?: DevicesNetworkView;
  devicesAllowedProfiles?: { value: PermissionProfile[]; source: DeviceSandboxSource };
  devicesProjectReach?: { ceiling: DeviceProjectReach; source: { ceiling: DeviceSandboxSource } };
  /**
   * The device provider that makes a person's default device (kernel `DevicesDefaultProviderView`;
   * null: none) with where it comes from.
   */
  devicesDefaultProvider?: DevicesDefaultProviderView;
  /**
   * The platform's attribution defaults for agent-created git commits and pull requests (spec
   * 2026-11-14-agent-attribution), with where each comes from (`env` / `file` / `nacos` are the
   * startup config, read-only here; `db` the admin console's choice; `default`). Absent from a
   * kernel before the setting.
   */
  attribution?: PlatformAttributionView;
  /**
   * Conversation compaction (context compaction spec §4.8): the platform defaults an organization
   * may override. Absent from a kernel before the setting (read as the built-in defaults).
   */
  compaction?: CompactionSettings;
  /** Prompt cache (idle compaction spec §6.4): long cache tier switch; absent reads as off. */
  promptCache?: { longTtl: boolean };
  /** File sharing governance (spec §8): the platform switch and where it comes from. */
  externalSharing?: SharingSetting<"allow" | "deny">;
  /** The longest expiry a share may take, in days, and where it comes from. */
  shareMaxExpiryDays?: SharingSetting<number>;
  /** The https:// origins a rendered HTML file may load scripts, styles, fonts and images from. */
  htmlRenderCdnAllowlist?: string[];
  /**
   * Prompt suggestions after a completed run, for every org (prompt suggestions spec §6); absent
   * from a kernel before the setting (read as on).
   */
  promptSuggestions?: "on" | "off";
}

/** A sharing setting in effect with its source (`env` / `file` / `nacos` are read-only here). */
export interface SharingSetting<T> {
  value: T;
  source: "env" | "file" | "nacos" | "db" | "default";
}

/** An allowlist entry: an https:// origin (host with an optional port; no path, no wildcard). */
const CDN_ORIGIN_RE =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::\d{1,5})?$/;

/** An allowlist entry as it is checked and sent: trimmed, lower case (the kernel stores that). */
export const cdnOriginOf = (s: string): string => s.trim().toLowerCase();

/** Whether `s` is an allowed CDN allowlist entry, compared as {@link cdnOriginOf} sends it. */
export const isCdnOrigin = (raw: string): boolean => {
  const s = cdnOriginOf(raw);
  const port = /:(\d{1,5})$/.exec(s)?.[1];
  return (
    s.length <= 300 &&
    CDN_ORIGIN_RE.test(s) &&
    (port === undefined || (+port >= 1 && +port <= 65535))
  );
};

/** The attribution fields, in display order. */
export const ATTRIBUTION_FIELDS = ["commit", "pr", "sessionUrl"] as const;
export type AttributionField = (typeof ATTRIBUTION_FIELDS)[number];

/** Where a platform attribution field's value comes from. */
export type AttributionSource = "env" | "file" | "nacos" | "db" | "default";

/** The platform's effective attribution defaults (`GET /api/v1/admin/settings` `attribution`). */
export interface PlatformAttributionView {
  /** The commit trailer; `""` = off. */
  commit: string;
  /** The pull-request line; `""` = off. */
  pr: string;
  /** Whether a pull request also carries the conversation link. */
  sessionUrl: boolean;
  sources: Record<AttributionField, AttributionSource>;
}

/** A change of the platform's attribution defaults: each given field replaces it, null clears it. */
export interface AttributionPatch {
  commit?: string | null;
  pr?: string | null;
  sessionUrl?: boolean | null;
}

/**
 * What an unset field falls back to for the platform name `product` (the kernel's
 * `attributionDefaults`): the trailer names the platform, and the pull-request line links the
 * upstream project only under its own name.
 */
export function attributionDefaults(
  product: string,
): Readonly<Omit<PlatformAttributionView, "sources">> {
  return Object.freeze({
    commit: `Co-Authored-By: ${product} <noreply@capybarahq.com>`,
    pr:
      product === DEFAULT_PLATFORM_NAME
        ? `🤖 Generated with [${DEFAULT_PLATFORM_NAME}](https://github.com/capybara-hq/core)`
        : `🤖 Generated with ${product}`,
    sessionUrl: false,
  });
}

/** The platform's default device provider in effect. */
export interface DevicesDefaultProviderView {
  provider: string | null;
  source: DeviceSandboxSource;
}

/** A change of the platform's default device provider: `provider` replaced, null clears it. */
export interface DevicesDefaultProviderPatch {
  provider: string | null;
}

/** A change of the platform's outside-sandbox ceiling: `permission` replaced, null clears it. */
export interface DevicesOutsideSandboxPatch {
  permission: "allowed" | "off" | null;
}

/** A change of the platform's device network: each given field replaced, null clears it (open). */
export interface DevicesNetworkPatch {
  default?: DeviceNetworkMode | null;
  ceiling?: DeviceNetworkMode | null;
}

/** The kill switch as stored (kernel `ClientExtensionsSetting`). */
export interface ClientExtensionsSetting {
  enabled: boolean;
  disabled: string[];
}

/** The kill switch's default: everything on. */
export const CLIENT_EXTENSIONS_DEFAULT: ClientExtensionsSetting = { enabled: true, disabled: [] };

/** `PUT /admin/settings` 的体：只给改动的键；两个覆盖表按组织合并，值为 null 删除该组织的覆盖。 */
export type DeploymentSettingsPatch = Partial<
  Omit<
    DeploymentSettings,
    | "retention"
    | "modelBudgets"
    | "runConcurrencyOverrides"
    | "sandboxLimitOverrides"
    | "subagentLimitOverrides"
    | "clientExtensions"
    | "devicesOutsideSandbox"
    | "devicesNetwork"
    | "devicesAllowedProfiles"
    | "devicesProjectReach"
    | "devicesDefaultProvider"
    | "attribution"
    | "compaction"
    | "promptCache"
    | "externalSharing"
    | "shareMaxExpiryDays"
    | "promptSuggestions"
  >
> & {
  retention?: Partial<PlatformRetention>;
  confirmRetentionShortening?: true;
  modelBudgets?: PlatformBudgets | null;
  /** `allow` / `deny`; null clears the stored choice (back to deny). */
  externalSharing?: "allow" | "deny" | null;
  /** 1..365 days; null clears the stored choice (back to 30). */
  shareMaxExpiryDays?: number | null;
  subagentLimitOverrides?: Record<string, SubagentLimitOverride | null>;
  runConcurrencyOverrides?: Record<string, number | null>;
  sandboxLimitOverrides?: Record<string, SandboxLimitOverride | null>;
  /** Per slot: the entry replaces the platform default, null removes it. */
  uiArrangement?: Record<string, UiArrangementEntry | null>;
  /** Each given field replaces the stored one (`disabled` is the whole list). */
  clientExtensions?: Partial<ClientExtensionsSetting>;
  /** Each given field replaces the stored one; null clears it (back to the default). */
  attribution?: AttributionPatch;
  /** The platform's outside-sandbox ceiling: `permission` replaced, null clears it (the default). */
  devicesOutsideSandbox?: DevicesOutsideSandboxPatch;
  /** The platform's device network: each given field replaced, null clears it (the default). */
  devicesNetwork?: DevicesNetworkPatch;
  devicesAllowedProfiles?: { value: PermissionProfile[] | null };
  devicesProjectReach?: { ceiling: DeviceProjectReach | null };
  /** The platform's default device provider: `provider` replaced, null clears it (none). */
  devicesDefaultProvider?: DevicesDefaultProviderPatch;
  /** Each given field replaces the stored one; fields left out keep their value. */
  compaction?: CompactionSettingsPatch;
  /** Each given field replaces the stored one. */
  promptCache?: { longTtl?: boolean };
  /** `on` / `off`; null clears the stored choice (back to on). */
  promptSuggestions?: "on" | "off" | null;
};

export interface NewAccountInput {
  login: string;
  password: string;
  displayName: string;
  email?: string;
  superAdmin: boolean;
}

export type AccountPatch = Partial<Pick<AdminAccount, "status" | "isSuperAdmin">>;

/** 沙箱 cpu（核）与内存（MB）的范围，与内核部署设置的校验一致。 */
export const SANDBOX_CPU = { min: 0.25, max: 64 } as const;
export const SANDBOX_MEMORY_MB = { min: 256, max: 262_144 } as const;

const json = (method: string, body: unknown): RequestInit => ({
  method,
  body: JSON.stringify(body),
});

/** One page of accounts. */
/** A page of the accounts, newest first (no snapshot), with whether account erasure is on. */
export type AdminAccountsPage = Page<AdminAccount> & { erasureEnabled?: boolean };

/** A page of the live orgs with their member counts, and the deployment's limit defaults. */
export type AdminOrgsPage = Page<AdminOrg> & { limitDefaults: LimitDefaults };

/** The `/admin/orgs` table's filter: the name or slug search (`""`: none). */
export type AdminOrgFilters = { q: string };
export const ADMIN_ORG_BLANK: AdminOrgFilters = { q: "" };

export const getAdminOverview = () => apiFetch<AdminOverview>("/api/v1/admin/overview");

/** The overview's 待处理 lists (may wait on a provider's model list). */
export const getAdminAttention = () => apiFetch<AdminAttention>("/api/v1/admin/overview/attention");

/** A dead outbox row (`GET /admin/outbox/dead`, kernel `admin/outbox-dead.service.ts`). */
export interface OutboxDeadRow {
  id: string;
  queue: string;
  jobName: string;
  jobId: string;
  /** Null for platform work. */
  orgId: string | null;
  attempts: number;
  lastError: string | null;
  deadAt: string;
  createdAt: string;
}

/** What a retry did: due again, or discarded because the same job is owed already. */
export type OutboxRetryOutcome = "retried" | "already_owed";

/** A page of dead outbox rows, oldest first (at most 200); `next` is the `after` of the next page. */
export interface OutboxDeadPage {
  items: OutboxDeadRow[];
  next: string | null;
}

/** The dead outbox rows, oldest first: the first page or the one after the cursor `after`. */
export const listOutboxDead = (after?: string) =>
  apiFetch<OutboxDeadPage>(
    `/api/v1/admin/outbox/dead${after === undefined ? "" : `?after=${encodeURIComponent(after)}`}`,
  );

/** Queues a dead outbox row again (or drops it when the same job is owed already). */
export const retryOutboxDead = (id: string) =>
  apiFetch<{ outcome: OutboxRetryOutcome }>(
    `/api/v1/admin/outbox/dead/${encodeURIComponent(id)}/retry`,
    { method: "POST" },
  );

/** Discards a dead outbox row: its job never runs. */
export const discardOutboxDead = (id: string) =>
  apiFetch<void>(`/api/v1/admin/outbox/dead/${encodeURIComponent(id)}`, { method: "DELETE" });

/** The overview's 运行状况 (replicas, queues, connections; polled while the page shows). */
export const getAdminHealth = () => apiFetch<AdminHealth>("/api/v1/admin/overview/health");

/** The overview's 用量: the week in the reader's zone `tz` (`admin.usage_unavailable` 503 on timeout). */
export const getAdminUsage = (tz: string) =>
  apiFetch<AdminUsageWeek>(`/api/v1/admin/overview/usage?tz=${encodeURIComponent(tz)}`);

/**
 * A page of the platform audit log (`orgId` "": the platform's own events, else that org's) under
 * the filters; a time preset becomes `from` as the read runs (`auditSearchOf`).
 */
export const listPlatformAudit = (args: PagedArgs<PlatformAuditFilters>) =>
  apiFetch<AuditPage>(`/api/v1/admin/audit?${auditSearchOf(args, Date.now())}`);

type OrphanCandidate = {
  allocationId: string;
  provider: string;
  deploymentId: string;
  engineId: string;
  generation: string;
  role: string;
  createdAt: string;
};
export const listOrphanCandidates = (page: number, signal: AbortSignal) =>
  apiFetch<{ items: OrphanCandidate[]; more: boolean }>(
    `/api/v1/admin/audit/orphan-candidates?page=${page}`,
    { signal },
  );

/** Who acted in the platform's log (`orgId` "") or in an org's (the Actor filter). */
export const listPlatformAuditActors = (orgId: string) =>
  apiFetch<AuditActors>(
    `/api/v1/admin/audit/actors${orgId === "" ? "" : `?orgId=${encodeURIComponent(orgId)}`}`,
  );

/** A page of the accounts by number, newest first (table pagination spec §2.3, no snapshot). */
export const listAdminAccounts = (args: PagedArgs<NoFilters>) =>
  apiFetch<AdminAccountsPage>(`/api/v1/admin/accounts?${pageQueryOf(args)}`);

export interface AccountErasureReceipt {
  id: string;
  stage: string;
  blockedReason: string | null;
  scopeBoundaries?: readonly string[];
}

export type ErasureDispositionBlocker =
  | "external-cleanup-unverified"
  | "catalog-or-tool-ownership-unverified";

export function isErasureDispositionBlocker(
  value: string | null,
): value is ErasureDispositionBlocker {
  return (
    value === "external-cleanup-unverified" || value === "catalog-or-tool-ownership-unverified"
  );
}

export const erasureReceiptHref = (id: string) =>
  `/admin/erasure-requests/${encodeURIComponent(id)}`;

export interface ErasureDispositionInput {
  blocker: ErasureDispositionBlocker;
  reason: string;
  evidence: string;
}

export const getErasureRequest = (id: string) =>
  apiFetch<AccountErasureReceipt>(`/api/v1/admin/erasure-requests/${encodeURIComponent(id)}`);

export const recordErasureDisposition = (id: string, input: ErasureDispositionInput) =>
  apiFetch<void>(
    `/api/v1/admin/erasure-requests/${encodeURIComponent(id)}/external-disposition`,
    json("POST", input),
  );

export const requestAccountErasure = (id: string) =>
  apiFetch<AccountErasureReceipt>(
    `/api/v1/admin/accounts/${encodeURIComponent(id)}/erasure`,
    json("POST", { confirm: true as const }),
  );

export const getAccountErasure = (id: string) =>
  apiFetch<AccountErasureReceipt>(`/api/v1/admin/account-erasures/${encodeURIComponent(id)}`);

export const createAdminAccount = (input: NewAccountInput) =>
  apiFetch<{ account: AdminAccount }>("/api/v1/admin/accounts", json("POST", input));

export const updateAdminAccount = (id: string, patch: AccountPatch) =>
  apiFetch<{ account: AdminAccount }>(
    `/api/v1/admin/accounts/${encodeURIComponent(id)}`,
    json("PATCH", patch),
  );

/** A page of the orgs by number under the name search (`/admin/orgs`; no snapshot). */
export const listAdminOrgs = (args: PagedArgs<AdminOrgFilters>) =>
  apiFetch<AdminOrgsPage>(`/api/v1/admin/orgs?${pageQueryOf(args)}`);

/** Every live org at once, compact, oldest first (the orgs table pages instead). */
export const listAdminOrgDirectory = () =>
  apiFetch<{ orgs: AdminOrgRef[] }>("/api/v1/admin/orgs/directory");

export const getDeploymentSettings = () => apiFetch<DeploymentSettings>("/api/v1/admin/settings");

export const updateDeploymentSettings = (patch: DeploymentSettingsPatch) =>
  apiFetch<DeploymentSettings>("/api/v1/admin/settings", json("PUT", patch));

/**
 * 限额输入框的文本 → 值：空白为 null（用部署默认）；不是数字、超出范围或要求整数却不是整数为 "invalid"。
 */
export function parseLimit(
  text: string,
  range: { min: number; max: number },
  integer: boolean,
): number | null | "invalid" {
  const s = text.trim();
  if (s === "") return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < range.min || n > range.max) return "invalid";
  if (integer && !Number.isInteger(n)) return "invalid";
  return n;
}

/** 币种代码：ISO 4217 的三位大写字母。 */
export const isCurrencyCode = (s: string) => /^[A-Z]{3}$/.test(s);
