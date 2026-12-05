import type { Logger } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { clientKillFrame, isClientKillBusMessage } from "../client/browser-kill.js";
import { currentPlatformAccount } from "../ctx/create-ctx.js";
import { ApiError, type ErrorCode } from "../errors.js";
import type { CredentialCheck } from "../identity/credential-check.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { GracefulShutdown } from "../infra/lifecycle/graceful-shutdown.service.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import { type OrgRole, roleAtLeast } from "../orgs/roles.js";
import {
  endedStream,
  type SseOutput,
  type StreamBus,
  type StreamHandle,
} from "../runtime/stream.js";
import { PerAccountStreamLimit, SUPERSEDED_FRAME } from "../runtime/stream-limit.js";
import { isUiBusMessage, orgUiTopic, PLATFORM_UI_TOPIC, uiFrame } from "./registry.js";

interface OrgUiStreamsDeps {
  bus: StreamBus;
  /**
   * 调用者此刻的组织角色（组织未删除、账号 active、仍有成员关系，否则 undefined）：
   * 连接建立时与每 `sseRecheckMs` 复核一次；组织级刷新只服务组织页面，要 member 以上（A38）。
   */
  memberRole(orgId: string, accountId: string): Promise<OrgRole | undefined>;
  /** Whether the account is an active super admin right now (the platform stream, same cadence). */
  superAdmin(accountId: string): Promise<boolean>;
  config: Pick<KernelConfigService, "get">;
  log: Pick<Logger, "warn">;
}

export interface OrgUiStreamParams {
  scope?: "org";
  orgId: string;
  viewerAccountId: string;
  credential: CredentialCheck;
}

/** The platform refresh stream (`GET /api/v1/admin/ui/stream`): a super admin's, no org. */
export interface PlatformUiStreamParams {
  scope: "platform";
  viewerAccountId: string;
  credential: CredentialCheck;
}

export type UiStreamParams = OrgUiStreamParams | PlatformUiStreamParams;

/** The log field naming the stream: its org, or the platform scope. */
const whereOf = (p: UiStreamParams): { orgId: string } | { scope: "platform" } =>
  p.scope === "platform" ? { scope: "platform" } : { orgId: p.orgId };

/** The org role the org UI stream re-checks. */
@Injectable()
export class UiStreamMembership {
  constructor(@Inject(KernelDb) private readonly db: KernelDb) {}

  /** 组织成员角色（一条查询）：组织未删除、账号 active、仍有成员关系。 */
  async role(orgId: string, accountId: string): Promise<OrgRole | undefined> {
    const row = await this.db
      .selectFrom("memberships")
      .innerJoin("orgs", "orgs.id", "memberships.org_id")
      .innerJoin("accounts", "accounts.id", "memberships.account_id")
      .select("memberships.role")
      .where("memberships.org_id", "=", orgId)
      .where("memberships.account_id", "=", accountId)
      .where("orgs.deleted_at", "is", null)
      .where("accounts.status", "=", "active")
      .executeTakeFirst();
    return row?.role;
  }

  /** Whether the account is an active super admin (one query). */
  superAdmin(accountId: string): Promise<boolean> {
    return currentPlatformAccount(this.db.db, accountId);
  }
}

/**
 * The org refresh stream is member and above (UI slots spec §7): it carries `org.page` and
 * `org.settings.section` refreshes; an `agent.detail.section` a guest views refreshes on navigation.
 */
export const ORG_STREAM_MIN_ROLE: OrgRole = "member";

async function authorize(d: OrgUiStreamsDeps, p: UiStreamParams): Promise<ErrorCode | null> {
  const denied = await p.credential();
  if (denied !== null) return denied;
  if (p.scope === "platform") return (await d.superAdmin(p.viewerAccountId)) ? null : "forbidden";
  const role = await d.memberRole(p.orgId, p.viewerAccountId);
  if (role === undefined) return "org.not_found";
  return roleAtLeast(role, ORG_STREAM_MIN_ROLE) ? null : "ui.not_found";
}

/** 慢客户端的积压上限（刷新帧很小，超过即说明客户端不读了）。 */
const MAX_BACKLOG_BYTES = 1024 * 1024;

/**
 * The org UI refresh stream (SSE): subscribes the kernel topic `org-ui.<orgId>` and forwards a
 * plugin's `ctx.ui.invalidate` without a conversation as `event: ui`
 * (`data: {"plugin","contribution"}`); a browser kill (plan task 1.5b, `client/browser-kill.ts`)
 * becomes `event: client-kill` (`data: {"plugin","sha512","generation","builds"}`). The platform
 * variant subscribes `platform-ui` (`invalidate` of a `platform.page`, no org) for a super admin,
 * re-checked on the same interval (losing super admin ends it with `event: error`, code
 * `forbidden`). Across replicas only through the Redis bus; the process holds only the
 * connection's own resources (subscription, heartbeat and recheck timers), closed at shutdown.
 */
@Injectable()
export class OrgUiStreams {
  private readonly active = new Set<OrgUiConnection>();
  private readonly orgLimit = new PerAccountStreamLimit();
  private readonly platformLimit = new PerAccountStreamLimit();
  /** Set by {@link closeAll}: streams opened afterwards end as soon as they begin. */
  private closing = false;
  private readonly d: OrgUiStreamsDeps;

