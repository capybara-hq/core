import {
  type Connector,
  connectorToolKey,
  TOOL_TITLE_MAX,
  type ToolAnnotations,
  ToolError,
  type ToolSpec,
  validateToolPresentation,
} from "@capybara-hq/plugin-sdk";
import { getQueueToken } from "@nestjs/bullmq";
import { Inject, Injectable } from "@nestjs/common";
import type { Queue } from "bullmq";
import { sql } from "kysely";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { firstOrgOwner } from "../orgs/org-owner.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { HIDDEN_FORMAT_RE } from "../text.js";
import {
  CONNECTOR_REFERENCE_MAX_TTL_MS,
  ConnectorReferences,
  connectorAuth,
} from "./connector-references.js";
import {
  type AuthInjection,
  type ConnectorAuth,
  CredentialMissing,
  Credentials,
} from "./credentials.js";
import { toolKeyIssue } from "./naming.js";
import { redactDeep, redactorFor } from "./redact.js";
import { canonicalJson, policyFromAnnotations, specHash, ToolRegistry } from "./registry.js";
import { resourceToolSpecs } from "./resources.js";
import { recordToolSpecs } from "./specs.js";

/**
 * 工具定义漂移检测（spec 7.3：新增 / 变化的工具在组织管理员复核前不可用，防 rug-pull / 工具投毒）。
 *
 * 与上次快照比对：新增 → 插入 `pending_review`；定义（spec_hash 或来源）变化 → `pending_review`，新定义存
 * `pending_spec`，旧定义留在 `spec` 供对比，复核通过才采用；消失 → `disabled` 并记 `missing_since`（行保留，
 * 又出现时按新增处理）。定义不合规（key 不合法等）的工具只能停用：新增时直接停用；复核过的工具变成不合规
 * 定义时新定义同样只进 `pending_spec`（停用，approve 被拒），`spec` 始终是上次复核通过的定义。
 * 从未复核过的工具（`reviewed_at` 为空）没有可比的旧定义：定义再变时直接替换 `spec`（仍待复核），不产生 pending。
 * 连接器从未拍过快照（`tools_synced_at` 为空且没有工具行，即 OAuth 授权码连接器安装时不 listTools，A16）时，
 * 首个快照按安装处理（直接启用）。
 *
 * 触发：周期扫描（`drift-scan`，每 `tools.driftIntervalHours` 一次的 `@LockedInterval`，见 jobs.ts）、连接器在会话中报告工具清单变了（MCP
 * `notifications/tools/list_changed`）、管理员手动刷新（`ConnectorsService.refresh`，走同一套比对）。
 * 授权（`tool_grants` / `conversation_tool_grants`）按 spec_hash 比对（D8），复核通过采用新指纹后旧授权自然失效。
 */

import { DRIFT_CONNECTOR_JOB } from "./job-ids.js";

export { DRIFT_CONNECTOR_JOB, DRIFT_SCAN_JOB } from "./job-ids.js";

/**
 * list_changed 触发的检查：jobId 按连接器与分钟桶去重（同一分钟内多次通知只检查一次；connectorId 为 UUID，不含 `:`）。
 */
export const listChangedJobId = (connectorId: string, now = Date.now()): string =>
  `drift-${connectorId}-${Math.floor(now / 60_000)}`;

/** 周期扫描投递的检查：jobId 按连接器与扫描周期桶去重（同一周期内重复扫描只检查一次）。 */
export const driftScanJobId = (connectorId: string, bucket: number): string =>
  `drift-${connectorId}-scan-${bucket}`;

export type DriftTrigger = "schedule" | "list_changed";

export interface DriftChanges {
  added: string[];
  changed: string[];
  removed: string[];
}

export type DriftCheckResult =
  | { status: "checked"; changes: DriftChanges }
  | {
      status: "skipped";
      reason:
        | "not_found"
        | "inactive"
        | "endpoint_changed"
        | "no_connector"
        | "no_credential"
        | "connect_failed";
    };

type ToolSource = "connector" | "resources";

