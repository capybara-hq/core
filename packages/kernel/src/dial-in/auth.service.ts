import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { DevicesService } from "../devices/devices.service.js";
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
import {
  attachLocalInTx,
  confirmDeviceInTx,
  proposeReplacementInTx,
} from "./auth-service/confirm-tx.js";
import {
  authKeyOf,
  type CodeInfo,
  type ConfirmResult,
  codeInvalid,
  type DeviceAuthorization,
  type DeviceGrant,
  type DeviceMachineInfo,
  type DialInProviderChoice,
  deviceUserKey,
  type Issued,
  type Proposed,
  type ReplacementGrant,
  type Review,
  type Status,
} from "./auth-service/protocol.js";
import { listDialInProviders } from "./auth-service/providers.js";
import {
  authorizeCode,
  claimReview,
  lookupCode,
  parkGrant,
  pollDeviceToken,
  transitionCode,
} from "./auth-service/redis-state.js";
import { DialInHandlers } from "./handlers.js";
import { DialInMachines } from "./machines.js";
import { cancelPending } from "./relogin-ownership.js";

export {
  type ConfirmResult,
  DEVICE_CONNECT_PATH,
  DEVICE_PAGE_PATH,
  type DeviceAuthorization,
  type DeviceGrant,
  type DeviceMachineInfo,
  type DialInProviderChoice,
  deviceAuthKey,
  deviceUserKey,
  type IssuedDeviceGrant,
  normalizeUserCode,
  type ReplacementDeviceGrant,
  SLOW_DOWN_STEP_SECONDS,
  USER_CODE_ALPHABET,
} from "./auth-service/protocol.js";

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
    return authorizeCode(this.redis, this.config, machine, deferred);
  }

  /**
   * The program's poll: the grant once the person confirmed (the code is consumed), else
   * `device_sign_in.authorization_pending`, `device_sign_in.slow_down` (details `[{ interval }]`, the grown
   * interval), `device_sign_in.denied` or `device_sign_in.expired` (also for an unknown code).
   */
  async token(deviceCode: string): Promise<DeviceGrant> {
    return pollDeviceToken(this.redis, this.db, this.config, deviceCode);
  }

  /** The machine waiting behind a user code, for the confirmation page. */
  async pending(
    userCode: string,
    accountId: string,
  ): Promise<{ machine: DeviceMachineInfo; expiresAt: string }> {
    const { info, hash } = await lookupCode(this.redis, userCode, "pending");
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
    return listDialInProviders(
      {
        db: this.db,
        redis: this.redis,
        dialIn: this.dialIn,
        displayNames: this.displayNames,
      },
      principal,
      input,
    );
  }

  /**
   * The person confirms a user code: in an org where they may use agents (`agents.use`), with a
   * dial-in provider on in that org that speaks the program's protocol (else
   * `device.provider_unavailable`), into one of their own live devices of that provider there or
   * a new one named `name` (` 2`, ` 3`, … appended while the name is taken). One transaction
   * creates the device if needed, issues the machine (revoking the device's previous one) and
   * audits `device.machine_connected` with the provider (retried once when a concurrent
   * confirmation took the new name); after the commit the credential is parked for the poll
   * ({@link parkGrant}). The code is claimed first, so two confirmations of one code cannot both
   * issue a machine; a confirmation that fails before the commit leaves it pending. An existing
   * local device with an active machine is only proposed for replacement (a reviewed `selection`
   * of a deferred code); one without an active machine is attached to directly ({@link attachIn}).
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
    const { info, hash } = await lookupCode(this.redis, input.userCode, "pending");
    // An existing local device is never replaced here: only a reviewed, deferred proposal. One
    // without an active machine (no reviewed selection) is attached to directly ({@link attachIn}).
    const existingLocal =
      input.deviceId !== undefined &&
      (await this.dialIn.onInOrg(input.orgId)).find((p) => p.plugin === input.provider)
        ?.protocol === DEVICE_DIAL_IN_PROTOCOL;
    const deferred = existingLocal && input.selection !== undefined;
    let review: Review | undefined;
    if (deferred) {
      review = await claimReview(this.redis, input.selection, info, {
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
      await parkGrant(
        this.redis,
        this.log,
        hash,
        info,
        JSON.stringify(grant),
        proposed,
        () => this.cancelProposal(proposed),
        (h, from, to, g) => this.transition(h, from, to, g),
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
    await parkGrant(
      this.redis,
      this.log,
      hash,
      info,
      JSON.stringify(issued.grant),
      issued,
      () => this.abandon(issued),
      (h, from, to, g) => this.transition(h, from, to, g),
    );
    return { deviceId: issued.deviceId, machineId: issued.machineId };
  }

  @Transactional()
  private async proposeIn(
    accountId: string,
    sessionId: string,
    codeHash: string,
    review: Review,
    info: CodeInfo,
  ): Promise<Proposed> {
    return proposeReplacementInTx(
      { db: this.db, dialIn: this.dialIn },
      accountId,
      sessionId,
      codeHash,
      review,
      info,
    );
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

  /** Revokes a machine whose credential never reached the program (see {@link parkGrant}). */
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
    const { info, hash } = await lookupCode(this.redis, userCode, "pending");
    if ((await this.redis.hget(authKeyOf(hash), "viewer")) !== accountId) throw codeInvalid();
    if (!(await this.transition(hash, "pending", "denied"))) throw codeInvalid();
    await this.redis.del(deviceUserKey(info.userCode));
  }

  private transition(hash: string, from: Status, to: Status, grant?: string): Promise<boolean> {
    return transitionCode(this.redis, hash, from, to, grant);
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
    return confirmDeviceInTx(
      { db: this.db, devices: this.devices, dialIn: this.dialIn, machines: this.machines },
      accountId,
      sessionId,
      input,
      info,
    );
  }

  @Transactional()
  private async attachIn(
    accountId: string,
    sessionId: string,
    input: { orgId: string; provider: string; deviceId?: string | undefined },
    info: CodeInfo,
  ): Promise<Issued> {
    return attachLocalInTx(
      { db: this.db, dialIn: this.dialIn, machines: this.machines },
      accountId,
      sessionId,
      input,
      info,
    );
  }
}
