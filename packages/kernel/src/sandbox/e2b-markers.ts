import { createHmac, timingSafeEqual } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function refuse(): never {
  throw new Error("E2B markers unavailable");
}
function mark(key: Buffer, label: "alloc" | "deploy", id: string) {
  if (typeof id !== "string" || (label === "alloc" ? !UUID.test(id) : !id)) refuse();
  return createHmac("sha256", key).update(`${label}\0${id}`).digest("hex").slice(0, 32);
}

/**
 * The markers of one deployment's E2B sandboxes (E2B transport spec §5.1, §5.5), keyed by the
 * kernel config's marker secret, which never reaches PG. A database clone with another secret
 * computes other markers, so it can adopt, match or delete none of this deployment's sandboxes.
 */
export class E2bMarkerSet {
  readonly #key: Buffer;
  constructor(key: Buffer) {
    if (key.length !== 32) refuse();
    this.#key = Buffer.from(key);
  }
  /** `capybara-sandbox-name` of an allocation's sandbox. */
  sandbox(allocationId: string): string {
    return `m-${mark(this.#key, "alloc", allocationId)}`;
  }
  /** `capybara-deployment` of every sandbox of this deployment (the inventory listing filter). */
  deployment(deploymentId: string): string {
    return `d-${mark(this.#key, "deploy", deploymentId)}`;
  }
  /** The value PG stores to tell this secret from any other. */
  check(): Buffer {
    return createHmac("sha256", this.#key).update("check").digest();
  }
}

/** The marker-check initialization lock (decision R9: one provider per transaction-scoped lock). */
@Injectable()
export class E2bMarkerLock {
  constructor(
    @Inject(XactLock) private readonly xactLock: XactLock,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  @Transactional({ propagation: "mandatory" })
  async lock(): Promise<void> {
    await this.xactLock.lock("capybara.device-e2b-marker-check");
  }
}

/**
 * The marker secret and its PG check value. Every E2B transport call takes its markers from
 * {@link E2bMarkers.markers}, which refuses when the secret is missing, when no check value is
 * stored or when the stored one belongs to another secret (fail closed).
 */
@Injectable()
export class E2bMarkers {
  constructor(
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(E2bMarkerLock) private readonly initLock: E2bMarkerLock,
  ) {}

  /** The configured secret's markers, unchecked: only for a check against PG. */
  private configured(): E2bMarkerSet | undefined {
    const secret = this.config.get().devices.e2b.markerSecret;
    if (!secret) return;
    const key = Buffer.from(secret, "base64");
    try {
      return new E2bMarkerSet(key);
    } finally {
      key.fill(0);
    }
  }

  private async stored(): Promise<Buffer | undefined> {
    // org-filter: deployment-wide the one platform check row.
    const row = await asPlatform("read the E2B marker check value", () =>
      this.db.selectFrom("device_e2b_marker_check").select("check_value").executeTakeFirst(),
    );
    return row?.check_value;
  }

  private static matches(set: E2bMarkerSet, stored: Buffer | undefined) {
    const expected = set.check();
    return (
      stored !== undefined && stored.length === expected.length && timingSafeEqual(stored, expected)
    );
  }

  /** The verified markers; refuses unless the secret is set and PG holds its own check value. */
  async markers(): Promise<E2bMarkerSet> {
    const set = this.configured();
    if (!set || !E2bMarkers.matches(set, await this.stored())) refuse();
    return set;
  }

  /** The verified markers, or none (the audit list shows no marker then). */
  async maybeMarkers(): Promise<E2bMarkerSet | undefined> {
    try {
      return await this.markers();
    } catch {
      return;
    }
  }

  /**
   * Writes the check value once, inside the first E2B create's transaction, and returns the
   * verified markers. Only an empty table with no device-e2b route, allocation or intent is
   * initialized; a missing row while any of them exists refuses, so deleting the row cannot make
   * the transport accept another secret. Under the transaction lock, two first creates on two
   * replicas cannot store different values: the second sees the first's row and must match it.
   */
  @Transactional({ propagation: "mandatory" })
  async ensureInitialized(): Promise<E2bMarkerSet> {
    const set = this.configured() ?? refuse();
    await this.initLock.lock();
    // org-filter: deployment-wide the one platform check row and the existence of any E2B state.
    return asPlatform("initialize the E2B marker check value", async () => {
      const stored = await this.stored();
      if (stored !== undefined) {
        if (!E2bMarkers.matches(set, stored)) refuse();
        return set;
      }
      const {
        rows: [state],
      } = await sql<{ used: boolean }>`SELECT
   EXISTS (SELECT FROM capybara.device_cleanup_routes WHERE provider='device-e2b')
   OR EXISTS (SELECT FROM capybara.device_provider_allocations WHERE provider='device-e2b')
   OR EXISTS (SELECT FROM capybara.device_create_intents WHERE provider='device-e2b') AS used`.execute(
        this.db.db,
      );
      if (state?.used !== false) refuse();
      const inserted = await this.db
        .insertInto("device_e2b_marker_check")
        .values({ check_value: set.check() })
        .onConflict((oc) => oc.doNothing())
        .returning("singleton")
        .executeTakeFirst();
      if (!E2bMarkers.matches(set, await this.stored())) refuse();
      if (inserted) await audit(this.db.db, { action: "device.e2b_marker_initialized" });
      return set;
    });
  }
}
