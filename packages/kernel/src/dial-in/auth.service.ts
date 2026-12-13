import { randomBytes } from "node:crypto";
import type { LocalizedName, PinnedKey } from "@capybara-hq/plugin-sdk";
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
import { readOrgSettings } from "../orgs/settings.service.js";
import { allowedDeviceMode, readDeploymentDevicePolicy } from "../sandbox/modes.js";
import { liveSigningKeys, pinnedSigningKey } from "../signing/signing-keys.service.js";
import { DialInHandlers } from "./handlers.js";
import { DialInMachines } from "./machines.js";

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

/** The sign-in state of one device code: `capk:device-auth:<sha256(deviceCode)>` (a hash). */
export const deviceAuthKey = (deviceCode: string): string => authKeyOf(sha256Hex(deviceCode));
const authKeyOf = (deviceCodeHash: string) => `capk:device-auth:${deviceCodeHash}`;
/** The user code's pointer to its device code's hash: `capk:device-user:<XXXX-XXXX>`. */
export const deviceUserKey = (userCode: string): string => `capk:device-user:${userCode}`;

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
  devices: { id: string; name: string }[];
  canCreate?: false;
}

interface CodeInfo {
  machine: DeviceMachineInfo;
  userCode: string;
  expiresAt: string;
}

interface Grant {
  keys: PinnedKey[];
  credential: string;
  orgId: string;
  deviceId: string;
}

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

