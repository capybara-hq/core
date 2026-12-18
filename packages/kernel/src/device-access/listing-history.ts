import { createHash } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { DeviceListingChangesTable } from "../db/kernel-schema.js";
import { KernelDb } from "../infra/database/kernel-db.js";

type ChangeKind = DeviceListingChangesTable["kind"];

/** The keys of one listing binding (isolated device access routes design, "Change history in PG"). */
export interface ListingHistoryScope {
  orgId: string;
  /** Conversation ids from the scope conversation up to the root, in that order. */
  chain: readonly string[];
  deviceId: string;
  provider: string;
  rootConversationId: string;
  serviceId: string;
}

/** The listing host's three counters, read from PG at one snapshot. */
export interface ListingHistoryReading {
  /**
   * sha256 hex of the canonical JSON of the ordered vector [[kind,key,seq]...]: every chain
   * conversation, then the device, then the provider; a missing row counts as seq 0. Seqs are
   * decimal strings (bigint).
   */
  binding: string;
  /** The grant-rows key's seq as a decimal string ("0" if missing). */
  rows: string;
  /** extension_grant_epoch.epoch as a decimal string. */
  permission: string;
}

/** The `grant-rows` key of a root conversation, device and qualified service (migration 0290). */
export function grantRowsKey(rootConversationId: string, deviceId: string, serviceId: string) {
  return `${rootConversationId}/${deviceId}/${serviceId}`;
}

/** The marker row of the grant epoch in the reader's one statement (never a listing kind). */
const PERMISSION = "permission";

/**
 * Reads the change counters of a listing binding (`device_listing_changes`, advanced by the
 * triggers of migration 0290) and the deployment grant epoch in one statement, so all three
 * counters come from one snapshot. It runs under the caller's org scope (the RLS policy filters by
 * it) and never under `asPlatform`. Nothing is cached: the PG row is the authority.
 */
@Injectable()
export class ListingHistoryReader {
  constructor(@Inject(KernelDb) private readonly kdb: Pick<KernelDb, "db">) {}

  async read(scope: ListingHistoryScope): Promise<ListingHistoryReading> {
    if (scope.chain.length === 0 || scope.chain.at(-1) !== scope.rootConversationId)
      throw new Error("A listing history chain must end at its root conversation");
    const vector: [ChangeKind, string][] = [
      ...scope.chain.map((id): [ChangeKind, string] => ["conversation", id]),
      ["device", scope.deviceId],
      ["provider", scope.provider],
    ];
    const grantKey = grantRowsKey(scope.rootConversationId, scope.deviceId, scope.serviceId);
    const db = this.kdb.db;
    const rows = await db
      .selectFrom("device_listing_changes")
      .select(["kind", "key", sql<string>`seq::text`.as("seq")])
      .where("org_id", "=", scope.orgId)
      .where((eb) =>
        eb.or([
          eb.and([eb("kind", "=", "conversation"), eb("key", "in", [...scope.chain])]),
          eb.and([eb("kind", "=", "device"), eb("key", "=", scope.deviceId)]),
          eb.and([eb("kind", "=", "provider"), eb("key", "=", scope.provider)]),
          eb.and([eb("kind", "=", "grant-rows"), eb("key", "=", grantKey)]),
        ]),
      )
      .unionAll(
        db
          .selectFrom("extension_grant_epoch")
          .select([
            sql<ChangeKind>`${PERMISSION}::text`.as("kind"),
            sql<string>`''`.as("key"),
            sql<string>`epoch::text`.as("seq"),
          ])
          .where("id", "=", 1),
      )
      .execute();
    const seqs = new Map<string, string>();
    let permission: string | undefined;
    for (const r of rows) {
      if ((r.kind as string) === PERMISSION) permission = r.seq;
      else seqs.set(`${r.kind}\0${r.key}`, r.seq);
    }
    if (permission === undefined) throw new Error("The extension grant epoch row is missing");
    const seqOf = (kind: ChangeKind, key: string) => seqs.get(`${kind}\0${key}`) ?? "0";
    const canonical = JSON.stringify(vector.map(([kind, key]) => [kind, key, seqOf(kind, key)]));
    return {
      binding: createHash("sha256").update(canonical).digest("hex"),
      rows: seqOf("grant-rows", grantKey),
      permission,
    };
  }
}
