import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { sha256Hex } from "../identity/hash.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import { currentStore, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { can } from "../orgs/roles.js";
import { DeviceAuthorizeBody } from "./dto.js";
import { DialInHandlers } from "./handlers.js";
import { CREDENTIAL_RE, DialInMachines } from "./machines.js";
import {
  cancelPending,
  clearApproval,
  lockDecision,
  lockDevice,
  UnverifiableDecision,
  verifyOwnership,
} from "./relogin-ownership.js";

type Target = { orgId: string; deviceId: string; candidate: string };
/** Commit replaces the predecessor; resolve cancels a pending decision or reads its winner. */
export type FinishInput =
  | (Target & { mode: "commit"; original: string })
  | (Target & { mode: "resolve" });
export type Decision = {
  outcome: "committed" | "cancelled";
  deviceId: string;
  predecessorId: string;
  successorId: string | null;
  /** Whether the winning machine (A when cancelled) is the live device's active machine now. */
  current: boolean;
};

/** The approval deadline passed while the commit waited. Its writes must roll back first. */
class ApprovalElapsed extends Error {}

const invalid = () =>
  new ApiError(
    "device_sign_in.code_invalid",
    "Cannot verify this device replacement. Check the original connection.",
  );

/** One durable decision per proposed local replacement, finished by the original computer. */
@Injectable()
export class DeviceRelogin {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(DialInHandlers) private readonly handlers: Pick<DialInHandlers, "onInOrg">,
    @Inject(DialInMachines) private readonly machines: Pick<DialInMachines, "replace">,
  ) {}

  async finish(input: FinishInput): Promise<Decision> {
    // A joined transaction could commit the replacement if its caller caught ApprovalElapsed.
    if (currentStore()) throw new Error("Device re-login must start outside a transaction");
    try {
      return await this.decide(input);
    } catch (error) {
      // Only after the root rollback has discarded every write and afterCommit hook may
      // resolve lock the decision again. Never retry issuance or undo a winner.
      if (!(error instanceof ApprovalElapsed)) throw error;
      const { orgId, deviceId, candidate } = input;
      return this.decide({ orgId, deviceId, candidate, mode: "resolve" });
    }
  }

  @Transactional()
  private async decide(input: FinishInput): Promise<Decision> {
    const { orgId, deviceId, candidate } = input;
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== orgId || !CREDENTIAL_RE.test(candidate))
      throw invalid();
    const hash = sha256Hex(candidate);
    const db = this.db.db;
    const hint = await db
      .selectFrom("device_relogin")
      .select(["account_id", "session_id"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("candidate_hash", "=", hash)
      .executeTakeFirst();
    // A missing decision is unknown. Never rebuild it from machine history.
    if (!hint) throw invalid();

    // Serialize with sign-out and offboarding: org row, then membership, account and session.
    const org = await db
      .selectFrom("orgs")
      .select("deleted_at")
      .where("id", "=", orgId)
      .forShare()
      .executeTakeFirst();
    const accountId = hint.account_id;
    const member = accountId
      ? await db
          .selectFrom("memberships")
          .select("role")
          .where("org_id", "=", orgId)
          .where("account_id", "=", accountId)
          .forShare()
          .executeTakeFirst()
      : undefined;
    const account = accountId
      ? await db
          .selectFrom("accounts")
          .select("status")
          .where("id", "=", accountId)
          .forShare()
          .executeTakeFirst()
      : undefined;
    const session = hint.session_id
      ? await db
          .selectFrom("sessions")
          .select(["account_id", "revoked_at"])
          .where("id", "=", hint.session_id)
          .forShare()
          .executeTakeFirst()
      : undefined;
    const device = await lockDevice(db, orgId, deviceId);
    const row = await lockDecision(db, orgId, deviceId, hash);
    // Recheck after every wait. A purge or a changed owner leaves nothing to trust.
    if (
      !row ||
      (row.outcome === "pending" && row.account_id !== accountId) ||
      !(await verifyOwnership(db, orgId, deviceId, device, row))
    )
      throw invalid();
    const active = await db
      .selectFrom("device_machines")
      .select(["id", "account_id", "credential_hash"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    const live = device && !device.deleted_at;
    const decision = (outcome: Decision["outcome"], successorId: string | null): Decision => ({
      outcome,
      deviceId,
      predecessorId: row.predecessor_id,
      successorId,
      current: Boolean(live) && active?.id === (successorId ?? row.predecessor_id),
    });
    if (row.outcome !== "pending") return decision(row.outcome, row.successor_id);
    // Resolve cancels even after session expiry. An elapsed deadline cancels either mode.
    if (input.mode === "resolve" || row.elapsed) {
      try {
        await cancelPending(db, orgId, deviceId, hash);
      } catch (error) {
        if (error instanceof UnverifiableDecision) throw invalid();
        throw error;
      }
      return decision("cancelled", null);
    }

    // The deadline was checked after every lock wait so far; the session row stays locked.
    const sessionLive = await db
      .selectFrom("sessions")
      .select("id")
      .where("id", "=", row.session_id as string)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .executeTakeFirst();
    const machine = DeviceAuthorizeBody.safeParse(row.machine);
    if (
      !accountId ||
      !org ||
      org.deleted_at ||
      !member ||
      !can(member.role, "agents.use") ||
      account?.status !== "active" ||
      row.session_id !== hint.session_id ||
      session?.account_id !== accountId ||
      session.revoked_at ||
      !sessionLive ||
      !live ||
      device.owner_account_id !== accountId ||
      !row.provider ||
      device.provider !== row.provider ||
      !machine.success ||
      machine.data.protocol !== DEVICE_DIAL_IN_PROTOCOL ||
      active?.id !== row.predecessor_id ||
      active.account_id !== accountId ||
      !CREDENTIAL_RE.test(input.original) ||
      active.credential_hash !== sha256Hex(input.original)
    )
      throw invalid();
    const served = await this.handlers.onInOrg(orgId);
    if (!served.some((p) => p.plugin === row.provider && p.protocol === machine.data.protocol))
      throw invalid();
    const { name, os, arch, programVersion } = machine.data;
    const machineId = await this.machines.replace(
      { orgId, deviceId, accountId, name, os, arch, programVersion },
      hash,
      row.predecessor_id,
    );
    await audit(db, {
      actorAccountId: accountId,
      orgId,
      action: "device.machine_connected",
      target: deviceId,
      detail: { machineId, provider: row.provider, ...machine.data },
    });
    // A lock wait during revocation can outlive the deadline. Roll back every effect.
    const committed = await db
      .updateTable("device_relogin")
      .set({ ...clearApproval, outcome: "committed", successor_id: machineId })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("candidate_hash", "=", hash)
      .where("outcome", "=", "pending")
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .returning("successor_id")
      .executeTakeFirst();
    if (!committed) throw new ApprovalElapsed();
    return { ...decision("committed", machineId), current: true };
  }
}
