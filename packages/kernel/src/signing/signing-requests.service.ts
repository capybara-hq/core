import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DeviceServiceSpec } from "@capybara-hq/plugin-sdk";
import {
  type ExpectedSubject,
  isDeferredStatement,
  keyFingerprint,
  type MachineConsent,
  type PinnedKey,
  parseDeviceSignedOp,
  parseMachineConsentSubject,
  RECORDED_DELIVERY_MS,
  type SignedApproval,
  type SignedStatement,
  statementDigestId,
  statementIssue,
  verifySignedApproval,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import { EventLog } from "../conversations/event-log.js";
import type { DeviceAccessCaller } from "../device-access/device-access.service.js";
import { DialInRelay } from "../dial-in/relay.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { REDIS } from "../infra/tokens.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { type DelegationPredecessor, Delegations } from "./delegations.service.js";
import { jsonbBytes, STATEMENT_BYTES } from "./dto.js";
import { projectSignatureState } from "./project-signature-state.js";
import { SignedOps, type SignedOpsJobData } from "./signed-ops.js";
import { liveSigningKeys, pinnedSigningKey, signingOrigin } from "./signing-keys.service.js";

export const PROJECT_EPOCH_RENEWAL_JOB = "device-project-epoch-renewal";
export interface ProjectEpochRenewal {
  orgId: string;
  accountId: string;
  deviceId: string;
  epoch: string;
}

export const SIGNATURE_UNAVAILABLE_TEXT =
  "Connect a signing key: run capybara-device keys add on the computer.";

export const OFFERABLE_REASONS = new Set([
  "not-now",
  "timeout",
  "pending",
  "changed",
  "declined",
  "rate_limited",
  "revoked",
  "queued",
]);

export interface SigningRequest {
  reason?: string;
  replacesDelegationId?: string | null;
  replacesOtherAccount?: true;
  id: string;
  statement: SignedStatement;
  challenge: string;
  answerBy?: number;
  allowCredentials: { type: "public-key"; id: string; keyId: string }[];
  projectName?: string;
}

interface RequestInput {
  reason?: string;
  external?: { binding: string; reserve: boolean };
  orgId: string;
  accountId: string;
  deviceId: string;
  conversationId?: string;
  /**
   * The statement to sign. Its `keysEpoch` is the machine's mirrored keys epoch, filled in here
   * (a caller that names one must name that one): the machine refuses any other enrollment's.
   */
  statement: Omit<SignedStatement, "keysEpoch"> & { keysEpoch?: string };
  hostRetry?: HostConsentStart;
  answerBy?: number;
  project?: { name: string; renew: boolean; retryOf?: string };
  approvalId?: string;
}

export interface HostConsentStart {
  caller: Omit<DeviceAccessCaller, "superseded">;
  spec: Omit<DeviceServiceSpec, "files"> & { files: Record<string, string> };
}

interface HostRetrySnapshot extends HostConsentStart {
  machineId: string;
  epoch: string;
  deviceId: string;
  conversationId?: string;
}

interface PendingRequest
  extends Omit<SigningRequest, "replacesDelegationId" | "replacesOtherAccount"> {
  // The predecessor identity stays server-side when another account owns it.
  prior?: DelegationPredecessor;
  external?: { binding: string; reserve: boolean };
  renewProject?: true;
  approvalId?: string;
  hostRetry?: true;
  machineId: string;
  epoch: string;
  dedupeKey: string;
  approval?: SignedApproval;
}

export interface MirroredSigningKey {
  keyId: string;
  fingerprint: string;
  clientName: string | null;
}

export function mirroredSigningKeys(value: unknown): MirroredSigningKey[] {
  return Array.isArray(value) ? (value as MirroredSigningKey[]) : [];
}

const requestKey = (orgId: string, accountId: string, id: string) =>
  `signing:request:${orgId}:${accountId}:${id}`;
// Let a retry job outlive an acknowledgment received at the end of the delivery window.
const HOST_RETRY_GRACE_MS = 120_000;
// device-local reserves this much of the negotiated frame when it sizes a service's encoded files.
const SERVICE_FRAME_OVERHEAD_BYTES = 64 * 1024;
const hostRetryKey = (key: string) => `${key}:host-start`;
const deviceIndex = (orgId: string, accountId: string, deviceId: string) =>
  `signing:device:${orgId}:${accountId}:${deviceId}`;

// The request and index become visible together. A subject points to at most one live request.
const CREATE_REQUEST = `
local existing = redis.call('GET', KEYS[3])
if existing then return existing end
redis.call('SET', KEYS[1], ARGV[1], 'PXAT', ARGV[2])
redis.call('SET', KEYS[3], KEYS[1], 'PXAT', ARGV[5])
if ARGV[6] ~= '' then
  redis.call('SET', KEYS[4], ARGV[6], 'PXAT', ARGV[7])
end
if ARGV[3] == '1' then
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[4])
  redis.call('ZADD', KEYS[2], ARGV[5], KEYS[1])
  local ttl = redis.call('PTTL', KEYS[2])
  if ttl < tonumber(ARGV[2]) - tonumber(ARGV[4]) then
    redis.call('PEXPIREAT', KEYS[2], ARGV[2])
  end
end
return KEYS[1]`;

const COMPLETE_REQUEST = `
if redis.call('SET', KEYS[1], ARGV[1], 'XX', 'KEEPTTL') then
  if redis.call('GET', KEYS[2]) == KEYS[1] then redis.call('DEL', KEYS[2]) end
  redis.call('ZREM', KEYS[3], KEYS[1])
end`;

function unavailable() {
  return new ApiError("signature_unavailable", SIGNATURE_UNAVAILABLE_TEXT);
}

function refused(reason: string) {
  return new ApiError(
    "approval_signature_invalid",
    "The signature does not authorize this request.",
    [{ reason }],
  );
}

function view({
  id,
  statement,
  challenge,
  allowCredentials,
  answerBy,
  projectName,
  reason,
  prior,
}: PendingRequest): SigningRequest {
  return {
    id,
    statement,
    challenge,
    allowCredentials,
    ...(answerBy !== undefined && { answerBy }),
    ...(reason && { reason }),
    ...(prior?.otherAccount
      ? { replacesOtherAccount: true as const }
      : prior !== undefined && { replacesDelegationId: prior?.id ?? null }),
    ...(projectName !== undefined && { projectName }),
  };
}

@Injectable()
export class SigningRequests {
  constructor(
    @Inject(Delegations) private readonly delegations: Delegations,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(DialInRelay) private readonly relay: Pick<DialInRelay, "capacity">,
    @Inject(LockService) private readonly locks: LockService,
    @Inject(SignedOps) private readonly ops: SignedOps,
    @Inject(EventLog) private readonly events: EventLog,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
  ) {}

  async ownerOf(orgId: string, deviceId: string): Promise<string | null> {
    const row = await this.kdb.db
      .selectFrom("devices")
      .select("owner_account_id")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .where("owner_kind", "=", "personal")
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return row?.owner_account_id ?? null;
  }

  async assertAvailable(orgId: string, accountId: string, deviceId: string): Promise<void> {
    const device = await this.device(orgId, accountId, deviceId);
    const machine = await this.machine(orgId, deviceId);
    if (
      device.logged_out_at ||
      !machine?.epoch ||
      (await this.keys(orgId, accountId, machine.pinned_keys)).length === 0
    )
      throw unavailable();
  }

  /** The next page action on this exact start consumes the signed answer once. */
  async pageStart(
    input: RequestInput,
    binding: string,
  ): Promise<{ approval: SignedApproval } | { id: string }> {
    const { orgId, accountId, deviceId } = input;
    const key = `${deviceIndex(orgId, accountId, deviceId)}:start:${binding}`;
    const id = await this.redis.get(key);
    if (id) {
      const pending = await this.read(requestKey(orgId, accountId, id));
      if (pending && !pending.approval) {
        const machine = await this.machine(orgId, deviceId);
        if (machine?.id === pending.machineId && machine.epoch === pending.epoch) return { id };
      }
      const approval = await this.result(orgId, accountId, id);
      if (
        approval &&
        (await this.redis.eval(
          "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end",
          1,
          key,
          id,
        ))
      )
        return { approval };
    }
    const request = await this.create(input);
    await this.redis.set(key, request.id, "PXAT", input.answerBy ?? input.statement.expiresAt);
    return { id: request.id };
  }
  async create(input: RequestInput): Promise<SigningRequest> {
    const { orgId, accountId, deviceId, conversationId } = input;
    const device = await this.device(orgId, accountId, deviceId);
    const machine = await this.machine(orgId, deviceId);
    if (device.logged_out_at || !machine?.epoch) throw unavailable();
    if (input.statement.keysEpoch !== undefined && input.statement.keysEpoch !== machine.epoch)
      throw new ApiError(
        "validation_failed",
        "Give a valid signing statement bound to this device.",
      );
    // bound to the machine's current enrollment, exactly: a new login refuses it on the machine
    const statement: SignedStatement = { ...input.statement, keysEpoch: machine.epoch };
    const now = Date.now();
    const answerBy =
      statement.kind === "machine-consent"
        ? Math.min(statement.expiresAt, statement.issuedAt + 600_000)
        : input.answerBy;
    if (
      statement.orgId !== orgId ||
      statement.deviceId !== deviceId ||
      statement.conversationId !== conversationId ||
      statement.origin !== signingOrigin(this.config).origin ||
      (answerBy ?? statement.expiresAt) <= now ||
      statementIssue(statement) !== null ||
      jsonbBytes(statement) > STATEMENT_BYTES
    )
      throw new ApiError(
        "validation_failed",
        "Give a valid signing statement bound to this device.",
      );
    const keys = await this.keys(orgId, accountId, machine.pinned_keys);
    if (keys.length === 0) throw unavailable();
    if (conversationId !== undefined && !input.external?.reserve) {
      const conversation = await this.kdb.db
        .selectFrom("conversations")
        .select("id")
        .where("org_id", "=", orgId)
        .where("id", "=", conversationId)
        .where("account_id", "=", accountId)
        .where("deleted_at", "is", null)
        .executeTakeFirst();
      if (!conversation) throw new ApiError("not_found", "The conversation is unavailable.");
    }
    const index = deviceIndex(orgId, accountId, deviceId);
    const dedupe = createHash("sha256")
      .update(
        JSON.stringify({
          kind: statement.kind,
          subject: statement.subject,
          origin: conversationId ?? "device",
          machine: machine.id,
          epoch: machine.epoch,
          ...(input.project
            ? { project: input.project }
            : statement.kind !== "machine-consent" && { nonce: statement.nonce }),
        }),
      )
      .digest("hex");
    const request: PendingRequest = {
      ...(input.reason && { reason: input.reason }),
      ...(statement.kind === "delegation" && {
        prior: await this.delegations.prior({ orgId, deviceId, accountId }, statement.subject),
      }),
      ...(input.external && { external: input.external }),
      id: randomUUID(),
      ...(answerBy !== undefined && { answerBy }),
      ...(input.hostRetry !== undefined && { hostRetry: true }),
      ...(input.project && { projectName: input.project.name }),
      ...(input.approvalId && { approvalId: input.approvalId }),
      ...(input.project?.renew && { renewProject: true }),
      statement,
      challenge: await statementDigestId(statement),
      allowCredentials: keys.flatMap(({ key, credentialId }) =>
        credentialId === null ? [] : [{ type: "public-key", id: credentialId, keyId: key.keyId }],
      ),
      machineId: machine.id,
      epoch: machine.epoch,
      dedupeKey: `${index}:${dedupe}`,
    };
    const key = requestKey(orgId, accountId, request.id);
    const retry: HostRetrySnapshot | undefined =
      input.hostRetry === undefined
        ? undefined
        : {
            ...input.hostRetry,
            deviceId,
            machineId: machine.id,
            epoch: machine.epoch,
            ...(conversationId !== undefined && { conversationId }),
          };
    const selected = await this.redis.eval(
      CREATE_REQUEST,
      4,
      key,
      index,
      request.dedupeKey,
      hostRetryKey(key),
      JSON.stringify(request),
      String(answerBy && statement.kind !== "machine-consent" ? answerBy : statement.expiresAt),
      conversationId === undefined && (!input.project || input.project.renew) ? "1" : "0",
      String(now),
      String(answerBy ?? statement.expiresAt),
      retry === undefined ? "" : await this.encodeHostRetry(retry),
      String(statement.expiresAt + HOST_RETRY_GRACE_MS),
    );
    const stored = selected === key ? request : await this.read(String(selected));
    if (!stored)
      throw new ApiError("not_found", "The signing request expired. Try the operation again.");
    if (
      stored.statement.kind === "machine-consent" &&
      stored.statement.conversationId &&
      !stored.approval
    ) {
      await this.events.append(stored.statement.conversationId, [
        {
          type: "machine_consent_requested",
          payload: { kind: "machine-consent", signingRequest: view(stored) },
          idemKey: `machine-consent-request:${stored.id}`,
        },
      ]);
    }
    return view(stored);
  }

  async offerProjectDirectory(
    orgId: string,
    accountId: string,
    deviceId: string,
    project: { name: string; path: string },
    renew = false,
    conversationId?: string,
    retryOf?: string,
  ): Promise<SigningRequest> {
    await this.assertAvailable(orgId, accountId, deviceId);
    const issuedAt = Date.now();
    return this.create({
      orgId,
      accountId,
      deviceId,
      project: { name: project.name, renew, ...(retryOf && { retryOf }) },
      ...(conversationId && { conversationId }),
      statement: {
        v: 1,
        orgId,
        deviceId,
        origin: signingOrigin(this.config).origin,
        kind: "directory",
        subject: project.path,
        lifetime: "device",
        ...(conversationId && { conversationId }),
        issuedAt,
        expiresAt: issuedAt + RECORDED_DELIVERY_MS,
        nonce: randomBytes(16).toString("base64url"),
        text: {
          en: `Allow writing in project ${project.name} at ${project.path} on this computer?`,
          zh: `允许在这台电脑上写入项目 ${project.name} 的目录 ${project.path}？`,
        },
      },
    });
  }

  async offerProjectWrite(
    orgId: string,
    accountId: string,
    deviceId: string,
    project: { name: string; path: string; state: "missing" | "pending" | "applied" | "failed" },
    conversationId: string,
    retryOf?: string,
  ): Promise<void> {
    if (project.state === "applied") return;
    if (project.state === "pending") {
      await this.assertAvailable(orgId, accountId, deviceId);
      return;
    }
    const signingRequest = await this.offerProjectDirectory(
      orgId,
      accountId,
      deviceId,
      project,
      true,
      conversationId,
      retryOf,
    );
    await this.events.append(conversationId, [
      {
        type: "project_signature_requested",
        payload: { projectName: project.name, reason: project.state, signingRequest },
        idemKey: `project-signature-request:${signingRequest.id}`,
      },
    ]);
  }

  async reofferFailedProject({ orgId, deviceId, seq }: SignedOpsJobData): Promise<void> {
    const record = await this.kdb.db
      .selectFrom("device_signed_ops as op")
      .innerJoin("devices as device", "op.device_id", "device.id")
      .select(["op.payload", "device.owner_account_id"])
      .where("op.org_id", "=", orgId)
      .where("op.device_id", "=", deviceId)
      .where("op.seq", "=", seq)
      .where("op.failed_reason", "is not", null)
      .where("device.deleted_at", "is", null)
      .executeTakeFirst();
    const accountId = record?.owner_account_id;
    if (!record || !accountId) return;
    const op = parseDeviceSignedOp(record.payload);
    if (op.type !== "record" || op.approval.statement.kind !== "directory") return;
    const { approval } = op;
    const { subject: path, conversationId, nonce, keysEpoch } = approval.statement;
    if ((await this.machine(orgId, deviceId))?.epoch !== keysEpoch) return;
    const project = await this.kdb.db
      .selectFrom("device_projects")
      .select(["name", "path"])
      .where("device_id", "=", deviceId)
      .where("path", "=", path)
      .where(sql<boolean>`signature = ${JSON.stringify(approval)}::jsonb`)
      .orderBy("name")
      .executeTakeFirst();
    if (!project) return;
    try {
      if (conversationId) {
        await this.offerProjectWrite(
          orgId,
          accountId,
          deviceId,
          { ...project, state: "failed" },
          conversationId,
          nonce,
        );
      } else {
        await this.offerProjectDirectory(
          orgId,
          accountId,
          deviceId,
          project,
          true,
          undefined,
          nonce,
        );
      }
    } catch (error) {
      if (
        !(error instanceof ApiError) ||
        !["not_found", "device.not_found", "signature_unavailable"].includes(error.code)
      )
        throw error;
    }
  }

  async projectDirectoryResult(
    orgId: string,
    accountId: string,
    id: string,
    project: { deviceId: string; name: string; path: string },
  ): Promise<SignedApproval | null> {
    const request = await this.read(requestKey(orgId, accountId, id));
    if (
      !request ||
      request.renewProject ||
      request.projectName !== project.name ||
      request.statement.deviceId !== project.deviceId ||
      request.statement.subject !== project.path
    )
      return null;
    return this.result(orgId, accountId, id);
  }

  async offerUnsignedProjects({
    orgId,
    accountId,
    deviceId,
    epoch,
  }: ProjectEpochRenewal): Promise<void> {
    const machine = await this.machine(orgId, deviceId);
    if (machine?.epoch !== epoch || !machine.pinned_keys?.length) return;
    const rows = await this.kdb.db
      .selectFrom("device_projects")
      .select(["name", "path"])
      .where("device_id", "=", deviceId)
      .where("signature", "is", null)
      .orderBy("name")
      .execute();
    const offered = new Set<string>();
    for (const project of rows) {
      if (offered.has(project.path)) continue;
      offered.add(project.path);
      try {
        await this.offerProjectDirectory(orgId, accountId, deviceId, project, true);
      } catch (error) {
        if (error instanceof ApiError && error.code === "signature_unavailable") return;
        throw error;
      }
    }
  }

  async listDevice(orgId: string, accountId: string, deviceId: string): Promise<SigningRequest[]> {
    const device = await this.device(orgId, accountId, deviceId);
    const machine = await this.machine(orgId, deviceId);
    if (device.logged_out_at || !machine?.epoch) return [];
    const ids = await this.redis.zrevrangebyscore(
      deviceIndex(orgId, accountId, deviceId),
      "+inf",
      Date.now(),
      "LIMIT",
      0,
      100,
    );
    if (ids.length === 0) return [];
    const requests = await Promise.all(
      (await this.redis.mget(...ids)).map(async (value) => {
        const r = value === null ? null : (JSON.parse(value) as PendingRequest);
        if (
          !r ||
          r.approval ||
          (r.projectName && !r.renewProject) ||
          r.machineId !== machine.id ||
          r.epoch !== machine.epoch ||
          !(await this.approvalRequestExists(orgId, accountId, r))
        )
          return [];
        return [view(r)];
      }),
    );
    return requests.flat();
  }

  /** Preserve the approval link and deadline. A signature for the old review must not
   * authorize removal of a grant the person never saw. */
  async reviewDelegation(orgId: string, accountId: string, id: string) {
    const key = requestKey(orgId, accountId, id);
    return this.locks.run(
      `signing-request:${orgId}:${accountId}:${id}`,
      { ttlMs: 20_000, waitMs: 5_000 },
      async (lock) => {
        const request = await this.read(key);
        if (
          request?.statement.kind !== "delegation" ||
          (request.answerBy ?? request.statement.expiresAt) <= Date.now()
        )
          throw new ApiError("not_found", "The delegation request expired.");
        const { deviceId, subject } = request.statement;
        await this.assertAvailable(orgId, accountId, deviceId);
        if (
          (request.approval && !request.approvalId) ||
          !(await this.approvalRequestExists(orgId, accountId, request, true))
        )
          throw new ApiError("conflict", "The delegation was already decided.");
        const prior = await this.delegations.prior({ orgId, deviceId, accountId }, subject);
        if (isDeepStrictEqual(prior, request.prior)) return view(request);
        request.prior = prior;
        delete request.approval;
        request.statement.nonce = randomBytes(16).toString("base64url");
        request.challenge = await statementDigestId(request.statement);
        lock.lost.throwIfAborted();
        if (!(await this.redis.set(key, JSON.stringify(request), "KEEPTTL", "XX")))
          throw new ApiError("not_found", "The delegation request expired.");
        return view(request);
      },
    );
  }

  async assert(
    orgId: string,
    accountId: string,
    id: string,
    approval: SignedApproval,
  ): Promise<void> {
    const key = requestKey(orgId, accountId, id);
    await this.locks.run(
      `signing-request:${orgId}:${accountId}:${id}`,
      { ttlMs: 20_000, waitMs: 5_000 },
      async (lock) => {
        const request = await this.read(key);
        if (!request || !(await this.approvalRequestExists(orgId, accountId, request)))
          throw new ApiError("not_found", "The signing request expired. Try the operation again.");
        const reason = await this.accept(orgId, accountId, request, approval);
        if (reason !== null) throw refused(reason);
        lock.lost.throwIfAborted();
        await this.redis.eval(
          COMPLETE_REQUEST,
          3,
          key,
          request.dedupeKey,
          deviceIndex(orgId, accountId, request.statement.deviceId),
          JSON.stringify({ ...request, approval }),
        );
      },
    );
  }

  /** The verified response of a short-lived request, for the operation that originally created it. */
  async externalResult(orgId: string, accountId: string, id: string, binding: string) {
    const request = await this.read(requestKey(orgId, accountId, id));
    if (request?.external?.binding !== binding) return null;
    return this.result(orgId, accountId, id);
  }
  /** A tool assertion proves the signature. Only the locked approval decision grants authority. */
  @Transactional({ propagation: "mandatory" })
  async approveTool(orgId: string, accountId: string, approvalId: string, id: string) {
    const request = await this.read(requestKey(orgId, accountId, id));
    if (!request?.approval || request.approvalId !== approvalId) return null;
    if (request.statement.kind === "delegation")
      await this.device(orgId, accountId, request.statement.deviceId, true);
    const signed = await this.verifiedResult(orgId, accountId, request);
    if (signed?.statement.kind === "delegation")
      await this.delegations.accept(accountId, id, signed, request.prior);
    return signed;
  }

  async result(orgId: string, accountId: string, id: string): Promise<SignedApproval | null> {
    const request = await this.read(requestKey(orgId, accountId, id));
    const signed = request && (await this.verifiedResult(orgId, accountId, request));
    if (!signed) return null;
    // A verified response can outlive replacement or revocation in Redis. Callers
    // consuming the answer must not recover the superseded authority.
    if (signed.statement.kind === "delegation") {
      const current = await this.kdb.db
        .selectFrom("device_delegations")
        .select("id")
        .where("org_id", "=", orgId)
        .where("device_id", "=", signed.statement.deviceId)
        .where("account_id", "=", accountId)
        .where("id", "=", id)
        .where("revoked_at", "is", null)
        .where("expires_at", ">", new Date())
        .executeTakeFirst();
      if (!current) return null;
    }
    return signed;
  }
  private async verifiedResult(orgId: string, accountId: string, request: PendingRequest) {
    if (!request.approval || !(await this.approvalRequestExists(orgId, accountId, request)))
      return null;
    const { deviceId } = request.statement;
    const device = await this.device(orgId, accountId, deviceId);
    const machine = await this.machine(orgId, deviceId);
    if (
      device.logged_out_at ||
      machine?.id !== request.machineId ||
      machine.epoch !== request.epoch
    )
      return null;
    const keys = await this.keys(orgId, accountId, machine.pinned_keys);
    return keys.some(({ key }) => key.keyId === request.approval?.keyId) ? request.approval : null;
  }

  @Transactional()
  private async accept(
    orgId: string,
    accountId: string,
    request: PendingRequest,
    approval: SignedApproval,
  ) {
    const expected = request.statement;
    const { deviceId } = expected;
    const device = await this.device(orgId, accountId, deviceId, true);
    const machine = await this.machine(orgId, deviceId);
    if (
      device.logged_out_at ||
      !machine?.epoch ||
      !machine.pinned_keys?.length ||
      machine.id !== request.machineId ||
      machine.epoch !== request.epoch
    )
      throw unavailable();
    if (expected.kind === "machine-consent") {
      const consent = machine.consent as MachineConsent | null;
      const body = parseMachineConsentSubject(expected.subject);
      const state =
        "switch" in body && body.switch === "outside-sandbox"
          ? consent?.outsideSandbox
          : consent?.hostServices;
      if (
        !request.reason ||
        !OFFERABLE_REASONS.has(request.reason) ||
        (state !== "off" && state !== "on")
      )
        throw unavailable();
    }
    if (request.approval) {
      if (isDeepStrictEqual(request.approval, approval)) return null;
      return this.auditRefusal(orgId, accountId, deviceId, expected.kind, "replayed");
    }
    if ((request.answerBy ?? expected.expiresAt) <= Date.now()) return "expired";
    if ((await statementDigestId(expected)) !== (await statementDigestId(approval.statement)))
      return this.auditRefusal(orgId, accountId, deviceId, expected.kind, "bad_signature");
    const binding: ExpectedSubject =
      expected.kind === "delegation"
        ? { kind: "delegation" }
        : { kind: expected.kind, subject: expected.subject, lifetime: expected.lifetime };
    const reason = await this.verify(
      orgId,
      accountId,
      deviceId,
      machine.pinned_keys,
      binding,
      approval,
      machine.epoch,
    );
    if (reason !== null) return reason;
    if (expected.kind === "delegation" && !request.approvalId)
      await this.delegations.accept(accountId, request.id, approval, request.prior);
    if (
      isDeferredStatement(expected) &&
      !(await this.recordExists(orgId, deviceId, approval, "remember"))
    ) {
      await this.ops.owe(orgId, deviceId, { type: "remember", approval });
    }
    if (request.renewProject) {
      await this.renewProject(orgId, accountId, request, approval);
      if (expected.conversationId) {
        const conversationId = expected.conversationId;
        const [event] = await this.events.appendIn(conversationId, [
          {
            type: "project_signature_completed",
            payload: { signingRequestId: request.id },
            idemKey: `project-signature-completed:${request.id}`,
          },
        ]);
        if (event) afterCommit(() => this.events.notify(conversationId, event.seq));
      }
    }
    if ((expected.kind === "host-call" || expected.kind === "host-service") && !request.approvalId)
      await audit(this.kdb.db, {
        orgId,
        actorAccountId: accountId,
        action: "device.approval_signed",
        target: deviceId,
        detail: {
          kind: expected.kind,
          service: expected.service,
          keyId: approval.keyId,
          signingRequestId: request.id,
        },
      });
    if (expected.kind === "machine-consent") {
      if (!(await this.recordExists(orgId, deviceId, approval))) {
        await this.ops.owe(
          orgId,
          deviceId,
          { type: "record", approval },
          request.hostRetry === undefined ? undefined : request.id,
        );
        await audit(this.kdb.db, {
          orgId,
          actorAccountId: accountId,
          action: "device.machine_consent_signed",
          target: deviceId,
          detail: { deviceId, subject: expected.subject, keyId: approval.keyId },
        });
      }
      if (expected.conversationId) {
        const conversationId = expected.conversationId;
        const [event] = await this.events.appendIn(conversationId, [
          {
            type: "machine_consent_signed",
            payload: { signingRequestId: request.id },
            idemKey: `machine-consent-signed:${request.id}`,
          },
        ]);
        if (event) afterCommit(() => this.events.notify(conversationId, event.seq));
      }
    }
    return null;
  }

  @Transactional({ propagation: "mandatory" })
  private async renewProject(
    orgId: string,
    accountId: string,
    request: PendingRequest,
    approval: SignedApproval,
  ): Promise<void> {
    const { deviceId, subject: path } = request.statement;
    const { projectName } = request;
    if (!projectName) throw new Error("Project renewal needs a project name");
    const subject = { orgId, deviceId };
    await this.ceilings.lock(subject, "device");
    const existing = await this.kdb.db
      .selectFrom("device_projects")
      .select("signature")
      .where("device_id", "=", deviceId)
      .where("name", "=", projectName)
      .where("path", "=", path)
      .executeTakeFirst();
    if (!existing) return;
    const state = await projectSignatureState(this.kdb.db, {
      orgId,
      deviceId,
      path,
      signature: existing.signature,
      epoch: approval.statement.keysEpoch,
    });
    if (state === "pending" || state === "applied") return;
    const project = await this.kdb.db
      .updateTable("device_projects")
      .set({ signature: JSON.stringify(approval) })
      .where("device_id", "=", deviceId)
      .where("name", "=", projectName)
      .where("path", "=", path)
      .returning("name")
      .executeTakeFirst();
    if (!project) return;
    await this.kdb.db
      .updateTable("device_projects")
      .set({ signature: JSON.stringify(approval) })
      .where("device_id", "=", deviceId)
      .where("path", "=", path)
      .where("name", "!=", projectName)
      .execute();
    await this.ops.owe(orgId, deviceId, { type: "record", approval });
    await this.ceilings.publishLocked(subject, "device", false);
    await audit(this.kdb.db, {
      actorAccountId: accountId,
      orgId,
      action: "device.approval_signed",
      target: deviceId,
      detail: { kind: "directory", project: project.name, keyId: approval.keyId },
    });
  }

  @Transactional()
  async removeMachineConsent(
    orgId: string,
    accountId: string,
    deviceId: string,
    approval: SignedApproval,
  ) {
    const device = await this.device(orgId, accountId, deviceId, true);
    const machine = await this.machine(orgId, deviceId);
    if (device.logged_out_at || !machine?.epoch) throw unavailable();
    const reason = await this.verify(
      orgId,
      accountId,
      deviceId,
      machine.pinned_keys,
      { kind: "machine-consent-remove", subject: approval.statement.subject, lifetime: "device" },
      approval,
      machine.epoch,
    );
    if (reason === null && !(await this.recordExists(orgId, deviceId, approval))) {
      await this.ops.owe(orgId, deviceId, { type: "record", approval });
      await audit(this.kdb.db, {
        orgId,
        actorAccountId: accountId,
        action: "device.machine_consent_removed",
        target: deviceId,
        detail: { deviceId, subject: approval.statement.subject, keyId: approval.keyId },
      });
    }
    return reason;
  }

  async machineConsents(orgId: string, accountId: string, deviceId: string) {
    const device = await this.device(orgId, accountId, deviceId);
    const machine = await this.machine(orgId, deviceId);
    const consent = device.logged_out_at
      ? null
      : ((machine?.consent ?? null) as MachineConsent | null);
    const keysEpoch = device.logged_out_at ? null : (machine?.epoch ?? null);
    // Consent reports carry no signer. Only attribute matching, acknowledged records
    // from this enrollment. A later removal supersedes all earlier starts of a service.
    const subjects = new Map<string, string>();
    if (consent && keysEpoch) {
      const records = await this.kdb.db
        .selectFrom("device_signed_ops")
        .select([
          sql<string>`payload #>> '{approval,statement,subject}'`.as("subject"),
          sql<string>`payload #>> '{approval,statement,kind}'`.as("kind"),
        ])
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("acked_at", "is not", null)
        .where(
          sql<boolean>`payload #>> '{approval,statement,keysEpoch}' = ${keysEpoch} and payload #>> '{approval,statement,kind}' in ('machine-consent','machine-consent-remove')`,
        )
        .orderBy("seq")
        .execute();
      for (const { subject, kind } of records) {
        const q = parseMachineConsentSubject(subject);
        const key = "service" in q ? `service:${q.service}` : q.switch;
        subjects.delete(key);
        if (kind === "machine-consent-remove") continue;
        if (
          "switch" in q &&
          (q.switch === "outside-sandbox" ? consent.outsideSandbox : consent.hostServices) !== "on"
        )
          continue;
        if (
          "service" in q &&
          (consent.hostServices !== "on" ||
            !consent.services.some((s) => s.id === q.service && s.digest === q.digest))
        )
          continue;
        subjects.set(key, subject);
      }
    }
    return {
      consent,
      keysEpoch,
      signedSubjects: [...subjects.values()],
      keys: device.logged_out_at ? [] : mirroredSigningKeys(machine?.pinned_keys),
    };
  }

  async removeKey(orgId: string, accountId: string, keyId: string, approvals: SignedApproval[]) {
    return this.locks.run(
      `signing-key-remove:${orgId}:${accountId}`,
      { ttlMs: 20_000, waitMs: 5_000 },
      () => this.removeKeyIn(orgId, accountId, keyId, approvals),
    );
  }

  @Transactional()
  private async removeKeyIn(
    orgId: string,
    accountId: string,
    keyId: string,
    approvals: SignedApproval[],
  ) {
    const db = this.kdb.db;
    const devices = await db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where((eb) =>
        eb.or([
          eb.and([eb("owner_account_id", "=", accountId), eb("deleted_at", "is", null)]),
          eb.exists(
            eb
              .selectFrom("device_delegations as g")
              .select("g.id")
              .whereRef("g.device_id", "=", "devices.id")
              .where("g.org_id", "=", orgId)
              .where("g.account_id", "=", accountId)
              .where("g.revoked_at", "is", null)
              .where(sql<boolean>`g.signature->>'keyId' = ${keyId}`),
          ),
        ]),
      )
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    const key = await db
      .selectFrom("account_signing_keys")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("key_id", "=", keyId)
      .forUpdate()
      .executeTakeFirst();
    if (!key) throw new ApiError("not_found", "Signing key not found.");
    if (key.revoked_at !== null) return null;
    const fingerprint = await keyFingerprint(key.public_key_spki);
    const machines = await db
      .selectFrom("device_machines")
      .select(["device_id", "pinned_keys", "keys_revision"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("revoked_at", "is", null)
      .where("device_id", "in", devices.length ? devices.map((device) => device.id) : [""])
      .execute();
    const affected = machines.filter((m) =>
      mirroredSigningKeys(m.pinned_keys).some(
        (pin) => pin.keyId === keyId && pin.fingerprint === fingerprint,
      ),
    );
    const byDevice = new Map(affected.map((machine) => [machine.device_id, machine]));
    const supplied = new Set(approvals.map((approval) => approval.statement.deviceId));
    const missing = () =>
      new ApiError(
        "signature_required",
        "Sign one key removal on each device that pinned this key.",
        [{ deviceIds: [...byDevice.keys()] }],
      );
    if (affected.length !== approvals.length || supplied.size !== approvals.length) throw missing();
    const counters = new Map<string, number>();
    for (const approval of approvals) {
      const m = byDevice.get(approval.statement.deviceId);
      if (!m) throw missing();
      if (approval.keyId === keyId)
        return this.auditRefusal(orgId, accountId, m.device_id, "key-remove", "unknown_key");
      const reason = await this.verify(
        orgId,
        accountId,
        m.device_id,
        m.pinned_keys,
        { kind: "key-remove", subject: keyId, lifetime: "device" },
        approval,
        m.keys_revision?.epoch ?? "",
        counters,
      );
      if (reason !== null) return reason;
    }
    for (const [key, count] of counters) await this.storeCounter(orgId, accountId, key, count);
    // Removing a key can affect several devices. Their common authority lock fences
    // admission while the revocation and each exact command stop are recorded.
    await this.ceilings.lock({ orgId }, "org");
    const revokedDevices = await this.ops.revokeKeyDelegations(orgId, accountId, keyId);
    await this.ceilings.revokeDeviceCommandsLocked(orgId, revokedDevices);
    for (const approval of approvals)
      await this.ops.owe(orgId, approval.statement.deviceId, { type: "record", approval });
    await db
      .updateTable("account_signing_keys")
      .set({ revoked_at: new Date() })
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("key_id", "=", keyId)
      .execute();
    await audit(db, {
      orgId,
      actorAccountId: accountId,
      action: "device.key_removed",
      target: keyId,
      detail: {
        keyId,
        clientName: key.client_name,
        fingerprint,
      },
    });
    return null;
  }

  private async encodeHostRetry(retry: HostRetrySnapshot): Promise<string> {
    const capacity = await this.relay.capacity(retry.deviceId);
    if (capacity === null) return "";
    const limit =
      Math.min(capacity.maxFrameBytes, this.config.get().devices.dialIn.maxFrameBytes) -
      SERVICE_FRAME_OVERHEAD_BYTES;
    const encoded = JSON.stringify(retry);
    return Buffer.byteLength(encoded) <= limit ? encoded : "";
  }

  /** Resolves the spec reference of an acknowledged host consent against its enrollment. */
  async hostRetry(orgId: string, deviceId: string, accountId: string, id: string) {
    const raw = await this.redis.get(hostRetryKey(requestKey(orgId, accountId, id)));
    if (raw === null) return null;
    const snapshot = JSON.parse(raw) as HostRetrySnapshot;
    if (snapshot.deviceId !== deviceId) return null;
    const device = await this.device(orgId, accountId, deviceId);
    const machine = await this.machine(orgId, deviceId);
    if (
      device.logged_out_at ||
      machine?.id !== snapshot.machineId ||
      machine.epoch !== snapshot.epoch
    )
      return null;
    return snapshot;
  }

  private async approvalRequestExists(
    orgId: string,
    accountId: string,
    request: PendingRequest,
    pendingOnly = false,
  ) {
    if (!request.approvalId) return true;
    const row = await this.kdb.db
      .selectFrom("approvals")
      .select("id")
      .where("id", "=", request.approvalId)
      .where("org_id", "=", orgId)
      .where("requested_for", "=", accountId)
      .where((eb) =>
        eb.or([
          ...(pendingOnly ? [] : [eb("status", "=", "approved")]),
          eb.and([eb("status", "=", "pending"), eb("expires_at", ">", new Date())]),
        ]),
      )
      .executeTakeFirst();
    return row !== undefined;
  }

  private async read(key: string): Promise<PendingRequest | null> {
    const raw = await this.redis.get(key);
    return raw === null ? null : (JSON.parse(raw) as PendingRequest);
  }

  private async device(orgId: string, accountId: string, deviceId: string, lock = false) {
    const query = this.kdb.db
      .selectFrom("devices")
      .select("logged_out_at")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .where("owner_account_id", "=", accountId)
      .where("owner_kind", "=", "personal")
      .where("deleted_at", "is", null);
    const row = await (lock ? query.forNoKeyUpdate() : query).executeTakeFirst();
    if (!row) throw new ApiError("device.not_found", "The device is unavailable.");
    return row;
  }

  private machine(orgId: string, deviceId: string) {
    return this.kdb.db
      .selectFrom("device_machines")
      .select([
        "id",
        "pinned_keys",
        "consent",
        "keys_revision",
        sql<string | null>`keys_revision->>'epoch'`.as("epoch"),
      ])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
  }

  private async keys(orgId: string, accountId: string, pinned: unknown, lock = false) {
    const pins = new Map(mirroredSigningKeys(pinned).map((pin) => [pin.keyId, pin.fingerprint]));
    if (pins.size === 0) return [];
    const query = liveSigningKeys(this.kdb.db, orgId, accountId)
      .where("key_id", "in", [...pins.keys()])
      .orderBy("key_id");
    const keys = await (lock ? query.forUpdate() : query).execute();
    const candidates: { key: PinnedKey; credentialId: string | null }[] = [];
    for (const row of keys)
      if (pins.get(row.key_id) === (await keyFingerprint(row.public_key_spki)))
        candidates.push({ key: pinnedSigningKey(row), credentialId: row.credential_id });
    return candidates;
  }

  private async verify(
    orgId: string,
    accountId: string,
    deviceId: string,
    pinned: unknown,
    expect: ExpectedSubject,
    approval: SignedApproval,
    /** The machine's mirrored keys epoch: a statement of another enrollment is refused. */
    keysEpoch: string,
    counters?: Map<string, number>,
  ): Promise<string | null> {
    const keys = await this.keys(orgId, accountId, pinned, true);
    if (keys.length === 0) throw unavailable();
    const signing = keys.find(({ key }) => key.keyId === approval.keyId);
    const url = signingOrigin(this.config);
    const result = await verifySignedApproval(approval, {
      keys:
        signing &&
        (approval.signature.type !== "webauthn" ||
          signing.credentialId === approval.signature.credentialId)
          ? [
              {
                ...signing.key,
                signCount: counters?.get(signing.key.keyId) ?? signing.key.signCount,
              },
            ]
          : [],
      origin: url.origin,
      rpId: url.hostname,
      orgId,
      deviceId,
      expect,
      now: Date.now(),
      keysEpoch,
    });
    if (!result.valid)
      return this.auditRefusal(orgId, accountId, deviceId, approval.statement.kind, result.reason);
    if (counters) counters.set(result.keyId, result.newSignCount);
    else await this.storeCounter(orgId, accountId, result.keyId, result.newSignCount);
    return null;
  }

  private storeCounter(orgId: string, accountId: string, keyId: string, signCount: number) {
    return this.kdb.db
      .updateTable("account_signing_keys")
      .set({ sign_count: signCount })
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("key_id", "=", keyId)
      .execute();
  }

  private async recordExists(
    orgId: string,
    deviceId: string,
    approval: SignedApproval,
    kind: "record" | "remember" = "record",
  ) {
    const row = await this.kdb.db
      .selectFrom("device_signed_ops")
      .select("seq")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("kind", "=", kind)
      .where(
        sql<boolean>`payload @> ${JSON.stringify({ approval: { statement: approval.statement } })}::jsonb`,
      )
      .executeTakeFirst();
    return row !== undefined;
  }

  private async auditRefusal(
    orgId: string,
    accountId: string,
    deviceId: string,
    kind: string,
    reason: string,
  ) {
    await audit(this.kdb.db, {
      orgId,
      actorAccountId: accountId,
      action: "device.signature_refused",
      target: deviceId,
      detail: { deviceId, kind, reason },
    });
    return reason;
  }
}

export { refused as signingRefusal };