/** 快照中被停用 / 跳过的工具及英文原因。 */
export interface ToolIssue {
  name: string;
  reason: string;
}

export interface SnapshotRow {
  name: string;
  spec: ToolSpec;
  specHash: string;
  /** key 不合法 / 定义不合规时为原因，此时工具只能停用。 */
  issue: string | null;
  source: ToolSource;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const errName = (e: unknown): string =>
  e instanceof Error && typeof e.name === "string" && e.name !== "" ? e.name : "Error";

/** 连接失败说明里带上的 ToolError 消息最多字符数。 */
const MAX_FAILURE_DETAIL = 500;

/**
 * 连接 / 列工具失败的说明：ToolError 的消息是连接器写给人看的英文说明（如「Swagger 2.0 不支持」），
 * 按本次注入的凭据打码、截断后带上；其他错误只给错误类名（详情进日志）。
 */
export function connectFailedMessage(e: unknown, redact: (s: string) => string): string {
  if (e instanceof ToolError) {
    return `Could not list tools from the connector: ${redact(e.message).slice(0, MAX_FAILURE_DETAIL)}`;
  }
  return `Could not list tools from the connector (${errName(e)})`;
}

/**
 * 把连接器返回的工具清单整理成快照：只保留 `name / description / inputSchema / annotations / connectorData`
 * 以及仅供显示的 `title / keyArgs`（不合规的这两项直接丢掉，不计入指纹；连接器工具不得自带 `defaultPolicy`），
 * 同名的后者丢弃；key 超长 / 含非法字符或定义不合规的工具
 * 照样入库但只能停用，并给出原因——一个坏工具不挡住整个连接器。名字不是非空字符串的无法入库，只报原因。
 */
function parseConnectorToolRow(
  slug: string,
  raw: unknown,
  seen: Set<string>,
  issues: ToolIssue[],
): SnapshotRow | null {
  const s = isObj(raw) ? raw : {};
  const name = s.name;
  if (typeof name !== "string" || name === "" || name.length > 200) {
    issues.push({
      name: typeof name === "string" ? name.slice(0, 200) : String(name),
      reason: "Tool name must be a non-empty string of at most 200 characters",
    });
    return null;
  }
  if (seen.has(name)) {
    issues.push({ name, reason: "Duplicate tool name; only the first one is kept" });
    return null;
  }
  seen.add(name);
  const spec: ToolSpec = {
    name,
    description: typeof s.description === "string" ? s.description : "",
    // Keep non-object inputSchema as-is (default null) so toolIssue still flags it during review.
    inputSchema: isObj(s.inputSchema)
      ? s.inputSchema
      : ((s.inputSchema ?? null) as unknown as Record<string, unknown>),
    ...(isObj(s.annotations) && { annotations: s.annotations as ToolAnnotations }),
    // Opaque connector data (Ruling A21): stored in snapshot/fingerprint and returned on call; never sent to model.
    ...(isObj(s.connectorData) && { connectorData: s.connectorData }),
    ...displayFields(s),
  };
  let issue = toolKeyIssue(connectorToolKey(slug, name));
  if (!issue && !isObj(s.inputSchema)) issue = "Tool inputSchema must be an object";
  if (issue) issues.push({ name, reason: issue });
  return { name, spec, specHash: specHash(spec), issue, source: "connector" };
}

function appendResourceTools(
  slug: string,
  seen: ReadonlySet<string>,
  rows: SnapshotRow[],
  issues: ToolIssue[],
): void {
  for (const spec of resourceToolSpecs()) {
    if (seen.has(spec.name)) {
      issues.push({
        name: spec.name,
        reason: `The connector has its own tool named ${spec.name}; the built-in resource tool is not added`,
      });
      continue;
    }
    const issue = toolKeyIssue(connectorToolKey(slug, spec.name));
    if (issue) issues.push({ name: spec.name, reason: issue });
    rows.push({ name: spec.name, spec, specHash: specHash(spec), issue, source: "resources" });
  }
}

export function snapshot(
  slug: string,
  specs: unknown,
  resources: boolean,
): { rows: SnapshotRow[]; issues: ToolIssue[] } {
  const rows: SnapshotRow[] = [];
  const issues: ToolIssue[] = [];
  if (!Array.isArray(specs)) {
    throw new ApiError("connector.connect_failed", "The connector returned an invalid tool list");
  }
  const seen = new Set<string>();
  for (const raw of specs) {
    const row = parseConnectorToolRow(slug, raw, seen, issues);
    if (row !== null) rows.push(row);
  }
  // When the connector supports resources, append list_resources / read_resource unless shadowed.
  if (resources) appendResourceTools(slug, seen, rows, issues);
  return { rows, issues };
}

/**
 * Cleans a remote display title (UI refresh B, fix I2): removes format characters (Unicode Cf: bidi
 * overrides and isolates, zero-width and other invisible ones), turns control characters (Cc,
 * newlines included) into spaces, collapses whitespace runs to one space, trims and cuts to
 * {@link TOOL_TITLE_MAX} code points. Undefined when nothing is left or the title is not a string.
 * The title sits next to the reviewed tool key on the approval block, so it must not be able to
 * reorder, hide or break that line.
 */
export function sanitizeToolTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw
    .replace(HIDDEN_FORMAT_RE, "")
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const cut = [...clean].slice(0, TOOL_TITLE_MAX).join("").trimEnd();
  return cut === "" ? undefined : cut;
}

