import { Inject, Injectable } from "@nestjs/common";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";

/** The most failing connections a summary lists. */
export const CHANNEL_SUMMARY_FAILING_MAX = 20;

/** The channel connections of one extension across the platform (super admin). */
export interface ChannelConnectionSummary {
  /** Live connections (not deleted, in orgs not deleted). */
  connections: number;
  /** Orgs holding at least one of them. */
  orgs: number;
  /**
   * Connections not switched off whose last connect or delivery failed (`last_error` set, cleared
   * once the connection holds again), most recently updated first, at most 20. Nothing writes the
   * legacy status `error`: a failing connection stays `active` while the supervisor retries.
   */
  failing: {
    orgId: string;
    orgName: string;
    connectionId: string;
    name: string;
    lastError: string | null;
  }[];
}

/**
 * The deployment-wide channel connection summary of an extension (multi-capability extension pages
 * spec §3): the platform extension page's channel section says how many connections exist, in how many
 * orgs, and which fail. Read only; never a connection's config.
 */
@Injectable()
export class ChannelConnectionSummaries {
  constructor(@Inject(KernelDb) private readonly db: KernelDb) {}

  async forPlugin(plugin: string): Promise<ChannelConnectionSummary> {
    // org-filter: deployment-wide channel connection counts of one extension (super admin summary)
    return asPlatform("channel connections of an extension across orgs", async () => {
      const db = this.db.db;
      const live = db
        .selectFrom("channel_connections as c")
        .innerJoin("orgs as o", "o.id", "c.org_id")
        .where("c.plugin", "=", plugin)
        .where("c.deleted_at", "is", null)
        .where("o.deleted_at", "is", null);
      const counts = await live
        .select((eb) => [
          eb.fn.countAll<string>().as("connections"),
          eb.fn.count<string>("c.org_id").distinct().as("orgs"),
        ])
        .executeTakeFirstOrThrow();
      const failing = await live
        .select([
          "c.org_id as orgId",
          "o.name as orgName",
          "c.id as connectionId",
          "c.name as name",
          "c.last_error as lastError",
        ])
        .where("c.last_error", "is not", null)
        .where("c.status", "<>", "disabled")
        .orderBy("c.updated_at", "desc")
        .orderBy("c.id")
        .limit(CHANNEL_SUMMARY_FAILING_MAX)
        .execute();
      return {
        connections: Number(counts.connections),
        orgs: Number(counts.orgs),
        failing,
      };
    });
  }
}
