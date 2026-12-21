import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Inject, Injectable } from "@nestjs/common";
import type { Selectable } from "kysely";
import type { DeviceEnginePairingsTable } from "../../db/kernel-schema.js";
import { audit } from "../../identity/audit.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { LockService } from "../../infra/lock/lock.service.js";
import {
  type AttestAnswer,
  deviceEngineEnrollmentRefusal,
  type EngineMode,
} from "./attest-answer.js";
import { measureDeviceEngine } from "./connection.js";
import { DeviceEngineEnrollRefusal, refuseRoute } from "./refusal.js";

export type EnginePairing = Selectable<DeviceEnginePairingsTable>;

/** The deployment lock every pairing write takes, outside its transaction (spec §2.3). */
export const PAIRING_LOCK = "device-engine-pairing";
const LOCK = { ttlMs: 15_000, waitMs: 10_000 };
/** The Docker device provider whose devices the pairing serves. */
const DOCKER_PROVIDER = "device-docker";

/**
 * The device Engine pairing record (`device_engine_pairings`, one platform row): read from PG on
 * every attest, never cached. Writes take {@link PAIRING_LOCK} through `LockService` first and
 * then one `@Transactional()` write that re-checks its precondition under the lock, with its audit
 * event. `engine_id` is minted once at the first enrollment and never written again.
 */
@Injectable()
export class DeviceEnginePairings {
  constructor(
    @Inject(KernelDb) private readonly database: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(LockService) private readonly locks: LockService,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}

  /** The record, read now (no cache); undefined before the first enrollment. */
  async read(): Promise<EnginePairing | undefined> {
    return this.database.db.selectFrom("device_engine_pairings").selectAll().executeTakeFirst();
  }

  /**
   * The record an attest answer is checked against (spec §2.3): with no record, the automatic
   * first enrollment; a device-only record raised to paired on the first paired attest of the
   * same Engine; otherwise the record as it is. The caller compares the tag, deployment and mode.
   */
  async forAttest(answer: AttestAnswer, required: EngineMode): Promise<EnginePairing> {
    let row = await this.read();
    if (!row) row = await this.enrollAutomatically(answer);
    if (row.mode === "device-only" && required === "paired" && answer.mode === "paired")
      row = await this.raiseToPaired(answer);
    return row;
  }

  /**
   * The first enrollment, automatic only when no record and no Docker device exist in any org.
   * Under the lock and in the transaction both are checked again; a record another replica wrote
   * meanwhile is returned for the caller's comparison, and the single-row key makes a second
   * insert impossible even without the lock.
   */
  async enrollAutomatically(answer: AttestAnswer): Promise<EnginePairing> {
    return this.locks.run(PAIRING_LOCK, LOCK, () => this.insertFirst(answer));
  }

  @Transactional()
  private async insertFirst(answer: AttestAnswer): Promise<EnginePairing> {
    const existing = await this.locked();
    if (existing) return existing;
    if (await this.dockerDevicesExist()) refuseRoute("not_enrolled");
    const inserted = await this.database.db
      .insertInto("device_engine_pairings")
      .values({
        deployment_id: answer.deploymentId,
        engine_id: randomUUID(),
        engine_tag: answer.engineTag,
        mode: answer.mode,
        generation: 1,
        enrolled_by: "system",
      })
      .onConflict((oc) => oc.column("singleton").doNothing())
      .returningAll()
      .executeTakeFirst();
    // A concurrent insert won without the lock: compare against its row instead.
    if (!inserted) return (await this.locked()) ?? refuseRoute("not_enrolled");
    await audit(this.database.db, {
      actorAccountId: null,
      action: "device_engine.enrolled",
      detail: { mode: inserted.mode, generation: inserted.generation, enrolledBy: "system" },
    });
    return inserted;
  }

  /**
   * device-only → paired (N2): automatic and audited, on the first paired attest whose tag equals
   * the record's. Same engine_id and generation; only the check becomes stricter.
   */
  async raiseToPaired(answer: AttestAnswer): Promise<EnginePairing> {
    return this.locks.run(PAIRING_LOCK, LOCK, () => this.raise(answer));
  }

  @Transactional()
  private async raise(answer: AttestAnswer): Promise<EnginePairing> {
    const row = await this.locked();
    if (!row) refuseRoute("not_enrolled");
    if (row.mode === "paired") return row;
    if (row.engine_tag !== answer.engineTag) refuseRoute("tag_mismatch");
    if (row.deployment_id !== answer.deploymentId) refuseRoute("deployment_mismatch");
    const raised = await this.database.db
      .updateTable("device_engine_pairings")
      .set({ mode: "paired" })
      .where("singleton", "=", true)
      .where("mode", "=", "device-only")
      .returningAll()
      .executeTakeFirstOrThrow();
    await audit(this.database.db, {
      actorAccountId: null,
      action: "device_engine.mode_raised",
      detail: { from: "device-only", to: "paired", generation: raised.generation },
    });
    return raised;
  }