/**
 * The display-only `title` / `keyArgs` of a listed tool (UI refresh B). Every connector passes
 * here, so this is the authority: the title is cleaned ({@link sanitizeToolTitle}) and then
 * checked; each field is kept only when valid (`validateToolPresentation`) and an invalid one is
 * dropped rather than disabling the tool.
 */
function displayFields(s: Record<string, unknown>): Pick<ToolSpec, "title" | "keyArgs"> {
  const inputSchema = isObj(s.inputSchema) ? s.inputSchema : {};
  const out: Pick<ToolSpec, "title" | "keyArgs"> = {};
  const title = sanitizeToolTitle(s.title);
  if (title !== undefined && validateToolPresentation({ title, inputSchema }).length === 0)
    out.title = title;
  if (
    s.keyArgs !== undefined &&
    validateToolPresentation({ keyArgs: s.keyArgs as string[], inputSchema }).length === 0
  )
    out.keyArgs = [...(s.keyArgs as string[])];
  return out;
}

function initialRowStatus(
  r: SnapshotRow,
  initial: boolean,
): "disabled" | "enabled" | "pending_review" {
  if (r.issue) return "disabled";
  return initial ? "enabled" : "pending_review";
}

const displayOf = (spec: unknown): string => {
  const x = isObj(spec) ? spec : {};
  return canonicalJson({ title: x.title, keyArgs: x.keyArgs });
};

/** 工具当前不能启用的原因（视图、启用与复核校验共用）。 */
export function toolIssue(slug: string, spec: ToolSpec): string | null {
  const keyIssue = toolKeyIssue(connectorToolKey(slug, spec.name));
  if (keyIssue) return keyIssue;
  if (!isObj(spec.inputSchema)) return "Tool inputSchema must be an object";
  return null;
}

interface ConnectorRow {
  id: string;
  org_id: string;
  slug: string;
  connector: string;
  endpoint: unknown;
  auth: unknown;
  status: "active" | "disabled";
  /** Null: created by the kernel as no person (ruling R17). */
  created_by: string | null;
  tools_synced_at: Date | null;
  template_tool_policies: Record<string, "allow" | "ask" | "deny"> | null;
}

/** 任务保留时长：完成的 jobId 留一段时间，同一桶内的重复投递被 BullMQ 按 jobId 去重。 */
const KEEP_FAILED = { age: 86_400 };

/** The data of a `drift-connector` job. */
export interface DriftConnectorJobData {
  orgId: string;
  connectorId: string;
  trigger: DriftTrigger;
}

