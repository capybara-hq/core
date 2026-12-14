import { validateAllowHost, validatePrivateHost } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { taskGrantsRunOf } from "../automations/unattended.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { budgetRunOf } from "../runtime/subagents/limits.js";
import type { DeviceLimits } from "../sandbox/modes.js";
import { coversHost } from "./modes.js";
import type { ExecutionGrants } from "./operation-authority-types.js";

/** The most hosts one exec's grants carry (the device protocol's limit). */
export const MAX_GRANT_HOSTS = 100;

/** The key prefix of an automation's network grant (`automations/grant-rules.ts`). */
const NETWORK_KEY_PREFIX = "network:";

/** The statuses of a run that has not ended: its run grants still apply. */
const LIVE_RUN = ["queued", "running", "waiting"] as const;

/** The statuses of a network ask that refuse its hosts for the rest of the run tree (§6.8). */
const REFUSING = new Set(["denied", "expired", "skipped", "cancelled"]);

/** What a run tree's network asks add up to (network ask-to-allow spec §6.8). */
export interface NetworkRunState {
  /** Hosts allowed for the rest of the run tree (「这次允许」). */
  granted: Set<string>;
  /** Hosts refused in the run tree (denied, expired, skipped, cancelled, or unchecked): never asked again. */
  refused: Set<string>;
  /** Network asks of this run (the per-run cap counts them). */
  asks: number;
  /** A network ask of the run tree is still pending (at most one at a time). */
  pending: boolean;
  /**
   * Hosts the automation the run serves approves on this device (spec §8.1; unattended runs
   * only, read only with a `deviceId`): never asked about nor recorded as missing. Absent: none.
   */
  taskGranted?: Set<string>;
}

/** An exact host a grant may carry: no wildcard, valid. */
const exactHost = (h: unknown): h is string =>
  typeof h === "string" && !h.startsWith("*.") && validateAllowHost(h).length === 0;

/** A single private host (a name, an IP literal or `host:port`) a private address ask granted. */
const privateHost = (h: unknown): h is string =>
  typeof h === "string" && validatePrivateHost(h).length === 0;

/** `detail.deviceId` of a network ask: the device it asked about. */
function deviceOf(detail: unknown): string | undefined {
  const d = (detail as { deviceId?: unknown } | null)?.deviceId;
  return typeof d === "string" ? d : undefined;
}

/**
 * `detail.grantedHosts` of a decided network ask: what the decision allowed (absent: none), exact
 * public hosts, or exactly the private hosts of a private address ask.
 */
function grantedOf(detail: unknown): string[] {
  const d = detail as { grantedHosts?: unknown; class?: unknown } | null;
  const g = d?.grantedHosts;
  // a private address ask (a device with an owner) grants exactly its private hosts
  return Array.isArray(g) ? g.filter(d?.class === "private" ? privateHost : exactHost) : [];
}

/**
 * `detail.hosts` of a network ask: what it asked about (a command's `{ host, port }` entries, a
 * device service's host names).
 */
function askedOf(detail: unknown): string[] {
  const hs = (detail as { hosts?: unknown } | null)?.hosts;
  if (!Array.isArray(hs)) return [];
  return hs.flatMap((h) => {
    const host = typeof h === "string" ? h : (h as { host?: unknown } | null)?.host;
    return typeof host === "string" ? [host] : [];
  });
}

/**
 * Network hosts the kernel allows a run beyond a device's local policy (network ask-to-allow spec
 * §6.3): the hosts of the run tree's approved `network` asks with scope `once` (「这次允许」), read
 * from PG for every exec, so a grant decided on one replica reaches a command on any other. A run
 * tree is the runs of one budget window (`runs.budget_run_id` lineage): a sub-agent's run sees the
 * root's grants, another run tree never does. The hosts a decision allowed are its
 * `detail.grantedHosts`; a decision without them grants nothing. In an unattended run of a
 * automation, the task's `network:<host>` grants (spec §8.1) join them.
 */
@Injectable()
export class NetworkGrants {
  constructor(@Inject(KernelDb) private readonly db: KernelDb) {}