  /**
   * The human re-enrollment (`capybara device-engine enroll`): writes the measured Engine's tag and
   * mode and raises the generation, and nothing else (no allocation, stop or device row). With no
   * record it is the first enrollment, by the operator. Audited either way. Refused, like the
   * automatic enrollment, while any Docker device exists (deleted ones included).
   */
  async reenroll(answer: AttestAnswer, deploymentId: string): Promise<EnginePairing> {
    if (answer.deploymentId !== deploymentId) refuseRoute("deployment_mismatch");
    const refused = deviceEngineEnrollmentRefusal(answer);
    if (refused) refuseRoute(refused);
    return this.locks.run(PAIRING_LOCK, LOCK, async ({ lost }) => {
      // Repeat the measurement after confirmation and lock acquisition, before borrowing a DB connection.
      const fresh = await measureDeviceEngine(this.config, lost);
      lost.throwIfAborted();
      if (fresh.deploymentId !== deploymentId || this.config.get().deployment.id !== deploymentId)
        refuseRoute("deployment_mismatch");
      const reason = deviceEngineEnrollmentRefusal(fresh);
      if (reason) refuseRoute(reason);
      if (!isDeepStrictEqual(answer, fresh)) refuseRoute("engine_changed");
      return this.writeEnrollment(fresh, lost);
    });
  }

  @Transactional()
  private async writeEnrollment(answer: AttestAnswer, lost: AbortSignal): Promise<EnginePairing> {
    lost.throwIfAborted();
    const row = await this.locked();
    lost.throwIfAborted();
    const count = await this.dockerDeviceCount();
    lost.throwIfAborted();
    if (count.devices > 0) throw new DeviceEngineEnrollRefusal(count);
    if (!row) {
      const inserted = await this.database.db
        .insertInto("device_engine_pairings")
        .values({
          deployment_id: answer.deploymentId,
          engine_id: randomUUID(),
          engine_tag: answer.engineTag,
          mode: answer.mode,
          generation: 1,
          enrolled_by: "operator",
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await audit(this.database.db, {
        actorAccountId: null,
        action: "device_engine.enrolled",
        detail: { mode: inserted.mode, generation: inserted.generation, enrolledBy: "operator" },
      });
      lost.throwIfAborted();
      return inserted;
    }
    if (row.deployment_id !== answer.deploymentId) refuseRoute("deployment_mismatch");
    const updated = await this.database.db
      .updateTable("device_engine_pairings")
      .set({
        engine_tag: answer.engineTag,
        mode: answer.mode,
        generation: row.generation + 1,
        enrolled_by: "operator",
        enrolled_at: new Date(),
      })
      .where("singleton", "=", true)
      .returningAll()
      .executeTakeFirstOrThrow();
    await audit(this.database.db, {
      actorAccountId: null,
      action: "device_engine.reenrolled",
      detail: {
        fromMode: row.mode,
        mode: updated.mode,
        generation: updated.generation,
        engineChanged: row.engine_tag !== updated.engine_tag,
        enrolledBy: "operator",
      },
    });
    lost.throwIfAborted();
    return updated;
  }

  /** The Docker devices of every org, deleted ones included (they may still owe stops). */
  async dockerDeviceCount(): Promise<{ devices: number; orgs: number }> {
    // org-filter: deployment-wide count of Docker devices for the Engine pairing (no org is known)
    return asPlatform(
      "deployment-wide count of Docker devices for the Engine pairing",
      async () => {
        const r = await this.database.db
          .selectFrom("devices")
          .select((eb) => [
            eb.fn.countAll<string>().as("devices"),
            eb.fn.count<string>("org_id").distinct().as("orgs"),
          ])
          .where("provider", "=", DOCKER_PROVIDER)
          .executeTakeFirstOrThrow();
        return { devices: Number(r.devices), orgs: Number(r.orgs) };
      },
    );
  }

  private async dockerDevicesExist(): Promise<boolean> {
    return (await this.dockerDeviceCount()).devices > 0;
  }

  private async locked(): Promise<EnginePairing | undefined> {
    return this.database.db
      .selectFrom("device_engine_pairings")
      .selectAll()
      .forUpdate()
      .executeTakeFirst();
  }
}
