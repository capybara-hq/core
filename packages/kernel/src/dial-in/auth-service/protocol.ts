import { randomBytes } from "node:crypto";
import type { LocalizedName } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { sha256Hex } from "../../identity/hash.js";

/** The 20 consonants a user code is made of (no vowels: no words; no look-alike letters). */
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
export const USER_CODE_LENGTH = 8;
export const DEVICE_CODE_PREFIX = "cap_dvc_";
export const DEVICE_CODE_RE = /^cap_dvc_[A-Za-z0-9_-]{43}$/;
/** What `slow_down` adds to the poll interval (RFC 8628 §3.5). */
export const SLOW_DOWN_STEP_SECONDS = 5;
/** Polls this much earlier than the interval are still on time (network jitter). */
export const POLL_JITTER_MS = 500;
/** The web page that confirms a code: `<http.publicUrl>/devices/link`. */
export const DEVICE_PAGE_PATH = "/devices/link";
/** The machine's WebSocket route: `ws(s)://<http.publicUrl host>/device/connect`. */
export const DEVICE_CONNECT_PATH = "/device/connect";

/** The sign-in state of one device code: `capk:device-auth:v9:<sha256(deviceCode)>` (a hash). */
export const deviceAuthKey = (deviceCode: string): string => authKeyOf(sha256Hex(deviceCode));
export const authKeyOf = (deviceCodeHash: string) => `capk:device-auth:v9:${deviceCodeHash}`;
/** The reviewed snapshot of one existing local device: `capk:device-review:v1:<reference>`. */
export const reviewKey = (reference: string) => `capk:device-review:v1:${reference}`;
export const REVIEW_PREFIX = "cap_sel_";
/** The user code's pointer to its device code's hash: `capk:device-user:v9:<XXXX-XXXX>`. */
export const deviceUserKey = (userCode: string): string => `capk:device-user:v9:${userCode}`;

/**
 * The poll (`ARGV[1]` now in ms, `ARGV[2]` jitter ms, `ARGV[3]` slow-down step s). Missing →
 * `expired`. Earlier than the interval → `slow_down` with the grown interval. Approved → the
 * parked grant, and the code is deleted (get-and-delete: the credential is handed out once).
 * Otherwise the status (`pending`, `claimed`, `denied`). Every poll records its time.
 */
export const POLL_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {'expired'} end
local now = tonumber(ARGV[1])
local interval = tonumber(redis.call('HGET', KEYS[1], 'interval'))
local last = redis.call('HGET', KEYS[1], 'lastPollAt')
redis.call('HSET', KEYS[1], 'lastPollAt', ARGV[1])
if last and now - tonumber(last) < interval * 1000 - tonumber(ARGV[2]) then
  interval = interval + tonumber(ARGV[3])
  redis.call('HSET', KEYS[1], 'interval', interval)
  return {'slow_down', tostring(interval)}
end
local status = redis.call('HGET', KEYS[1], 'status')
if status == 'approved' then
  local grant = redis.call('HGET', KEYS[1], 'grant')
  redis.call('DEL', KEYS[1])
  return {'approved', grant}
end
return {status}
`;

/** Writes the user code's pointer (`ARGV[1]`, TTL `ARGV[2]` s) unless the code is in use. */
export const CREATE_POINTER_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1
`;

/** Moves the status from `ARGV[1]` to `ARGV[2]` (setting field `ARGV[3]` to `ARGV[4]` if given). */
export const TRANSITION_SCRIPT = `
if redis.call('HGET', KEYS[1], 'status') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'status', ARGV[2])
if ARGV[3] then redis.call('HSET', KEYS[1], ARGV[3], ARGV[4]) end
return 1
`;

/** The machine as `authorize` described it. */
export interface DeviceMachineInfo {
  name: string;
  os: "darwin" | "linux";
  arch: string;
  programVersion: string;
  /** The dial-in protocol the program speaks: only providers declaring it may take the machine. */
  protocol: string;
}