  /**
   * Closes the streams when the shutdown begins (readiness answers 503 from that moment) and
   * latches: streams opened afterwards end at once, so the HTTP phase of the stop never waits on
   * an event stream. Without `GracefulShutdown` (a standalone HTTP application, tests only) the
   * streams end with their connections.
   */
  constructor(
    @Inject(KERNEL_BUS) bus: StreamBus,
    @Inject(UiStreamMembership) membership: Pick<UiStreamMembership, "role" | "superAdmin">,
    @Inject(KernelConfigService) config: Pick<KernelConfigService, "get">,
    @Inject(KERNEL_LOGGER) log: Pick<Logger, "warn">,
    @Optional() @Inject(GracefulShutdown) shutdown?: Pick<GracefulShutdown, "signal">,
  ) {
    this.d = {
      bus,
      memberRole: (orgId, accountId) => membership.role(orgId, accountId),
      superAdmin: (accountId) => membership.superAdmin(accountId),
      config,
      log,
    };
    if (shutdown?.signal.aborted) this.closeAll();
    else shutdown?.signal.addEventListener("abort", () => this.closeAll(), { once: true });
  }

  /** 复核凭据与成员关系并订阅；失败时尚未写响应，调用方按普通错误返回。 */
  async open(p: UiStreamParams, out: SseOutput): Promise<StreamHandle> {
    const denied = await authorize(this.d, p);
    if (denied !== null) throw new ApiError(denied, "Access denied");
    if (this.closing) return endedStream(out);
    const limit = p.scope === "platform" ? this.platformLimit : this.orgLimit;
    const conn = new OrgUiConnection(this.d, p, out, limit, () => this.active.delete(conn));
    this.active.add(conn);
    try {
      await conn.subscribe();
    } catch (e) {
      conn.close();
      throw e;
    }
    if (this.closing) {
      conn.close();
      return endedStream(out);
    }
    return conn;
  }

  /** Closes every stream of this process (at shutdown) and latches, like `ConversationStreams`. */
  closeAll(): void {
    this.closing = true;
    for (const c of [...this.active]) c.close();
  }

  get size(): number {
    return this.active.size;
  }
}

class OrgUiConnection implements StreamHandle {
  private closed = false;
  private begun = false;
  private rechecking = false;
  private unsubscribe: (() => Promise<void>) | undefined;
  private timers: NodeJS.Timeout[] = [];
  private readonly slot;

  constructor(
    private readonly d: OrgUiStreamsDeps,
    private readonly p: UiStreamParams,
    private readonly out: SseOutput,
    limit: PerAccountStreamLimit,
    private readonly onClosed: () => void,
  ) {
    this.slot = limit.register(p.viewerAccountId, () => this.close("end", SUPERSEDED_FRAME));
  }

  async subscribe(): Promise<void> {
    const topic = this.p.scope === "platform" ? PLATFORM_UI_TOPIC : orgUiTopic(this.p.orgId);
    const un = await this.d.bus.subscribe(topic, (m) => {
      // A refresh before begin() (no headers written yet) is dropped: the page reads the view once
      // connected. A browser kill before begin() is dropped too: the page reads its client set
      // when the stream opens, and that read no longer lists a killed build.
      if (!this.begun) return;
      if (isUiBusMessage(m)) this.write(uiFrame(m));
      else if (isClientKillBusMessage(m)) this.write(clientKillFrame(m));
    });
    if (this.closed) await un();
    else this.unsubscribe = un;
  }

  begin(): void {
    if (this.closed || this.begun) return;
    this.begun = true;
    const runtime = this.d.config.get().runtime;
    const { sseHeartbeatMs, sseRecheckMs } = runtime;
    this.slot.begin(
      this.p.scope === "platform"
        ? runtime.platformUiStreamMaxPerAccount
        : runtime.orgUiStreamMaxPerAccount,
    );
    this.timers.push(
      setInterval(() => this.write(": ping\n\n"), sseHeartbeatMs),
      setInterval(() => void this.recheck(), sseRecheckMs),
    );
  }

  close(mode: "end" | "abort" = "end", finalFrame?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.slot.close();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    const un = this.unsubscribe;
    this.unsubscribe = undefined;
    un?.().catch((err) =>
      this.d.log.warn("org ui stream unsubscribe failed", { ...whereOf(this.p), err }),
    );
    if (this.begun) {
      try {
        if (mode === "abort") this.out.abort();
        else {
          if (finalFrame !== undefined) this.out.write(finalFrame);
          this.out.end();
        }
      } catch {
        // 连接已断开
      }
    }
    this.onClosed();
  }

  private write(chunk: string): void {
    if (this.closed) return;
    try {
      this.out.write(chunk);
    } catch {
      this.close("abort");
      return;
    }
    if (this.out.backlog() > MAX_BACKLOG_BYTES) {
      this.d.log.warn("org ui stream client too slow; closing", whereOf(this.p));
      this.close("abort");
    }
  }

  /** 复核凭据与成员关系；失败时发最后一帧 `event: error`（`data: {"code"}`）再关闭。 */
  private async recheck(): Promise<void> {
    if (this.closed || this.rechecking) return;
    this.rechecking = true;
    let code: ErrorCode | null;
    try {
      code = await authorize(this.d, this.p);
    } catch (err) {
      this.d.log.warn("org ui stream access re-check failed; closing", {
        ...whereOf(this.p),
        err,
      });
      code = "internal";
    } finally {
      this.rechecking = false;
    }
    if (code === null || this.closed) return;
    this.write(`event: error\ndata: ${JSON.stringify({ code })}\n\n`);
    this.close();
  }
}
