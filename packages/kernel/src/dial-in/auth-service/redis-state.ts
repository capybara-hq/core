import { randomBytes } from "node:crypto";
import type { Redis } from "ioredis";
import { ApiError } from "../../errors.js";
import { sha256Hex } from "../../identity/hash.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import type { KernelLogger } from "../../log.js";
import {
  authKeyOf,
  type CodeInfo,
  CREATE_POINTER_SCRIPT,
  codeInvalid,
  DEVICE_CODE_PREFIX,
  DEVICE_CODE_RE,
  DEVICE_CONNECT_PATH,
  DEVICE_PAGE_PATH,
  type DeviceAuthorization,
  type DeviceGrant,
  type DeviceMachineInfo,
  deviceAuthKey,
  deviceUserKey,
  expired,
  type Grant,
  newUserCode,
  normalizeUserCode,
  POLL_JITTER_MS,
  POLL_SCRIPT,
  REVIEW_PREFIX,
  type ReplacementGrant,
  type Review,
  reviewKey,
  SLOW_DOWN_STEP_SECONDS,
  type Status,
  TRANSITION_SCRIPT,
} from "./protocol.js";

/** `http.publicUrl` without trailing slashes; unset → `device.unavailable`. */
export function getPublicUrl(config: Pick<KernelConfigService, "get">): string {
  const url = config.get().http.publicUrl;
  if (!url) {
    throw new ApiError(
      "device.unavailable",
      "Connecting machines needs http.publicUrl to be configured; ask the super admin",
    );
  }
  return url.replace(/\/+$/, "");
}

/** The machine's WebSocket URL: the public URL with `ws` / `wss` and `/device/connect`. */
export function getConnectUrl(config: Pick<KernelConfigService, "get">): string {
  return `${getPublicUrl(config).replace(/^http/i, "ws")}${DEVICE_CONNECT_PATH}`;
}

/** A new code pair for a machine. Needs `http.publicUrl` (the page and the connection URL). */
export async function authorizeCode(
  redis: Redis,
  config: Pick<KernelConfigService, "get">,
  machine: DeviceMachineInfo,
  deferred: boolean,
): Promise<DeviceAuthorization> {
  const web = getPublicUrl(config);
  const { authCodeTtlSeconds: ttl, pollIntervalSeconds: interval } = config.get().devices.dialIn;
  const deviceCode = DEVICE_CODE_PREFIX + randomBytes(32).toString("base64url");
  const hash = sha256Hex(deviceCode);
  for (let attempt = 0; ; attempt++) {
    const userCode = newUserCode();
    // the pointer first: a user code is never shared by two device codes
    const free = await redis.eval(CREATE_POINTER_SCRIPT, 1, deviceUserKey(userCode), hash, ttl);
    if (free !== 1) {
      if (attempt >= 4) throw new Error("could not find a free device user code");
      continue;
    }
    const info: CodeInfo = {
      machine,
      ...(deferred && { deferred }),
      userCode,
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
    };
    await redis
      .multi()
      .hset(authKeyOf(hash), {
        info: JSON.stringify(info),
        status: "pending" satisfies Status,
        interval: String(interval),
      })
      .expire(authKeyOf(hash), ttl)
      .exec();
    return {
      deviceCode,
      userCode,
      verificationUri: `${web}${DEVICE_PAGE_PATH}`,
      verificationUriComplete: `${web}${DEVICE_PAGE_PATH}?code=${userCode}`,
      interval,
      expiresIn: ttl,
    };
  }
}

/** The program's poll for an approved device grant. */
export async function pollDeviceToken(
  redis: Redis,
  db: KernelDb,
  config: Pick<KernelConfigService, "get">,
  deviceCode: string,
): Promise<DeviceGrant> {
  const connectUrl = getConnectUrl(config);
  if (!DEVICE_CODE_RE.test(deviceCode)) throw expired();
  const r = (await redis.eval(
    POLL_SCRIPT,
    1,
    deviceAuthKey(deviceCode),
    String(Date.now()),
    String(POLL_JITTER_MS),
    String(SLOW_DOWN_STEP_SECONDS),
  )) as [string, string?];
  switch (r[0]) {
    case "approved": {
      const parked = JSON.parse(r[1] as string) as Grant | ReplacementGrant;
      const dialIn = config.get().devices.dialIn;
      const [device, org] = await withOrgScope(parked.orgId, () =>
        Promise.all([
          db.db
            .selectFrom("devices")
            .select("name")
            .where("org_id", "=", parked.orgId)
            .where("id", "=", parked.deviceId)
            .executeTakeFirst(),
          db.db
            .selectFrom("orgs")
            .select("name")
            .where("id", "=", parked.orgId)
            // the grant's org exists: the device row it names references it
            .executeTakeFirstOrThrow(),
        ]),
      );
      const connection = {
        connectUrl,
        reconnectGraceSeconds: dialIn.reconnectGraceSeconds,
        maxFrameBytes: dialIn.maxFrameBytes,
        deviceName: device?.name ?? null,
        orgName: org.name,
      };
      return "candidate" in parked
        ? { kind: "replacement", ...parked, ...connection }
        : { kind: "issued", ...parked, ...connection };
    }
    case "slow_down":
      throw new ApiError(
        "device_sign_in.slow_down",
        `Polling too fast; wait ${r[1]} seconds between polls`,
        [{ interval: Number(r[1]) }],
      );
    case "denied":
      throw new ApiError("device_sign_in.denied", "The sign-in was denied in the browser");
    case "pending":
    case "claimed":
      throw new ApiError(
        "device_sign_in.authorization_pending",
        "Waiting for the code to be confirmed in the browser",
      );
    default:
      throw expired();
  }
}

