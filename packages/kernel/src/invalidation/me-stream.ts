import type { Logger } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { ApiError, type ErrorCode } from "../errors.js";
import type { CredentialCheck } from "../identity/credential-check.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { GracefulShutdown } from "../infra/lifecycle/graceful-shutdown.service.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import { ORG_ROLES, type OrgRole } from "../orgs/roles.js";
import {
  endedStream,
  type SseOutput,
  type StreamBus,
  type StreamHandle,
} from "../runtime/stream.js";
import { type Hint, hintFrame, type InvalidationTopic, parseHint, streamTopics } from "./hints.js";

/** What the recheck reads about the stream's account in its org (one query). */
export interface MeStreamAccessState {
  /** The account's status; undefined when the account no longer exists. */
  status: "active" | "disabled" | undefined;
  superAdmin: boolean;
  /** The membership role in the org; undefined when not a member or the org is deleted. */
  role: OrgRole | undefined;
}

/** Reads the membership, role, account status and super admin flag in one query. */
@Injectable()
export class MeStreamAccess {
  constructor(@Inject(KernelDb) private readonly db: KernelDb) {}

  async state(orgId: string, accountId: string): Promise<MeStreamAccessState> {
    const row = await this.db
      .selectFrom("accounts")
      .leftJoin("memberships", (j) =>
        j.onRef("memberships.account_id", "=", "accounts.id").on("memberships.org_id", "=", orgId),
      )
      .leftJoin("orgs", (j) =>
        j.onRef("orgs.id", "=", "memberships.org_id").on("orgs.deleted_at", "is", null),
      )
      .select([
        "accounts.status",
        "accounts.is_super_admin",
        "memberships.role",
        "orgs.id as live_org_id",
      ])
      .where("accounts.id", "=", accountId)
      .executeTakeFirst();
    if (!row) return { status: undefined, superAdmin: false, role: undefined };
    return {
      status: row.status,
      superAdmin: row.is_super_admin === true,
      role: row.live_org_id !== null && row.role !== null ? row.role : undefined,
    };
  }
}

interface MeStreamsDeps {
  bus: StreamBus;
  access: Pick<MeStreamAccess, "state">;
  config: Pick<KernelConfigService, "get">;
  log: Pick<Logger, "warn">;
}

/**
 * One stream's parameters, all from the authenticated principal and the org guard: the stream's
 * topics are derived from these and the recheck's PG read, never from the request.
 */
export interface MeStreamParams {
  orgId: string;
  accountId: string;
  credential: CredentialCheck;
}

/** The slow client cap: hints are tiny, so a client this far behind has stopped reading. */
export const ME_STREAM_MAX_BACKLOG_BYTES = 64 * 1024;

/** The final frame sent to the oldest stream of an account over the per-account cap. */
export const SUPERSEDED_FRAME = `event: closed\ndata: ${JSON.stringify({ reason: "superseded" })}\n\n`;

const roleRank = (r: OrgRole): number => ORG_ROLES.indexOf(r);

/** The verdict of an access check: the error code that ends the stream, or the live identity. */
type Verdict = { code: ErrorCode } | { role: OrgRole; superAdmin: boolean };

async function verdict(d: MeStreamsDeps, p: MeStreamParams): Promise<Verdict> {
  const denied = await p.credential();
  if (denied !== null) return { code: denied };
  const s = await withOrgScope(p.orgId, () => d.access.state(p.orgId, p.accountId));
  if (s.status === undefined) return { code: "auth.required" };
  if (s.status !== "active") return { code: "auth.account_disabled" };
  if (s.role === undefined) return { code: "org.not_found" };
  return { role: s.role, superAdmin: s.superAdmin };
}

/**
 * The account invalidation streams of this replica (`GET /api/v1/orgs/:orgId/me/stream`, account
 * invalidation stream spec §5): each forwards the hints of its topics as `event: hint` frames.
 * Topics are recomputed on every `runtime.sseRecheckMs` recheck (credential first, then the
 * membership, role, account status and super admin flag); a lost membership, a disabled account or
 * a revoked credential ends the stream with `event: error` (`data: {"code"}`). At most
 * `runtime.meStreamMaxPerAccount` streams per account on this replica: a new one over the cap
 * supersedes the account's oldest (`event: closed`, `data: {"reason":"superseded"}`). No replay:
 * the client refetches on open. Across replicas only through the Redis bus; this process holds
 * only its connections' subscriptions and timers, closed at shutdown.
 */
