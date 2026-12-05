import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { audit } from "../identity/audit.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { HOST_NO_ISOLATION_KEY } from "./execution-realm.js";
import { ExtensionHost } from "./host.js";
import {
  ExtensionRevisionGrants,
  fullAccessKey,
  type RevisionGrant,
  type RevisionIdentity,
} from "./revision-grants.js";
import { GRANT_REVOKED_TOPIC } from "./revocation.js";

/**
 * Retiring the host reason (extension permission model spec, "Purpose and boundary"; plan task
 * 1.3b). A revision approved to run in process because its host had no isolation carries the
 * kernel-generated forcing key `host.no-isolation` in its server realm. Once this replica's
 * isolation supervisor is stably ready (configured, and its own Engine and image checks passed over
 * the lifecycle's stability window), that reason no longer applies: it is retired from every live
 * grant. When it was the realm's last forcing key, `execution.full-access:server` retires with it
 * and the revision belongs in the isolated tier; when another forcing key still applies, only the
 * reviewed exception stays.
 *
 * The retirement and its audit commit in one transaction. The grant tables' triggers (migration
 * 0235) advance the grant epoch, which fences every replica's leases within the 5 s bound. After
 * the commit this replica fences its own leases and publishes the revocation hint, the fast path
 * for the others. Leases then report the lost server full access. From task 1.5a they enforce it:
 * the in-process generation is drained and unloaded, and an isolated one starts (1.3e's path).
 * Until then the swap is only reported.
 *
 * Retirement is final: a later loss of isolation does not restore the reason. The revision then
 * needs a new review before it may run in process again.
 *
 * Grants are deployment rows, so the first ready replica retires for every replica. During a
 * rolling change that turns isolation on, replicas still without isolation then report the
 * revision as `hostReasonRetired` (pending review once enforcing) until they are replaced; that is
 * the spec's rule that a host without isolation needs its reason in force.
 *
 * Exactly one writer per grant generation: the live row is locked and re-read before writing, so
 * replicas racing on the same generation end with one retirement, one audit row and one epoch
 * bump.
 */

export interface RetiredHostReason {
  revision: RevisionIdentity;
  generation: number;
  /** The server realm's full access retired with it (no other forcing key remained). */
  realmRetired: boolean;
  /** The server realm's forcing keys still in force. */
  remaining: string[];
}

@Injectable()
export class HostReasonRetirement {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
    @Inject(ExtensionHost) private readonly host: Pick<ExtensionHost, "fenceRevocation">,
    @Inject(KERNEL_BUS) private readonly bus: Pick<ExtensionContext["bus"], "publish">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {}

  /**
   * Retires `host.no-isolation` from every live grant that still carries it in its server realm.
   * Call only on a positive readiness signal of the isolation supervisor. One failing grant is
   * logged and never stops the others.
   */
  async retireAll(): Promise<RetiredHostReason[]> {
    const out: RetiredHostReason[] = [];
    for (const candidate of await this.candidates()) {
      try {
        const retired = await this.retire(candidate, candidate.generation);
        if (retired) out.push(retired);
      } catch (err) {
        this.log.warn("retiring host.no-isolation from a revision grant failed", {
          plugin: candidate.plugin,
          version: candidate.version,
          err,
        });
      }
    }
    return out;
  }

  /**
   * Retires the host reason of one grant generation. Returns undefined when that generation is no
   * longer live or no longer carries an unretired host reason (another replica got there first).
   */
  @Transactional()
  async retire(
    revision: RevisionIdentity,
    generation: number,
  ): Promise<RetiredHostReason | undefined> {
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
    if (!before || before.generation !== generation || !carriesHostReason(before)) {
      return undefined;
    }
    const after = await this.grants.retireForcing(revision, "server", HOST_NO_ISOLATION_KEY, null);
    const retiredForcing = new Set(after.retiredForcing.server ?? []);
    const remaining = (after.realms.server ?? []).filter((key) => !retiredForcing.has(key));
    const realmRetired = after.retiredKeys.includes(fullAccessKey("server"));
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
        forcingKey: HOST_NO_ISOLATION_KEY,
        reason: "isolation supervisor available",
        realmRetired,
        remaining,
        state: after.state,
        reviewHash: after.reviewHash,
        publisherEvidence: after.publisherEvidence,
      },
    });
    const { plugin } = revision;
    afterCommit(async () => {
      await this.host
        .fenceRevocation(plugin)
        .catch((err: unknown) =>
          this.log.warn("host reason retirement fence failed", { plugin, err }),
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
    return { revision, generation, realmRetired, remaining };
  }

  /** Live grants whose server realm still carries an unretired `host.no-isolation`. */
  private async candidates(): Promise<(RevisionIdentity & { generation: number })[]> {
    const key = JSON.stringify([HOST_NO_ISOLATION_KEY]);
    return this.kdb.db
      .selectFrom("extension_revision_grants")
      .select(["plugin", "version", "sha512", "generation"])
      .where("state", "in", ["approved", "partially_revoked"])
      .where(sql<boolean>`coalesce(realms -> 'server', '[]'::jsonb) @> ${key}::jsonb`)
      .where(sql<boolean>`NOT coalesce(retired_forcing -> 'server', '[]'::jsonb) @> ${key}::jsonb`)
      .orderBy("plugin")
      .execute();
  }
}

function carriesHostReason(grant: RevisionGrant): boolean {
  return (
    (grant.realms.server ?? []).includes(HOST_NO_ISOLATION_KEY) &&
    !(grant.retiredForcing.server ?? []).includes(HOST_NO_ISOLATION_KEY)
  );
}
