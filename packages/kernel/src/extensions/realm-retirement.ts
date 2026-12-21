import {
  type DeviceTransport,
  type ExtensionContext,
  ISOLATED_DEVICE_TRANSPORTS_SINCE,
  ISOLATED_SINCE,
  ISOLATED_SURFACE_SINCE,
  PERMISSION_REALM_FIT,
  PROVIDER_CONTRACTS,
  permissionCatalogMatches,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { freshReplica, replicaStaleSeconds } from "./approved-permissions.js";
import {
  deviceBrokerName,
  HOST_NO_ISOLATION_KEY,
  surfacePrefix,
  UNQUALIFIED_DEVICE_PROVIDER,
} from "./execution-realm.js";
import { ExtensionHost } from "./host.js";
import {
  ExtensionRevisionGrants,
  fullAccessKey,
  type RevisionGrant,
  type RevisionIdentity,
} from "./revision-grants.js";
import { GRANT_REVOKED_TOPIC } from "./revocation.js";

/**
 * Retiring server forcing keys that no longer apply (extension permission model spec, "Purpose and
 * boundary": "When an isolated form becomes available, drain and replace the privileged generation
 * and retire the unneeded full-access grant"). Two reasons go away on their own:
 *
 * - **The host reason** (plan task 1.3b). A revision approved to run in process because its host
 *   had no isolation carries the kernel-generated key `host.no-isolation`. Once this replica's
 *   isolation supervisor is stably ready (configured, and its own Engine and image checks passed
 *   over the lifecycle's stability window), the reason is retired from every live grant. Grants are
 *   deployment rows, so the first ready replica retires for every replica: during a rolling change
 *   that turns isolation on, replicas still without it then report the revision as
 *   `hostReasonRetired` until they are replaced, the spec's rule that a host without isolation
 *   needs its reason in force.
 * - **An unsupported extension point** (plan task 2.5b). A provider of a point outside the
 *   catalog's isolated points carries its `execution.provider.unsupported:<point>` key, and a
 *   consumer the point's own declaration key (`requires:<point>`, ...). Once the catalog marks
 *   the point ({@link ISOLATED_SINCE}), those keys no longer force anything. A replica still on
 *   an older catalog does force them, and would send the revision back to review if they were
 *   gone, so they are retired only once every live replica (each one's isolation row or status
 *   row within the replica staleness window) reports a catalog version at least the one that
 *   marked the point. A live replica without a reported version, or a failed read, keeps the
 *   keys: the revision keeps serving under its reviewed full access, never wider.
 *
 * When the retired key was the realm's last forcing key, `execution.full-access:server` retires
 * with it and the revision belongs in the isolated tier; when another forcing key still applies,
 * only the reviewed exception stays.
 *
 * The retirement and its audit commit in one transaction. The grant tables' triggers (migration
 * 0235) advance the grant epoch, which fences every replica's leases within the 5 s bound. After
 * the commit this replica fences its own leases and publishes the revocation hint, the fast path
 * for the others. The next convergence places the revision by its execution decision (1.5a): the
 * in-process generation is drained and unloaded, and an isolated one starts (1.3e's path).
 *
 * Retirement is final: a later loss of isolation, or a catalog that unmarks the point, does not
 * restore the reason. The revision then needs a new review before it may run in process again.
 *
 * Exactly one writer per grant generation: the live row is locked and re-read before writing, so
 * replicas racing on the same generation end with one retirement, one audit row per key and one
 * epoch bump per key.
 */

export interface RetiredForcing {
  revision: RevisionIdentity;
  generation: number;
  /** The server forcing keys this retirement retired. */
  retired: string[];
  /** The server realm's full access retired with them (no other forcing key remained). */
  realmRetired: boolean;
  /** The server realm's forcing keys still in force. */
  remaining: string[];
}

type Candidate = RevisionIdentity & { generation: number; keys: string[] };

const PROVIDER_KEY_PREFIX = "execution.provider.unsupported:";

/**
 * The extension point a server forcing key stands for: the point of a provider contract key, or of
 * a consumer's declaration key (a family the catalog fits by point). Undefined for any other key.
 */
export function forcingKeyPoint(key: string): string | undefined {
  if (key.startsWith(PROVIDER_KEY_PREFIX)) {
    const point = key.slice(PROVIDER_KEY_PREFIX.length);
    if (point.startsWith("device-provider@2:")) return point;
    if (point === "device-provider@2") return undefined;
    return PROVIDER_CONTRACTS[point]?.forcingKey === key ? point : undefined;
  }
  const matches = permissionCatalogMatches(key);
  const [match] = matches;
  if (!match || matches.length !== 1) return undefined;
  return PERMISSION_REALM_FIT[match.family] === "point" ? match.declaration : undefined;
}

/**
 * Whether a forcing key's point is marked isolatable at a catalog version every live replica runs
 * (`floor`). `marked` is {@link ISOLATED_SINCE}, injectable for tests.
 */
export function retirableForcingKey(
  key: string,
  floor: number,
  marked: Readonly<Record<string, number>> = ISOLATED_SINCE,
): boolean {
  // Surface permissions retain their live grants. Only their server forcing reason expires.
  const prefix = surfacePrefix(key);
  if (Object.hasOwn(ISOLATED_SURFACE_SINCE, prefix)) {
    const since = ISOLATED_SURFACE_SINCE[prefix];
    return since !== undefined && since <= floor && permissionCatalogMatches(key).length === 1;
  }
  const point = forcingKeyPoint(key);
  if (point === undefined) return false;
  if (point.startsWith("device-provider@2:")) {
    const transport = point.slice("device-provider@2:".length) as DeviceTransport;
    const since = ISOLATED_DEVICE_TRANSPORTS_SINCE[transport];
    return typeof since === "number" && since <= floor;
  }
  const since = marked[point];
  return since !== undefined && since <= floor;
}

@Injectable()
export class ForcingKeyRetirement {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
    @Inject(ExtensionHost) private readonly host: Pick<ExtensionHost, "fenceRevocation">,
    @Inject(KERNEL_BUS) private readonly bus: Pick<ExtensionContext["bus"], "publish">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(KernelConfigService)
    private readonly config: Pick<KernelConfigService, "get">,
  ) {}

  /**
   * Retires `host.no-isolation` from every live grant that still carries it in its server realm.
   * Call only on a positive readiness signal of the isolation supervisor. One failing grant is
   * logged and never stops the others.
   */
  async retireHostReason(): Promise<RetiredForcing[]> {
    const candidates = (await this.serverForcing())
      .filter((c) => c.keys.includes(HOST_NO_ISOLATION_KEY))
      .map((c) => ({ ...c, keys: [HOST_NO_ISOLATION_KEY] }));
    return this.retireEach(candidates, "host.no-isolation");
  }

  /**
   * Retires the forcing keys of extension points the catalog marks isolatable, once every live
   * replica runs a catalog that marks them ({@link catalogFloor}); nothing while any live replica
   * reports no version. `marked` is {@link ISOLATED_SINCE}, injectable for tests.
   */
  async retireIsolatedPoints(
    marked: Readonly<Record<string, number>> = ISOLATED_SINCE,
  ): Promise<RetiredForcing[]> {
    if (Object.keys(marked).length === 0) return [];
    const floor = await this.catalogFloor();
    if (floor === undefined) return [];
    const candidates = (await this.serverForcing()).flatMap((c) => {
      const keys = c.keys.filter((key) => {
        // Third-party providers still need these acknowledgements after the rollout.
        if (
          (key === `${UNQUALIFIED_DEVICE_PROVIDER}:engine` ||
            key === `${UNQUALIFIED_DEVICE_PROVIDER}:cloud`) &&
          !deviceBrokerName(c.plugin)
        )
          return false;
        return retirableForcingKey(key, floor, marked);
      });
      return keys.length > 0 ? [{ ...c, keys }] : [];
    });
    return this.retireEach(candidates, "isolated extension point");
  }

  /**
   * The lowest permission catalog version the live replicas run: each replica with a fresh
   * isolation row or status row (the replica staleness window) counts. A replica whose version is
   * missing, or whose last row write did not report it (`catalog_reported_at` is not its
   * `heartbeat_at`: an older image that took over the row of a reused replica id refreshes the
   * heartbeat, never the report), counts as 0. Undefined when no replica is live.
   *
   * A replica with neither row is invisible here. Such a replica has not converged (it writes its
   * isolation row after its first probe and convergence, and a status row for each plugin it
   * places), so it serves no extension traffic: it places nothing until its rows exist, and then it
   * counts. A replica whose heartbeat has gone stale counts as gone, as for every other decision
   * that uses the window.
   */
  async catalogFloor(): Promise<number | undefined> {
    const stale = replicaStaleSeconds(this.config.get());
    const db = this.kdb.db;
    const [status, isolation] = await Promise.all([
      db
        .selectFrom("extension_replica_status as r")
        .select("r.replica_id")
        .distinct()
        .where((eb) => freshReplica(eb, "r", stale))
        .execute(),
      db
        .selectFrom("extension_replica_isolation as i")
        .select([
          "i.replica_id",
          // the kernel writes both columns from one now(): a heartbeat refreshed without the
          // report (an older image on a reused replica id) drops the version at once
          sql<
            number | null
          >`CASE WHEN i.catalog_reported_at = i.heartbeat_at THEN i.catalog_version END`.as(
            "catalog_version",
          ),
        ])
        .where((eb) => freshReplica(eb, "i", stale))
        .execute(),
    ]);
    const versions = new Map(isolation.map((row) => [row.replica_id, row.catalog_version ?? 0]));
    const live = new Set([...status.map((row) => row.replica_id), ...versions.keys()]);
    if (live.size === 0) return undefined;
    return Math.min(...[...live].map((id) => versions.get(id) ?? 0));
  }

  private async retireEach(candidates: Candidate[], what: string): Promise<RetiredForcing[]> {
    const out: RetiredForcing[] = [];
    for (const candidate of candidates) {
      try {
        const { plugin, version, sha512, generation, keys } = candidate;
        const retired = await this.retire({ plugin, version, sha512 }, generation, keys);
        if (retired) out.push(retired);
      } catch (err) {
        this.log.warn(`retiring ${what} forcing keys from a revision grant failed`, {
          plugin: candidate.plugin,
          version: candidate.version,
          err,
        });
      }
    }
    return out;
  }

  /**
   * Retires `keys` from the server realm of one grant generation (only those it still carries
   * unretired). Returns undefined when that generation is no longer live or carries none of them
   * (another replica got there first).
   */
  @Transactional()
  async retire(
    revision: RevisionIdentity,
    generation: number,
    keys: readonly string[],
  ): Promise<RetiredForcing | undefined> {
    const locked = await this.kdb.db
      .selectFrom("extension_revision_grants")
      .select("generation")
      .where("plugin", "=", revision.plugin)
      .where("version", "=", revision.version)
      .where("sha512", "=", revision.sha512)
      .where("generation", "=", generation)
      .where("state", "in", ["approved", "partially_revoked"])
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!locked) return undefined;
    const before = await this.grants.live(revision);
    if (!before || before.generation !== generation) return undefined;
    const due = keys.filter((key) => carries(before, key));
    if (due.length === 0) return undefined;
    let after = before;
    for (const key of due) {
      after = await this.grants.retireForcing(revision, "server", key, null);
    }
    const retiredForcing = new Set(after.retiredForcing.server ?? []);
    const remaining = (after.realms.server ?? []).filter((key) => !retiredForcing.has(key));
    const realmRetired = after.retiredKeys.includes(fullAccessKey("server"));
    for (const key of due) {
      await audit(this.kdb.db, {
        actorAccountId: null,
        action: "extension.full_access_retired",
        target: revision.plugin,
        detail: {
          plugin: revision.plugin,
          version: revision.version,
          sha512: revision.sha512,
          generation,
          realm: "server",
          forcingKey: key,
          reason:
            key === HOST_NO_ISOLATION_KEY
              ? "isolation supervisor available"
              : "extension point marked isolatable",
          realmRetired,
          remaining,
          state: after.state,
          reviewHash: after.reviewHash,
          publisherEvidence: after.publisherEvidence,
        },
      });
    }
    const { plugin } = revision;
    afterCommit(async () => {
      await this.host
        .fenceRevocation(plugin)
        .catch((err: unknown) =>
          this.log.warn("forcing key retirement fence failed", { plugin, err }),
        );
      try {
        await this.bus.publish(GRANT_REVOKED_TOPIC, { plugin });
      } catch (err) {
        this.log.warn("cannot publish a grant change hint; the grant epoch fences replicas", {
          plugin,
          err,
        });
      }
    });
    return { revision, generation, retired: due, realmRetired, remaining };
  }

  /** Live grants with their server realm's forcing keys still in force. */
  private async serverForcing(): Promise<Candidate[]> {
    const rows = await this.kdb.db
      .selectFrom("extension_revision_grants")
      .select([
        "plugin",
        "version",
        "sha512",
        "generation",
        sql<unknown>`coalesce(realms -> 'server', '[]'::jsonb)`.as("server"),
        sql<unknown>`coalesce(retired_forcing -> 'server', '[]'::jsonb)`.as("retired"),
      ])
      .where("state", "in", ["approved", "partially_revoked"])
      .where(sql<boolean>`jsonb_array_length(coalesce(realms -> 'server', '[]'::jsonb)) > 0`)
      .orderBy("plugin")
      .execute();
    return rows.flatMap((row) => {
      const retired = new Set(strings(row.retired));
      const keys = strings(row.server).filter((key) => !retired.has(key));
      return keys.length > 0
        ? [
            {
              plugin: row.plugin,
              version: row.version,
              sha512: row.sha512,
              generation: row.generation,
              keys,
            },
          ]
        : [];
    });
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function carries(grant: RevisionGrant, key: string): boolean {
  return (
    (grant.realms.server ?? []).includes(key) && !(grant.retiredForcing.server ?? []).includes(key)
  );
}
