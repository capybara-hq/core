import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { isDeepStrictEqual } from "node:util";
import {
  DEVICE_CLOSE_PROVIDER_OFF,
  type DebtChallenge,
  type DebtReceipt,
  DeviceOfflineError,
  type DeviceStream,
  DIAL_IN_PROTOCOL_RE,
  type DialInConnectionInfo,
  type DialInKernelFrame,
  type DialInMachineFrame,
  DialInStreamElsewhereError,
  decodeDialInStreamData,
  type ExtensionContext,
  type MachineConsent,
  parseDialInKernelFrame,
  parseDialInMachineFrame,
  parseMachineConsent,
  type ServiceNetworkAccess,
} from "@capybara-hq/plugin-sdk";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  type DeviceBodies,
  parseDeviceFrame,
  parseOpResult,
} from "@capybara-hq/plugin-sdk/device-protocol";
import type { WebSocket } from "@fastify/websocket";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { z } from "zod";
import type { Keyring } from "../ctx/secrets.js";
import type { DeviceProviderOffNotice } from "../device-access/host-service-stop.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope, withoutOrgScope } from "../infra/database/org-scope.js";
import { type LeaseHandle, LockService } from "../infra/lock/lock.service.js";
import { KERNEL_BUS, KERNEL_LOGGER, KEYRING, REDIS } from "../infra/tokens.js";
import type { KernelIsolationTestSeams } from "../lifecycle/tokens.js";
import type { KernelLogger } from "../log.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { DialInAccess } from "./access.js";
import { verifyAdmission } from "./admission-mac.js";
import {
  CallbackBytes,
  CallbackQueue,
  HELLO_TIMEOUT_MS,
  MAX_EVENTS_IN_FLIGHT,
} from "./callback-limits.js";
import { DeviceSettingsPush } from "./device-settings.js";
import {
  cleanupBody,
  decodeIsolated,
  dispatchTarget,
  encodeIsolated,
  type IsolatedItem,
  type IsolatedPin,
  isolatedFrame,
  isolatedKeys,
  type RequestFrame,
  sameSocket,
  stagedLaunchFits,
  storedResult,
  TRANSPORT_BOUND_MS,
  timedBody,
  timedFrame,
  transitClock,
  wireFrameOf,
} from "./envelope.js";
import { DialInHandlers, type DialInServing, type DialInUnavailable } from "./handlers.js";
import { type ConnectedCallbacks, isolatedConnections } from "./isolated-connections.js";
import {
  DEVICE_TAKEN_PREFIX,
  deviceHolderAddrKey,
  deviceLeaseKey,
  deviceReqKey,
  deviceReqTopic,
  deviceResKey,
  deviceResTopic,
  deviceRevokedTopic,
  deviceStreamCheckTopic,
  deviceTakenKey,
  deviceTakeoverTopic,
  deviceTransportKey,
} from "./keys.js";
import { MachineConsents } from "./machine-consent.js";
import { DialInMachines, type MachineIdentity, type MachineRevokedMessage } from "./machines.js";
import {
  isWorkOp,
  onceApprovalOf,
  onceContext,
  onceMarkerKey,
  onceMarkerValue,
} from "./once-approval.js";
import {
  type AdmittedIsolated,
  answerMarginMs,
  isolatedCommand,
  isolatedFacts,
  isolatedOwner,
  isolatedRefuse,
  LIST_TTL_MARGIN_MS,
  leaseDigest,
  releaseStoppedExecs,
  requireDeviceFixture,
} from "./relay.js";
import { DEVICES_STOP_MS } from "./stop-budget.js";
import { DialInStreams, isStreamFrame, STREAM_OPEN_TIMEOUT_MS } from "./streams.js";

export { HELLO_TIMEOUT_MS, MAX_EVENTS_IN_FLIGHT };

/** WebSocket close codes the gateway uses (the program reads 4002, 4003 and 4004). */
export const DEVICE_CLOSE = {
  /** The kernel is shutting down: reconnect (another gateway replica takes over). */
  shutdown: 1001,
  /** A frame larger than `devices.dialIn.maxFrameBytes` (sent by the route, `dial-in/routes.ts`). */
  tooBig: 1009,
  /** The kernel failed (e.g. the database): reconnect. */
  internal: 1011,
  /** The lease was lost (renewal kept failing or the key was taken): reconnect. */
  leaseLost: 4001,
  /** A newer connection of the device took over: the program exits. */
  replaced: 4002,
  /** The machine's credential was revoked: the program exits. */
  revoked: 4003,
  /**
   * The device's provider is switched off for its org or the deployment
   * (`DEVICE_CLOSE_PROVIDER_OFF`): the program must stop every host service (their stops are
   * owed) and keep reconnecting with backoff, without exiting, to confirm the owed stops later.
   */
  providerOff: DEVICE_CLOSE_PROVIDER_OFF,
  /**
   * No valid `hello` first, a frame that is no valid envelope or does not fit the negotiated
   * capacity, or the provider refused the hello (the reason carries its code).
   */
  protocol: 4400,
  /** The lease could not be claimed in time: reconnect. */
  claimTimeout: 4409,
} as const;

/** How often a connection is pinged; two pings without a pong close it. */
export const PING_INTERVAL_MS = 20_000;
/** How long a new connection retries the lease after asking the holder to let go. */
export const CLAIM_TIMEOUT_MS = 5_000;
/** The pause between two tries at the lease while claiming. */
export const CLAIM_RETRY_MS = 250;
/** Traffic marks the machine seen at most this often per connection (the row has its own gate). */
const TOUCH_EVERY_MS = 30_000;
/**
 * Consecutive failed capacity publications on ping after which a connection closes (its
 * transport key lives three pings, so two misses still leave it readable).
 */
const MAX_PUBLISH_FAILURES = 3;
/** One replay batch including the active transaction. The device retains unacknowledged reports. */
const MAX_ACCESS_IN_FLIGHT = 32;
/** How often a held connection re-checks its credential (membership, org, device). */
const REAUTH_EVERY_MS = 60_000;

/**
 * Puts a frame the holder popped but could not send back at the head of the list, keeping the
 * list's TTL at least `ARGV[2]` ms (the list never exists without one).
 */
const PUT_BACK = `
redis.call('LPUSH', KEYS[1], ARGV[1])
if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[2]) then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 1
`;

/**
 * Pops the next frame of the request list (`KEYS[1]`) and, when it is a `req`, marks it taken in
 * the same step: `<ARGV[1]><id>` → the device id `ARGV[2]`, for the reconnect grace
 * `ARGV[3]` ms plus the request's deadline plus the margin `ARGV[4]` ms (ruling R20). Returns the
 * frame, or false when the list is empty. A frame that is not JSON is returned as is (the caller
 * drops it). The taken key cannot be declared in KEYS (its id is known only after the pop): like
 * the rest of the kernel, this assumes a single-node Valkey / Redis, not a cluster.
 */
const TAKE = `
local raw = redis.call('LPOP', KEYS[1])
if not raw then return false end
local ok, f = pcall(cjson.decode, raw)
if ok and type(f) == 'table' and f.type == 'req' and type(f.id) == 'string'
  and type(f.deadlineMs) == 'number' and f.deadlineMs > 0 then
  local ttl = tonumber(ARGV[3]) + math.ceil(f.deadlineMs) + tonumber(ARGV[4])
  redis.call('SET', ARGV[1] .. f.id, ARGV[2], 'PX', ttl)
end
return raw
`;

/**
 * Accepts a result (ruling R20): only when its request is marked taken (`KEYS[1]`) for the
 * device `ARGV[1]`. Stores the frame `ARGV[2]` under `KEYS[2]` for what is left of the taken
 * mark's TTL (the caller's whole window, also after a reconnect) and clears the mark. Returns 1
 * when stored, 0 otherwise.
 */
const ACCEPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
local ttl = redis.call('PTTL', KEYS[1])
if ttl <= 0 then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ttl)
redis.call('DEL', KEYS[1])
return 1
`;

/**
 * Writes the holder record `ARGV[2]` (`{ token, address }`) under `KEYS[2]` for `ARGV[3]` ms, only
 * while the lease `KEYS[1]` is held by the token `ARGV[1]` (a connection that lost its lease never
 * overwrites its successor's address). Returns 1 when written.
 */
const WRITE_ADDR = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
return 1
`;

/**
 * Reads the lease `KEYS[1]` and the holder record `KEYS[2]` in one step: the record's address
 * only when its token is the current lease's (an expired lease or a takeover whose holder has not
 * written its address yet answers nothing, never a gone or replaced replica's address).
 */
const READ_ADDR = `
local holder = redis.call('GET', KEYS[1])
if not holder then return false end
local raw = redis.call('GET', KEYS[2])
if not raw then return false end
local ok, rec = pcall(cjson.decode, raw)
if not ok or type(rec) ~= 'table' or rec.token ~= holder or type(rec.address) ~= 'string' then
  return false
end
return rec.address
`;

/**
 * Deletes the holder's address `KEYS[2]` once the lease `KEYS[1]` is free or still the token
 * `ARGV[1]`'s: a successor that already claimed the lease keeps the address it writes.
 */
const DELETE_ADDR = `
local holder = redis.call('GET', KEYS[1])
if holder and holder ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[2])
`;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A WebSocket close reason is at most 123 UTF-8 bytes. */
const closeReason = (text: string): string => {
  let out = text;
  while (Buffer.byteLength(out) > 123) out = out.slice(0, -1);
  return out;
};

async function withinDeviceLimit(
  redis: Redis,
  bucket: string,
  deviceId: string,
  limit: number,
): Promise<boolean> {
  const count = await redis.eval(
    `local n = redis.call("INCR", KEYS[1])
     if n == 1 then redis.call("PEXPIRE", KEYS[1], 60000) end
     return n`,
    1,
    `capk:device-rate:${bucket}:${deviceId}`,
  );
  return Number(count) <= limit;
}

/** A host service event body (`{ op: "service.event", … }`), which the device sends again. */
const isServiceEvent = (body: unknown): boolean =>
  typeof body === "object" && body !== null && (body as { op?: unknown }).op === "service.event";

/** Reports the kernel mirrors or audits before forwarding the device event. */
const isMachineSecurityEvent = (body: unknown): boolean =>
  typeof body === "object" &&
  body !== null &&
  [
    "consent",
    "containment",
    "keys",
    "signature.refused",
    "service.network.access",
    "service.network.access.ack",
  ].includes(String((body as { type?: unknown }).type));

/**
 * The machine's consent in a hello body: required by the device protocol
 * (`DEVICE_DIAL_IN_PROTOCOL`), read when present for another dial-in protocol (every dial-in device
 * has an owner); parsed strictly, a `TypeError` naming the field otherwise.
 */
function helloConsent(protocol: string, body: unknown): MachineConsent | undefined {
  const value =
    typeof body === "object" && body !== null ? (body as { consent?: unknown }).consent : undefined;
  if (value === undefined) {
    if (protocol === DEVICE_DIAL_IN_PROTOCOL) throw new TypeError("consent is required");
    return undefined;
  }
  return parseMachineConsent(value);
}

/** Why a provider's `onClose` is called. */
type CloseReason = "offline" | "replaced" | "revoked" | "deleted";

type State = "hello" | "claiming" | "holding" | "closed";

/**
 * One machine connection on this replica. Its state (the socket, the lease handle, the requests
 * it forwarded) is the socket's own and lives exactly as long as the socket.
 */