  /**
   * Hosts allowed for this exec on `deviceId`: the run tree's once-approved network asks in
   * `orgId` about that device, while the tree's root run has not ended (a grant ends with its run;
   * a later run of the same budget window does not inherit it), with the root run as their source
   * and the latest decider as its account; and in an unattended run of an automation, the
   * task's network grants (spec §8.1) when the device is its creator's, with the task as their
   * source and the creator as its account. Both together are one grant: the hosts of both, the
   * task as the source. Undefined when none. The device applies them only when its owner allows
   * remote grants and only within the org's limits.
   */
  async forExec(input: {
    orgId: string;
    runId: string;
    deviceId: string;
  }): Promise<ExecutionGrants | undefined> {
    const run = await this.runGrants(input);
    const task = await this.taskGrants(input);
    if (task === undefined) return run;
    if (run === undefined) return task;
    // one exec frame carries one source: the task's, the standing approval behind an unattended
    // run (delegated private grants also apply in fail mode); the device
    // logs it with the command, and the kernel's approvals keep the per-host record
    const hosts = [...new Set([...task.hosts, ...run.hosts])].slice(0, MAX_GRANT_HOSTS);
    return { hosts, source: task.source };
  }

  /**
   * The run tree's network asks (spec §6.8): what was granted and refused, the run's asks, a
   * pending ask. With `deviceId`, granted and refused count only the asks about that device (a
   * host allowed on one device is not allowed on another); the cap and the pending ask count all.
   */
  async runState(runId: string, deviceId?: string): Promise<NetworkRunState> {
    const task = deviceId === undefined ? undefined : await this.taskGrants({ runId, deviceId });
    const root = await budgetRunOf(this.db.db, runId);
    // org-filter: runId is the executing tool call's own run (the pipeline's ctx.runId), so its
    // run tree lies in that run's org; no caller-supplied id reaches this query
    const rows = await this.db
      .selectFrom("approvals")
      .select(["run_id", "status", "scope", "detail"])
      .where("kind", "=", "network")
      .where("run_id", "in", this.treeOf(root))
      .execute();
    const state: NetworkRunState = {
      granted: new Set(),
      refused: new Set(),
      asks: 0,
      pending: false,
    };
    for (const r of rows) {
      if (r.run_id === runId) state.asks++;
      if (r.status === "pending") {
        state.pending = true;
      } else if (deviceId !== undefined && deviceOf(r.detail) !== deviceId) {
        // another device's decision says nothing about this one
      } else if (r.status === "approved") {
        const granted = grantedOf(r.detail);
        if (r.scope === "once") for (const h of granted) state.granted.add(h);
        // the hosts left unchecked in a partial decision count as denied (P-D5)
        for (const h of askedOf(r.detail)) if (!granted.includes(h)) state.refused.add(h);
      } else if (REFUSING.has(r.status)) {
        for (const h of askedOf(r.detail)) state.refused.add(h);
      }
    }
    if (task !== undefined) state.taskGranted = new Set(task.hosts);
    return state;
  }