export interface DeviceGrant extends Grant {
  connectUrl: string;
  reconnectGraceSeconds: number;
  /** `devices.dialIn.maxFrameBytes`: the program never sends a larger frame (ruling R26). */
  maxFrameBytes: number;
  /**
   * Whether the platform and the organization allow running outside the sandbox now
   * (`devices.outsideSandbox` and the org's `outsideSandbox`): `off` makes `login` say that the org
   * does not allow it, even when the machine's owner ceiling does.
   */
  outsideSandbox: "allowed" | "off";
  /** The device's name (`devices.name`; null when it has none), for `capybara-device status`. */
  deviceName: string | null;
  /** The organization's name (`orgs.name`), for `capybara-device status`. */
  orgName: string;
}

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
 * (`devices.dialIn.authCodeTtlSeconds`): `capk:device-auth:<sha256(deviceCode)>` (a hash:
 * `info` JSON, `status`, `interval`, `lastPollAt`, the parked `grant`) and
 * `capk:device-user:<userCode>` → the device code's hash. The device code itself is never stored.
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
  async authorize(machine: DeviceMachineInfo): Promise<DeviceAuthorization> {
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
        const grant = JSON.parse(r[1] as string) as Grant;
        const dialIn = this.config.get().devices.dialIn;
        const [deployment, settings, device, org] = await withOrgScope(grant.orgId, () =>
          Promise.all([
            readDeploymentDevicePolicy(this.db.db, this.config),
            readOrgSettings(this.db.db, grant.orgId),
            this.db.db
              .selectFrom("devices")
              .select("name")
              .where("org_id", "=", grant.orgId)
              .where("id", "=", grant.deviceId)
              .executeTakeFirst(),
            this.db.db
              .selectFrom("orgs")
              .select("name")
              .where("id", "=", grant.orgId)
              // the grant's org exists: the device row it names references it
              .executeTakeFirstOrThrow(),
          ]),
        );
        return {
          ...grant,
          connectUrl,
          reconnectGraceSeconds: dialIn.reconnectGraceSeconds,
          maxFrameBytes: dialIn.maxFrameBytes,
          outsideSandbox:
            allowedDeviceMode(deployment.fullAccess, settings.outsideSandbox) === "auto"
              ? "allowed"
              : "off",
          deviceName: device?.name ?? null,
          orgName: org.name,
        };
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
  ): Promise<{ providers: DialInProviderChoice[] }> {
    await authorizeOrgAction(this.db.db, principal, input.orgId, "agents.use");
    const { info } = await this.lookup(input.userCode, "pending");
    const served = (await this.dialIn.onInOrg(input.orgId)).filter(
      (p) => p.protocol === info.machine.protocol,
    );
    if (served.length === 0) return { providers: [] };
    const plugins = served.map((p) => p.plugin);
    const [names, rows] = await Promise.all([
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
    return {
      providers: served
        .map(({ plugin, canCreate }) => ({
          plugin,
          displayName: names.get(plugin) ?? { en: plugin, zh: plugin },
          devices: rows
            .filter((r) => r.provider === plugin)
            .map((r) => ({ id: r.id, name: r.name ?? "" })),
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
   * a machine; a confirmation that fails before the commit leaves it pending.
   */
  async confirm(
    principal: UserPrincipal,
    input: {
      userCode: string;
      orgId: string;
      provider: string;
      keyIds?: string[] | undefined;
      deviceId?: string | undefined;
      name?: string | undefined;
    },
  ): Promise<{ deviceId: string }> {
    await authorizeOrgAction(this.db.db, principal, input.orgId, "agents.use");
    if (principal.via !== "session")
      throw new ApiError("auth.session_required", "Sign in to connect a machine");
    const { info, hash } = await this.lookup(input.userCode, "pending");
    if (!(await this.transition(hash, "pending", "claimed"))) throw codeInvalid();
    let issued: Issued;
    try {
      issued = await this.confirmIn(principal.account.id, principal.sessionId, input, info).catch(
        (e: unknown) => {
          // a concurrent confirmation took the same new name between our read and our insert
          if (input.name !== undefined && e instanceof ApiError && e.code === "device.name_taken") {
            return this.confirmIn(principal.account.id, principal.sessionId, input, info);
          }
          throw e;
        },
      );
    } catch (e) {
      await this.transition(hash, "claimed", "pending").catch(() => undefined);
      throw e;
    }
    await this.park(hash, info, issued);
    return { deviceId: issued.deviceId };
  }

  /**
   * Parks the committed machine's credential for the poll. When that fails (the code expired
   * meanwhile, or Redis failed) the machine is revoked again, so no credential nobody holds stays
   * valid, and the person is told to start over: `device_sign_in.expired` / `device_sign_in.unavailable`.
   */
  private async park(hash: string, info: CodeInfo, issued: Issued): Promise<void> {
    let parked: boolean;
    let failure: unknown;
    try {
      parked = await this.transition(hash, "claimed", "approved", JSON.stringify(issued.grant));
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
    this.log.warn("device credential could not be parked; the machine is revoked", {
      deviceId: issued.deviceId,
      machineId: issued.machineId,
      err: failure,
    });
    await this.abandon(issued);
    // the program's next poll then ends with device_sign_in.expired instead of waiting out the TTL
    await this.redis.del(authKeyOf(hash), deviceUserKey(info.userCode)).catch(() => undefined);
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
      keyIds?: string[] | undefined;
      deviceId?: string | undefined;
      name?: string | undefined;
    },
    info: CodeInfo,
  ): Promise<Issued> {
    // Serialize issuance with global sign-out and recheck the initiating session under the lock.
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
      .executeTakeFirst();
    if (!account || !session)
      throw new ApiError("auth.session_revoked", "Session has been revoked");
    const { orgId, provider } = input;
    const { machine } = info;
    const keyIds = input.keyIds ?? [];
    const selected =
      keyIds.length === 0
        ? []
        : await liveSigningKeys(this.db.db, orgId, accountId)
            .where("key_id", "in", keyIds)
            .execute();
    const rowsById = new Map(selected.map((row) => [row.key_id, row]));
    const keys = keyIds.map((id) => {
      const row = rowsById.get(id);
      if (!row)
        throw new ApiError(
          "validation_failed",
          "Choose live signing keys registered to your account.",
        );
      return pinnedSigningKey(row);
    });
    // the provider takes machines in this org and speaks this program's protocol
    const served = (await this.dialIn.onInOrg(orgId)).find((p) => p.plugin === provider);
    if (served === undefined || served.protocol !== machine.protocol) {
      throw dialInProviderUnavailable(provider);
    }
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
      grant: { credential, orgId, deviceId, keys },
    };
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