class DeviceConnection {
  private readonly fixture: { db: KernelDb; signal: AbortSignal } | undefined;
  readonly token = randomUUID();
  state: State = "hello";
  private lease: LeaseHandle | undefined;
  private readonly unsubscribes: (() => Promise<void>)[] = [];
  private helloTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private missedPongs = 0;
  private lastTouch = 0;
  private lastAuth = Date.now();
  /** The drains (and the close after a revocation) run one after another. */
  private chain: Promise<void> = Promise.resolve();
  /** Resolves once the lease is handed back (or was never held). */
  private released: Promise<void> | undefined;
  /** Private socket observations never wait on the provider or block consent. */
  private accessWrites: Promise<void> = Promise.resolve();
  private accessInFlight = 0;
  /** The hello's handling, then each provider event's, one after another (never rejects). */
  private handled: Promise<void> = Promise.resolve();
  /** Aborted when the connection closes: the provider's `onHello` stops waiting. */
  private readonly ended = new AbortController();
  /** The provider whose `onHello` accepted this connection: it gets `onClose`. */
  private isolated?: ConnectedCallbacks;
  private callbackQueue?: CallbackQueue;
  private deferredReports = 0;
  private async deliverCallback(text: string, recorded: boolean) {
    if (this.state !== "holding") return;
    const frame = parseDialInMachineFrame(text, this.effectiveCap ?? 0);
    if (frame.type !== "event") throw new Error("Expected event");
    return this.dispatchEvent(
      frame.body,
      isMachineSecurityEvent(frame.body) ? parseDeviceFrame(frame.body, "event") : undefined,
      recorded,
    );
  }
  private accepted: DialInServing | undefined;
  /** `event` frames received and not yet handled ({@link MAX_EVENTS_IN_FLIGHT}). */
  private eventsInFlight = 0;
  /** A host service event beyond the cap was dropped and logged (once per connection). */
  private serviceEventDropWarned = false;
  /** The consent writes running ({@link whileHolding}); the lease is released after them. */
  private consentWrites: Promise<void> = Promise.resolve();
  /** Why the connection closed, for the provider's `onClose` (offline unless set). */
  private closeReason: CloseReason = "offline";
  /** {@link closeProviderOff} began (it owes and closes once). */
  private closingProviderOff = false;

  constructor(
    private readonly gw: DialInGateway,
    private readonly socket: WebSocket,
    readonly identity: MachineIdentity,
    private readonly credential: string,
    /** The protocol the route admitted (the serving provider's `permissions.dialIn.protocol`). */
    private readonly protocol: string,
    /** The local port the socket arrived on (the holder address's default port when unset). */
    private readonly localPort: number | undefined,
    /** The device's provider when the route admitted it (a device keeps its provider for life). */
    readonly provider: string,
  ) {
    this.fixture =
      protocol === DEVICE_DIAL_IN_PROTOCOL && provider === "device-local"
        ? gw.isolatedFixture?.()
        : undefined;
    this.streams = new DialInStreams(
      identity.deviceId,
      {
        send: (frame) => {
          if (this.state === "closed" || this.socket.readyState !== this.socket.OPEN) return false;
          // a Uint8Array goes as a binary message: only binary stream-data, once agreed
          this.socket.send(frame);
          return true;
        },
        maxFrameBytes: () => this.effectiveCap ?? 0,
        binaryStreamData: () => this.binaryStreamData,
      },
      () => this.gw.streamOpenTimeoutMs,
    );
  }

  /** This connection's streams (the socket's own state, ended with it). */
  private readonly streams: DialInStreams;

  /**
   * The id a connection fences requests and results with (sent to the machine in `ready`).
   * Random and separate from the lease token, which stays internal to the kernel.
   */
  readonly connectionId = randomUUID();
  /** The negotiated capacity: the smaller of the machine's and the kernel's frame limits. */
  private effectiveCap: number | undefined;
  /** The hello offered binary `stream-data` (the ready agrees): both sides send it binary. */
  private binaryStreamData = false;
  /** The program run the hello named (`programRunId`), published with the capacity. */
  private programRunId: string | undefined;
  private ready = false;
  private debtReceipt: ((frame: DebtReceipt) => void) | undefined;
  private receipt: ((frame: Extract<DialInMachineFrame, { type: "settled" }>) => void) | undefined;
  private readonly probes = new Map<string, { pong: () => void; cancel: () => void }>();

  // Socket-local only. A new lease holder always rechecks persisted stop debt.
  private draining = true;
  private async generation(cleanup: boolean, body?: unknown) {
    if (this.state !== "holding") return undefined;
    let target: ReturnType<typeof dispatchTarget>;
    try {
      target = dispatchTarget(body);
    } catch {
      // Malformed targets cannot authorize a request or a stream.
      return undefined;
    }
    const generation = await this.gw.machines.dispatchGeneration(
      this.identity,
      this.credential,
      cleanup,
      this.draining,
      target,
    );
    if (!generation || !(await this.ownsLease())) return;
    if (!cleanup && !target.network && this.draining) {
      this.draining = false;
      // Clear the display hint without adding a yield between the lease check and send.
      // The regular ping also refreshes it if this publication fails.
      if (this.ready) void this.publishCapacity().catch(() => {});
    }
    return generation;
  }

  private async current(cleanup: boolean, body?: unknown) {
    return (await this.generation(cleanup, body)) !== undefined;
  }

  private async ownsLease() {
    return (
      (await this.gw.redis.get(deviceLeaseKey(this.deviceId))) === this.token &&
      this.state === "holding" &&
      !this.lease?.lost.aborted &&
      this.socket.readyState === this.socket.OPEN
    );
  }

  /** One waiter per socket. A stale response cannot consume the next origin's attempt. */
  private waitForDebt(challenge: DebtChallenge, text: string, ms: number) {
    return new Promise<DebtReceipt | undefined>((resolve, reject) => {
      const finish = (receipt?: DebtReceipt) => {
        clearTimeout(timer);
        this.ended.signal.removeEventListener("abort", abort);
        this.debtReceipt = undefined;
        resolve(receipt);
      };
      const abort = () => finish();
      const timer = setTimeout(abort, ms);
      this.ended.signal.addEventListener("abort", abort, { once: true });
      this.debtReceipt = (receipt) => {
        if (receipt.machineId === challenge.machineId && receipt.attempt === challenge.attempt)
          finish(receipt);
      };
      try {
        this.socket.send(text);
      } catch (error) {
        reject(error);
        abort();
      }
    });
  }

