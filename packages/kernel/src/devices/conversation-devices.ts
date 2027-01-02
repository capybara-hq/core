import { Inject, Injectable } from "@nestjs/common";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  TransactionHost,
  withTransactionFencePrelude,
} from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";

import { deviceHasOwner } from "../sandbox/device-owner.js";
import type { SandboxMode } from "../sandbox/modes.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { PermissionFacts, type WorkingFacts } from "../sandbox/permission-facts.js";
import { homeOf } from "../sandbox/review/rules.js";
import { sandboxUnavailable } from "../sandbox/sandbox.service.js";
import { DeviceAccess } from "./access.js";
import {
  type ConversationDevicePolicy,
  computerRequired,
  deviceRoot,
} from "./conversation-policy.js";
import { DeviceProviderSelection } from "./device-provider-selection.js";
import { type DeviceModeLevel, DevicesService } from "./devices.service.js";
import { deviceNotFound } from "./errors.js";
import { type WorkingProject, workingRootOf } from "./working-root.js";

export type { WorkingFacts } from "../sandbox/permission-facts.js";

/** `details[0].reason` of the error an anonymous IM conversation's sandbox call gets. */
export const ANONYMOUS_NO_DEVICE = "anonymous";

/** Anonymous IM senders have no device (spec §4.2 item 8): their sandbox tools are off. */
export const anonymousNoDevice = (): ApiError =>
  new ApiError(
    "sandbox.unavailable",
    "Anonymous IM senders have no device, so the sandbox is not available",
    [{ reason: ANONYMOUS_NO_DEVICE }],
  );

/** `details[0].reason` of the error a conversation with no device gets while providers are on. */
export const NO_DEVICE = "no_device";

/**
 * No device to bind although device providers are on in the org (503 `sandbox.unavailable`): the
 * person has no default device and the org has no default device provider to make one.
 */
export const noDeviceToBind = (): ApiError =>
  new ApiError(
    "sandbox.unavailable",
    "This conversation has no device: its owner has no default device and the organization has no default device provider to make one",
    [{ reason: NO_DEVICE }],
  );

/**
 * Why a sandbox tool call cannot run ({@link ConversationDevices.unusableReason}): the bound
 * device's provider is off (`provider-off`), no device to bind while providers are on
 * (`no-device`), only paused providers (`provider-paused`), or no device provider on in the org
 * (`none`).
 */
export type DeviceUnusableReason =
  | "offline"
  | "deleted"
  | "no-access"
  | "policy-none"
  | "unbound"
  | "provider-off"
  | "provider-paused"
  | "no-device"
  | "none";

/** How a new conversation picks its device. */
export interface NewConversationDevice {
  devicePolicy?: ConversationDevicePolicy;
  /** The device the person chose (the composer's picker); checked with `usable`. */
  deviceId?: string;
  /** An IM thread: the person's IM default (`device_defaults`) when still usable. */
  im?: boolean;
  /**
   * The name of one of the chosen device's projects to bind the conversation to (project root
   * design §4.3): resolved with `DeviceProjectsService.resolveForBinding` in the transaction that
   * writes the conversation, its name and path stored and never changed. Absent: free mode.
   */
  project?: string;
}

/** What the command review needs to know about a call's device (auto mode spec §5.1, §5.4). */
export interface CommandReviewFacts {
  /** Only the built-in local protocol uses the device program's private layout. */
  localDevice?: true;
  needsOwnerStart?: true;
  deviceId: string;
  deviceName: string;
  /** The device owner: a run the owner started itself is attended (spec §3, decision 3). */
  ownerAccountId: string;
  mode: SandboxMode;
  allowedMode: SandboxMode;
  /** The device's workspace root; absent: no device bound (the review is skipped). */
  workspace: string | undefined;
  /**
   * The owner's home ({@link WorkingFacts.home}): `~` and the home-level sensitive paths are
   * judged against it, never against a project root. Null: unknown.
   */
  home: string | null;
  /**
   * The home prefix of the device's workspace (`homeOf`), judged by the review beside `home`: a
   * project outside every home with an implausible reported home still protects the real one.
   */
  deviceHome: string | null;
  /**
   * The conversation's working root ({@link workingRootOf}): the project's root when the root
   * conversation's latest `project_root` is usable, else `workspace`. The review's `workspace`
   * fact: commands start here, and a write inside it needs no ask (project root spec §4.3).
   */
  workingRoot: string | undefined;
}

/**
 * Which device a conversation works in (spec 2026-11-07-environments-design §4.1 items 1, 3;
 * §4.2 items 8, 9, 12). A conversation is bound once, to a device of its owner
 * (`conversations.account_id`): the one chosen at its first send, else the owner's IM default
 * (IM threads), else the owner's default device. Its sub-agents use the root's. Access is
 * checked when it is bound and again on every sandbox tool call ({@link forTool}); only the owner
 * may use a personal device, so a conversation never reaches another person's.
 */