@Injectable()
export class ToolDrift {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(ToolRegistry) private readonly registry: Pick<ToolRegistry, "findEnabledConnector">,
    @Inject(Credentials)
    private readonly credentials: Pick<Credentials, "injection" | "onUnauthorized">,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    /** The maintenance queue's producer (`drift-connector` jobs). */
    @Inject(getQueueToken(MAINTENANCE_QUEUE_NAME)) private readonly queue: Pick<Queue, "add">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** Issues the one-use references a connector session gets instead of credentials. */
    @Inject(ConnectorReferences)
    private readonly references: Pick<ConnectorReferences, "issue" | "revoke">,
  ) {}

  /** The scan period (`tools.driftIntervalHours`). */
  intervalMs(): number {
    return this.config.get().tools.driftIntervalHours * 3_600_000;
  }

  /**
   * 打开一次会话拉工具清单，无论成败都关闭会话；会话带 `listResources` 即视为支持 resources。
   * 清单里回显的凭据按本次注入的值打码（见 redact.ts）。凭据缺失原样抛 `credential.missing`；
   * 其余失败一律 502 `connector.connect_failed`，消息只带上游错误的类名（不带消息，消息里可能回显凭据）。
   */
  async listTools(
    /** The org the session serves (`ConnectorOpenArgs.orgId`). */
    orgId: string,
    connector: string,
    endpoint: unknown,
    auth: (connector: Connector) => Promise<AuthInjection>,
    /** Extra log fields (the org id is added from `orgId`). */
    logCtx: Record<string, unknown>,
    /** 收到 401：OAuth 连接器在刷新锁内刷新（参数为最后一次注入的鉴权）。 */
    onUnauthorized: (
      last: AuthInjection | undefined,
      connector: Connector,
    ) => Promise<void> = async () => {},
  ): Promise<{ specs: unknown; resources: boolean }> {
    const found = await this.registry.findEnabledConnector(orgId, connector);
    if (!found) {
      throw new ApiError(
        "connector.connect_failed",
        `The connector ${connector} is unavailable in this organization`,
      );
    }
    const c = found.connector;
    const timeoutMs = this.config.get().tools.timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    const injected: AuthInjection[] = [];
    const tracked = async () => {
      const inj = await auth(c);
      injected.push(inj);
      return inj;
    };
    let session: Awaited<ReturnType<typeof c.open>> | undefined;
    // a one-use reference per request; the credential stays in the kernel
    const references = connectorAuth({
      references: this.references,
      plugin: found.plugin,
      orgId,
      connector: c,
      endpoint,
      injection: tracked,
      refresh: () => onUnauthorized(injected.at(-1), c),
      log: this.log,
      signal,
      ttlMs: Math.min(timeoutMs, CONNECTOR_REFERENCE_MAX_TTL_MS),
    });
    try {
      // no onToolsChanged: this session is listing the tools already
      session = await c.open({
        endpoint,
        auth: references,
        onUnauthorized: references.onUnauthorized,
        signal,
        orgId,
      });
      const specs = await session.listTools();
      return {
        specs: redactDeep(specs, redactorFor(injected)),
        resources: typeof session.listResources === "function",
      };
    } catch (e) {
      if (e instanceof CredentialMissing) throw e;
      // 日志经 logger 打码（凭据值已在构造注入时登记）
      this.log.warn("connector listTools failed", { ...logCtx, orgId, connector, err: e });
      throw new ApiError(
        "connector.connect_failed",
        connectFailedMessage(e, redactorFor(injected)),
      );
    } finally {
      await session?.close().catch((e: unknown) => {
        this.log.warn("connector session close failed", { ...logCtx, orgId, connector, err: e });
      });
      references.end();
    }
  }

  /**
   * 把新快照与当前工具行比对并写入（调用方已在事务内锁住连接器行：`mandatory`）；返回按名排序的变化。
   * 规则见文件头。待复核的新定义也写进 `tool_specs`（内容寻址，只增不改）。
   * The first snapshot (`tools_synced_at` null: an authorization-code connector's first member
   * connection, a deferred create's first listing, whichever of the tools job, a refresh or the
   * drift scan writes it) also sets the template's default policies (`policy_source 'template'`)
   * on the tools whose policy is still derived.
   */
  // org-filter: app is the connector row the caller read with its org filter and holds locked
  // FOR UPDATE (applyChecked, ConnectorsService's refresh); connector_tools has no org column
  @Transactional({ propagation: "mandatory" })
  async apply(
    app: {
      id: string;
      tools_synced_at: Date | null;
      template_tool_policies?: Record<string, "allow" | "ask" | "deny"> | null;
    },
    rows: SnapshotRow[],
  ): Promise<DriftChanges> {
    const t = this.db.db;
    const current = await t
      .selectFrom("connector_tools")
      .select([
        "name",
        "spec",
        "spec_hash",
        "source",
        "pending_spec",
        "pending_spec_hash",
        "pending_source",
        "missing_since",
        "policy_source",
        "reviewed_at",
      ])
      .where("connector_id", "=", app.id)
      .forUpdate()
      .execute();
    const initial = app.tools_synced_at === null && current.length === 0;
    const before = new Map(current.map((c) => [c.name, c]));
    const next = new Set(rows.map((r) => r.name));
    const added: string[] = [];
    const changed: string[] = [];

    await recordToolSpecs(t, rows);
    const fresh = rows.filter((r) => !before.has(r.name));
    if (fresh.length > 0) {
      await t
        .insertInto("connector_tools")
        .values(
          fresh.map((r) => ({
            connector_id: app.id,
            name: r.name,
            spec: JSON.stringify(r.spec),
            spec_hash: r.specHash,
            status: initialRowStatus(r, initial),
            default_policy: policyFromAnnotations(r.spec.annotations),
            source: r.source,
            ...(initial && !r.issue && { reviewed_at: sql<Date>`now()` }),
          })),
        )
        .execute();
      added.push(...fresh.map((r) => r.name));
    }

    for (const r of rows) {
      const c = before.get(r.name);
      if (!c) continue;
      await this.reconcileExistingTool(t, app, r, c, added, changed);
    }

    const removed = current
      .filter((c) => !next.has(c.name) && c.missing_since === null)
      .map((c) => c.name);
    if (removed.length > 0) {
      await t
        .updateTable("connector_tools")
        .set({
          status: "disabled",
          missing_since: sql<Date>`now()`,
          pending_spec: null,
          pending_spec_hash: null,
          pending_source: null,
        })
        .where("connector_id", "=", app.id)
        .where("name", "in", removed)
        .execute();
    }

    const templatePolicies = app.template_tool_policies;
    if (app.tools_synced_at === null && templatePolicies) {
      for (const [name, policy] of Object.entries(templatePolicies)) {
        await t
          .updateTable("connector_tools")
          .set({ default_policy: policy, policy_source: "template" })
          .where("connector_id", "=", app.id)
          .where("name", "=", name)
          .where("policy_source", "=", "derived")
          .execute();
      }
    }

    const any = added.length + changed.length + removed.length > 0;
    await t
      .updateTable("connectors")
      .set({ tools_synced_at: sql<Date>`now()`, ...(any && { updated_at: sql<Date>`now()` }) })
      .where("id", "=", app.id)
      .execute();
    return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
  }

  private async reconcileExistingTool(
    t: KernelDb["db"],
    app: {
      id: string;
      template_tool_policies?: Record<string, "allow" | "ask" | "deny"> | null;
    },
    r: SnapshotRow,
    c: {
      spec: unknown;
      spec_hash: string;
      source: string;
      pending_spec: unknown;
      pending_spec_hash: string | null;
      pending_source: string | null;
      missing_since: Date | null;
      policy_source: string;
      reviewed_at: Date | null;
    },
    added: string[],
    changed: string[],
  ): Promise<void> {
    const sameAsReviewed = r.specHash === c.spec_hash && r.source === c.source;
    // An unreviewed tool has no approved definition to compare. Replace the current spec
    // directly, keeping its pending-review or disabled state.
    const replace = {
      spec: JSON.stringify(r.spec),
      spec_hash: r.specHash,
      source: r.source,
      pending_spec: null,
      pending_spec_hash: null,
      pending_source: null,
      ...((c.policy_source === "derived" || c.source !== r.source) && {
        default_policy:
          app.template_tool_policies?.[r.name] ?? policyFromAnnotations(r.spec.annotations),
        policy_source:
          app.template_tool_policies?.[r.name] === undefined
            ? ("derived" as const)
            : ("template" as const),
      }),
    };
    // Reviewed tools only stage new definitions in pending; `spec` stays the last approved baseline.
    const pending = sameAsReviewed
      ? { pending_spec: null, pending_spec_hash: null, pending_source: null }
      : {
          pending_spec: JSON.stringify(r.spec),
          pending_spec_hash: r.specHash,
          pending_source: r.source,
        };
    const next = c.reviewed_at === null ? replace : pending;
    const status = r.issue ? "disabled" : "pending_review";
    let set: Record<string, unknown>;
    if (c.missing_since !== null) {
      // Reappeared after going missing: treat as newly added (pending review).
      set = { ...next, status, missing_since: null };
      added.push(r.name);
    } else {
      const latestHash = c.pending_spec_hash ?? c.spec_hash;
      const latestSource = c.pending_source ?? c.source;
      if (r.specHash === latestHash && r.source === latestSource) {
        // Only display-only fields (title / keyArgs) may differ under the same hash: take them
        // into the latest definition silently (not drift, no review, no audit).
        const pendingLatest = c.pending_spec_hash !== null;
        if (displayOf(pendingLatest ? c.pending_spec : c.spec) !== displayOf(r.spec)) {
          await t
            .updateTable("connector_tools")
            .set(
              pendingLatest
                ? { pending_spec: JSON.stringify(r.spec) }
                : { spec: JSON.stringify(r.spec) },
            )
            .where("connector_id", "=", app.id)
            .where("name", "=", r.name)
            .execute();
          // No audit row (the model sees nothing new), but leave a trace for operators.
          this.log.info("connector tool display updated", {
            event: "connector.tool_display_updated",
            connectorId: app.id,
            tool: r.name,
          });
        }
        return;
      }
      set = { ...next, status };
      changed.push(r.name);
    }
    await t
      .updateTable("connector_tools")
      .set(set)
      .where("connector_id", "=", app.id)
      .where("name", "=", r.name)
      .execute();
  }

  /** Reconciles an unattended tool listing. Personal credentials require an acting account. */
  async check(
    orgId: string,
    connectorId: string,
    trigger: DriftTrigger,
  ): Promise<DriftCheckResult> {
    const log = this.log;
    const app = (await this.db
      .selectFrom("connectors")
      .select([
        "id",
        "org_id",
        "slug",
        "connector",
        "endpoint",
        "auth",
        "status",
        "created_by",
        "tools_synced_at",
      ])
      .where("id", "=", connectorId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst()) as ConnectorRow | undefined;
    if (!app) return { status: "skipped", reason: "not_found" };
    if (app.status !== "active") return { status: "skipped", reason: "inactive" };
    if (!(await this.registry.findEnabledConnector(orgId, app.connector))) {
      log.debug("tool drift check skipped: connector unavailable in the organization", {
        orgId,
        connectorId,
        connector: app.connector,
      });
      return { status: "skipped", reason: "no_connector" };
    }
    const auth = app.auth as ConnectorAuth;
    if (auth.type !== "none" && auth.ownership === "personal") {
      return { status: "skipped", reason: "no_credential" };
    }
    // Org credentials need an account only for the shared call interface.
    const accountId = app.created_by ?? (await firstOrgOwner(this.db.db, orgId));
    if (accountId === undefined) return { status: "skipped", reason: "no_credential" };
    let listed: { specs: unknown; resources: boolean };
    try {
      listed = await this.listTools(
        orgId,
        app.connector,
        app.endpoint,
        () => this.credentials.injection(orgId, connectorId, auth, accountId),
        { connectorId, trigger },
        (last) => this.credentials.onUnauthorized(orgId, connectorId, auth, accountId, last),
      );
    } catch (e) {
      if (e instanceof CredentialMissing) return { status: "skipped", reason: "no_credential" };
      if (!(e instanceof ApiError)) throw e;
      log.warn("tool drift check skipped: could not list tools", { orgId, connectorId });
      return { status: "skipped", reason: "connect_failed" };
    }
    const { rows } = snapshot(app.slug, listed.specs, listed.resources);

    return this.applyChecked(orgId, connectorId, trigger, app.endpoint, rows);
  }

  /** The locked compare-and-write of {@link check}, audited when something changed. */
  @Transactional()
  private async applyChecked(
    orgId: string,
    connectorId: string,
    trigger: DriftTrigger,
    listedEndpoint: unknown,
    rows: SnapshotRow[],
  ): Promise<DriftCheckResult> {
    const t = this.db.db;
    const locked = await t
      .selectFrom("connectors")
      .select(["id", "endpoint", "tools_synced_at", "template_tool_policies"])
      .where("id", "=", connectorId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .where("status", "=", "active")
      .forUpdate()
      .executeTakeFirst();
    if (!locked) return { status: "skipped", reason: "inactive" };
    if (canonicalJson(locked.endpoint) !== canonicalJson(listedEndpoint)) {
      return { status: "skipped", reason: "endpoint_changed" };
    }
    const changes = await this.apply(locked, rows);
    if (changes.added.length + changes.changed.length + changes.removed.length > 0) {
      await audit(t, {
        orgId,
        action: "connector.tools_drifted",
        target: connectorId,
        detail: {
          added: changes.added.length,
          changed: changes.changed.length,
          removed: changes.removed.length,
          trigger,
        },
      });
    }
    return { status: "checked", changes };
  }

  /**
   * 连接器在会话中报告工具清单变了：投递一次该连接器的检查（jobId 按分钟桶去重）。投递失败只记日志。
   */
  async onToolsChanged(orgId: string, connectorId: string): Promise<void> {
    if (connectorId.includes(":")) return;
    try {
      await this.queue.add(
        DRIFT_CONNECTOR_JOB,
        { orgId, connectorId, trigger: "list_changed" } satisfies DriftConnectorJobData,
        {
          jobId: listChangedJobId(connectorId),
          // a check runs once: a failure waits for the next trigger (the queue default retries)
          attempts: 1,
          removeOnComplete: { age: 3_600 },
          removeOnFail: KEEP_FAILED,
        },
      );
    } catch (err) {
      this.log.warn("cannot enqueue tool drift check", { orgId, connectorId, err });
    }
  }

  /**
   * 周期扫描：给本周期内还没检查过的活动连接器（`tools_synced_at` 为空或早于半个周期）各投递一次检查，
   * jobId 按周期桶去重——即使扫描在多个副本上重复执行，每个连接器每周期也只检查一次。返回投递数。
   */
  // org-filter: deployment-wide sweep across all orgs (LockedInterval in ToolJobs); each job
  // carries its connector's own org_id
  async scan(): Promise<number> {
    return asPlatform("deployment-wide sweep across all orgs", async () => {
      const interval = this.intervalMs();
      const bucket = Math.floor(Date.now() / interval);
      const apps = await this.db
        .selectFrom("connectors")
        .select(["id", "org_id"])
        .where("deleted_at", "is", null)
        .where("status", "=", "active")
        .where((eb) =>
          eb.or([
            eb("tools_synced_at", "is", null),
            eb(
              "tools_synced_at",
              "<",
              sql<Date>`now() - ${Math.floor(interval / 2)}::bigint * interval '1 millisecond'`,
            ),
          ]),
        )
        .orderBy("id")
        .execute();
      for (const a of apps) {
        if (a.id.includes(":")) continue;
        await this.queue.add(
          DRIFT_CONNECTOR_JOB,
          {
            orgId: a.org_id,
            connectorId: a.id,
            trigger: "schedule",
          } satisfies DriftConnectorJobData,
          {
            jobId: driftScanJobId(a.id, bucket),
            attempts: 1,
            removeOnComplete: { age: Math.ceil(interval / 1000) },
            removeOnFail: KEEP_FAILED,
          },
        );
      }
      return apps.length;
    });
  }
}