  /** Detached enrollment work is not a legacy admission gate. An unproven exit remains owed. */
  private async reconcileDebt(program: Extract<DialInMachineFrame, { type: "hello" }>["program"]) {
    const { debtOrigins, bootId, debtCommitment } = program;
    const cap = this.effectiveCap;
    if (
      this.protocol !== DEVICE_DIAL_IN_PROTOCOL ||
      !cap ||
      !debtCommitment ||
      !debtOrigins?.length ||
      !bootId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bootId)
    )
      return;
    const start = performance.now(),
      wall = Date.now();
    const remaining = () => {
      const elapsed = performance.now() - start,
        delta = Date.now() - wall;
      if (delta < 0 || elapsed < 0 || Math.abs(delta - elapsed) > 1000) return 0;
      return Math.min(15000, this.gw.settlementTimeoutMs) - Math.max(delta, elapsed);
    };
    const live = async () =>
      (await this.ownsLease()) && remaining() > 0 && !this.ended.signal.aborted;
    for (const original of debtOrigins) {
      if (original === this.identity.machineId) continue;
      if (!(await live())) return;
      try {
        const snapshot = await this.gw.machines.challengeDebt(
          this.identity,
          this.credential,
          original,
          bootId,
          cap,
          live,
        );
        if (!snapshot) continue;
        if ("type" in snapshot) {
          await this.sendDebtCompletion(snapshot, cap, remaining);
          continue;
        }
        const { challenge } = snapshot;
        const text = JSON.stringify(challenge);
        parseDialInKernelFrame(text, Math.min(cap, this.gw.maxFrameBytes()));
        if (!(await live())) return;
        const receipt = await this.waitForDebt(challenge, text, remaining());
        if (!receipt || !(await live())) return;
        const final = await this.gw.machines.acceptDebt(
          this.identity,
          this.credential,
          snapshot,
          receipt,
          live,
        );
        if (final && receipt.ok) {
          const complete: DialInKernelFrame = {
            type: "debt.complete",
            attempt: challenge.attempt,
            machineId: original,
            newMachineId: this.identity.machineId,
          };
          await this.sendDebtCompletion(complete, cap, remaining);
        }
      } catch {
        // The worker and owner can still settle an outstanding debt. Do not log proof material.
        this.gw.log.warn("Enrollment settlement unavailable", { deviceId: this.deviceId });
        return;
      }
    }
  }

  /** Fresh and replayed completion both require the same live replacement. */
  private async sendDebtCompletion(
    frame: Extract<DialInKernelFrame, { type: "debt.complete" }>,
    cap: number,
    remaining: () => number,
  ) {
    if (frame.newMachineId !== this.identity.machineId || !(await this.current(true))) return;
    const raw = JSON.stringify(frame);
    if (remaining() > 0 && Buffer.byteLength(raw) <= Math.min(cap, this.gw.maxFrameBytes()))
      this.socket.send(raw);
  }

  private async settle(bootId: string | undefined): Promise<boolean> {
    const challenge = randomUUID();
    const snapshot = await this.gw.machines.settlement(
      this.identity,
      this.credential,
      challenge,
      () => this.ownsLease(),
    );
    if (!(await this.ownsLease())) return false;
    if (!snapshot) return true;
    if (this.protocol !== DEVICE_DIAL_IN_PROTOCOL) return false;
    const { fence } = snapshot;
    if (
      !bootId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bootId)
    )
      return false;
    // On the original boot nothing settles, but the challenge still asks the machine to stop
    // what it can and to tell its user to restart (host debt alone included).
    const reboot = bootId.toLowerCase() !== snapshot.bootId.toLowerCase();
    const text = JSON.stringify({
      type: "settle",
      fence,
      challenge,
      // A reboot covers the whole locked snapshot, even when the old work
      // cannot fit one frame. Never send a truncated operation challenge.
      evidence: { bootId: snapshot.bootId, operationIds: reboot ? [] : snapshot.operations },
    });
    parseDialInKernelFrame(text, this.effectiveCap ?? 0);
    const timeout = this.gw.settlementTimeoutMs;
    const start = performance.now();
    const wall = Date.now();
    const active = () =>
      performance.now() - start <= timeout && Date.now() >= wall && Date.now() - wall <= timeout;
    type Proof = Extract<DialInMachineFrame, { type: "settled"; ok: true }>;
    const proof = await new Promise<Proof | undefined>((resolve, reject) => {
      const finish = (result?: Proof) => {
        clearTimeout(timer);
        this.ended.signal.removeEventListener("abort", abort);
        this.receipt = undefined;
        resolve(result);
      };
      const abort = () => finish();
      const timer = setTimeout(abort, timeout);
      this.ended.signal.addEventListener("abort", abort, { once: true });
      this.receipt = (frame) =>
        finish(
          frame.ok && frame.fence === fence && frame.challenge === challenge && active()
            ? frame
            : undefined,
        );
      try {
        this.socket.send(text);
      } catch (error) {
        reject(error);
        abort();
      }
    });
    if (!proof || !(await this.ownsLease()) || !active()) return false;
    let complete = false;
    await this.whileHolding(async () => {
      complete = await this.gw.machines.confirmSettlement(
        this.identity,
        this.credential,
        snapshot,
        async () => (await this.ownsLease()) && active() && !this.ended.signal.aborted,
        bootId,
        proof,
      );
    });
    return complete && this.ownsLease();
  }

  /** Consecutive failed capacity publications on ping (this socket's own state). */
  private publishFailures = 0;
  private async publishCapacity(): Promise<void> {
    if (this.effectiveCap === undefined || this.state !== "holding") return;
    if (this.gw.maxFrameBytes() < this.effectiveCap) {
      await this.close(DEVICE_CLOSE.protocol, "Frame capacity changed; reconnect");
      return;
    }
    const ttl = Math.max(this.gw.leaseTtlMs(), this.gw.pingIntervalMs * 3);
    await this.gw.redis.set(
      deviceTransportKey(this.deviceId, this.token),
      JSON.stringify({
        connectionId: this.connectionId,
        machineId: this.identity.machineId,
        maxFrameBytes: this.effectiveCap,
        ...(this.draining && { draining: true }),
        ...(this.fixture && !this.fixture.signal.aborted && { isolatedV1: true }),
        ...(this.programRunId !== undefined && { programRunId: this.programRunId }),
      }),
      "PX",
      ttl,
    );
    await this.writeAddress();
  }

  /**
   * Where other replicas hop a device stream to: the holder record `{ token, address }` next to
   * the lease (written at ready, refreshed with the capacity), read only under that token.
   */
  private async writeAddress(): Promise<void> {
    await this.gw.redis.eval(
      WRITE_ADDR,
      2,
      deviceLeaseKey(this.deviceId),
      deviceHolderAddrKey(this.deviceId),
      this.token,
      JSON.stringify({ token: this.token, address: this.gw.internalAddress(this.localPort) }),
      String(Math.max(this.gw.leaseTtlMs(), this.gw.pingIntervalMs * 3)),
    );
  }

  /** Whether this connection holds its device and sent `ready` (streams may open). */
  get serving(): boolean {
    return this.state === "holding" && this.ready;
  }

  /** Opens a stream to the machine on this socket ({@link DialInStreams.openStream}). */
  async openStream(body: unknown, signal: AbortSignal): Promise<DeviceStream> {
    const generation = await this.inOrg(() => this.generation(false, body));
    if (!this.serving || generation === undefined) throw new DeviceOfflineError(this.deviceId);
    return this.streams.openStream(
      body,
      signal,
      async () => generation === (await this.inOrg(() => this.generation(false, body))),
    );
  }

  get deviceId(): string {
    return this.identity.deviceId;
  }

  /**
   * Runs `fn` in the device's org (RLS spec §5.3: per-event work of a long connection enters the
   * org its credential resolved). Socket listeners run in the emitter's async context, not the
   * one that registered them, so each enters it again.
   */
  private inOrg<T>(fn: () => T): T {
    // never throw inside a socket listener: a device without an org (impossible by the schema)
    // runs unscoped, which fails closed
    const { orgId } = this.identity;
    return orgId ? withOrgScope(orgId, fn) : withoutOrgScope(fn);
  }

  start(): void {
    // the timers armed here keep this scope (timers carry their creator's async context)
    this.inOrg(() => this.arm());
  }

  private arm(): void {
    const { socket } = this;
    this.helloTimer = setTimeout(
      () => this.close(DEVICE_CLOSE.protocol, "hello expected"),
      HELLO_TIMEOUT_MS,
    );
    this.schedulePing();
    socket.on("pong", (data) => {
      if (data.length) {
        this.probes.get(data.toString("hex"))?.pong();
        return;
      }
      this.missedPongs = 0;
      this.inOrg(() => this.traffic());
    });
    socket.on("message", (data, isBinary) => {
      if (this.state === "closed") return;
      this.inOrg(() => this.traffic());
      if (isBinary) {
        this.inOrg(() => this.onBinary(data)).catch((e: unknown) => this.failed("a frame", e));
        return;
      }
      const text = Array.isArray(data)
        ? Buffer.concat(data).toString("utf8")
        : Buffer.isBuffer(data)
          ? data.toString("utf8")
          : Buffer.from(data).toString("utf8");
      this.inOrg(() => this.onFrame(text)).catch((e: unknown) => this.failed("a frame", e));
    });
    socket.on("close", () => {
      this.inOrg(() => this.shutdown()).catch((e: unknown) => this.failed("the close", e));
    });
  }

  /**
   * A rejection of this connection's own handling (a frame, the close): logged and the socket
   * closed 1011 (the machine reconnects). A socket listener never lets a rejection escape: an
   * unhandled one would end the kernel process.
   */
  private failed(during: string, e: unknown): void {
    try {
      this.gw.log.warn(`device connection failed handling ${during}`, {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
      this.close(DEVICE_CLOSE.internal, "internal error").catch(() => {});
    } catch {
      // the logger or the socket failed too: nothing left to report to
    }
  }

  /**
   * A binary message: only `stream-data`, only after a ready that agreed on binary stream data,
   * within the negotiated capacity. It goes to this socket's stream table like its JSON form.
   */
  private async onBinary(data: Buffer | ArrayBuffer | Buffer[]): Promise<void> {
    const bytes = Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data);
    if (!this.ready || !this.binaryStreamData) {
      this.close(DEVICE_CLOSE.protocol, "frames are JSON text");
      return;
    }
    let decoded: { streamId: string; data: Uint8Array };
    try {
      if (this.effectiveCap === undefined || bytes.byteLength > this.effectiveCap)
        throw new Error(`frame exceeds ${this.effectiveCap ?? 0} bytes`);
      // like a JSON frame: a capacity lowered since the hello ends the connection
      if (this.gw.maxFrameBytes() < this.effectiveCap)
        throw new Error("Frame capacity changed; reconnect");
      decoded = decodeDialInStreamData(
        new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      );
    } catch (e) {
      this.gw.log.warn("device sent an invalid frame", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
      this.close(DEVICE_CLOSE.protocol, "invalid frame");
      return;
    }
    this.streams.onData(decoded.streamId, decoded.data);
  }

  private async onFrame(text: string): Promise<void> {
    if (this.isolated && Buffer.byteLength(text) > (this.effectiveCap ?? this.gw.maxFrameBytes())) {
      await this.close(1009, "frame too large");
      return;
    }
    let frame: DialInMachineFrame;
    try {
      // the envelope only (the body is the provider's), bounded by the negotiated capacity once
      // the hello set it, by the kernel's own limit before
      frame = parseDialInMachineFrame(text, this.effectiveCap ?? this.gw.maxFrameBytes());
      if (this.effectiveCap !== undefined && this.gw.maxFrameBytes() < this.effectiveCap)
        throw new Error("Frame capacity changed; reconnect");
    } catch (e) {
      this.gw.log.warn("device sent an invalid frame", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
      this.close(DEVICE_CLOSE.protocol, "invalid frame");
      return;
    }
    if (frame.type === "debt.settled") {
      // A late or replayed receipt has no outstanding matching socket attempt.
      if (this.protocol !== DEVICE_DIAL_IN_PROTOCOL || this.state === "hello") {
        await this.close(DEVICE_CLOSE.protocol, "Unexpected debt receipt");
        return;
      }
      this.debtReceipt?.(frame);
      return;
    }
    if (frame.type === "settled") {
      if (!this.receipt) {
        await this.close(DEVICE_CLOSE.protocol, "Unexpected settlement receipt");
        return;
      }
      this.receipt(frame);
      return;
    }
    if (frame.type === "hello") {
      if (this.state !== "hello") {
        this.close(DEVICE_CLOSE.protocol, "hello sent twice");
        return;
      }
      if (frame.protocol !== this.protocol) {
        this.close(DEVICE_CLOSE.protocol, `unsupported protocol; expected ${this.protocol}`);
        return;
      }
      // the machine's announced limit never raises the kernel's own
      this.effectiveCap = Math.min(frame.transport.maxFrameBytes, this.gw.maxFrameBytes());
      this.binaryStreamData = frame.transport.binaryStreamData === true;
      if (this.effectiveCap < 1024 || Buffer.byteLength(text) > this.effectiveCap) {
        this.close(DEVICE_CLOSE.protocol, "Check frame limits: hello cannot fit");
        return;
      }
      let consent: MachineConsent | undefined;
      try {
        consent = helloConsent(this.protocol, frame.body);
        if (this.protocol === DEVICE_DIAL_IN_PROTOCOL) {
          parseDeviceFrame(frame.body, "hello");
        } else if (
          frame.program.debtCommitment !== undefined ||
          frame.program.debtOrigins !== undefined
        ) {
          throw new Error("Settlement requires protocol 10");
        }
      } catch (e) {
        this.gw.log.warn("device sent an invalid hello", {
          deviceId: this.deviceId,
          error: errMsg(e),
        });
        this.close(DEVICE_CLOSE.protocol, "invalid hello");
        return;
      }
      clearTimeout(this.helloTimer);
      this.programRunId = frame.programRunId;
      this.helloEpoch = consent?.epoch;
      this.state = "claiming";
      // set before the first await: an event that follows is handled after the hello
      const hello = frame;
      this.handled = this.welcome(hello, consent);
      await this.handled;
      return;
    }
    if (frame.type === "event") {
      if (this.state === "hello" || (!this.ready && this.protocol === DEVICE_DIAL_IN_PROTOCOL)) {
        this.close(DEVICE_CLOSE.protocol, "hello expected");
        return;
      }
      // Validate security reports before recording or forwarding them.
      let event: DeviceBodies["event"] | undefined;
      if (isMachineSecurityEvent(frame.body)) {
        try {
          event = parseDeviceFrame(frame.body, "event");
          if (event.type === "containment" && this.protocol !== DEVICE_DIAL_IN_PROTOCOL)
            throw new Error("Unexpected containment report");
          if (
            event.type === "service.network.access" &&
            (this.protocol !== DEVICE_DIAL_IN_PROTOCOL || Buffer.byteLength(text) > 2048)
          )
            throw new Error("Invalid access report envelope");
        } catch (e) {
          this.gw.log.warn("device sent an invalid security event", {
            deviceId: this.deviceId,
            error: errMsg(e),
          });
          this.close(DEVICE_CLOSE.protocol, "invalid security event");
          return;
        }
      }
      if (event?.type === "service.network.access") {
        // Validate even when full. A blocked ledger must not consume the control queue.
        if (this.accessInFlight >= MAX_ACCESS_IN_FLIGHT) return;
        const report = event;
        this.accessInFlight++;
        this.accessWrites = this.accessWrites
          .then(() => this.recordAccess(report))
          .finally(() => {
            this.accessInFlight--;
          });
        return this.accessWrites;
      }
      if (this.isolated) {
        const replay = event === undefined && isServiceEvent(frame.body);
        if (replay && this.isolated.paused()) return;
        const consent = event?.type === "consent";
        if (!this.callbackQueue) return this.close(1013, "provider callback unavailable");
        this.callbackQueue.push(
          consent ? JSON.stringify({ type: "event", body: event }) : text,
          replay,
          consent,
        );
        return;
      }
      if (this.eventsInFlight >= MAX_EVENTS_IN_FLIGHT) {
        if (isServiceEvent(frame.body)) {
          // the device keeps it until acknowledged and sends it again: dropping loses nothing
          if (!this.serviceEventDropWarned) {
            this.serviceEventDropWarned = true;
            this.gw.log.warn("device sent more host service events than its provider handles", {
              deviceId: this.deviceId,
            });
          }
          return;
        }
        this.gw.log.warn("device sent more events than its provider handles", {
          deviceId: this.deviceId,
        });
        this.close(DEVICE_CLOSE.protocol, "too many events in flight; slow down and reconnect");
        return;
      }
      this.eventsInFlight++;
      // after the hello and the earlier events, in the order they came
      const body = frame.body;
      this.handled = this.handled
        .then(async () => {
          await this.dispatchEvent(body, event);
        })
        .finally(() => {
          this.eventsInFlight--;
        });
      await this.handled;
      return;
    }
    if (this.state === "hello" || !this.ready) {
      this.close(DEVICE_CLOSE.protocol, "hello expected");
      return;
    }
    // stream frames go to this socket's stream table, never through shared state
    if (isStreamFrame(frame)) {
      this.streams.onFrame(frame);
      return;
    }
    // results are stored in any state after ready: the program sends those it kept while
    // disconnected right after its ready
    if (this.fixture && (await this.isolatedReply(frame))) return;
    await this.store(frame);
  }

  /**
   * The accepted hello: claims the lease, records the program facts and the machine's consent,
   * then asks the provider (`onHello`, within {@link HELLO_TIMEOUT_MS}); only an accepted hello
   * gets `ready`. A refusal, a failure or the timeout releases the lease and closes 4400 with the
   * provider's code. A consent the kernel could not record closes the connection (1011): the
   * machine connects again and reports it again, so no admission reads a consent it replaced.
   */
  private async welcome(
    hello: Extract<DialInMachineFrame, { type: "hello" }>,
    consent: MachineConsent | undefined,
  ): Promise<void> {
    if (!(await this.claim())) return;
    let canSettleDebt = false;
    try {
      if (!(await this.settle(hello.program.bootId))) {
        await this.close(DEVICE_CLOSE.internal, "Legacy settlement unconfirmed; reconnect");
        return;
      }
      await this.whileHolding(async () => {
        canSettleDebt = await this.gw.machines.recordConnect(
          this.identity.machineId,
          { ...hello.program, runId: hello.programRunId },
          consent,
        );
      });
    } catch (e) {
      this.gw.log.warn("could not record a device connection", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
      await this.close(DEVICE_CLOSE.internal, "internal error");
      return;
    }
    if (this.state !== "holding") return;
    if (!(await this.current(true))) {
      await this.close(DEVICE_CLOSE.internal, "Enrollment changed");
      return;
    }
    let serving: DialInServing | DialInUnavailable;
    try {
      serving = await this.gw.handlers.forDevice(this.deviceId);
    } catch (e) {
      this.gw.log.warn("could not read a device's dial-in provider", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
      await this.close(DEVICE_CLOSE.internal, "internal error");
      return;
    }
    if ("unavailable" in serving && serving.unavailable === "off") {
      await this.closeProviderOff();
      return;
    }
    if ("unavailable" in serving || serving.protocol !== this.protocol) {
      await this.close(DEVICE_CLOSE.protocol, "the device's provider is unavailable");
      return;
    }
    const bind = isolatedConnections.get(serving.handler);
    if (bind) {
      const original = serving;
      try {
        this.isolated = await bind({
          protocol: original.protocol,
          orgId: this.identity.orgId,
          deviceId: this.deviceId,
          maxFrameBytes: this.effectiveCap ?? 0,
          signal: this.ended.signal,
          connection: {
            machineId: this.identity.machineId,
            connectionId: this.connectionId,
            leaseGeneration: leaseDigest(this.token),
          },
          current: () =>
            this.inOrg(async () => {
              const now = await this.gw.handlers.forDevice(this.deviceId);
              return (
                !("unavailable" in now) &&
                now.handler === original.handler &&
                now.plugin === original.plugin &&
                this.current(true)
              );
            }),
          ready: () => this.serving,
          pendingConsent: () => this.callbackQueue?.pendingConsent === true,
          deferReport: () => {
            this.deferredReports++;
          },
          ownsLease: () => this.ownsLease(),
          released: async () =>
            this.ended.signal.aborted &&
            (await this.gw.redis.get(deviceLeaseKey(this.deviceId))) !== this.token,
          fence: (uncertain) => {
            if (uncertain) void this.close(1013, "provider unavailable");
            else
              void this.inOrg(async () => {
                // A retired revision need not mean the provider was switched off.
                if (
                  await this.gw.handlers
                    .switchedOff(this.identity.orgId, this.provider)
                    .catch(() => false)
                )
                  await this.closeProviderOff();
                else await this.close(1013, "provider retired");
              }).catch(() => this.close(1013, "provider unavailable"));
          },
        });
        const callbacks = this.isolated;
        const queue = new CallbackQueue(
          this.gw.callbackBytes,
          (text, recorded) => this.inOrg(() => this.deliverCallback(text, recorded)),
          (code) => {
            void this.close(code, "provider callback capacity");
          },
          () =>
            this.gw.log.warn("device service event deferred until retransmission", {
              deviceId: this.deviceId,
            }),
          async () => {
            await this.handled;
            await callbacks.resume();
          },
        );
        if (this.ended.signal.aborted) {
          queue.dispose();
          return;
        }
        this.callbackQueue = queue;
        serving = { ...original, handler: this.isolated.handler };
      } catch {
        await this.close(1013, "provider unavailable");
        return;
      }
    }
    const verdict = await this.askProvider(serving, hello.body);
    if (this.state !== "holding") return;
    if (!verdict.ok) {
      this.gw.log.info("device provider refused a hello", {
        deviceId: this.deviceId,
        plugin: serving.plugin,
        code: verdict.code,
      });
      await this.close(DEVICE_CLOSE.protocol, closeReason(`${verdict.code}: ${verdict.message}`));
      return;
    }
    this.accepted = serving;
    try {
      if (canSettleDebt) await this.reconcileDebt(hello.program);
      if (this.state !== "holding") return;
      // A clean connection should never enter device-wide drain for a later single stop.
      await this.current(false);
      await this.sendReady();
      const callbacks = this.isolated;
      if (this.serving && callbacks && this.deferredReports > 0) {
        this.callbackQueue?.queueHelloReport(() =>
          this.inOrg(() => this.retryHelloReport(callbacks)),
        );
      }
      if (this.serving)
        await this.whileHolding(() =>
          this.gw.machines.oweConnectedStops(this.identity, this.connectionId),
        );
      // Only now can a worker reach the provider and this socket. Pending
      // reductions continue to fence work in dispatchGeneration until acknowledged.
      if (consent && this.serving)
        await this.whileHolding(() =>
          this.gw.machines.oweConnectedReductions(this.identity, consent.epoch, this.connectionId),
        );
      // the device's settings follow the ready (best effort: a machine that misses them gets them
      // with its next hello)
      void this.inOrg(() =>
        this.gw.settings.sendCurrent(this.identity.orgId, this.deviceId, this.protocol),
      ).catch((e: unknown) =>
        this.gw.log.warn("could not send a device its settings", {
          deviceId: this.deviceId,
          error: errMsg(e),
        }),
      );
    } catch (e) {
      this.gw.log.warn("could not open a device connection", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
      await this.close(DEVICE_CLOSE.internal, "internal error");
    }
  }

  /** The provider's answer to the hello body; a throw or the timeout is a refusal. */
  private async askProvider(
    serving: DialInServing,
    body: unknown,
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    // abort-any(short): roots are this connection's signal and a 10 s timeout
    const signal = AbortSignal.any([this.ended.signal, AbortSignal.timeout(HELLO_TIMEOUT_MS)]);
    let timer: NodeJS.Timeout | undefined;
    try {
      const answer = this.inOrg(() =>
        serving.handler.onHello(this.deviceId, body, signal, this.info()),
      );
      const r = await Promise.race([
        answer,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("the provider did not answer the hello in time")),
            HELLO_TIMEOUT_MS,
          );
        }),
      ]);
      if (r?.ok === true) return { ok: true };
      if (r?.ok === false && typeof r.code === "string")
        return { ok: false, code: r.code, message: String(r.message ?? "") };
      return { ok: false, code: "provider.invalid_answer", message: "no valid answer" };
    } catch (e) {
      this.gw.log.warn("device provider failed a hello", {
        deviceId: this.deviceId,
        plugin: serving.plugin,
        error: errMsg(e),
      });
      return { ok: false, code: "provider.failed", message: "the provider failed the hello" };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Runs a write of the machine's consent while this connection holds the device's lease: one that
   * no longer holds it (closed, replaced, taken over) writes nothing. {@link shutdown} waits for a
   * running one before it releases the lease, so a newer connection of the device (which claims
   * the lease only after) records its hello's consent after it: an old socket's late report never
   * lands over the new connection's.
   */
  private whileHolding(write: () => Promise<unknown>): Promise<void> {
    if (this.state !== "holding") return Promise.resolve();
    const running = write().then(() => {});
    this.consentWrites = this.consentWrites.then(() => running.catch(() => {}));
    return running;
  }

  /** A retry can earn the same receipt if delivery failed after the ledger commit. */
  private async recordAccess(event: ServiceNetworkAccess): Promise<void> {
    if (!this.serving) return;
    try {
      // Separate from consent reports. Allow one retry per operation at the ledger cap.
      if (!(await withinDeviceLimit(this.gw.redis, "network-access", this.deviceId, 4096))) return;
      if (!(await this.current(true))) return;
      const committed = await this.gw.networks.access(this.identity, event);
      if (!committed || !(await this.current(true))) return;
      const ack = JSON.stringify({
        ...event,
        type: "service.network.access.ack",
      } satisfies DialInKernelFrame);
      if (Buffer.byteLength(ack) <= Math.min(this.effectiveCap ?? 0, this.gw.maxFrameBytes()))
        this.socket.send(ack);
    } catch {
      // Do not log untrusted device fields or database errors containing audit payloads.
      await this.close(DEVICE_CLOSE.internal, "network observation unavailable");
    }
  }

  /**
   * Hands one event body to the provider that accepted the hello (dropped otherwise). A consent
   * report is recorded first ({@link MachineConsents.record}), then forwarded; one the kernel
   * could not record closes the connection (1011) and is not forwarded.
   */
  private async dispatchEvent(
    body: unknown,
    event: DeviceBodies["event"] | undefined,
    recorded = false,
  ): Promise<undefined | "redeliver"> {
    const generation = this.isolated?.pauseGeneration();
    const deferred = this.deferredReports;
    if (!recorded && event !== undefined && this.state === "holding") {
      try {
        if (!(await withinDeviceLimit(this.gw.redis, "report", this.deviceId, 10))) {
          await this.close(DEVICE_CLOSE.protocol, "too many device reports");
          return;
        }
        await this.whileHolding(async () => {
          if (event.type === "containment") {
            if (!this.programRunId) throw new Error("Missing program identity");
            await this.gw.machines.reportProcessGroup(this.identity, this.programRunId);
          }
          if (event.type === "consent")
            await this.gw.consents.record(this.identity.machineId, event.consent);
        });
      } catch (e) {
        this.gw.log.warn("could not record a device's security event", {
          deviceId: this.deviceId,
          error: errMsg(e),
        });
        await this.close(DEVICE_CLOSE.internal, "internal error");
        return;
      }
    }
    if (event?.type === "containment") return;
    if (this.state === "closed") return;
    const lost = async (isolated = !!this.isolated): Promise<undefined> => {
      if (isolated && !(event === undefined && isServiceEvent(body)))
        await this.close(1013, "provider callback unavailable");
    };
    try {
      if (this.accepted === undefined || !(await this.current(false))) return lost();
      // read again: a provider switched off (or replaced) since the hello gets no more frames; one
      // switched off closes the machine (a backstop for a lost switch-off notice)
      const serving = await this.gw.handlers.forDevice(this.deviceId);
      if ("unavailable" in serving && serving.unavailable === "off") {
        await this.closeProviderOff();
        return;
      }
      if ("unavailable" in serving) return lost();
      if (!this.isolated && isolatedConnections.has(serving.handler)) return lost(true);
      if (serving.plugin !== this.accepted.plugin) return lost();
      const handler = this.isolated?.handler ?? serving.handler;
      if (!handler.onFrame) return lost();
      await handler.onFrame(this.deviceId, body, this.info());
    } catch (e) {
      // Only host observations can request redelivery: the grant check
      // failed or a lifecycle writer blocked the connection report.
      if (
        event?.type === "consent" &&
        this.isolated &&
        (generation !== this.isolated.pauseGeneration() || deferred !== this.deferredReports)
      )
        return "redeliver";
      await lost();
      this.gw.log.warn("device provider failed a frame", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
    }
  }

  /**
   * Stores one result and announces it (the relay's wire, envelope.ts), only for a request taken
   * for this device (ruling R20); anything else is dropped. `notSent`: the gateway's own refusal
   * of a request it never sent (never a machine's frame).
   */
  private async store(res: { id: string; body?: unknown }, notSent?: string): Promise<void> {
    if (this.effectiveCap === undefined) return;
    try {
      const tagged = storedResult(
        res,
        { connectionId: this.connectionId, maxFrameBytes: this.effectiveCap },
        notSent,
      );
      const stored = await this.gw.redis.eval(
        ACCEPT,
        2,
        deviceTakenKey(res.id),
        deviceResKey(res.id),
        this.deviceId,
        JSON.stringify(tagged),
      );
      if (Number(stored) !== 1) {
        this.gw.log.warn("dropping a device result for a request not taken for its device", {
          deviceId: this.deviceId,
        });
        return;
      }
      await this.gw.bus.publish(deviceResTopic(res.id), tagged);
    } catch (e) {
      this.gw.log.warn("could not store a device result", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
    }
  }

  /**
   * Claims the device's lease; true when this connection holds it. The newest connection
   * wins (ruling R21): when another connection holds the lease, a takeover is published (the
   * holder yields to any takeover) and the lease retried every {@link CLAIM_RETRY_MS} for
   * {@link CLAIM_TIMEOUT_MS}, then 4409 (the program reconnects). A claimer never yields.
   */
  private async claim(): Promise<boolean> {
    const env = this.deviceId;
    try {
      // subscribed before claiming, so a takeover right after the claim is not missed
      await this.subscribe(deviceTakeoverTopic(env), (p) => {
        const token = (p as { token?: unknown } | null)?.token;
        if (this.state === "holding" && token !== this.token) {
          this.closeReason = "replaced";
          this.close(DEVICE_CLOSE.replaced, "replaced by a newer connection");
        }
      });
      if (this.state !== "claiming") return false;
      const ttl = this.gw.leaseTtlMs();
      let lease = await this.gw.locks.hold(deviceLeaseKey(env), this.token, ttl);
      if (!lease) {
        await this.gw.bus.publish(deviceTakeoverTopic(env), { token: this.token });
        const until = Date.now() + CLAIM_TIMEOUT_MS;
        while (!lease && this.state === "claiming" && Date.now() < until) {
          await new Promise((r) => setTimeout(r, CLAIM_RETRY_MS));
          if (this.state !== "claiming") break;
          lease = await this.gw.locks.hold(deviceLeaseKey(env), this.token, ttl);
        }
      }
      if (this.state !== "claiming") {
        // closed while claiming (replaced, revoked, shutdown, the machine left)
        await lease?.release();
        return false;
      }
      if (!lease) {
        this.close(DEVICE_CLOSE.claimTimeout, "the device is held by another connection");
        return false;
      }
      this.lease = lease;
      this.state = "holding";
      const onLost = () => this.close(DEVICE_CLOSE.leaseLost, "lease lost");
      if (lease.lost.aborted) {
        onLost();
        return false;
      }
      lease.lost.addEventListener("abort", onLost, { once: true });
      await this.subscribe(deviceStreamCheckTopic(env), () => this.streams.checkAll());
      await this.subscribe(deviceReqTopic(env), () => this.drain());
      await this.subscribe(deviceRevokedTopic(env), (p) => {
        const message = p as Partial<MachineRevokedMessage> | null;
        if (message?.machineId !== this.identity.machineId) return;
        // the device signed in from another machine: replaced (the program exits as replaced)
        if (message.reason === "replaced") {
          this.closeReason = "replaced";
          this.chain = this.chain.then(() =>
            this.close(DEVICE_CLOSE.replaced, "the device signed in from another machine"),
          );
          return;
        }
        const deleted = message.reason === "deleted";
        this.closeReason = deleted ? "deleted" : "revoked";
        // one more drain first: a stop frame whose nudge was lost still goes out before the close
        this.drain();
        this.chain = this.chain.then(() =>
          this.close(
            DEVICE_CLOSE.revoked,
            deleted ? "the device was deleted" : "the machine was disconnected",
          ),
        );
      });
      return this.state === "holding";
    } catch (e) {
      this.gw.log.warn("could not claim a device connection", {
        deviceId: env,
        error: errMsg(e),
      });
      this.close(DEVICE_CLOSE.internal, "internal error");
      return false;
    }
  }

  private async retryHelloReport(callbacks: ConnectedCallbacks): Promise<"redeliver" | undefined> {
    if (!this.serving) return;
    const generation = callbacks.pauseGeneration();
    const deferred = this.deferredReports;
    try {
      await callbacks.refreshReport();
    } catch {
      if (!this.serving) return;
      if (generation !== callbacks.pauseGeneration() || deferred !== this.deferredReports)
        return "redeliver";
      await this.close(1013, "provider report unavailable");
    }
  }

  /** Publishes the capacity, sends `ready` and drains what was queued meanwhile. */
  private async sendReady(): Promise<void> {
    // the effective capacity: the smaller of the machine's announced limit and the kernel's
    const ready: DialInKernelFrame = {
      type: "ready",
      ...(this.protocol === DEVICE_DIAL_IN_PROTOCOL && { machineId: this.identity.machineId }),
      connectionId: this.connectionId,
      maxFrameBytes: this.effectiveCap ?? 0,
      ...(this.binaryStreamData && { binaryStreamData: true as const }),
    };
    const raw = JSON.stringify(ready);
    if (this.effectiveCap === undefined || Buffer.byteLength(raw) > this.effectiveCap)
      throw new Error("Check frame limits: ready cannot fit");
    // published before ready: a reader that sees the machine ready also finds its capacity
    if (!(await this.current(true))) throw new Error("Enrollment changed before ready");
    if (this.isolated && !(await this.isolated.confirm()))
      throw new Error("Connection changed before ready");
    await this.publishCapacity();
    if (this.state !== "holding") return;
    this.gw.log.info("device connected", {
      deviceId: this.deviceId,
      machineId: this.identity.machineId,
    });
    this.socket.send(raw);
    this.ready = true;
    // what was queued while nobody held the machine
    this.drain();
  }

  /** Subscribes for this connection; a subscription that completes after the close is ended. */
  private async subscribe(topic: string, handler: (payload: unknown) => void): Promise<void> {
    const unsubscribe = await this.gw.bus.subscribe(topic, handler);
    if (this.state === "closed") await unsubscribe().catch(() => {});
    else this.unsubscribes.push(unsubscribe);
  }

  /** Queues one drain of the request list after the ones already queued. */
  private drain(): void {
    this.chain = this.chain
      .then(() => this.inOrg(() => this.drainOnce()))
      .catch((e: unknown) => {
        this.gw.log.warn("device request drain failed", {
          deviceId: this.deviceId,
          error: errMsg(e),
        });
      });
  }

  private async drainOnce(): Promise<void> {
    const key = deviceReqKey(this.deviceId);
    while (this.state === "holding" && this.ready && this.effectiveCap !== undefined) {
      const cap = this.effectiveCap;
      if (this.gw.maxFrameBytes() < cap) {
        await this.close(DEVICE_CLOSE.protocol, "Frame capacity changed; reconnect");
        return;
      }
      // The pop is atomic. Check current authority and the lease again before dispatch.
      const raw = (await this.gw.redis.eval(
        TAKE,
        1,
        key,
        DEVICE_TAKEN_PREFIX,
        this.deviceId,
        String(this.gw.graceMs()),
        String(LIST_TTL_MARGIN_MS),
      )) as string | null;
      if (raw === null) {
        if (this.fixture && (await this.takeIsolated(cap))) continue;
        return;
      }
      // a request goes out only on the connection it was fenced to, a stop only to its machine,
      // without the kernel-internal fields (envelope.ts)
      const decision = wireFrameOf(raw, {
        connectionId: this.connectionId,
        maxFrameBytes: cap,
        machineId: this.identity.machineId,
      });
      if ("drop" in decision) {
        this.gw.log.warn(`dropping ${decision.drop}`, { deviceId: this.deviceId });
        continue;
      }
      if ("refuse" in decision) {
        await this.store({ id: decision.id }, decision.refuse);
        continue;
      }
      const { send, text } = decision;
      if (send.type === "cancel") this.probes.get(this.probeKey(send.id).toString("hex"))?.cancel();
      if (
        send.type === "req" &&
        this.protocol === DEVICE_DIAL_IN_PROTOCOL &&
        timedBody(send.body)
      ) {
        this.probe(send, decision.queuedAt, cap);
        continue;
      }
      if (
        send.type === "req" &&
        !(await this.current(cleanupBody(send.body), send.body).catch(() => false))
      ) {
        await this.store({ id: send.id }, "Machine is not ready for this request");
        continue;
      }
      const ttlMs =
        this.gw.graceMs() + (send.type === "req" ? send.deadlineMs : 0) + LIST_TTL_MARGIN_MS;
      if (this.state !== "holding" || this.socket.readyState !== this.socket.OPEN) {
        // closed while popping: back to the head of the list for the next connection
        await this.gw.redis.eval(PUT_BACK, 1, key, raw, String(ttlMs));
        return;
      }
      if (send.type === "req" && Buffer.byteLength(text) > cap) {
        await this.store(
          { id: send.id },
          `The request is larger than the connection's frame limit of ${cap} bytes`,
        );
        continue;
      }
      this.socket.send(text);
    }
  }

  private helloEpoch: string | undefined;
  async withdrawFixture(signal: AbortSignal) {
    if (this.fixture?.signal !== signal) return;
    // Token-scoped. Preserve ordinary capacity and its expiry, including during takeover.
    await this.gw.redis.eval(
      `
      local raw=redis.call('GET',KEYS[1])
      if not raw then return end
      local t=cjson.decode(raw)
      t.isolatedV1=nil
      redis.call('SET',KEYS[1],cjson.encode(t),'KEEPTTL')
    `,
      1,
      deviceTransportKey(this.deviceId, this.token),
    );
  }
  fixtureDrain() {
    return this.draining;
  }
  private localPin(p: IsolatedPin) {
    return (
      this.fixture &&
      !this.fixture.signal.aborted &&
      this.serving &&
      this.lease &&
      !this.lease.lost.aborted &&
      this.socket.readyState === this.socket.OPEN &&
      this.helloEpoch !== undefined &&
      this.programRunId !== undefined &&
      this.effectiveCap !== undefined &&
      this.gw.maxFrameBytes() >= p.maxFrameBytes &&
      sameSocket(p, {
        ...this.identity,
        epoch: this.helloEpoch,
        programRunId: this.programRunId,
        connectionId: this.connectionId,
        maxFrameBytes: this.effectiveCap,
        leaseGeneration: leaseDigest(this.token),
      })
    );
  }

  /**
   * Whether `mac` admits `raw` for this connection: the admission MAC (`admission-mac.ts`) in this
   * connection's own context (its org, device and connection, the id the MAC was stored under)
   * with the item's generation and expiry. Redis write access alone cannot pass it.
   */
  private admitted(item: IsolatedItem, id: string, raw: string, mac: string, now: number) {
    const once = onceApprovalOf(item.request.body);
    if (once === null) return false;
    return verifyAdmission(
      this.gw.keyring,
      {
        orgId: this.identity.orgId,
        deviceId: this.deviceId,
        requestId: id,
        connectionId: this.connectionId,
        dispatchGeneration: item.pin.dispatchGeneration,
        expiresAt: item.expiresAt,
        once: onceContext(once),
      },
      raw,
      mac,
      now,
    );
  }

  /** Check the credential and current drain rules without letting a control finish drain. */
  private async authenticated(item: IsolatedItem) {
    const {
      pin,
      request: { body },
    } = item;
    if (!this.fixture || !this.localPin(pin)) return false;
    const target = dispatchTarget(body);
    const facts = await isolatedFacts(
      this.fixture.db,
      this.deviceId,
      target.network
        ? { networkService: target.network.service }
        : (body as { op?: unknown } | null)?.op === "lowerCeiling"
          ? "lowerCeiling"
          : { work: body },
      {
        machineId: this.identity.machineId,
        connectionId: this.connectionId,
        maxFrameBytes: pin.maxFrameBytes,
        programRunId: pin.programRunId,
      },
      this.token,
    );

    const generation = await this.gw.machines.dispatchGeneration(
      this.identity,
      this.credential,
      cleanupBody(body),
      this.draining,
      target,
    );
    return (
      generation === pin.dispatchGeneration &&
      isDeepStrictEqual(pin, facts.pin) &&
      isDeepStrictEqual(body, facts.body) &&
      this.localPin(pin)
    );
  }

  private async takeIsolated(cap: number) {
    if (!this.fixture || this.fixture.signal.aborted || !this.serving) return false;
    const keys = isolatedKeys(this.deviceId, this.connectionId);
    const redis = this.gw.redis;
    try {
      const head = await redis.eval(
        PEEK,
        2,
        deviceLeaseKey(this.deviceId),
        keys.list,
        this.token,
        String(cap + 4096),
      );
      if (head === 0) return true;
      if (typeof head !== "string" || this.fixture.signal.aborted) return false;
      let verified: AdmittedIsolated;
      try {
        const { id } = encodeIsolated(JSON.parse(head)).item;
        const mac = await redis.hget(keys.state(id), "mac");
        if (!mac) throw Error();
        const clock = await transitClock(() => redis.time());
        const now = clock("end");
        const item = decodeIsolated(head, keys.list, cap, now, (i) =>
          this.admitted(i, id, head, mac, now),
        );
        // an isolated exec never runs outside the sandbox, and a one-time approval was consumed
        // by exactly this request, this command and these bytes
        const body = item.request.body;
        const rules = isWorkOp(body) ? body.args.rules : undefined;
        if (rules && typeof rules === "object" && "outsideSandbox" in rules) throw Error();
        const once = onceApprovalOf(body);
        if (
          once === null ||
          (once &&
            (await redis.get(onceMarkerKey(this.deviceId, once.tag))) !==
              onceMarkerValue(id, once, head))
        )
          throw Error();
        verified = { item, raw: head, mac };
      } catch {
        await redis.eval(DROP, 1, keys.list, head);
        return true;
      }
      const { item } = verified;
      const run = isolatedCommand(redis, this.token, verified);
      if (!this.localPin(item.pin)) return false;
      if ((await run(CLAIM)) !== 1) return false;
      const refuse = async (phase: "take" | "write" = "write") => {
        await run(isolatedRefuse, phase).catch(() => {});
      };
      try {
        // A refused fact check (revoked machine, foreign actor, changed body) is a refusal at
        // take like a stale generation: nothing has been reserved or written yet.
        if (!(await this.authenticated(item).catch(() => false))) {
          await refuse("take");
          return true;
        }
        if (timedBody(item.request.body)) this.isolatedProbe(item, run, refuse);
        else await this.writeIsolated(item, run, () => true);
      } catch {
        await refuse();
      }
      return true;
    } catch {
      return false;
    }
  }

  private async writeIsolated(
    item: IsolatedItem,
    run: ReturnType<typeof isolatedCommand>,
    valid: () => boolean,
  ) {
    const clock = await transitClock(() => this.gw.redis.time());
    const drain = this.draining;
    const fits = (now: number) =>
      now < item.expiresAt &&
      stagedLaunchFits(item, now, answerMarginMs(this.gw.graceMs(), this.gw.leaseTtlMs()));
    if (!(await this.authenticated(item)) || !valid() || !fits(clock("end"))) throw Error();
    if ((await run(RESERVE)) !== 1) throw Error();
    // No yield from the final socket checks through send. A spent reservation stays uncertain.
    const end = clock("end");
    if (!this.localPin(item.pin) || drain !== this.draining || !valid() || !fits(end)) return;
    const req = isolatedFrame(item, end);
    const text = JSON.stringify(timedBody(req.body) ? timedFrame(req, item.queuedAt, end) : req);
    if (Buffer.byteLength(text) <= item.pin.maxFrameBytes && fits(clock("end")) && valid())
      this.socket.send(text);
  }

  private isolatedProbe(
    item: IsolatedItem,
    run: ReturnType<typeof isolatedCommand>,
    refuse: () => Promise<void>,
  ) {
    const payload = this.probeKey(item.id),
      key = payload.toString("hex");
    if (this.probes.size >= 32 || this.probes.has(key) || !this.localPin(item.pin)) throw Error();
    const wall = Date.now(),
      start = performance.now();
    let consumed = false;
    const finish = () => {
      clearTimeout(timer);
      this.probes.delete(key);
    };
    const cancel = () => {
      finish();
      void refuse();
    };
    const valid = () => {
      const elapsed = performance.now() - start,
        delta = Date.now() - wall;
      return (
        this.probes.get(key) === probe &&
        elapsed >= 0 &&
        delta >= 0 &&
        Math.max(delta, elapsed) < TRANSPORT_BOUND_MS &&
        Math.abs(delta - elapsed) <= 100
      );
    };
    const probe = {
      cancel,
      pong: () => {
        if (consumed) return;
        consumed = true;
        void this.inOrg(() => this.writeIsolated(item, run, valid))
          .catch(refuse)
          .finally(finish);
      },
    };
    const timer = setTimeout(cancel, TRANSPORT_BOUND_MS);
    this.probes.set(key, probe);
    try {
      this.socket.ping(payload);
    } catch {
      cancel();
    }
  }

  private async isolatedReply(frame: { id: string; body?: unknown }) {
    if (
      !this.fixture ||
      this.fixture.signal.aborted ||
      !this.effectiveCap ||
      !z.uuid().safeParse(frame.id).success
    )
      return false;
    const keys = isolatedKeys(this.deviceId, this.connectionId);
    try {
      const [raw, mac] = await this.gw.redis.hmget(keys.state(frame.id), "raw", "mac");
      if (!raw || !mac) return false;
      const clock = await transitClock(() => this.gw.redis.time());
      const now = clock("end");
      const item = decodeIsolated(raw, keys.list, this.effectiveCap, now, (i) =>
        this.admitted(i, frame.id, raw, mac, now),
      );
      if (frame.id !== item.id || !(await this.authenticated(item))) return true;
      const run = isolatedCommand(this.gw.redis, this.token, { item, raw, mac });
      const answer = JSON.stringify({ type: "res", id: frame.id, body: frame.body });
      if (Buffer.byteLength(answer) > this.effectiveCap || !this.localPin(item.pin)) return true;
      const answered = await run(ANSWER, answer);
      if (answered === 1) await this.gw.bus.publish(deviceResTopic(frame.id), { id: frame.id });
      if (answered === 1 || answered === 2) await this.releaseKilled(item, frame.body);
      return true;
    } catch {
      return true;
    }
  }

  /**
   * An isolated kill this connection sent, answered by the authenticated machine, confirms that
   * the commands it reports stopped have ended ({@link releaseStoppedExecs}). Only tags the
   * kernel requested count; a returned tag never selects anything by itself.
   */
  private async releaseKilled(item: IsolatedItem, body: unknown) {
    const request = item.request.body as { op?: unknown; args?: { tags?: unknown } };
    if (request.op !== "kill" || !Array.isArray(request.args?.tags)) return;
    const reply = parseDeviceFrame(body, "res");
    if (!reply.ok) return;
    const requested = new Set(request.args.tags);
    const stopped = parseOpResult("kill", reply.result).stopped.filter((t) => requested.has(t));
    if (!stopped.length) return;
    await releaseStoppedExecs(this.gw.redis, {
      deviceId: this.deviceId,
      connectionId: this.connectionId,
      holder: this.token,
      orgId: item.pin.orgId,
      accountId: item.pin.accountId,
      tags: stopped,
    });
  }

  private probeKey(id: string): Buffer {
    return Buffer.from(`cp10:${createHash("sha256").update(id, "utf8").digest("hex")}`, "ascii");
  }

  /** A delayed pong must never hold up the stop and cancellation lane. */
  private probe(req: RequestFrame, queuedAt: number | undefined, cap: number): void {
    const { id } = req;
    const payload = this.probeKey(id);
    const key = payload.toString("hex");
    const start = performance.now();
    const wall = Date.now();
    const refuse = () =>
      this.store({ id }, "Unable to establish a fresh service network lease; retry");
    if (queuedAt === undefined || this.probes.size >= 32 || this.probes.has(key) || !this.serving) {
      void refuse();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      this.probes.delete(key);
    };
    const cancel = () => {
      finish();
      void refuse();
    };
    const timer = setTimeout(cancel, TRANSPORT_BOUND_MS);
    let consumed = false;
    const dispatch = async () => {
      try {
        const clock = await transitClock(() => this.gw.redis.time());
        const current = await this.current(false, req.body);
        if (!this.probes.has(key)) return;
        const now = Date.now();
        const elapsed = performance.now() - start;
        if (
          !current ||
          elapsed > TRANSPORT_BOUND_MS ||
          now - wall > TRANSPORT_BOUND_MS ||
          now < wall ||
          Math.abs(now - wall - elapsed) > 100 ||
          this.gw.maxFrameBytes() < cap
        )
          return cancel();
        const text = JSON.stringify(timedFrame(req, queuedAt, clock("end")));
        if (Buffer.byteLength(text) > cap) return cancel();
        finish();
        this.socket.send(text);
      } catch {
        if (this.probes.has(key)) cancel();
        else this.close(DEVICE_CLOSE.internal, "Request delivery failed");
      }
    };
    this.probes.set(key, {
      cancel,
      pong: () => {
        if (consumed) return;
        consumed = true;
        void this.inOrg(dispatch);
      },
    });
    try {
      this.socket.ping(payload);
    } catch {
      cancel();
    }
  }

  /** The next ping (a chain of timeouts; the lease renewal is LockService's, not this timer's). */
  private schedulePing(): void {
    this.pingTimer = setTimeout(() => {
      this.ping();
      if (this.state !== "closed") this.schedulePing();
    }, this.gw.pingIntervalMs);
  }

  private ping(): void {
    if (this.state === "closed") return;
    if (this.missedPongs >= 2) {
      this.gw.log.info("device connection missed two pongs", { deviceId: this.deviceId });
      this.socket.terminate();
      void this.shutdown(); // never rejects
      return;
    }
    this.missedPongs++;
    this.socket.ping();
    // a backstop for a lost nudge (the bus delivers at most once)
    if (this.state === "holding" && this.ready) {
      this.streams.checkAll();
      void this.publishCapacity().then(
        () => {
          this.publishFailures = 0;
        },
        (e: unknown) => {
          // the key lives three pings: a transient failure is retried on the next ping, and
          // only failures that would let the key expire close the connection
          this.publishFailures++;
          this.gw.log.warn("could not publish a device connection's capacity", {
            deviceId: this.deviceId,
            failures: this.publishFailures,
            error: errMsg(e),
          });
          if (this.publishFailures >= MAX_PUBLISH_FAILURES)
            void this.close(DEVICE_CLOSE.internal, "Capacity publication failed; reconnect");
        },
      );
      this.drain();
    }
    if (this.state === "holding" && Date.now() - this.lastAuth >= this.gw.reauthEveryMs) {
      this.lastAuth = Date.now();
      void this.reauthenticate();
    }
  }

  /**
   * The credential still stands (membership, org and device are read live); a deleted device
   * closes as deleted, like its revocation does. Then the device's provider is still on
   * ({@link checkProvider}): the backstop that bounds a lost switch-off notice to one period.
   */
  private async reauthenticate(): Promise<void> {
    try {
      const id = await this.gw.machines.authenticate(this.credential);
      if (id === null || id.machineId !== this.identity.machineId) {
        const deleted = await this.gw.machines.isDeviceDeleted(this.deviceId);
        this.closeReason = deleted ? "deleted" : "revoked";
        this.close(
          DEVICE_CLOSE.revoked,
          deleted ? "the device was deleted" : "the machine was disconnected",
        );
        return;
      }
      await this.checkProvider();
    } catch (e) {
      this.gw.log.warn("could not re-check a device credential", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
    }
  }

  /**
   * The periodic check of the device's provider: reads only its switch state
   * (`DialInHandlers.switchedOff`) and closes the machine with {@link DEVICE_CLOSE.providerOff}
   * when it is switched off ({@link closeProviderOff}). A read that fails throws, and the caller
   * keeps the connection (the next check reads again).
   */
  private async checkProvider(): Promise<void> {
    if (this.state !== "holding") return;
    if (await this.gw.handlers.switchedOff(this.identity.orgId, this.provider))
      await this.closeProviderOff();
  }

  /**
   * The device's provider is switched off: unless `owe` is false (the switch-off notice, whose
   * transaction owed them), owes the stop of the host services on the device not owed yet
   * (`DialInMachines.oweProviderOffStops`; a failure is logged), then closes with
   * {@link DEVICE_CLOSE.providerOff}. Runs once per connection: frames arriving meanwhile start
   * no second backstop transaction.
   */
  async closeProviderOff(owe = true): Promise<void> {
    if (this.state === "closed" || this.closingProviderOff) return;
    this.closingProviderOff = true;
    if (owe) await this.inOrg(() => this.gw.oweProviderOffStops(this.identity));
    this.gw.log.info("device provider switched off; closing its machine", {
      deviceId: this.deviceId,
      machineId: this.identity.machineId,
    });
    await this.close(DEVICE_CLOSE.providerOff, "the device's provider is switched off");
  }

  private traffic(): void {
    const now = Date.now();
    if (now - this.lastTouch < TOUCH_EVERY_MS) return;
    this.lastTouch = now;
    this.gw.machines.touch(this.identity.machineId).catch((e: unknown) => {
      this.gw.log.warn("could not mark a machine seen", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
    });
  }

  /** Closes the socket with `code` and hands the lease back; idempotent. */
  close(code: number, reason: string): Promise<void> {
    if (this.state !== "closed") {
      try {
        this.socket.close(code, reason);
      } catch {
        this.socket.terminate();
      }
    }
    return this.shutdown();
  }

  /**
   * Stops timers and subscriptions, releases the lease (a lost one is abandoned) and tells the
   * provider that accepted the hello why the connection ended (`onClose`).
   */
  shutdown(): Promise<void> {
    if (this.released) return this.released;
    this.state = "closed";
    this.callbackQueue?.dispose();
    this.ready = false;
    clearTimeout(this.helloTimer);
    clearTimeout(this.pingTimer);
    const lease = this.lease;
    // never rejects: timers, listeners and chains call close() without awaiting it
    this.released = (async () => {
      this.ended.abort();
      for (const probe of this.probes.values()) probe.cancel();
      this.streams.closeAll();
      // a consent write already running ends before a newer connection can claim the lease
      await this.consentWrites;
      try {
        await this.gw.redis.del(deviceTransportKey(this.deviceId, this.token));
        if (lease) {
          if (lease.lost.aborted) lease.abandon();
          else await lease.release();
          await this.gw.redis.eval(
            DELETE_ADDR,
            2,
            deviceLeaseKey(this.deviceId),
            deviceHolderAddrKey(this.deviceId),
            this.token,
          );
        }
      } catch (e) {
        this.gw.log.warn("could not release a device lease", {
          deviceId: this.deviceId,
          error: errMsg(e),
        });
      }
      await Promise.all(this.unsubscribes.splice(0).map((u) => u().catch(() => {})));
      if (lease) {
        this.gw.log.info("device disconnected", {
          deviceId: this.deviceId,
          machineId: this.identity.machineId,
        });
      }
      await this.gw.finish(this, () => this.tellClosed());
    })().catch((e: unknown) => {
      this.gw.forget(this);
      this.gw.log.warn("could not end a device connection", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
    });
    return this.released;
  }

  /** The machine and connection a provider callback is about (a fresh object per call). */
  private info(): DialInConnectionInfo {
    return {
      machineId: this.identity.machineId,
      connectionId: this.connectionId,
      orgId: this.identity.orgId,
    };
  }

  /** The provider's `onClose`, after the lease is handed back; its failure is only logged. */
  private async tellClosed(): Promise<void> {
    const accepted = this.accepted;
    this.accepted = undefined;
    const handler = accepted?.handler;
    if (!handler?.onClose) return;
    const deadline = new Error("close deadline");
    let timer: NodeJS.Timeout | undefined;
    try {
      // The connection signal is already aborted. Bound cleanup independently, after release.
      await Promise.race([
        this.inOrg(() => handler.onClose?.(this.deviceId, this.closeReason, this.info())),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(deadline), DEVICES_STOP_MS);
        }),
      ]);
    } catch (error) {
      this.gw.log.warn("device provider failed onClose", {
        deviceId: this.deviceId,
        code: error === deadline ? "timeout" : "failed",
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

/** What the device connection route learns before the upgrade: who connects and what it speaks. */
export type DialInAdmission =
  | { identity: MachineIdentity; serving: DialInServing }
  | { identity: MachineIdentity; unavailable: DialInUnavailable["unavailable"] }
  | null;

/**
 * The gateway role's half of the dial-in relay (environments spec §13.4): holds the WebSocket
 * connections of connected machines (`GET /device/connect`, routes.ts) and speaks the dial-in
 * envelope with them. One connection per device across replicas, under the lease
 * `capk:device-lease:<deviceId>` (the newest connection wins: it publishes
 * `device.takeover.<deviceId>` and the holder lets go). A hello is answered by the device's
 * provider (`DialInHandler.onHello`, {@link DialInHandlers}) once the lease is held; only an
 * accepted hello gets `ready`. The holder drains `capk:device-req:<deviceId>` on every
 * `device.req.<deviceId>` nudge, once after `ready` and on every ping, marking each forwarded
 * request taken for its device (`capk:device-taken:<id>`, TTL the reconnect grace plus the
 * request's deadline plus a margin). A `res` is accepted only for a request taken for the socket's
 * device: it is stored under `capk:device-res:<id>` for the rest of that TTL and published on
 * `device.res.<id>`. An `event` goes to the provider's `onFrame` (a machine's consent report,
 * in the hello and in a `consent` event, is recorded first, `MachineConsents`); the close to its
 * `onClose`.
 * `device.revoked.<deviceId>` closes the connection of that machine only (ruling R16). Device
 * streams ({@link DialInStreams}) run straight over the socket, so only the holder opens them; it
 * writes its internal address under `capk:device-holder-addr:<deviceId>` next to the lease for
 * the other replicas to hop to. The sockets are this process's own; everything other replicas
 * need is in Redis.
 */
@Injectable()
export class DialInGateway {
  readonly callbackBytes = new CallbackBytes();
  private installation: { db: KernelDb; signal: AbortSignal } | undefined;
  private boot: { dispose: () => Promise<void> } | undefined;
  isolatedFixture() {
    return this.installation;
  }

  /**
   * Isolated serving as every gateway replica installs it at boot: a device-local connection
   * also takes isolated items (one queue peek when its ordinary queue is empty). Only an isolated
   * relay capture enqueues them, and only for a revision placed isolated: none before the 5.3a
   * marking.
   */
  onApplicationBootstrap() {
    if (this.installation || !(this.kdb instanceof KernelDb)) return;
    this.boot = this.install(this.kdb);
  }

  /** The boot installation ends with the process: its controller aborts, its connections withdraw. */
  async onApplicationShutdown() {
    const boot = this.boot;
    this.boot = undefined;
    await boot?.dispose();
  }

  /**
   * Test seam: isolated serving under the named test admission. It supersedes the boot
   * installation; a second test installation is refused.
   */
  async installIsolatedForTest(db: KernelDb, options: KernelIsolationTestSeams) {
    requireDeviceFixture(db, options);
    if (this.installation && !this.boot) throw new Error("Fixture already installed");
    const boot = this.boot;
    this.boot = undefined;
    this.installation = undefined;
    // the boot installation's connections withdraw before the test one serves
    await boot?.dispose();
    if (this.installation) throw new Error("Fixture already installed");
    return this.install(db);
  }

  private install(db: KernelDb) {
    const controller = new AbortController();
    const fixture = { db, signal: controller.signal };
    this.installation = fixture;
    return {
      draining: (id: string) =>
        this.installation === fixture
          ? [...this.connections].find((c) => c.connectionId === id)?.fixtureDrain()
          : undefined,
      dispose: async () => {
        controller.abort();
        if (this.installation === fixture) this.installation = undefined;
        await Promise.all([...this.connections].map((c) => c.withdrawFixture(controller.signal)));
      },
    };
  }

  /** This replica's open connections (the sockets cannot live anywhere else). */
  private readonly connections = new Set<DeviceConnection>();
  private readonly closing = new Set<Promise<void>>();
  private stopping = false;
  /** How often connections are pinged ({@link PING_INTERVAL_MS}; a test seam). */
  pingIntervalMs = PING_INTERVAL_MS;
  settlementTimeoutMs = 30000;
  /** How long a machine has to answer a stream open ({@link STREAM_OPEN_TIMEOUT_MS}; test seam). */
  streamOpenTimeoutMs = STREAM_OPEN_TIMEOUT_MS;
  /** How often a held connection re-checks its credential ({@link REAUTH_EVERY_MS}; test seam). */
  reauthEveryMs = REAUTH_EVERY_MS;

  constructor(
    @Inject(DialInMachines)
    readonly machines: Pick<
      DialInMachines,
      | "authenticate"
      | "isDeviceDeleted"
      | "recordConnect"
      | "reportProcessGroup"
      | "settlement"
      | "confirmSettlement"
      | "challengeDebt"
      | "acceptDebt"
      | "oweConnectedReductions"
      | "oweConnectedStops"
      | "dispatchGeneration"
      | "touch"
      | "oweProviderOffStops"
    >,
    @Inject(DialInHandlers) readonly handlers: Pick<DialInHandlers, "forDevice" | "switchedOff">,
    @Inject(LockService) readonly locks: Pick<LockService, "hold">,
    @Inject(KERNEL_BUS) readonly bus: ExtensionContext["bus"],
    @Inject(REDIS) readonly redis: Redis,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KERNEL_LOGGER) readonly log: Pick<KernelLogger, "info" | "warn">,
    @Inject(DialInAccess) access: Pick<DialInAccess, "serveStreams">,
    /** The consent reports of connected machines (mid-connection `consent` events). */
    @Inject(MachineConsents) readonly consents: Pick<MachineConsents, "record">,
    @Inject(ServiceNetworks) readonly networks: Pick<ServiceNetworks, "access">,
    @Inject(DeviceSettingsPush) readonly settings: Pick<DeviceSettingsPush, "sendCurrent">,
    /** Verifies isolated items' admission MACs (`admission-mac.ts`). */
    @Inject(KEYRING) readonly keyring: Keyring,
    /** The database the boot installation reads isolated facts from. */
    @Inject(KernelDb) private readonly kdb: KernelDb,
  ) {
    // ctx.dialIn.openStream on this process reaches the sockets this gateway holds
    access.serveStreams(this);
  }

  /**
   * This replica's internal origin for device stream hops: `gateway.internalUrl`, else
   * `http://<host>:<http.port>` (with `http.port` 0, the port the connection arrived on). The host
   * is `http.host` when it names one address (a replica on 127.0.0.1 is reached there), otherwise,
   * for a wildcard listener, this machine's hostname.
   */
  internalAddress(localPort?: number): string {
    const c = this.config.get();
    if (c.gateway.internalUrl !== undefined) return c.gateway.internalUrl.replace(/\/+$/, "");
    const port = c.http.port !== 0 ? c.http.port : (localPort ?? 0);
    const wildcard = c.http.host === "0.0.0.0" || c.http.host === "::";
    const host = wildcard
      ? hostname()
      : c.http.host.includes(":")
        ? `[${c.http.host}]`
        : c.http.host;
    return `http://${host}:${port}`;
  }

  /** The connection of `deviceId` this replica holds and serves, if any. */
  private serving(deviceId: string): DeviceConnection | undefined {
    for (const c of this.connections) if (c.deviceId === deviceId && c.serving) return c;
    return undefined;
  }

  /** Whether this replica holds `deviceId`'s machine socket (past `ready`). */
  holdsLocally(deviceId: string): boolean {
    return this.serving(deviceId) !== undefined;
  }

  /**
   * The id of the connection this replica serves `deviceId`'s machine on, or undefined. A bound
   * isolated stream fixes it at mint and ends once it changes (a reconnect, another holder).
   */
  servingConnectionId(deviceId: string): string | undefined {
    return this.serving(deviceId)?.connectionId;
  }

  /**
   * The internal address of the gateway replica holding `deviceId`'s machine
   * (`capk:device-holder-addr:<deviceId>`, read under the current lease token), or null when no
   * replica holds it or its holder has not recorded its address yet.
   */
  async holderAddress(deviceId: string): Promise<string | null> {
    const r = await this.redis.eval(
      READ_ADDR,
      2,
      deviceLeaseKey(deviceId),
      deviceHolderAddrKey(deviceId),
    );
    return typeof r === "string" ? r : null;
  }

  /**
   * Opens a stream to `deviceId`'s machine over the socket this replica holds
   * ({@link DialInStreams}). Throws `DialInStreamElsewhereError` when another replica holds it
   * (hop to {@link holderAddress}), `DeviceOfflineError` when none does.
   */
  async openStream(
    deviceId: string,
    body: unknown,
    signal: AbortSignal,
    expectedConnectionId?: string,
  ): Promise<DeviceStream> {
    const conn = this.serving(deviceId);
    if (conn && expectedConnectionId !== undefined && conn.connectionId !== expectedConnectionId)
      throw new DeviceOfflineError(deviceId);
    if (conn !== undefined) return conn.openStream(body, signal);
    const holder = await this.redis.get(deviceLeaseKey(deviceId));
    // a connection of this replica still claiming or before ready is not elsewhere
    const mine = [...this.connections].some((c) => c.token === holder);
    if (holder !== null && !mine) throw new DialInStreamElsewhereError(deviceId);
    throw new DeviceOfflineError(deviceId);
  }

  graceMs(): number {
    return this.config.get().devices.dialIn.reconnectGraceSeconds * 1000;
  }

  leaseTtlMs(): number {
    return this.config.get().devices.dialIn.leaseTtlMs;
  }

  maxFrameBytes(): number {
    return this.config.get().devices.dialIn.maxFrameBytes;
  }

  allowConnect(deviceId: string): Promise<boolean> {
    return withinDeviceLimit(this.redis, "connect", deviceId, 30);
  }

  /**
   * Who a `Bearer` machine credential stands for and the provider serving its device (checked
   * before the upgrade): null for an unknown or revoked credential.
   */
  async admit(credential: string): Promise<DialInAdmission> {
    // org-filter: deployment-wide lookup of a machine credential before its org is known
    const identity = await asPlatform("dial-in credential lookup", () =>
      this.machines.authenticate(credential),
    );
    if (identity === null) return null;
    const serving = await withOrgScope(identity.orgId, () =>
      this.handlers.forDevice(identity.deviceId),
    );
    return "unavailable" in serving
      ? { identity, unavailable: serving.unavailable }
      : { identity, serving };
  }

  /**
   * Serves one upgraded socket of a machine until it closes, speaking `protocol` (the route
   * admitted it). The credential and the provider are checked again here, with the socket paused,
   * so a credential revoked or a provider switched off since the upgrade check never gets a
   * connection.
   */
  async accept(
    socket: WebSocket,
    credential: string,
    protocol: string,
    localPort?: number,
  ): Promise<void> {
    socket.pause();
    try {
      if (this.stopping) {
        socket.close(DEVICE_CLOSE.shutdown, "shutting down");
        return;
      }
      const admission = await this.admit(credential);
      if (socket.readyState !== socket.OPEN) return;
      if (this.stopping) {
        socket.close(DEVICE_CLOSE.shutdown, "shutting down");
        return;
      }
      if (!admission) {
        socket.close(DEVICE_CLOSE.revoked, "Reconnect with a current credential");
        return;
      }
      if ("unavailable" in admission && admission.unavailable === "off") {
        // terminal for the program: it stops its host services (owed here too, as a backstop)
        await this.oweProviderOffStops(admission.identity);
        if (socket.readyState === socket.OPEN)
          socket.close(DEVICE_CLOSE.providerOff, "the device's provider is switched off");
        return;
      }
      if (
        !("serving" in admission) ||
        admission.serving.protocol !== protocol ||
        !DIAL_IN_PROTOCOL_RE.test(protocol)
      ) {
        socket.close(DEVICE_CLOSE.protocol, "the device's provider is unavailable");
        return;
      }
      const conn = new DeviceConnection(
        this,
        socket,
        admission.identity,
        credential,
        protocol,
        localPort,
        admission.serving.plugin,
      );
      this.connections.add(conn);
      conn.start();
    } catch (error) {
      this.log.warn("could not authenticate a device connection", { error: errMsg(error) });
      socket.close(DEVICE_CLOSE.internal, "Authentication unavailable; reconnect");
    } finally {
      socket.resume();
    }
  }

  /**
   * How many devices this process holds the connection of (replica presence reports it): only
   * sockets past the hello that hold their device's lease, so a socket still claiming or being
   * replaced by a newer one does not count a device twice.
   */
  connectionCount(): number {
    let n = 0;
    for (const c of this.connections) if (c.serving) n++;
    return n;
  }

  /**
   * The switch-off notice (`device.provider-off`, published by the `device-provider-off` job the
   * switch-off's transaction owed): the provider's switch state is read once per org among the
   * connections this replica holds of its devices (in `orgId`, every org when null), and those of
   * an org where it is off are closed with {@link DEVICE_CLOSE.providerOff} (a notice that raced
   * a switch-on closes nothing; a read that fails leaves the org to its connections' own checks).
   */
  async providerOff(notice: DeviceProviderOffNotice): Promise<void> {
    // one switch-state read per org, then a close of each of its connections (no DB work each:
    // the switch-off's transaction owed their stops)
    const byOrg = new Map<string, DeviceConnection[]>();
    for (const c of this.connections) {
      if (c.state === "closed" || c.provider !== notice.provider) continue;
      if (notice.orgId !== null && c.identity.orgId !== notice.orgId) continue;
      const list = byOrg.get(c.identity.orgId) ?? [];
      list.push(c);
      byOrg.set(c.identity.orgId, list);
    }
    for (const [orgId, conns] of byOrg) {
      let off: boolean;
      try {
        off = await withOrgScope(orgId, () => this.handlers.switchedOff(orgId, notice.provider));
      } catch (e) {
        // the connections' own checks read again
        this.log.warn("could not read a device provider's switch", {
          orgId,
          plugin: notice.provider,
          error: errMsg(e),
        });
        continue;
      }
      if (off) await Promise.all(conns.map((c) => c.closeProviderOff(false)));
    }
  }

  /** @internal owes a device's host service stops (logged on failure, never thrown). */
  async oweProviderOffStops(identity: MachineIdentity): Promise<void> {
    try {
      await withOrgScope(identity.orgId, () =>
        this.machines.oweProviderOffStops(identity.orgId, identity.deviceId),
      );
    } catch (e) {
      this.log.warn("could not owe a device's host service stops", {
        deviceId: identity.deviceId,
        error: errMsg(e),
      });
    }
  }

  /** @internal Keep a bounded terminal notification visible to drain after dropping the socket. */
  async finish(conn: DeviceConnection, notify: () => Promise<void>): Promise<void> {
    this.forget(conn);
    const notification = Promise.resolve().then(notify);
    this.closing.add(notification);
    try {
      await notification;
    } finally {
      this.closing.delete(notification);
    }
  }

  /** @internal a connection that ended. */
  forget(conn: DeviceConnection): void {
    this.connections.delete(conn);
  }

  /** Closes every connection (1001) and hands their leases back. */
  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.all(
      [...this.connections]
        .map((c) => c.close(DEVICE_CLOSE.shutdown, "shutting down"))
        .concat([...this.closing]),
    );
  }
}

const PEEK = `-- isolated:take
if redis.call('GET',KEYS[1])~=ARGV[1] then return nil end
local head=redis.call('LINDEX',KEYS[2],0)
if head and #head>tonumber(ARGV[2]) then redis.call('LPOP',KEYS[2]) return 0 end
return head`;
const DROP = `if redis.call('LINDEX',KEYS[1],0)==ARGV[1] then redis.call('LPOP',KEYS[1]) end`;
const CLAIM = `-- isolated:claim
${isolatedOwner}
if redis.call('LINDEX',KEYS[3],0)~=ARGV[2] then return 0 end
local item=cjson.decode(ARGV[2])
if not owner(item) then return 0 end
redis.call('LPOP',KEYS[3])
if not matches() or now>=item.expiresAt or redis.call('HGET',KEYS[5],'phase')~='queued' then return 0 end
redis.call('HSET',KEYS[5],'phase','claimed')
return 1`;
const RESERVE = `-- isolated:reserve
${isolatedOwner}
local item=cjson.decode(ARGV[2])
if not matches() or not owner(item) or now>=item.expiresAt or redis.call('HGET',KEYS[5],'phase')~='claimed' then return 0 end
redis.call('HSET',KEYS[5],'phase','may-have-sent')
return 1`;
const ANSWER = `-- isolated:answer
${isolatedOwner}
local item=cjson.decode(ARGV[2])
if not matches() or not owner(item) or redis.call('HGET',KEYS[5],'phase')~='may-have-sent' then return 0 end
-- The caller has gone, so nothing is answered. The device has confirmed the end: free its slot.
if redis.call('HEXISTS',KEYS[5],'closed')==1 then
 if redis.call('HEXISTS',KEYS[5],'ended')==1 then return 0 end
 redis.call('HSET',KEYS[5],'ended',1)
 redis.call('ZREM',KEYS[4],ARGV[4])
 return 2
end
if now>=item.expiresAt then return 0 end
redis.call('HSET',KEYS[5],'phase','answered')
redis.call('ZREM',KEYS[4],ARGV[4])
redis.call('SET',KEYS[6],ARGV[5],'PX',redis.call('PTTL',KEYS[5]))
return 1`;