@Injectable()
export class MeStreams {
  private readonly active = new Set<MeConnection>();
  /** Each account's streams on this replica, oldest first (replica-local resource accounting). */
  private readonly byAccount = new Map<string, MeConnection[]>();
  private closing = false;
  private readonly d: MeStreamsDeps;

  constructor(
    @Inject(KERNEL_BUS) bus: StreamBus,
    @Inject(MeStreamAccess) access: Pick<MeStreamAccess, "state">,
    @Inject(KernelConfigService) config: Pick<KernelConfigService, "get">,
    @Inject(KERNEL_LOGGER) log: Pick<Logger, "warn">,
    @Optional() @Inject(GracefulShutdown) shutdown?: Pick<GracefulShutdown, "signal">,
  ) {
    this.d = { bus, access, config, log };
    if (shutdown?.signal.aborted) this.closeAll();
    else shutdown?.signal.addEventListener("abort", () => this.closeAll(), { once: true });
  }

  /** Checks access and subscribes; a refusal throws before anything was written. */
  async open(p: MeStreamParams, out: SseOutput): Promise<StreamHandle> {
    const v = await verdict(this.d, p);
    if ("code" in v) throw new ApiError(v.code, "Access denied");
    if (this.closing) return endedStream(out);
    const conn = new MeConnection(
      this.d,
      p,
      out,
      () => this.admit(conn),
      () => this.forget(conn),
    );
    this.active.add(conn);
    try {
      await conn.apply(v.role, v.superAdmin, false);
    } catch (e) {
      conn.close();
      throw e;
    }
    if (this.closing || conn.isClosed) {
      conn.close();
      return endedStream(out);
    }
    // counted against the cap only at begin(), once its subscriptions work and its headers go out:
    // a failed open, or a client already gone (never begun), supersedes nothing
    return conn;
  }

  /** Closes every stream of this process (at shutdown) and latches. */
  closeAll(): void {
    this.closing = true;
    for (const c of [...this.active]) c.close();
  }

  get size(): number {
    return this.active.size;
  }

  /** How many streams `accountId` holds on this replica. */
  countOf(accountId: string): number {
    return this.byAccount.get(accountId)?.length ?? 0;
  }

  /**
   * Registers `conn` under its account as it begins, superseding the oldest streams over the cap
   * (read now, so a lowered limit applies at the next stream). The list is complete before any victim closes: a
   * victim's close finds itself already gone and never drops the account's entry.
   */
  private admit(conn: MeConnection): void {
    const list = this.byAccount.get(conn.accountId) ?? [];
    const max = this.d.config.get().runtime.meStreamMaxPerAccount;
    const victims = list.splice(0, Math.max(0, list.length - max + 1));
    list.push(conn);
    this.byAccount.set(conn.accountId, list);
    for (const v of victims) v.close("end", SUPERSEDED_FRAME);
  }

  private forget(conn: MeConnection): void {
    this.active.delete(conn);
    const list = this.byAccount.get(conn.accountId);
    if (!list) return;
    const i = list.indexOf(conn);
    if (i >= 0) list.splice(i, 1);
    if (list.length === 0) this.byAccount.delete(conn.accountId);
  }
}

/** One bus subscription of a stream; its identity ties the bus handler to it. */
interface Subscription {
  un: Promise<(() => Promise<void>) | undefined>;
}