  /** The run tree's once-approved hosts as exec grants (source: the root run). */
  async runGrants(input: {
    orgId: string;
    runId: string;
    deviceId: string;
  }): Promise<ExecutionGrants | undefined> {
    const root = await budgetRunOf(this.db.db, input.runId);
    const live = await this.db
      .selectFrom("runs")
      .select("id")
      .where("id", "=", root)
      .where("status", "in", LIVE_RUN)
      .executeTakeFirst();
    if (live === undefined) return undefined;
    const rows = await this.db
      .selectFrom("approvals")
      .select(["decided_by", "detail"])
      .where("kind", "=", "network")
      .where("org_id", "=", input.orgId)
      .where("status", "=", "approved")
      .where("scope", "=", "once")
      // Private host additions by a task or automatic reviewer come from liveDelegation.
      // A persisted decision alone must never extend the delegation's lifetime.
      .where("decided_by", "is not", null)
      .where((eb) =>
        eb.or([
          eb(sql<string>`coalesce(detail->>'class','')`, "!=", "private"),
          eb.and([
            eb(sql<string>`detail->>'sessionConfirmed'`, "=", "true"),
            eb("requested_for", "=", eb.ref("decided_by")),
            eb.exists(
              eb
                .selectFrom("device_machines as m")
                .innerJoin("devices as d", "d.id", "m.device_id")
                .select("m.id")
                .where("m.org_id", "=", input.orgId)
                .where("d.org_id", "=", input.orgId)
                .where("m.device_id", "=", input.deviceId)
                .where("m.revoked_at", "is", null)
                .whereRef("m.account_id", "=", "approvals.decided_by")
                .whereRef("d.owner_account_id", "=", "m.account_id")
                .where(sql<string>`m.id::text`, "=", sql<string>`approvals.detail->>'machineId'`)
                .where(
                  sql<string>`m.consent->>'epoch'`,
                  "=",
                  sql<string>`approvals.detail->>'epoch'`,
                ),
            ),
          ]),
        ]),
      )
      .where(sql<string>`detail->>'deviceId'`, "=", input.deviceId)
      .where("run_id", "in", this.treeOf(root))
      .orderBy("decided_at", "desc")
      .orderBy("id", "desc")
      .execute();
    const hosts = [...new Set(rows.flatMap((r) => grantedOf(r.detail)))].slice(0, MAX_GRANT_HOSTS);
    const latest = rows.find((r) => grantedOf(r.detail).length > 0);
    if (hosts.length === 0 || latest === undefined) return undefined;

    const accountId =
      latest.decided_by ??
      (
        await this.db
          .selectFrom("runs")
          .select("trigger_account_id")
          .where("id", "=", root)
          .executeTakeFirst()
      )?.trigger_account_id;
    if (accountId == null) return undefined;
    return { hosts, source: { kind: "run", id: root, accountId } };
  }

  /**
   * An automation's network grants for an unattended run (spec §8.1): the task's
   * `network:<host>` grants when the run serves a task run that is no trial run and no person
   * joined (`taskGrantsRunOf`, inherited by its sub-agents), the task is of `orgId` (when given)
   * and `deviceId` is a live device of the task's org owned by the task's creator (a creator
   * approves domains for their own devices only). Exact valid hosts only.
   */
  private async taskGrants(input: {
    orgId?: string;
    runId: string;
    deviceId: string;
  }): Promise<ExecutionGrants | undefined> {
    const task = await taskGrantsRunOf(this.db.db, input.runId);
    if (task === null || (input.orgId !== undefined && task.orgId !== input.orgId)) {
      return undefined;
    }
    const device = await this.db
      .selectFrom("devices")
      .select("id")
      .where("id", "=", input.deviceId)
      .where("org_id", "=", task.orgId)
      .where("owner_account_id", "=", task.accountId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (device === undefined) return undefined;
    const rows = await this.db
      .selectFrom("automation_grants")
      .select("tool_key")
      .where("automation_id", "=", task.taskId)
      .where("tool_key", "like", `${NETWORK_KEY_PREFIX}%`)
      .orderBy("tool_key")
      .execute();
    const hosts = rows
      .map((r) => r.tool_key.slice(NETWORK_KEY_PREFIX.length))
      .filter(exactHost)
      .slice(0, MAX_GRANT_HOSTS);
    if (hosts.length === 0) return undefined;
    return { hosts, source: { kind: "task", id: task.taskId, accountId: task.accountId } };
  }

  /** The runs of the tree whose budget run is `root`. */
  private treeOf(root: string) {
    return this.db
      .selectFrom("runs")
      .select("id")
      .where((eb) => eb.or([eb("id", "=", root), eb("budget_run_id", "=", root)]));
  }
}

const normalizeHost = (host: string): string => {
  const h = host.toLowerCase();
  return h.endsWith(".") ? h.slice(0, -1) : h;
};

/** Whether the org's sandbox-mode network lets a command reach `host`. */
export function orgAllows(host: string, limits: Pick<DeviceLimits, "network">): boolean {
  if (limits.network.kind === "open-public") return true;
  const h = normalizeHost(host);
  return limits.network.hosts.some((p) => coversHost(p.toLowerCase(), h));
}
