import { randomBytes } from "node:crypto";
import type { LocalizedName } from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import { DevicesService, dialInProviderUnavailable } from "../devices/devices.service.js";
import { deviceNotFound } from "../devices/errors.js";
import { ApiError } from "../errors.js";
import { ExtensionDisplayNames } from "../extensions/display-name.js";
import { audit } from "../identity/audit.js";
import { sha256Hex } from "../identity/hash.js";
import type { UserPrincipal } from "../identity/principal.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { authorizeOrgAction } from "../orgs/org.guard.js";
import { can } from "../orgs/roles.js";
import { DialInHandlers } from "./handlers.js";
import { DialInMachines, MACHINE_CREDENTIAL_PREFIX } from "./machines.js";
import { cancelElapsed, cancelPending, lockDevice } from "./relogin-ownership.js";

/** The 20 consonants a user code is made of (no vowels: no words; no look-alike letters). */
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;
const DEVICE_CODE_PREFIX = "cap_dvc_";
const DEVICE_CODE_RE = /^cap_dvc_[A-Za-z0-9_-]{43}$/;
/** What `slow_down` adds to the poll interval (RFC 8628 §3.5). */
export const SLOW_DOWN_STEP_SECONDS = 5;
/** Polls this much earlier than the interval are still on time (network jitter). */
const POLL_JITTER_MS = 500;
/** The web page that confirms a code: `<http.publicUrl>/devices/link`. */
export const DEVICE_PAGE_PATH = "/devices/link";
/** The machine's WebSocket route: `ws(s)://<http.publicUrl host>/device/connect`. */
export const DEVICE_CONNECT_PATH = "/device/connect";

/** The sign-in state of one device code: `capk:device-auth:v9:<sha256(deviceCode)>` (a hash). */
export const deviceAuthKey = (deviceCode: string): string => authKeyOf(sha256Hex(deviceCode));
const authKeyOf = (deviceCodeHash: string) => `capk:device-auth:v9:${deviceCodeHash}`;
/** The reviewed snapshot of one existing local device: `capk:device-review:v1:<reference>`. */
const reviewKey = (reference: string) => `capk:device-review:v1:${reference}`;
const REVIEW_PREFIX = "cap_sel_";
/** The user code's pointer to its device code's hash: `capk:device-user:v9:<XXXX-XXXX>`. */
export const deviceUserKey = (userCode: string): string => `capk:device-user:v9:${userCode}`;

/**
 * The poll (`ARGV[1]` now in ms, `ARGV[2]` jitter ms, `ARGV[3]` slow-down step s). Missing →
 * `expired`. Earlier than the interval → `slow_down` with the grown interval. Approved → the
 * parked grant, and the code is deleted (get-and-delete: the credential is handed out once).
 * Otherwise the status (`pending`, `claimed`, `denied`). Every poll records its time.
 */
const POLL = `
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
const CREATE_POINTER = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1
`;