class MeConnection implements StreamHandle {
  private closed = false;
  private begun = false;
  private rechecking = false;
  private role: OrgRole | undefined;
  private superAdmin = false;
  /**
   * The topics subscribed now, each with its own subscription: a topic leaves this map before its
   * unsubscribe is awaited, and a handler delivers only while its own subscription is the current
   * one (a topic dropped and re-added never delivers twice).
   */
  private readonly subs = new Map<InvalidationTopic, Subscription>();
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly d: MeStreamsDeps,
    private readonly p: MeStreamParams,
    private readonly out: SseOutput,
    /** Counts the stream against the per-account cap; called by `begin()`. */
    private readonly onBegin: () => void,
    private readonly onClosed: () => void,
  ) {}

  get accountId(): string {
    return this.p.accountId;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Moves the subscriptions to the topics of (`role`, `superAdmin`): dropped topics stop
   * delivering at once, new ones are subscribed. On an upgrade (`notify`) the client is told to
   * refetch what the new role sees.
   */
  async apply(role: OrgRole, superAdmin: boolean, notify: boolean): Promise<void> {
    const before = this.role;
    const wasSuperAdmin = this.superAdmin;
    this.role = role;
    this.superAdmin = superAdmin;
    const want = new Set(
      streamTopics({ accountId: this.p.accountId, orgId: this.p.orgId, role, superAdmin }),
    );
    for (const [topic, sub] of [...this.subs]) {
      if (want.has(topic)) continue;
      this.subs.delete(topic);
      void this.release(topic, sub);
    }
    const added = [...want].filter((t) => !this.subs.has(t));
    const fresh = added.map((topic) => {
      const sub: Subscription = { un: Promise.resolve(undefined) };
      sub.un = this.subscribe(topic, sub);
      this.subs.set(topic, sub);
      return sub.un;
    });
    await Promise.all(fresh);
    if (!notify || this.closed) return;
    if (before !== undefined && roleRank(role) > roleRank(before)) {
      this.send({ kind: "capabilities" });
      this.send({ kind: "inbox" });
    }
    if (superAdmin && !wasSuperAdmin) this.send({ kind: "platform-inbox" });
  }

  private async subscribe(
    topic: InvalidationTopic,
    sub: Subscription,
  ): Promise<(() => Promise<void>) | undefined> {
    const current = () => this.subs.get(topic) === sub;
    const un = await this.d.bus.subscribe(topic, (m) => {
      // only while this subscription is the topic's current one (a downgrade drops it at once)
      if (!current()) return;
      const h = parseHint(m);
      if (h === undefined) {
        this.d.log.warn("me stream dropped a malformed hint", { topic });
        return;
      }
      this.send(h);
    });
    if (this.closed || !current()) {
      await un();
      return undefined;
    }
    return un;
  }

  private async release(topic: InvalidationTopic, sub: Subscription): Promise<void> {
    try {
      const un = await sub.un;
      await un?.();
    } catch (err) {
      this.d.log.warn("me stream unsubscribe failed", { orgId: this.p.orgId, topic, err });
    }
  }

  begin(): void {
    if (this.closed) {
      // closed before the headers went out (shutdown): end the empty stream
      try {
        this.out.end();
      } catch {
        // the connection is already gone
      }
      return;
    }
    this.begun = true;
    this.onBegin();
    const { sseHeartbeatMs, sseRecheckMs } = this.d.config.get().runtime;
    this.timers.push(
      setInterval(() => this.write(": ping\n\n"), sseHeartbeatMs),
      setInterval(() => void this.recheck(), sseRecheckMs),
    );
  }

  close(mode: "end" | "abort" = "end", finalFrame?: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const [topic, sub] of [...this.subs]) void this.release(topic, sub);
    this.subs.clear();
    if (this.begun) {
      try {
        if (finalFrame !== undefined && mode === "end") this.out.write(finalFrame);
        if (mode === "abort") this.out.abort();
        else this.out.end();
      } catch {
        // the connection is already gone
      }
    }
    this.onClosed();
  }

  private send(h: Hint): void {
    // hints before begin() (headers not written yet) are dropped: the client refetches on open
    if (!this.begun) return;
    this.write(hintFrame(h));
  }

  private write(chunk: string): void {
    if (this.closed || !this.begun) return;
    try {
      this.out.write(chunk);
    } catch {
      this.close("abort");
      return;
    }
    if (this.out.backlog() > ME_STREAM_MAX_BACKLOG_BYTES) {
      this.d.log.warn("me stream client too slow; closing", { orgId: this.p.orgId });
      this.close("abort");
    }
  }

  /** Re-checks access and recomputes the topics; a refusal sends `event: error` and closes. */
  private async recheck(): Promise<void> {
    if (this.closed || this.rechecking) return;
    this.rechecking = true;
    try {
      const v = await verdict(this.d, this.p);
      if (this.closed) return;
      if ("code" in v) {
        this.fail(v.code);
        return;
      }
      await this.apply(v.role, v.superAdmin, true);
    } catch (err) {
      this.d.log.warn("me stream access re-check failed; closing", { orgId: this.p.orgId, err });
      this.fail("internal");
    } finally {
      this.rechecking = false;
    }
  }

  private fail(code: ErrorCode): void {
    this.close("end", `event: error\ndata: ${JSON.stringify({ code })}\n\n`);
  }
}