/** The code behind a user code with status `status`, else `device_sign_in.code_invalid`. */
export async function lookupCode(
  redis: Redis,
  userCode: string,
  status: Status,
): Promise<{ info: CodeInfo; hash: string }> {
  const code = normalizeUserCode(userCode);
  if (code === null) throw codeInvalid();
  const hash = await redis.get(deviceUserKey(code));
  if (hash === null) throw codeInvalid();
  const [info, current] = await redis.hmget(authKeyOf(hash), "info", "status");
  if (info === null || info === undefined || current !== status) throw codeInvalid();
  return { info: JSON.parse(info) as CodeInfo, hash };
}

export async function transitionCode(
  redis: Redis,
  hash: string,
  from: Status,
  to: Status,
  grant?: string,
): Promise<boolean> {
  const args = grant === undefined ? [from, to] : [from, to, "grant", grant];
  return (await redis.eval(TRANSITION_SCRIPT, 1, authKeyOf(hash), ...args)) === 1;
}

/** Stores the snapshot of one reviewed device for the rest of the code's life; the reference. */
export async function storeReview(redis: Redis, review: Review, info: CodeInfo): Promise<string> {
  const reference = REVIEW_PREFIX + randomBytes(32).toString("base64url");
  const ttl = Math.max(1, Math.ceil((Date.parse(info.expiresAt) - Date.now()) / 1000));
  await redis.set(reviewKey(reference), JSON.stringify(review), "EX", ttl);
  return reference;
}

/**
 * Claims a reference once and requires its snapshot to be exactly this confirmation's code,
 * session, person, org, provider and device. A missing, used or other snapshot needs a fresh
 * review; the reference is spent either way.
 */
export async function claimReview(
  redis: Redis,
  reference: string | undefined,
  info: CodeInfo,
  now: Omit<Review, "machineId">,
): Promise<Review> {
  const stale = () =>
    new ApiError(
      "device_sign_in.code_invalid",
      "This device review is unknown or stale; reload the page and review the device again",
    );
  if (!info.deferred || reference === undefined || !reference.startsWith(REVIEW_PREFIX))
    throw stale();
  const raw = await redis.getdel(reviewKey(reference));
  if (raw === null) throw stale();
  const review = JSON.parse(raw) as Review;
  const { machineId: _a, ...bound } = review;
  if (JSON.stringify(Object.entries(bound).sort()) !== JSON.stringify(Object.entries(now).sort()))
    throw stale();
  return review;
}

/**
 * Parks the committed result for the poll. When that fails (the code expired meanwhile, or
 * Redis failed) `undo` withdraws it (an issued machine is revoked again, a proposal is
 * cancelled; the old machine is untouched), and the person is told to start over:
 * `device_sign_in.expired` / `device_sign_in.unavailable`.
 */
export async function parkGrant(
  redis: Redis,
  log: Pick<KernelLogger, "warn">,
  hash: string,
  info: CodeInfo,
  grant: string,
  subject: { deviceId: string },
  undo: () => Promise<void>,
  transition: (hash: string, from: Status, to: Status, grant?: string) => Promise<boolean>,
): Promise<void> {
  let parked: boolean;
  let failure: unknown;
  try {
    parked = await transition(hash, "claimed", "approved", grant);
  } catch (e) {
    parked = false;
    failure = e;
  }
  if (parked) {
    await redis.del(deviceUserKey(info.userCode)).catch((err: unknown) => {
      log.warn("could not delete a used device user code", { err });
    });
    return;
  }
  log.warn("device result could not be parked; it is withdrawn", {
    deviceId: subject.deviceId,
    err: failure,
  });
  try {
    await undo();
  } finally {
    // the program's next poll then ends with device_sign_in.expired instead of waiting out the TTL
    await redis.del(authKeyOf(hash), deviceUserKey(info.userCode)).catch(() => undefined);
  }
  if (failure === undefined) throw expired();
  throw new ApiError(
    "device_sign_in.unavailable",
    "The machine could not be connected; run capybara-device login again",
  );
}
