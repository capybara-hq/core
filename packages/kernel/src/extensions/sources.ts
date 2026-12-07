import { createHmac, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { deriveKeyForPurpose } from "../ctx/secrets.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { approvedInstallForDiagnostic, freshReplica } from "./approved-permissions.js";

/**
 * Where an extension comes from (C15 / C13):
 * - `config`: the startup config's `extensions` list (development mode and existing deployments),
 *   read-only in the admin console;
 * - `install`: PG install records (`extension_installs`), the package in the content-addressed package
 *   store, synced to local disk by each replica before loading. The bootstrap plugins (package
 *   ecosystem spec §7, which replaced the builtin extensions) are install records too; where an
 *   install came from is `extension_installs.source`.
 * On a name clash config > install, and the skipped one warns.
 */
export type ExtensionSource = "config" | "install";

/** 副本（进程）id：`<hostname>-<pid>-<6 位随机>`，每个进程唯一（`http.replicaId` 可能跨重启不变或多副本相同）。 */
export function newReplicaId(): string {
  return `${hostname()}-${process.pid}-${randomBytes(3).toString("hex")}`;
}

/**
 * An opaque identifier shared by replica status, placement and logs.
 * Rotating the active deployment master key changes the reported identifier.
 */
export function replicaReportId(replicaId: string, masterKey: string): string {
  const reportKey = deriveKeyForPurpose(Buffer.from(masterKey, "base64"), "replica-report-id/v1");
  return createHmac("sha256", reportKey)
    .update("capybara:replica-report-id:")
    .update(replicaId)
    .digest("hex")
    .slice(0, 16);
}

export const ISOLATION_UNAVAILABLE = "isolation_unavailable";
export const ISOLATION_UNAVAILABLE_MESSAGE = "This replica's isolation supervisor is unavailable";

/** A summary of fresh replica reports for one extension. */
export type ReplicaServing = "serving" | "none" | "unknown";

export function replicaServing(
  rows: readonly { serving_sha512: string | null; state: string }[],
): ReplicaServing {
  if (rows.some((r) => r.state !== "unloaded" && r.serving_sha512 !== null)) return "serving";
  return rows.length > 0 ? "none" : "unknown";
}

/**
 * Why `extension_replica_status.state = pending` (F-I: the admin view derives pending_config and so
 * on from it). `dependency`: an extension point it requires has no provider; `conflict`: it
 * provides a single-provider extension point another loaded extension already provides (it loads
 * once that one is disabled or uninstalled, no restart).
 */
export type PendingReason = "config" | "approval" | "migration" | "dependency" | "conflict";

/** One load result (written to `extension_replica_status`). */
export interface ExtensionLoadStatus {
  plugin: string;
  version: string;
  sha256: string | null;
  source: ExtensionSource;
  /** `unloaded`：本进程撤销了它（停用 / 卸载，或随提供方卸下时 reason 为 `dependency`）。停机时删掉本副本的行。 */
  state: "loaded" | "failed" | "pending" | "unloaded";
  reason: PendingReason | string | null;
  detail: string | null;
  /**
   * 这一行的版本没加载成（failed / pending）而本副本仍在用旧版本（升级失败或待批准时旧版照常）时，旧版本号。
   * 省略视同 null。
   */
  servingVersion?: string | null;
  /**
   * The package sha256 this replica serves for the plugin: the row's own `sha256` when `loaded`,
   * the older package still running beside a failed / pending version, null when none runs.
   * Omitted counts as null.
   */
  servingSha256?: string | null;
  /**
   * The sha512 of the revision this replica serves (its grant's identity), for a config-declared
   * extension; an install's is read from its package (`servingSha256`). Omitted counts as null.
   */
  servingSha512?: string | null;
}

/** detail 的长度上限（报错信息可能很长）。 */
const MAX_DETAIL = 2000;

/** This replica's extension load status (PG `extension_replica_status`; each replica writes only its own rows). */
@Injectable()
export class ReplicaStatusStore {
  /** 本进程写过行（停机时才需要删；没写过时不碰数据库，例如启动在迁移前就失败）。 */
  private wrote = false;
  /** This process's replica id ({@link newReplicaId}; one store per process). */
  readonly replicaId: string = newReplicaId();
  /** `http.replicaId` of the startup config (recorded with each row). */
  private readonly httpReplicaId: string | undefined;

  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) config: KernelConfigService,
    /** Its `redact` masks `detail` before it is written (an error may carry a secret an extension put in it). */
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "redact">,
  ) {
    const id = config.get().http.replicaId;
    this.httpReplicaId = id === undefined ? undefined : String(id);
  }

  /** 打码后截断到 {@link MAX_DETAIL}。 */
  private cleanDetail(detail: string): string {
    return this.log.redact(detail).slice(0, MAX_DETAIL);
  }

  /** The failed attempt of this process for the currently enabled package, if still current. */
  async isolationRefusal(plugin: string): Promise<{ sha256: string; version: string } | undefined> {
    return this.db
      .selectFrom("extension_replica_status as r")
      .innerJoin("extension_replica_isolation as iso", "iso.replica_id", "r.replica_id")
      .innerJoin("extension_installs as i", "i.name", "r.plugin")
      .select(["i.sha256", "r.version"])
      .where("r.plugin", "=", plugin)
      .where("r.replica_id", "=", this.replicaId)
      .where("r.source", "=", "install")
      .where("r.state", "=", "pending")
      .where("r.reason", "=", ISOLATION_UNAVAILABLE)
      .where("i.desired_state", "=", "enabled")
      .whereRef("r.sha256", "=", "i.sha256")
      .where("iso.state", "=", "failing")
      .where((eb) => freshReplica(eb, "r"))
      .where((eb) => freshReplica(eb, "iso"))
      .executeTakeFirst();
  }

  /** A local isolation refusal for a capability the exact revision is still authorized to serve. */
  async isolationRefusesKey(plugin: string, key: string, orgId?: string): Promise<boolean> {
    const refusal = await this.isolationRefusal(plugin);
    return (
      refusal !== undefined &&
      approvedInstallForDiagnostic(
        this.db.db,
        {
          ...refusal,
          plugin,
          ...(orgId === undefined ? {} : { orgId }),
        },
        key,
      )
    );
  }

  /** 写入（覆盖）本副本该插件的一行，心跳取当前时间。 */
  async write(s: ExtensionLoadStatus): Promise<void> {
    this.wrote = true;
    const values = {
      replica_id: this.replicaId,
      plugin: s.plugin,
      version: s.version,
      sha256: s.sha256,
      source: s.source,
      state: s.state,
      reason: s.reason,
      detail: s.detail === null ? null : this.cleanDetail(s.detail),
      serving_version: s.servingVersion ?? null,
      serving_sha256: s.servingSha256 ?? null,
      // an install's served revision is its package's digest
      serving_sha512:
        s.servingSha512 != null || s.servingSha256 == null
          ? (s.servingSha512 ?? null)
          : (this.db
              .selectFrom("extension_packages")
              .select("sha512")
              .where("sha256", "=", s.servingSha256) as unknown as string | null),
      http_replica_id: this.httpReplicaId ?? null,
      heartbeat_at: sql<Date>`now()` as unknown as Date,
    };
    await this.db
      .insertInto("extension_replica_status")
      .values(values)
      .onConflict((oc) =>
        oc.columns(["replica_id", "plugin"]).doUpdateSet({
          version: values.version,
          sha256: values.sha256,
          source: values.source,
          state: values.state,
          reason: values.reason,
          detail: values.detail,
          serving_version: values.serving_version,
          serving_sha256: values.serving_sha256,
          serving_sha512: values.serving_sha512,
          http_replica_id: values.http_replica_id,
          heartbeat_at: values.heartbeat_at,
        }),
      )
      .execute();
  }

  /**
   * 给本副本该插件已有的一行补一句说明（不改状态），如「同名安装记录被忽略」。
   * 该插件这一行属于生效的那一方（配置声明），所以只追加 detail。
   */
  async note(plugin: string, detail: string): Promise<void> {
    await this.db
      .updateTable("extension_replica_status")
      .set({ detail: this.cleanDetail(detail) })
      .where("replica_id", "=", this.replicaId)
      .where("plugin", "=", plugin)
      .execute();
  }

  async clearNote(plugin: string, detail: string): Promise<void> {
    await this.db
      .updateTable("extension_replica_status")
      .set({ detail: null })
      .where("replica_id", "=", this.replicaId)
      .where("plugin", "=", plugin)
      .where("detail", "=", this.cleanDetail(detail))
      .execute();
  }

  /**
   * 心跳：本副本全部行的 `heartbeat_at` 取当前时间（每次 reconcile 之后调用；读状态的一方只算心跳不超过
   * 3 个 reconcile 周期的副本，C16）。
   */
  async heartbeat(): Promise<void> {
    if (!this.wrote) return;
    await this.db
      .updateTable("extension_replica_status")
      .set({ heartbeat_at: sql<Date>`now()` as unknown as Date })
      .where("replica_id", "=", this.replicaId)
      .execute();
  }

  /**
   * 清理：删掉本副本已不认识的插件的行（卸载后的名字，`keep` 为部署此刻已知的插件名），以及任何副本心跳超过
   * `staleSeconds` 的行（副本已退出或崩溃；读的一方本来就不计入它们）。返回删除的行数。
   */
  async prune(keep: readonly string[], staleSeconds: number): Promise<number> {
    let n = 0;
    if (this.wrote) {
      let q = this.db
        .deleteFrom("extension_replica_status")
        .where("replica_id", "=", this.replicaId);
      if (keep.length > 0) q = q.where("plugin", "not in", [...keep]);
      n += Number((await q.executeTakeFirst()).numDeletedRows);
    }
    const r = await this.db
      .deleteFrom("extension_replica_status")
      .where("heartbeat_at", "<", sql<Date>`now() - make_interval(secs => ${staleSeconds})`)
      .executeTakeFirst();
    return n + Number(r.numDeletedRows);
  }

  /**
   * 正常停机：删掉本副本的全部行（尽力而为）。副本已不在，不该再计入部署状态（否则停机后约 3 个 reconcile
   * 周期里一直显示「收敛中」）；崩溃的副本由 {@link prune} 按心跳清理。
   */
  async removeAll(): Promise<void> {
    if (!this.wrote) return;
    await this.db
      .deleteFrom("extension_replica_status")
      .where("replica_id", "=", this.replicaId)
      .execute();
  }
}