@Injectable()
export class ConversationDevices {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(DeviceProviderSelection)
    private readonly selection: Pick<
      DeviceProviderSelection,
      "provisioningFor" | "isOnInOrg" | "defaultFor"
    >,
    @Inject(DeviceAccess) private readonly access: Pick<DeviceAccess, "usable">,
    @Inject(DevicesService)
    private readonly devices: Pick<
      DevicesService,
      "assertSelectedOnline" | "ensureDefault" | "modeLevel"
    >,
    @Inject(PermissionFacts)
    private readonly facts: Pick<PermissionFacts, "readWorkingFacts" | "workingProject">,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
  ) {}

  /**
   * The mode and network a call in the device runs at now ({@link DevicesService.modeLevel}),
   * recorded for the model in `device_paths` (auto mode spec §4.2).
   */
  modeLevel(orgId: string, deviceId: string): Promise<DeviceModeLevel | null> {
    return this.devices.modeLevel(orgId, deviceId);
  }

  /**
   * The facts the command review reads for a call in the conversation tree rooted at
   * `rootConversationId` (auto mode spec §5.1): the device `forTool` would enter, its mode and
   * ceiling, its owner and the workspace root. The workspace is the latest `device_paths` roots
   * recorded in `conversationId` (the calling conversation: a sub-agent records its own), else the
   * root's, else the machine's reported roots, else the default. Null when no device can be
   * resolved (none bound, the owner may no longer use it, no provider): there is nothing to review,
   * and the tool call fails on its own.
   */
  async reviewFacts(
    orgId: string,
    rootConversationId: string,
    conversationId: string = rootConversationId,
  ): Promise<CommandReviewFacts | null> {
    const conv = await deviceRoot(this.db.db, orgId, conversationId);
    if (!conv || conv.device_policy === "none") return null;
    rootConversationId = conv.id;
    let deviceId: string;
    try {
      deviceId = await this.forTool(orgId, rootConversationId);
    } catch (e) {
      // the tool reports the reason itself (nothing to review)
      if (e instanceof ApiError) return null;
      throw e;
    }
    const [device, level] = await Promise.all([
      this.db
        .selectFrom("devices")
        .select(["name", "provider"])
        .where("id", "=", deviceId)
        .where("org_id", "=", orgId)
        .executeTakeFirst(),
      this.modeLevel(orgId, deviceId),
    ]);
    if (device === undefined) return null;
    const mode = level?.mode ?? "sandbox";
    const { workspace, home, project, needsOwnerStart } = await this.workingFacts(
      orgId,
      rootConversationId,
      conversationId,
      deviceId,
    );
    return {
      deviceId,
      deviceName: device.name ?? deviceId,
      ...(device.provider === "device-local" && { localDevice: true }),
      ...(needsOwnerStart && { needsOwnerStart }),
      ownerAccountId: conv.account_id,
      mode,
      allowedMode: level?.allowedMode ?? "sandbox",
      workspace,
      home,
      deviceHome: homeOf(workspace),
      workingRoot: workingRootOf(project, { workspace, home }),
    };
  }

  /**
   * The {@link WorkingFacts} of a call in `deviceId` by `conversationId` of the tree rooted at
   * `rootConversationId`: the one source of the workspace, home and project snapshot that the
   * sandbox tools and the command review decide the working root from.
   */
  async workingFacts(
    orgId: string,
    rootConversationId: string,
    conversationId: string,
    deviceId: string,
  ): Promise<WorkingFacts> {
    return this.facts.readWorkingFacts({
      orgId,
      rootConversationId,
      holderConversationId: conversationId,
      deviceId,
    });
  }
  async workingProject(orgId: string, rootConversationId: string): Promise<WorkingProject | null> {
    return this.facts.workingProject(orgId, rootConversationId);
  }

  /**
   * The device a new conversation of `accountId` is bound to: the chosen one when it is
   * usable by the person (else `device.not_found` / `device.unavailable`, and nothing
   * is created); without a choice the IM default (IM only) or the person's default device.
   * Null (unbound) for anonymous IM senders, and when no usable IM default applies and the person
   * has no default device and none can be made (no default provider on in the org).
   */
  async forNew(
    orgId: string,
    accountId: string,
    pick: NewConversationDevice = {},
  ): Promise<string | null> {
    if (pick.devicePolicy === "none") return null;
    if (pick.deviceId !== undefined) {
      const device = await this.access.usable(orgId, accountId, pick.deviceId);
      if (pick.devicePolicy === "selected")
        await this.devices.assertSelectedOnline(device.id, device.provider);
      return device.id;
    }
    if (await this.isAnonymous(orgId, accountId)) return null;
    return this.defaultFor(orgId, accountId, pick.im === true);
  }

  /**
   * The person's default device in the org when they already have one, else null; unlike
   * {@link forNew}, never makes one (no access check: a caller binding it checks it as a choice).
   */
  async existingDefault(orgId: string, accountId: string): Promise<string | null> {
    const row = await this.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .where("is_default", "=", true)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return row?.id ?? null;
  }

  /**
   * The device a sandbox tool call of the conversation tree rooted at `rootConversationId`
   * enters, checked for its owner now. A conversation still unbound (created before
   * devices, or while no provider existed) is bound first, to the owner's IM default when it
   * is an IM thread, else to the owner's default device; a racing call binds it once.
   * Throws `sandbox.unavailable` when there is no device to bind (`details[0].reason`
   * {@link NO_DEVICE} while providers are on in the org) and for an anonymous IM conversation, and `device.not_found` / `device.unavailable` when the owner may not use it
   * now ({@link DeviceAccess.usable}: the device's own provider must be on in the org).
   */
  async forTool(orgId: string, conversationId: string): Promise<string> {
    const conv = await deviceRoot(this.db.db, orgId, conversationId);
    if (!conv) throw deviceNotFound();
    const rootConversationId = conv.id;
    if (conv.device_policy === "none") throw computerRequired();
    if (conv.device_policy === "selected" && !conv.device_id) throw deviceNotFound();
    if (await this.isAnonymous(orgId, conv.account_id)) throw anonymousNoDevice();
    let deviceId = conv.device_id;
    if (deviceId === null) {
      const im = await this.isImThread(rootConversationId);
      const chosen = await this.defaultFor(orgId, conv.account_id, im);
      if (chosen === null) {
        const reason = await this.unboundReason(orgId);
        if (reason === "no-device") throw noDeviceToBind();
        if (reason === "provider-paused") {
          throw new ApiError(
            "sandbox.provider_paused",
            "The platform has paused new devices. Ask a super admin to resume a device provider.",
          );
        }
        throw sandboxUnavailable();
      }
      deviceId = await withTransactionFencePrelude(
        () => this.ceilings.lock({ orgId, deviceId: chosen, rootConversationId }, "root"),
        () => this.bind(orgId, rootConversationId, chosen),
      );
    }
    const device = await this.access.usable(orgId, conv.account_id, deviceId);
    if (conv.device_policy === "selected")
      await this.devices.assertSelectedOnline(device.id, device.provider);
    return device.id;
  }

  /**
   * Whether a sandbox tool call of the tree rooted at `rootConversationId` has a provider to run
   * on, for tool listings (ruling R8; no binding): {@link unusableReason} is
   * null.
   */
  async usableNow(orgId: string, rootConversationId?: string): Promise<boolean> {
    return (await this.unusableReason(orgId, rootConversationId)) === null;
  }

  /**
   * Why a sandbox tool call of the tree rooted at `rootConversationId` cannot run now, or null when
   * it can (no binding): `provider-off` when the device the conversation is bound
   * to (an unbound IM thread: its owner's IM default; any unbound one: its owner's default device)
   * has its provider off in the org or not installed (its files are kept); `no-device` when there
   * is no device and no default provider to make one (a dial-in default makes none) while device providers are on in the org;
   * `none` when no device provider is on in the org at all. Only an explicit selection checks ownership and connectivity here.
   */
  async unusableReason(
    orgId: string,
    rootConversationId?: string,
  ): Promise<DeviceUnusableReason | null> {
    if (rootConversationId === undefined) {
      const reason = await this.unboundReason(orgId);
      return reason === "no-device" ? null : reason;
    }
    const conv = await deviceRoot(this.db.db, orgId, rootConversationId);
    if (!conv) return "no-access";
    if (conv.device_policy === "none") return "policy-none";
    if (conv.device_policy === "selected") {
      if (!conv.device_id) return "unbound";
      return this.selectedReason(orgId, conv.account_id, conv.device_id);
    }
    rootConversationId = conv.id;
    const onOrOff = async (deviceId: string) =>
      (await this.providerOn(orgId, deviceId)) ? null : "provider-off";
    if (conv.device_id !== null) return onOrOff(conv.device_id);
    if (await this.isImThread(rootConversationId)) {
      const row = await this.db
        .selectFrom("device_defaults")
        .select("device_id")
        .where("org_id", "=", orgId)
        .where("account_id", "=", conv.account_id)
        .executeTakeFirst();
      if (row && (await this.providerOn(orgId, row.device_id))) return null;
    }
    const own = await this.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", conv.account_id)
      .where("is_default", "=", true)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (own) return onOrOff(own.id);
    // a default provider whose devices have an owner (dial-in) makes no default device
    // (DevicesService.ensureDefault)
    const fallback = await this.selection.defaultFor(orgId);
    if (fallback !== undefined && !deviceHasOwner(fallback)) return null;
    return this.unboundReason(orgId);
  }

  private async unboundReason(orgId: string): Promise<"no-device" | "provider-paused" | "none"> {
    const providers = await this.selection.provisioningFor(orgId);
    if (providers.some(({ paused }) => !paused)) return "no-device";
    return providers.length > 0 ? "provider-paused" : "none";
  }

  // Only inspect an identity read from the trusted root. Arbitrary device IDs
  // supplied by callers still get the same not-found response for foreign devices.
  private async selectedReason(
    orgId: string,
    accountId: string,
    deviceId: string,
  ): Promise<DeviceUnusableReason | null> {
    const row = await this.db
      .selectFrom("devices")
      .select(["owner_kind", "owner_account_id", "deleted_at", "provider"])
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .executeTakeFirst();
    if (!row || row.deleted_at) return "deleted";
    if (row.owner_kind !== "personal" || row.owner_account_id !== accountId) return "no-access";
    if (!row.provider || !(await this.selection.isOnInOrg(orgId, row.provider)))
      return "provider-off";
    try {
      await this.devices.assertSelectedOnline(deviceId, row.provider);
    } catch (error) {
      if (error instanceof ApiError && error.code === "device.offline") return "offline";
      throw error;
    }
    return null;
  }

  /** The device of `orgId` has its provider on in the org now. */
  private async providerOn(orgId: string, deviceId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("devices")
      .select("provider")
      .where("id", "=", deviceId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    const provider = row?.provider ?? null;
    return provider !== null && (await this.selection.isOnInOrg(orgId, provider));
  }

  /**
   * The person's IM default when `im` and it is still theirs, live, in this org and usable (the
   * table has no such guard), else their default device (created when missing); null when
   * that is needed and there is none and no default provider on in the org to make it (a dial-in
   * default provider makes none: its devices come from a machine signing in). The owner
   * having left the org reads as `device.not_found`.
   */
  private async defaultFor(orgId: string, accountId: string, im: boolean): Promise<string | null> {
    if (im) {
      const row = await this.db
        .selectFrom("device_defaults")
        .select("device_id")
        .where("org_id", "=", orgId)
        .where("account_id", "=", accountId)
        .executeTakeFirst();
      if (row) {
        try {
          return (await this.access.usable(orgId, accountId, row.device_id)).id;
        } catch (e) {
          if (!isDeviceGone(e)) throw e;
        }
      }
    }
    try {
      return await this.devices.ensureDefault(orgId, accountId);
    } catch (e) {
      if (e instanceof ApiError && e.code === "org.not_found") throw deviceNotFound();
      throw e;
    }
  }

  /** Binds an unbound conversation to `deviceId`; returns what it is bound to now. */
  @Transactional()
  private async bind(orgId: string, conversationId: string, deviceId: string): Promise<string> {
    const root = await deviceRoot(this.db.db, orgId, conversationId);
    if (!root || root.id !== conversationId) throw deviceNotFound();
    if (root.device_policy === "none") throw computerRequired();
    const subject = { orgId, deviceId, rootConversationId: conversationId };
    await this.ceilings.lock(subject, "root");
    const before = await this.db
      .selectFrom("conversations")
      .select(["device_id", "device_policy"])
      .where("parent_conversation_id", "is", null)
      .where("deleted_at", "is", null)
      .forUpdate()
      .where("id", "=", conversationId)
      .where("org_id", "=", orgId)
      .executeTakeFirstOrThrow();
    if (before.device_policy === "none") throw computerRequired();
    if (before.device_id !== null) return before.device_id;
    if (before.device_policy !== "auto") throw deviceNotFound();
    await this.ceilings.publishLocked(subject, "root", false, true);
    await this.db
      .updateTable("conversations")
      .set({ device_id: deviceId })
      .where("id", "=", conversationId)
      .where("org_id", "=", orgId)
      .where("device_policy", "=", "auto")
      .where("parent_conversation_id", "is", null)
      .where("deleted_at", "is", null)
      .where("device_id", "is", null)
      .execute();
    const row = await this.db
      .selectFrom("conversations")
      .select("device_id")
      .where("id", "=", conversationId)
      .where("org_id", "=", orgId)
      .executeTakeFirstOrThrow();
    if (!row.device_id) throw deviceNotFound();
    return row.device_id;
  }

  /** The account is the org's anonymous IM guest (no person behind it). */
  private async isAnonymous(orgId: string, accountId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("org_anonymous_accounts")
      .select("account_id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** The conversation is (or was) an IM thread's. */
  private async isImThread(conversationId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("channel_threads")
      .select("id")
      .where("conversation_id", "=", conversationId)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }
}

const isDeviceGone = (e: unknown): boolean =>
  e instanceof ApiError && (e.code === "device.not_found" || e.code === "device.unavailable");