/** A dial-in provider a pending code may choose, with the person's devices of it. */
export interface DialInProviderChoice {
  plugin: string;
  displayName: LocalizedName;
  devices: {
    id: string;
    name: string;
    /** An existing local device of a deferred code: its active machine A under review. */
    machineId?: string;
    /** The opaque reference to that exact snapshot, required at confirm. */
    selection?: string;
    /** An existing local device without an active machine: confirm attaches the login directly. */
    attach?: true;
  }[];
  canCreate?: false;
}

export interface CodeInfo {
  machine: DeviceMachineInfo;
  /** Set by authorize-local: existing local devices are replaced only by a finished proposal. */
  deferred?: boolean;
  userCode: string;
  expiresAt: string;
}

export interface Grant {
  credential: string;
  orgId: string;
  deviceId: string;
}

/** What a confirmation reviewed: the code, session, person, org, provider, device and machine A. */
export interface Review {
  codeHash: string;
  accountId: string;
  sessionId: string;
  orgId: string;
  provider: string;
  deviceId: string;
  machineId: string;
}

/** A proposal recorded for an existing local device, its candidate secret not yet parked. */
export interface Proposed {
  deviceId: string;
  orgId: string;
  candidate: string;
  predecessorId: string;
}

/** The confirmation's answer: an issued machine, or a replacement waiting for its finish. */
export type ConfirmResult =
  | { deviceId: string; machineId: string }
  | { deviceId: string; pending: true; predecessorId: string };

/** A machine committed by a confirmation, its credential not yet parked. */
export interface Issued {
  deviceId: string;
  machineId: string;
  accountId: string;
  grant: Grant;
}

/**
 * `pending`: waiting for the person; `claimed`: a confirmation is writing the machine (polls see
 * it as pending; a failed confirmation puts it back); `approved`: the credential is parked;
 * `denied`.
 */
export type Status = "pending" | "claimed" | "approved" | "denied";

export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  interval: number;
  expiresIn: number;
}

/** The parked result of a deferred replacement: a staged secret, no machine, no dispatch rights. */
export interface ReplacementGrant {
  orgId: string;
  deviceId: string;
  candidate: string;
  expectedMachineId: string;
}

export interface Connection {
  connectUrl: string;
  reconnectGraceSeconds: number;
  /** `devices.dialIn.maxFrameBytes`: the program never sends a larger frame (ruling R26). */
  maxFrameBytes: number;
  /** The device's name (`devices.name`; null when it has none), for `capybara-device status`. */
  deviceName: string | null;
  /** The organization's name (`orgs.name`), for `capybara-device status`. */
  orgName: string;
}

/** A machine issued at once (creation); the program installs its credential. */
export type IssuedDeviceGrant = Grant & Connection & { kind: "issued" };
/** A proposed replacement: the program stages the candidate and finishes on the original machine. */
export type ReplacementDeviceGrant = ReplacementGrant & Connection & { kind: "replacement" };
export type DeviceGrant = IssuedDeviceGrant | ReplacementDeviceGrant;

export const codeInvalid = () =>
  new ApiError(
    "device_sign_in.code_invalid",
    "This code is unknown or has expired; check the code shown by capybara-device, or run capybara-device login again",
  );

export const expired = () =>
  new ApiError(
    "device_sign_in.expired",
    "This sign-in code has expired or was already used; run capybara-device login again",
  );

/** A user code as typed → `XXXX-XXXX`, or null when it cannot be one. */
export function normalizeUserCode(input: string): string | null {
  const s = input.toUpperCase().replace(/[\s-]/g, "");
  if (s.length !== USER_CODE_LENGTH) return null;
  for (const c of s) if (!USER_CODE_ALPHABET.includes(c)) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** A uniformly random user code (rejection sampling keeps every letter equally likely). */
export function newUserCode(): string {
  const n = USER_CODE_ALPHABET.length;
  const limit = 256 - (256 % n);
  let out = "";
  while (out.length < USER_CODE_LENGTH) {
    for (const b of randomBytes(USER_CODE_LENGTH * 2)) {
      if (b < limit && out.length < USER_CODE_LENGTH) out += USER_CODE_ALPHABET[b % n];
    }
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}