/** Moves the status from `ARGV[1]` to `ARGV[2]` (setting field `ARGV[3]` to `ARGV[4]` if given). */
const TRANSITION = `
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

interface CodeInfo {
  machine: DeviceMachineInfo;
  /** Set by authorize-local: existing local devices are replaced only by a finished proposal. */
  deferred?: boolean;
  userCode: string;
  expiresAt: string;
}

interface Grant {
  credential: string;
  orgId: string;
  deviceId: string;
}

/** What a confirmation reviewed: the code, session, person, org, provider, device and machine A. */
interface Review {
  codeHash: string;
  accountId: string;
  sessionId: string;
  orgId: string;
  provider: string;
  deviceId: string;
  machineId: string;
}

/** A proposal recorded for an existing local device, its candidate secret not yet parked. */
interface Proposed {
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
interface Issued {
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
type Status = "pending" | "claimed" | "approved" | "denied";

export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  interval: number;
  expiresIn: number;
}

/** The parked result of a deferred replacement: a staged secret, no machine, no dispatch rights. */
interface ReplacementGrant {
  orgId: string;
  deviceId: string;
  candidate: string;
  expectedMachineId: string;
}

interface Connection {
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

const codeInvalid = () =>
  new ApiError(
    "device_sign_in.code_invalid",
    "This code is unknown or has expired; check the code shown by capybara-device, or run capybara-device login again",
  );

/** A user code as typed → `XXXX-XXXX`, or null when it cannot be one. */
export function normalizeUserCode(input: string): string | null {
  const s = input.toUpperCase().replace(/[\s-]/g, "");
  if (s.length !== USER_CODE_LENGTH) return null;
  for (const c of s) if (!USER_CODE_ALPHABET.includes(c)) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** A uniformly random user code (rejection sampling keeps every letter equally likely). */
function newUserCode(): string {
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

/**
 * Device authorization (environments spec §6.2, §13.3; the shape of RFC 8628). The program asks
 * for a code pair (`authorize`), the signed-in person confirms the user code on the web page
 * `/device` (`pending`, `confirm` or `deny`), and the program polls `token` until it gets the
 * machine credential, once. State lives only in Redis, both keys with the code's TTL
 * (`devices.dialIn.authCodeTtlSeconds`): `capk:device-auth:v9:<sha256(deviceCode)>` (a hash:
 * `info` JSON, `status`, `interval`, `lastPollAt`, the parked `grant`) and
 * `capk:device-user:v9:<userCode>` → the device code's hash. The device code itself is never stored.
 */
@Injectable()
export class DialInAuthService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(KernelConfigService)
    private readonly config: Pick<KernelConfigService, "get" | "fieldSource">,
    @Inject(DevicesService)
    private readonly devices: Pick<DevicesService, "createDialIn">,
    @Inject(DialInHandlers) private readonly dialIn: Pick<DialInHandlers, "onInOrg">,
    @Inject(ExtensionDisplayNames)
    private readonly displayNames: Pick<ExtensionDisplayNames, "many">,
    @Inject(DialInMachines)
    private readonly machines: Pick<
      DialInMachines,
      "issue" | "revokeMachine" | "machineOf" | "logOut"
    >,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
  ) {}

  /** A new code pair for a machine. Needs `http.publicUrl` (the page and the connection URL). */
  async authorize(machine: DeviceMachineInfo, deferred = false): Promise<DeviceAuthorization> {
    const web = this.publicUrl();
    const { authCodeTtlSeconds: ttl, pollIntervalSeconds: interval } =
      this.config.get().devices.dialIn;
    const deviceCode = DEVICE_CODE_PREFIX + randomBytes(32).toString("base64url");
    const hash = sha256Hex(deviceCode);
    for (let attempt = 0; ; attempt++) {
      const userCode = newUserCode();
      // the pointer first: a user code is never shared by two device codes
      const free = await this.redis.eval(CREATE_POINTER, 1, deviceUserKey(userCode), hash, ttl);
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
      await this.redis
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

  /**
   * The program's poll: the grant once the person confirmed (the code is consumed), else
   * `device_sign_in.authorization_pending`, `device_sign_in.slow_down` (details `[{ interval }]`, the grown
   * interval), `device_sign_in.denied` or `device_sign_in.expired` (also for an unknown code).
   */
  async token(deviceCode: string): Promise<DeviceGrant> {
    const connectUrl = this.connectUrl();
    if (!DEVICE_CODE_RE.test(deviceCode)) throw expired();
    const r = (await this.redis.eval(
      POLL,
      1,
      deviceAuthKey(deviceCode),
      String(Date.now()),
      String(POLL_JITTER_MS),
      String(SLOW_DOWN_STEP_SECONDS),
    )) as [string, string?];
    switch (r[0]) {
      case "approved": {
        const parked = JSON.parse(r[1] as string) as Grant | ReplacementGrant;
        const dialIn = this.config.get().devices.dialIn;
        const [device, org] = await withOrgScope(parked.orgId, () =>
          Promise.all([
            this.db.db
              .selectFrom("devices")
              .select("name")
              .where("org_id", "=", parked.orgId)
              .where("id", "=", parked.deviceId)
              .executeTakeFirst(),
            this.db.db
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

  /** The machine waiting behind a user code, for the confirmation page. */
  async pending(
    userCode: string,
    accountId: string,
  ): Promise<{ machine: DeviceMachineInfo; expiresAt: string }> {
    const { info, hash } = await this.lookup(userCode, "pending");
    // Authorize is anonymous. Only the first account opening the review may dismiss it.
    // A different first viewer can prevent denial, but cannot block confirmation by viewing.
    await this.redis.eval(
      `
      if redis.call('HGET', KEYS[1], 'status') == 'pending' then
        redis.call('HSETNX', KEYS[1], 'viewer', ARGV[1])
      end
    `,
      1,
      authKeyOf(hash),
      accountId,
    );
    return { machine: info.machine, expiresAt: info.expiresAt };
  }

  /**
   * The dial-in providers a pending code may choose in `orgId` (the person may use agents there,
   * `agents.use`): the ones on in the org whose protocol is the program's
   * ({@link DialInHandlers.onInOrg}), each with the person's own live devices of it there.
   */
  async providers(
    principal: UserPrincipal,
    input: { orgId: string; userCode: string },
  ): Promise<{ providers: DialInProviderChoice[]; requiredProtocol?: string }> {
    await authorizeOrgAction(this.db.db, principal, input.orgId, "agents.use");
    // a code is reviewed only through a web session (the selection is bound to its session)
    if (principal.via !== "session") return { providers: [] };
    const { info, hash } = await this.lookup(input.userCode, "pending");
    const available = await this.dialIn.onInOrg(input.orgId);
    const served = available.filter((p) => p.protocol === info.machine.protocol);
    if (served.length === 0) {
      const local = available.find((p) => p.protocol.startsWith("capybara-device/"));
      return local && info.machine.protocol.startsWith("capybara-device/")
        ? { providers: [], requiredProtocol: local.protocol.slice("capybara-device/".length) }
        : { providers: [] };
    }
    const plugins = served.map((p) => p.plugin);
    const local = info.machine.protocol === DEVICE_DIAL_IN_PROTOCOL;
    const [names, found] = await Promise.all([
      this.displayNames.many(plugins),
      this.db
        .selectFrom("devices")
        .select(["id", "name", "provider"])
        .where("org_id", "=", input.orgId)
        .where("owner_kind", "=", "personal")
        .where("owner_account_id", "=", principal.account.id)
        .where("provider", "in", plugins)
        .where("deleted_at", "is", null)
        .orderBy("created_at")
        .orderBy("id")
        .execute(),
    ]);
    // An existing local device with an active machine A is offered only to a deferred code, with
    // A and a reference to this exact snapshot: the original computer finishes the replacement.
    // One without an active machine has nothing to replace: any code may attach to it directly,
    // unless a replacement decision for it is still pending.
    const rows: ((typeof found)[number] & {
      machineId?: string;
      selection?: string;
      attach?: true;
    })[] = [];
    const ids = found.length ? found.map((r) => r.id) : [""];
    const [actives, pendingDecisions] = local
      ? await Promise.all([
          this.db
            .selectFrom("device_machines")
            .select(["id", "device_id", "account_id"])
            .where("org_id", "=", input.orgId)
            .where("device_id", "in", ids)
            .where("revoked_at", "is", null)
            .execute(),
          this.db
            .selectFrom("device_relogin")
            .select("device_id")
            .where("org_id", "=", input.orgId)
            .where("device_id", "in", ids)
            .where("outcome", "=", "pending")
            .where("expires_at", ">", sql<Date>`clock_timestamp()`)
            .execute(),
        ])
      : [[], []];
    for (const row of found) {
      if (!local) {
        rows.push(row);
        continue;
      }
      const active = actives.find((m) => m.device_id === row.id);
      if (!active) {
        if (!pendingDecisions.some((d) => d.device_id === row.id))
          rows.push({ ...row, attach: true });
        continue;
      }
      // A plain code (an older program) cannot stage and finish a replacement.
      if (!info.deferred || active.account_id !== principal.account.id) continue;
      const review: Review = {
        codeHash: hash,
        accountId: principal.account.id,
        sessionId: principal.sessionId,
        orgId: input.orgId,
        provider: row.provider as string,
        deviceId: row.id,
        machineId: active.id,
      };
      rows.push({ ...row, machineId: active.id, selection: await this.review(review, info) });
    }
    return {
      providers: served
        .map(({ plugin, canCreate }) => ({
          plugin,
          displayName: names.get(plugin) ?? { en: plugin, zh: plugin },
          devices: rows
            .filter((r) => r.provider === plugin)
            .map((r) => ({
              id: r.id,
              name: r.name ?? "",
              ...(r.machineId !== undefined && { machineId: r.machineId }),
              ...(r.selection !== undefined && { selection: r.selection }),
              ...(r.attach && { attach: true as const }),
            })),
          ...(!canCreate && { canCreate: false as const }),
        }))
        .filter(({ canCreate, devices }) => canCreate !== false || devices.length > 0),
    };
  }

  /**
   * The person confirms a user code: in an org where they may use agents (`agents.use`), with a
   * dial-in provider on in that org that speaks the program's protocol (else
   * `device.provider_unavailable`), into one of their own live devices of that provider there or
   * a new one named `name` (` 2`, ` 3`, … appended while the name is taken). One transaction
   * creates the device if needed, issues the machine (revoking the device's previous one) and
   * audits `device.machine_connected` with the provider (retried once when a concurrent
   * confirmation took the new name); after the commit the credential is parked for the poll
   * ({@link park}). The code is claimed first, so two confirmations of one code cannot both issue
   * a machine; a confirmation that fails before the commit leaves it pending. An existing local
   * device with an active machine is only proposed for replacement (a reviewed `selection` of a
   * deferred code); one without an active machine is attached to directly ({@link attachIn}).
   */
  async confirm(
    principal: UserPrincipal,
    input: {
      userCode: string;
      orgId: string;
      provider: string;
      deviceId?: string | undefined;
      name?: string | undefined;
      selection?: string | undefined;
    },
  ): Promise<ConfirmResult> {
    await authorizeOrgAction(this.db.db, principal, input.orgId, "agents.use");
    if (principal.via !== "session")
      throw new ApiError("auth.session_required", "Sign in to connect a machine");
    const { info, hash } = await this.lookup(input.userCode, "pending");
    // An existing local device is never replaced here: only a reviewed, deferred proposal. One
    // without an active machine (no reviewed selection) is attached to directly ({@link attachIn}).
    const existingLocal =
      input.deviceId !== undefined &&
      (await this.dialIn.onInOrg(input.orgId)).find((p) => p.plugin === input.provider)
        ?.protocol === DEVICE_DIAL_IN_PROTOCOL;
    const deferred = existingLocal && input.selection !== undefined;
    let review: Review | undefined;
    if (deferred) {
      review = await this.claimReview(input.selection, info, {
        codeHash: hash,
        accountId: principal.account.id,
        sessionId: principal.sessionId,
        orgId: input.orgId,
        provider: input.provider,
        deviceId: input.deviceId as string,
      });
    }
    if (!(await this.transition(hash, "pending", "claimed"))) throw codeInvalid();
    if (review !== undefined) {
      let proposed: Proposed;
      try {
        proposed = await this.proposeIn(
          principal.account.id,
          principal.sessionId,
          hash,
          review,
          info,
        );
      } catch (e) {
        await this.transition(hash, "claimed", "pending").catch(() => undefined);
        throw e;
      }
      const grant: ReplacementGrant = {
        orgId: proposed.orgId,
        deviceId: proposed.deviceId,
        candidate: proposed.candidate,
        expectedMachineId: proposed.predecessorId,
      };
      await this.park(hash, info, JSON.stringify(grant), proposed, () =>
        this.cancelProposal(proposed),
      );
      return { deviceId: proposed.deviceId, pending: true, predecessorId: proposed.predecessorId };
    }
    let issued: Issued;
    try {
      issued = await (existingLocal
        ? this.attachIn(principal.account.id, principal.sessionId, input, info)
        : this.confirmIn(principal.account.id, principal.sessionId, input, info)
      ).catch((e: unknown) => {
        // a concurrent confirmation took the same new name between our read and our insert
        if (input.name !== undefined && e instanceof ApiError && e.code === "device.name_taken") {
          return this.confirmIn(principal.account.id, principal.sessionId, input, info);
        }
        throw e;
      });
    } catch (e) {
      await this.transition(hash, "claimed", "pending").catch(() => undefined);
      throw e;
    }
    await this.park(hash, info, JSON.stringify(issued.grant), issued, () => this.abandon(issued));
    return { deviceId: issued.deviceId, machineId: issued.machineId };
  }

  /** Stores the snapshot of one reviewed device for the rest of the code's life; the reference. */
  private async review(review: Review, info: CodeInfo): Promise<string> {
    const reference = REVIEW_PREFIX + randomBytes(32).toString("base64url");
    const ttl = Math.max(1, Math.ceil((Date.parse(info.expiresAt) - Date.now()) / 1000));
    await this.redis.set(reviewKey(reference), JSON.stringify(review), "EX", ttl);
    return reference;
  }

  /**
   * Claims a reference once and requires its snapshot to be exactly this confirmation's code,
   * session, person, org, provider and device. A missing, used or other snapshot needs a fresh
   * review; the reference is spent either way.
   */
  private async claimReview(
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
    const raw = await this.redis.getdel(reviewKey(reference));
    if (raw === null) throw stale();
    const review = JSON.parse(raw) as Review;
    const { machineId: _a, ...bound } = review;
    if (JSON.stringify(Object.entries(bound).sort()) !== JSON.stringify(Object.entries(now).sort()))
      throw stale();
    return review;
  }

  /**
   * Records one pending proposal for the reviewed device under the existing authority locks
   * (org, membership, account, session, then the device). The device's active machine must still be
   * exactly the reviewed A. Nothing is revoked, reset or audited here, and the old machine
   * keeps working. An elapsed proposal of the device becomes a minimal cancellation first.
   */
  @Transactional()
  private async proposeIn(
    accountId: string,
    sessionId: string,
    codeHash: string,
    review: Review,
    info: CodeInfo,
  ): Promise<Proposed> {
    const { orgId, provider, deviceId } = review;
    const org = await this.db
      .selectFrom("orgs")
      .select("deleted_at")
      .where("id", "=", orgId)
      .forShare()
      .executeTakeFirst();
    const member = await this.db
      .selectFrom("memberships")
      .select("role")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .forShare()
      .executeTakeFirst();
    await this.assertSession(accountId, sessionId);
    if (!org || org.deleted_at || !member || !can(member.role, "agents.use"))
      throw new ApiError("auth.session_revoked", "Session has been revoked");
    const served = (await this.dialIn.onInOrg(orgId)).find((p) => p.plugin === provider);
    if (served === undefined || served.protocol !== info.machine.protocol) {
      throw dialInProviderUnavailable(provider);
    }
    const device = await lockDevice(this.db.db, orgId, deviceId);
    if (
      !device ||
      device.deleted_at ||
      device.owner_kind !== "personal" ||
      device.owner_account_id !== accountId ||
      device.provider !== provider
    )
      throw deviceNotFound();
    await cancelElapsed(this.db.db, orgId, deviceId);
    const active = await this.db
      .selectFrom("device_machines")
      .select(["id", "account_id"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (active?.id !== review.machineId || active.account_id !== accountId)
      throw new ApiError(
        "device_sign_in.code_invalid",
        "This device review is unknown or stale; reload the page and review the device again",
      );
    const candidate = MACHINE_CREDENTIAL_PREFIX + randomBytes(32).toString("base64url");
    const inserted = await this.db
      .insertInto("device_relogin")
      .values({
        candidate_hash: sha256Hex(candidate),
        code_hash: codeHash,
        org_id: orgId,
        device_id: deviceId,
        predecessor_id: active.id,
        outcome: "pending",
        account_id: accountId,
        session_id: sessionId,
        provider,
        machine: JSON.stringify(info.machine),
        expires_at: new Date(info.expiresAt),
      })
      .onConflict((oc) => oc.column("code_hash").doNothing())
      .returning("candidate_hash")
      .executeTakeFirst();
    if (!inserted) throw codeInvalid();
    return { deviceId, orgId, candidate, predecessorId: active.id };
  }

  /** A proposal whose secret could not be parked was never delivered: cancel it. */
  @Transactional()
  private async cancelProposal(proposed: Proposed): Promise<void> {
    await cancelPending(
      this.db.db,
      proposed.orgId,
      proposed.deviceId,
      sha256Hex(proposed.candidate),
    );
  }

  /**
   * Parks the committed result for the poll. When that fails (the code expired meanwhile, or
   * Redis failed) `undo` withdraws it (an issued machine is revoked again, a proposal is
   * cancelled; the old machine is untouched), and the person is told to start over:
   * `device_sign_in.expired` / `device_sign_in.unavailable`.
   */
  private async park(
    hash: string,
    info: CodeInfo,
    grant: string,
    subject: { deviceId: string },
    undo: () => Promise<void>,
  ): Promise<void> {
    let parked: boolean;
    let failure: unknown;
    try {
      parked = await this.transition(hash, "claimed", "approved", grant);
    } catch (e) {
      parked = false;
      failure = e;
    }
    if (parked) {
      await this.redis.del(deviceUserKey(info.userCode)).catch((err: unknown) => {
        this.log.warn("could not delete a used device user code", { err });
      });
      return;
    }
    this.log.warn("device result could not be parked; it is withdrawn", {
      deviceId: subject.deviceId,
      err: failure,
    });
    try {
      await undo();
    } finally {
      // the program's next poll then ends with device_sign_in.expired instead of waiting out the TTL
      await this.redis.del(authKeyOf(hash), deviceUserKey(info.userCode)).catch(() => undefined);
    }
    if (failure === undefined) throw expired();
    throw new ApiError(
      "device_sign_in.unavailable",
      "The machine could not be connected; run capybara-device login again",
    );
  }

  /** Revokes a machine whose credential never reached the program (see {@link park}). */
  @Transactional()
  private async abandon(issued: Issued): Promise<void> {
    const { grant, machineId } = issued;
    if (!(await this.machines.revokeMachine(machineId))) return;
    await audit(this.db.db, {
      actorAccountId: issued.accountId,
      orgId: grant.orgId,
      action: "device.machine_revoked",
      target: grant.deviceId,
      detail: { machineId, reason: "sign_in_incomplete" },
    });
  }

  /**
   * `capybara-device logout` (#1556 e4): the machine the credential names is revoked and its
   * device recorded as logged out ({@link DialInMachines.logOut}), in the machine's org. An
   * unknown or already revoked credential ends nothing and is no error.
   */
  async logout(credential: string): Promise<void> {
    // org-filter: deployment-wide lookup of a machine credential before its org is known
    const machine = await asPlatform("dial-in credential lookup for a logout", () =>
      this.machines.machineOf(credential),
    );
    if (machine === null) return;
    await withOrgScope(machine.orgId, () => this.machines.logOut(machine));
  }

  /** The person refuses a user code: the program's next poll gets `device_sign_in.denied`. */
  async deny(userCode: string, accountId: string): Promise<void> {
    const { info, hash } = await this.lookup(userCode, "pending");
    if ((await this.redis.hget(authKeyOf(hash), "viewer")) !== accountId) throw codeInvalid();
    if (!(await this.transition(hash, "pending", "denied"))) throw codeInvalid();
    await this.redis.del(deviceUserKey(info.userCode));
  }

  @Transactional()
  private async confirmIn(
    accountId: string,
    sessionId: string,
    input: {
      orgId: string;
      provider: string;
      deviceId?: string | undefined;
      name?: string | undefined;
    },
    info: CodeInfo,
  ): Promise<Issued> {
    await this.assertSession(accountId, sessionId);
    const { orgId, provider } = input;
    const { machine } = info;
    // the provider takes machines in this org and speaks this program's protocol
    const served = (await this.dialIn.onInOrg(orgId)).find((p) => p.plugin === provider);
    if (served === undefined || served.protocol !== machine.protocol) {
      throw dialInProviderUnavailable(provider);
    }
    // Never issue into an existing local device here: its replacement waits for its own finish.
    if (input.deviceId !== undefined && served.protocol === DEVICE_DIAL_IN_PROTOCOL)
      throw codeInvalid();
    let deviceId: string;
    if (input.name !== undefined) {
      const name = await this.freeName(orgId, accountId, input.name);
      deviceId = (await this.devices.createDialIn(orgId, accountId, provider, name)).id;
    } else {
      const env = await this.db
        .selectFrom("devices")
        .select("id")
        .where("id", "=", input.deviceId as string)
        .where("org_id", "=", orgId)
        .where("owner_kind", "=", "personal")
        .where("owner_account_id", "=", accountId)
        .where("provider", "=", provider)
        .where("deleted_at", "is", null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!env) throw deviceNotFound();
      deviceId = env.id;
    }
    return this.issueInto(accountId, orgId, provider, deviceId, machine);
  }

  /**
   * Attaches a login to the person's own existing local device that has no active machine
   * (logged out, or its machine signed out): nothing to replace, so the machine is issued
   * straight into it, keeping its id, name, settings and conversation bindings. Under the same
   * locks as a proposal (org, membership, account, session, then the device) the device must be
   * live and theirs, with no active machine and no pending replacement decision (an elapsed one
   * is cancelled first). A device whose machine is active still goes through {@link proposeIn}.
   */
  @Transactional()
  private async attachIn(
    accountId: string,
    sessionId: string,
    input: { orgId: string; provider: string; deviceId?: string | undefined },
    info: CodeInfo,
  ): Promise<Issued> {
    const { orgId, provider } = input;
    const deviceId = input.deviceId as string;
    const org = await this.db
      .selectFrom("orgs")
      .select("deleted_at")
      .where("id", "=", orgId)
      .forShare()
      .executeTakeFirst();
    const member = await this.db
      .selectFrom("memberships")
      .select("role")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .forShare()
      .executeTakeFirst();
    await this.assertSession(accountId, sessionId);
    if (!org || org.deleted_at || !member || !can(member.role, "agents.use"))
      throw new ApiError("auth.session_revoked", "Session has been revoked");
    const served = (await this.dialIn.onInOrg(orgId)).find((p) => p.plugin === provider);
    if (served === undefined || served.protocol !== info.machine.protocol) {
      throw dialInProviderUnavailable(provider);
    }
    const device = await lockDevice(this.db.db, orgId, deviceId);
    if (
      !device ||
      device.deleted_at ||
      device.owner_kind !== "personal" ||
      device.owner_account_id !== accountId ||
      device.provider !== provider
    )
      throw deviceNotFound();
    await cancelElapsed(this.db.db, orgId, deviceId);
    const pending = await this.db
      .selectFrom("device_relogin")
      .select("expires_at")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("outcome", "=", "pending")
      .orderBy("expires_at", "desc")
      .executeTakeFirst();
    if (pending) {
      // After a logout the original computer cannot finish it: it only expires.
      const until = pending.expires_at ? ` at ${new Date(pending.expires_at).toISOString()}` : "";
      throw new ApiError(
        "device_sign_in.code_invalid",
        `This device has a pending replacement approval. It expires on its own${until}; ` +
          "then reload this page and choose the device again",
      );
    }
    const active = await this.db
      .selectFrom("device_machines")
      .select("id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    // An active machine is replaced only by a reviewed proposal finished on its computer.
    if (active)
      throw new ApiError(
        "device_sign_in.code_invalid",
        "This device review is unknown or stale; reload the page and review the device again",
      );
    return this.issueInto(accountId, orgId, provider, deviceId, info.machine);
  }

  /** Issues the machine into the device and audits `device.machine_connected`. */
  private async issueInto(
    accountId: string,
    orgId: string,
    provider: string,
    deviceId: string,
    machine: DeviceMachineInfo,
  ): Promise<Issued> {
    const { machineId, credential } = await this.machines.issue({
      orgId,
      deviceId,
      accountId,
      name: machine.name,
      os: machine.os,
      arch: machine.arch,
      programVersion: machine.programVersion,
    });
    await audit(this.db.db, {
      actorAccountId: accountId,
      orgId,
      action: "device.machine_connected",
      target: deviceId,
      detail: { machineId, provider, ...machine },
    });
    return {
      deviceId,
      machineId,
      accountId,
      grant: { credential, orgId, deviceId },
    };
  }

  /** Serializes issuance with global sign-out and rechecks the initiating session under the lock. */
  private async assertSession(accountId: string, sessionId: string): Promise<void> {
    const account = await this.db
      .selectFrom("accounts")
      .select("id")
      .where("id", "=", accountId)
      .where("status", "=", "active")
      .forShare()
      .executeTakeFirst();
    const session = await this.db
      .selectFrom("sessions")
      .select("id")
      .where("account_id", "=", accountId)
      .where("id", "=", sessionId)
      .where("revoked_at", "is", null)
      .where("expires_at", ">", sql<Date>`now()`)
      .forShare()
      .executeTakeFirst();
    if (!account || !session)
      throw new ApiError("auth.session_revoked", "Session has been revoked");
  }

  /** `name`, or `name 2`, `name 3`, … : the first that is none of the person's live names. */
  private async freeName(orgId: string, accountId: string, name: string): Promise<string> {
    const taken = new Set(
      (
        await this.db
          .selectFrom("devices")
          .select("name")
          .where("org_id", "=", orgId)
          .where("owner_account_id", "=", accountId)
          .where("deleted_at", "is", null)
          .where("name", "is not", null)
          .execute()
      ).map((r) => (r.name as string).toLowerCase()),
    );
    let candidate = name;
    for (let n = 2; taken.has(candidate.toLowerCase()); n++) {
      const suffix = ` ${n}`;
      candidate = `${name.slice(0, 64 - suffix.length)}${suffix}`;
    }
    return candidate;
  }

  /** The code behind a user code with status `status`, else `device_sign_in.code_invalid`. */
  private async lookup(
    userCode: string,
    status: Status,
  ): Promise<{ info: CodeInfo; hash: string }> {
    const code = normalizeUserCode(userCode);
    if (code === null) throw codeInvalid();
    const hash = await this.redis.get(deviceUserKey(code));
    if (hash === null) throw codeInvalid();
    const [info, current] = await this.redis.hmget(authKeyOf(hash), "info", "status");
    if (info === null || info === undefined || current !== status) throw codeInvalid();
    return { info: JSON.parse(info) as CodeInfo, hash };
  }

  private async transition(
    hash: string,
    from: Status,
    to: Status,
    grant?: string,
  ): Promise<boolean> {
    const args = grant === undefined ? [from, to] : [from, to, "grant", grant];
    return (await this.redis.eval(TRANSITION, 1, authKeyOf(hash), ...args)) === 1;
  }

  /** `http.publicUrl` without trailing slashes; unset → `device.unavailable`. */
  private publicUrl(): string {
    const url = this.config.get().http.publicUrl;
    if (!url) {
      throw new ApiError(
        "device.unavailable",
        "Connecting machines needs http.publicUrl to be configured; ask the super admin",
      );
    }
    return url.replace(/\/+$/, "");
  }

  /** The machine's WebSocket URL: the public URL with `ws` / `wss` and `/device/connect`. */
  private connectUrl(): string {
    return `${this.publicUrl().replace(/^http/i, "ws")}${DEVICE_CONNECT_PATH}`;
  }
}

const expired = () =>
  new ApiError(
    "device_sign_in.expired",
    "This sign-in code has expired or was already used; run capybara-device login again",
  );
