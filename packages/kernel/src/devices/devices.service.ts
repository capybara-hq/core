import { randomUUID } from "node:crypto";
import {
  type DeviceProviderDeclarations,
  type DeviceReport,
  type LocalizedName,
  pluginDescription,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { oweHostServicesStopOnDevices } from "../device-access/host-service-stop.js";
import { revokeSiteGrantsOfDevice } from "../device-access/site-grants.js";
import { DeviceSettingsPush } from "../dial-in/device-settings.js";
import { DialInHandlers } from "../dial-in/handlers.js";
import { DialInMachines } from "../dial-in/machines.js";
import { DialInRelay } from "../dial-in/relay.js";
import {
  cancelDeviceProposals,
  reloginMachineBlocker,
  UnverifiableDecision,
} from "../dial-in/relogin-ownership.js";
import { ApiError } from "../errors.js";
import { bootstrapRefusals } from "../extensions/bootstrap-refusals.js";
import { ExtensionDisplayNames } from "../extensions/display-name.js";
import { PluginGuides, type SetupGuideRef } from "../extensions/plugin-guides.js";
import { avatarColumns, type PersonRef, personAvatarUrl } from "../identity/account-avatar.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  assertNotSharedAdmission,
  TransactionHost,
  withOrderedLocks,
} from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import type { OrgRole } from "../orgs/roles.js";
import { roleAtLeast } from "../orgs/roles.js";
import { deviceHasOwner } from "../sandbox/device-owner.js";
import { DeviceReports } from "../sandbox/device-reports.js";
import { oweDeviceDestroy, oweFileReset } from "../sandbox/jobs.js";
import { DeviceKubernetesEnrollment } from "../sandbox/kubernetes/enrollment.js";
import { revokeLoopbackGrantsOfDevice } from "../sandbox/loopback-grant-records.js";
import type { DeviceLimits, DeviceNetwork, SandboxMode } from "../sandbox/modes.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";
import { PermissionFacts } from "../sandbox/permission-facts.js";
import { type DeviceProviderEntry, DeviceProviders, servesDialIn } from "../sandbox/providers.js";
import {
  type DeviceLimitsState,
  instanceLimitsState,
  SandboxService,
} from "../sandbox/sandbox.service.js";
import { DeviceAccess } from "./access.js";
import { DeviceProviderSelection } from "./device-provider-selection.js";
import { deviceNotFound } from "./errors.js";
import { requireDeviceEngine, WithDeviceEnrollment } from "./kubernetes-enrollment.js";

/** A device as its owner sees it (`GET /orgs/:orgId/devices`). */
/** The effective mode and network of a device, with its provider's boundary. */
export interface DeviceModeLevel {
  mode: SandboxMode;
  allowedMode: SandboxMode;
  network: DeviceNetwork;
  local: boolean;
}

export interface DeviceView {
  id: string;
  /** null for the default device (shown as the localized "Personal"). */
  name: string | null;
  isDefault: boolean;
  ownerKind: "personal";
  /** The provider it is bound to for life (`devices.provider`). */
  provider: {
    id: string;
    displayName: LocalizedName | null;
    declarations: DeviceProviderDeclarations | null;
  } | null;
  /**
   * Its provider serves its devices over the dial-in channel (a machine signs in to the device);
   * false while the provider is not loaded here.
   */
  dialIn: boolean;
  /** Its provider serves the org now (on in the org). */
  available: boolean;
  unavailableReason?: "incompatible_extension_point";
  /**
   * What its provider last reported about it (`devices.report`, the stored copy: never asked on
   * the request path); null until a first report is stored. Kept while the provider is off.
   */
  report: DeviceReport | null;
  /** A dial-in device: some replica holds its machine's connection now; null for any other. */
  online: boolean | null;
  /**
   * A dial-in device whose machine logged out (`capybara-device logout`) and no machine signed in
   * to it since (one whose credential is not yet used keeps it logged out until it connects):
   * shown as logged out, not offline (#1556 e4). False for any other.
   */
  loggedOut: boolean;
  /** The machine signed in to a dial-in device (its unrevoked one); null for any other or none. */
  machine: DeviceMachineView | null;
  /** Its effective device sandbox, the same under every permission profile. */
  sandbox: DeviceSandboxView | null;
  /** Its file system is gone at the provider; reset the files to use it again. */
  filesLost: boolean;
  instance: { status: "running" | "suspended"; lastUsedAt: string } | null;
  /** Its sandbox limits: the resources and network its instance is created with. */
  limits: Omit<DeviceLimits, "mode"> | null;
  /**
   * A device with an owner: when its machine keeps itself awake (`while-busy` until set); null
   * for a device without an owner.
   */
  keepAwake: "off" | "while-busy" | "connected" | null;
  createdAt: string;
}

/** Target public access and separately confirmed installation evidence. */
export interface DeviceSandboxView {
  network: "open" | "allowlist";
  hosts: string[];
  appliedNetwork: { mode: "open" | "allowlist"; hosts: string[] } | null;
  outsideSandbox: boolean;
  /**
   * The device's instance runs another network: its next use updates or recreates it, files kept
   * (the page says it applies on next use).
   */
  pendingNextUse: boolean;
  /**
   * Its provider applies limits at its file system (`limitsApplyAt: "fileSystem"`) and the instance
   * runs another network: only a file reset applies it (the page says it applies after a reset).
   */
  pendingFilesReset: boolean;
  /** Its last {@link RECENT_POLICY_CHANGES} setting changes, newest first. */
  recent: DeviceSettingChangeView[];
}

/** How many recent setting changes a device view lists. */
export const RECENT_POLICY_CHANGES = 10;

/**
 * One setting change of a device, as its owner sees it on the device page: its sandbox network
 * changed (`device.network_changed`), whatever its provider.
 */
export interface DeviceSettingChangeView {
  at: string;
  kind: "network";
  network: { from: DeviceNetworkSetting; to: DeviceNetworkSetting };
  /** The deciding account (null when the account is gone). */
  by: PersonRef | null;
  /**
   * Where it was decided: `web` on the device page or a network approval there, `im` a network
   * approval on an IM card, `token` through an API token, `agent` an agent's Platform tool call.
   */
  via: DeviceNetworkChangeVia;
}

/** Where a device's network change was decided ({@link DeviceSettingChangeView.via}). */
export type DeviceNetworkChangeVia = "web" | "im" | "token" | "agent";

/** A device's stored network setting: `mode` null follows its org. */
export interface DeviceNetworkSetting {
  mode: "open" | "allowlist" | "none" | null;
  hosts: string[];
}

/** What `PATCH /devices/:id` changes. */
export interface DevicePatch {
  name?: string;
  /**
   * When the machine of a device with an owner keeps itself awake (device model simplification
   * design, §6.1): stored and sent to the connected machine, best effort; refused on a device
   * without an owner (`device.setting_not_allowed`).
   */
  keepAwake?: "off" | "while-busy" | "connected";
}

/** The machine signed in to a dial-in device, as its owner sees it. */
export interface DeviceMachineView {
  id: string;
  name: string;
  os: string;
  programVersion: string | null;
  containment?: "cgroup" | "process-group" | null;
  debtKeyUnavailable?: boolean;
  lastSeenAt: string | null;
}

/** The list response: the person's live devices in the org. */
export interface DeviceList {
  items: DeviceView[];
  /** The person's default device; null when there is none (no default provider to make it). */
  defaultId: string | null;
  /** The device of the person's most recently updated conversation that has a live one. */
  lastUsedId: string | null;
  /** The device providers on in the org now (a new device may name one), in name order. */
  providers: DeviceProviderOption[];
  /**
   * The provider a new device gets when it names none: the org's (else the platform's) default,
   * null when that serves the org no more or none is set (never another provider in its place).
   */
  defaultProvider: string | null;
}

/** A device provider a new device may be created on ({@link DeviceList.providers}). */
export interface DeviceProviderOption {
  plugin: string;
  /** The extension's display name; null when it has none. */
  displayName: LocalizedName | null;
  /** The catalog item's description (`{ en, zh? }`); null when the item has none. */
  description: { en: string; zh?: string } | null;
  /** The provider declares `permissions.dialIn`: its devices are made by the machine signing in. */
  dialIn: boolean;
  /** Its device-connection setup guide, when the org's catalog shows it; null otherwise. */
  guide: SetupGuideRef | null;
}

const isUniqueViolation = (e: unknown, constraint: string): boolean =>
  typeof e === "object" &&
  e !== null &&
  (e as { code?: unknown }).code === "23505" &&
  (e as { constraint?: unknown }).constraint === constraint;

/** The names of `on`, for a refusal's message; a hint when there are none. */
const providerChoices = (on: DeviceProviderEntry[]): string =>
  on.length > 0
    ? on.map((e) => e.plugin).join(", ")
    : "none is on in this organization; ask an org admin to switch one on";

/** A new device names no provider and the org has no default one serving it (400). */
const providerRequired = (on: DeviceProviderEntry[]): ApiError =>
  new ApiError("device.provider_required", `Choose a device provider: ${providerChoices(on)}`);

/**
 * A new device names a provider that does not serve the org (unknown, not loaded, off in the org,
 * or kernel-internal): `validation_failed` at `provider`.
 */
const providerNotOn = (provider: string, on: DeviceProviderEntry[], paused: boolean): ApiError => {
  const message = paused
    ? providerPausedMessage(provider)
    : `Device provider ${provider} is not on in this organization; choose one of: ${providerChoices(on)}`;
  return new ApiError("validation_failed", message, [{ path: "provider", message }]);
};

const providerPausedMessage = (provider: string) =>
  `The platform has paused new devices from ${provider}. Ask a super admin to resume the provider.`;

/** A new device is created on a dial-in provider: its devices are made by the machine (409). */
const providerDialIn = (provider: string): ApiError =>
  new ApiError(
    "device.provider_dial_in",
    `Devices of provider ${provider} are connected from the machine: follow its guide in New device (新建设备) instead of creating one here`,
  );

/** A device sign-in names a provider that is no dial-in provider on in the org (403). */
export const dialInProviderUnavailable = (provider: string, paused = false): ApiError =>
  new ApiError(
    "device.provider_unavailable",
    paused
      ? providerPausedMessage(provider)
      : `Device provider ${provider} cannot take a machine in this organization; choose one of the providers listed on the sign-in page`,
  );

const nameTaken = (): ApiError =>
  new ApiError("device.name_taken", "You already have a device with this name");

/**
 * Personal devices (spec 2026-11-07-environments-design §4.2 items 7, 12, 13; §6; §9), each
 * bound for life to the device provider it was created on (device-provider spec §6.1) and handled
 * the same way whatever that provider is (a dial-in provider's device is signed in from its
 * machine); a person's devices in an org, visible and usable only by their owner (anyone else gets
 * `device.not_found`). Deleting one soft-deletes it and owes the destruction of its instance and
 * files (a `sandbox-destroy-for` job) in the same transaction.
 */
@Injectable()
export class DevicesService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService)
    private readonly config: Pick<KernelConfigService, "get" | "fieldSource">,
    @Inject(DeviceProviderSelection)
    private readonly selection: Pick<
      DeviceProviderSelection,
      "onInOrg" | "isOnInOrg" | "defaultFor" | "defaultNameFor" | "provisioningPaused"
    >,
    @Inject(SandboxService)
    private readonly sandbox: Pick<SandboxService, "devicePolicy" | "deviceLimits" | "limitsState">,
    /** Commits destruction and file reset obligations with the corresponding audit. */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(DeviceAccess) private readonly access: Pick<DeviceAccess, "usable">,
    /** Whether a dial-in device's machine is connected now. */
    @Inject(DialInRelay) private readonly relay: Pick<DialInRelay, "online">,
    /** Each device's provider (whether it serves its devices over the dial-in channel). */
    @Inject(DeviceProviders) private readonly providers: Pick<DeviceProviders, "forDevice">,
    @Inject(DialInMachines)
    private readonly machines: Pick<DialInMachines, "revokeActive" | "revokeMachine" | "logOut">,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(PermissionConfigPublication) private readonly publication: PermissionConfigPublication,
    @Inject(PermissionFacts)
    private readonly facts: Pick<PermissionFacts, "deviceSandbox" | "deviceSandboxFacts">,
    @Inject(ExtensionDisplayNames)
    private readonly displayNames: Pick<ExtensionDisplayNames, "many">,
    /** Each device's stored provider report (read only; never asks the provider). */
    @Inject(DeviceReports) private readonly reports: Pick<DeviceReports, "read">,
    /** The dial-in providers on in an org (a device signed in from a machine). */
    @Inject(DialInHandlers) private readonly dialIn: Pick<DialInHandlers, "onInOrg">,
    /** The providers' device-connection guides. */
    @Inject(PluginGuides) private readonly guides: Pick<PluginGuides, "deviceGuides">,
    /** Sends a device's settings to its connected machine (best effort). */
    @Inject(DeviceSettingsPush) private readonly settings: Pick<DeviceSettingsPush, "send">,
    @Inject(DeviceKubernetesEnrollment) private readonly kubernetes: DeviceKubernetesEnrollment,
  ) {}

  /**
   * The person's live devices in the org, the default first, then by creation, with the device
   * providers on in the org and its default one. With a default provider serving the org the
   * default device is created first if missing (its first need, spec §4.2 item 7; an existing one
   * is only read, whatever its provider's state). `role` is the caller's role in the org: it
   * decides which setup guides the org's catalog shows them (none without it).
   */
  @WithDeviceEnrollment()
  @Transactional()
  async list(orgId: string, accountId: string, role?: OrgRole): Promise<DeviceList> {
    const on = await this.selection.onInOrg(orgId);
    const plugins = on.map((e) => e.plugin);
    const [names, descriptions, guides] = await Promise.all([
      this.displayNames.many(plugins),
      this.catalogDescriptions(plugins),
      role === undefined
        ? new Map<string, SetupGuideRef>()
        : this.guides.deviceGuides(plugins, { orgId, role }),
    ]);
    const providers = on.map((e) => ({
      plugin: e.plugin,
      displayName: names.get(e.plugin) ?? null,
      description: descriptions.get(e.plugin) ?? null,
      dialIn: servesDialIn(e),
      guide: guides.get(e.plugin) ?? null,
    }));
    const defaultProvider = (await this.selection.defaultFor(orgId))?.plugin ?? null;
    // The implicit default and any failing view validation must commit or roll back together.
    const defaultId = await this.ensureDefault(orgId, accountId);
    const items = await this.views(orgId, accountId);
    const last = await this.db
      .selectFrom("conversations as c")
      .innerJoin("devices as e", "e.id", "c.device_id")
      .select("c.device_id")
      .where("c.org_id", "=", orgId)
      .where("c.account_id", "=", accountId)
      .where("e.org_id", "=", orgId)
      .where("e.owner_kind", "=", "personal")
      .where("e.owner_account_id", "=", accountId)
      .where("e.deleted_at", "is", null)
      .orderBy("c.updated_at", "desc")
      .limit(1)
      .executeTakeFirst();
    return {
      items,
      defaultId: defaultId ?? items.find((v) => v.isDefault)?.id ?? null,
      lastUsedId: last?.device_id ?? null,
      providers,
      defaultProvider,
    };
  }

  /** The latest catalog descriptions of `names` (one query); an item without one is absent. */
  private async catalogDescriptions(
    names: string[],
  ): Promise<Map<string, { en: string; zh?: string }>> {
    const out = new Map<string, { en: string; zh?: string }>();
    if (names.length === 0) return out;
    const rows = await this.db
      .selectFrom("catalog_items as i")
      .innerJoin("catalog_item_versions as v", (j) =>
        j.onRef("v.item_id", "=", "i.id").onRef("v.version", "=", "i.latest_version"),
      )
      .select(["i.name", "v.manifest"])
      .where("i.name", "in", names)
      .where("i.deleted_at", "is", null)
      .execute();
    for (const r of rows) {
      const d = (r.manifest as { description?: unknown } | null)?.description;
      if (typeof d !== "string" && (typeof d !== "object" || d === null)) continue;
      const text = pluginDescription(d as string | { en: string; zh?: string });
      if (text.en !== "" && !out.has(r.name)) out.set(r.name, text);
    }
    return out;
  }

  /** One of the person's live devices; anyone else's (or a missing one) → `not_found`. */
  async get(orgId: string, accountId: string, id: string): Promise<DeviceView> {
    const [view] = await this.views(orgId, accountId, id);
    if (!view) throw deviceNotFound();
    return view;
  }

  /**
   * A new personal device, ready at once (its instance and files are made on first use),
   * bound for life to `input.provider` or, without one, the org's default provider: a provider not
   * on in the org (unknown, not loaded, off, kernel-internal) → `validation_failed` at `provider`;
   * none named and no default serving the org → `device.provider_required`. A live name of the
   * person's (case-insensitive) → `device.name_taken`; `devices.maxPersonal` live ones (the
   * default counts) → `device.limit_reached`. Serialized per person by their membership row.
   * Nothing is written before every refusal is past.
   */
  @WithDeviceEnrollment()
  @Transactional()
  async create(
    orgId: string,
    accountId: string,
    input: { name: string; provider?: string },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<DeviceView> {
    const provider = await this.providerFor(orgId, input.provider);
    await this.publication.assertCurrent();
    const id = await this.insertNamed(
      orgId,
      accountId,
      input.name,
      provider,
      actorTokenId,
      auditDetail ?? {},
    );
    return this.get(orgId, accountId, id);
  }

  /**
   * The provider a new device of `orgId` is bound to: `named` when it serves the org now
   * (one of {@link DeviceProviderSelection.onInOrg}), else the org's default
   * ({@link DeviceProviderSelection.defaultFor}) when none is named; never another one.
   */
  private async providerFor(orgId: string, named: string | undefined): Promise<string> {
    const on = await this.selection.onInOrg(orgId);
    if (named !== undefined) {
      const entry = on.find((e) => e.plugin === named);
      if (!entry) {
        const paused =
          (await this.selection.isOnInOrg(orgId, named)) &&
          (await this.selection.provisioningPaused(named));
        throw providerNotOn(named, on, paused);
      }
      if (servesDialIn(entry)) throw providerDialIn(named);
      return named;
    }
    const fallback = await this.selection.defaultFor(orgId);
    if (!fallback) {
      const saved = await this.selection.defaultNameFor(orgId);
      if (
        saved != null &&
        (await this.selection.isOnInOrg(orgId, saved)) &&
        (await this.selection.provisioningPaused(saved))
      ) {
        throw new ApiError("device.provider_required", providerPausedMessage(saved));
      }
      throw providerRequired(on);
    }
    if (servesDialIn(fallback)) throw providerDialIn(fallback.plugin);
    return fallback.plugin;
  }

  /**
   * A new personal device for a machine being signed in (the device sign-in; the machine row is
   * the caller's), bound for life to the dial-in provider `provider`: one that serves the org now
   * and declares `permissions.dialIn` ({@link DialInHandlers.onInOrg}), else
   * `device.provider_unavailable`. Joins the caller's transaction (the device authorization's).
   * Counted against `devices.maxPersonal` (`device.limit_reached`); a live name of the
   * person's → `device.name_taken`.
   */
  @Transactional()
  async createDialIn(
    orgId: string,
    accountId: string,
    provider: string,
    name: string,
  ): Promise<{ id: string }> {
    const option = (await this.dialIn.onInOrg(orgId)).find((p) => p.plugin === provider);
    if (!option?.canCreate) throw dialInProviderUnavailable(provider, option !== undefined);
    const id = await this.insertNamed(orgId, accountId, name, provider, undefined, {}, true);
    return { id };
  }

  private async lockKubernetesEngine(orgId: string, accountId: string, provider: string) {
    if (provider !== "device-kubernetes") return;
    const engine = requireDeviceEngine(orgId, accountId, this.kubernetes);
    const cfg = this.config.get();
    const namespace = cfg.devices.kubernetes?.namespace;
    if (
      !namespace ||
      cfg.deployment.id !== engine.deploymentId ||
      !(await this.db
        .selectFrom("device_kubernetes_engines")
        .select("engine_id")
        .where("engine_id", "=", engine.engineId)
        .where("deployment_id", "=", engine.deploymentId)
        .where("namespace", "=", namespace)
        .where("retired_at", "is", null)
        .forShare()
        .executeTakeFirst())
    )
      throw new ApiError(
        "device.unavailable",
        "Verify the current Kubernetes device enrollment before retrying.",
      );
  }

  /**
   * Inserts a named personal device under the person's membership lock, after the limit
   * and name checks, and audits `device.created` (with its provider). Runs in the caller's
   * transaction.
   */
  private async insertNamed(
    orgId: string,
    accountId: string,
    name: string,
    provider: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown>,
    dialIn = false,
  ): Promise<string> {
    await this.lockMember(orgId, accountId);
    const { n } = await this.db
      .selectFrom("devices")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("org_id", "=", orgId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .executeTakeFirstOrThrow();
    const max = this.config.get().devices.maxPersonal;
    if (Number(n) >= max) {
      throw new ApiError(
        "device.limit_reached",
        `You already have ${max} devices in this organization; delete one to create another`,
      );
    }
    await this.assertNameFree(orgId, accountId, name);
    if (await this.selection.provisioningPaused(provider)) {
      throw dialIn ? dialInProviderUnavailable(provider, true) : providerNotOn(provider, [], true);
    }
    await this.lockKubernetesEngine(orgId, accountId, provider);
    const id = randomUUID();
    try {
      await this.db
        .insertInto("devices")
        .values({
          id,
          org_id: orgId,
          owner_kind: "personal",
          owner_account_id: accountId,
          name,
          provider,
        })
        .execute();
    } catch (e) {
      if (isUniqueViolation(e, "devices_name_uq")) throw nameTaken();
      throw e;
    }
    await audit(this.db.db, {
      actorAccountId: accountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "device.created",
      target: id,
      detail: { name, provider, ...auditDetail },
    });
    return id;
  }

  /**
   * The refusals {@link create} would raise, read without locks or writes (a precheck before a
   * confirmation card): the provider (named and not on in the org, or none and no default), the
   * person's limit, a name already taken. Throws the same {@link ApiError}s; a race still ends in
   * `create`'s own refusal.
   */
  async checkCreate(
    orgId: string,
    accountId: string,
    name: string,
    provider?: string,
  ): Promise<void> {
    await this.providerFor(orgId, provider);
    const { n } = await this.db
      .selectFrom("devices")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("org_id", "=", orgId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .executeTakeFirstOrThrow();
    const max = this.config.get().devices.maxPersonal;
    if (Number(n) >= max) {
      throw new ApiError(
        "device.limit_reached",
        `You already have ${max} devices in this organization; delete one to create another`,
      );
    }
    await this.assertNameFree(orgId, accountId, name);
  }

  /** How many of the person's conversations work in the device (read only). */
  async boundConversations(orgId: string, accountId: string, id: string): Promise<number> {
    const { n } = await this.db
      .selectFrom("conversations")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", id)
      .executeTakeFirstOrThrow();
    return Number(n);
  }

  /**
   * The refusals {@link resetFiles} would raise (not found, its provider not on, a provider that
   * offers no reset), read only.
   */
  async checkReset(orgId: string, accountId: string, id: string): Promise<void> {
    await this.access.usable(orgId, accountId, id);
    refuseDeviceReset(await this.reports.read(orgId, id));
  }

  /** The refusals {@link rename} would raise, read without locks (see {@link checkCreate}). */
  async checkRename(orgId: string, accountId: string, id: string, name: string): Promise<void> {
    const before = await this.get(orgId, accountId, id);
    if (before.name?.toLowerCase() !== name.toLowerCase()) {
      await this.assertNameFree(orgId, accountId, name);
    }
  }

  /**
   * Renames one of the person's live devices (the default too); see {@link create}. A
   * renamed former default is the person's own from then on: it loses its demotion mark, so a
   * switch back to its provider no longer restores it.
   */
  @Transactional()
  async rename(
    orgId: string,
    accountId: string,
    id: string,
    name: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<DeviceView> {
    const before = await this.lockOwn(orgId, accountId, id);
    await this.publication.assertCurrent();
    await this.renameLocked(orgId, accountId, id, before, name, actorTokenId, auditDetail);
    return this.get(orgId, accountId, id);
  }

  /** Rename and change the owner machine setting atomically. */
  @Transactional()
  async update(
    orgId: string,
    accountId: string,
    id: string,
    patch: DevicePatch,
    actorTokenId?: string,
  ): Promise<DeviceView> {
    const before = await this.lockOwn(orgId, accountId, id);
    await this.publication.assertCurrent();
    if (patch.keepAwake !== undefined) await this.keepAwakeLocked(orgId, id, patch.keepAwake);
    if (patch.name !== undefined) {
      await this.renameLocked(orgId, accountId, id, before, patch.name, actorTokenId, undefined);
    }
    return this.get(orgId, accountId, id);
  }

  /** Site approvals take the membership, device row and device authority before the run fence. */
  @Transactional({ propagation: "mandatory" })
  async lockSiteApprovalSubject(orgId: string, accountId: string, deviceId: string): Promise<void> {
    await this.lockOwn(orgId, accountId, deviceId);
    await this.ceilings.lock({ orgId, deviceId }, "device");
  }

  /**
   * Stores when a device with an owner keeps its machine awake and, after the commit, sends it to
   * the connected machine (a hint without security meaning: no outbox and no audit; the next hello
   * sends it again). Refused on a device without an owner.
   */
  @Transactional({ propagation: "mandatory" })
  private async keepAwakeLocked(
    orgId: string,
    id: string,
    keepAwake: "off" | "while-busy" | "connected",
  ): Promise<void> {
    const row = await this.db
      .selectFrom("devices")
      .select(["provider", "keep_awake"])
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .executeTakeFirstOrThrow();
    if (!deviceHasOwner(this.providers.forDevice(row.provider)))
      throw new ApiError(
        "device.setting_not_allowed",
        "Keep awake is a setting of a device with an owner (a computer connected with capybara-device); this device has none",
      );
    if (row.keep_awake === keepAwake) return;
    await this.db
      .updateTable("devices")
      .set({ keep_awake: keepAwake, updated_at: new Date() })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .execute();
    afterCommit(() => this.settings.send(id, keepAwake).then(() => {}));
  }

  async supportsOwnerOperation(
    orgId: string,
    deviceId: string,
    capability: "privateHosts" | "outsideSandbox",
  ) {
    const row = await this.db
      .selectFrom("devices")
      .select("provider")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    const declarations = row && this.providers.forDevice(row.provider)?.impl.declarations;
    return !!(declarations?.owner && declarations[capability]);
  }
  async needsOwnerDecision(orgId: string, deviceId: string): Promise<boolean> {
    const device = await this.db
      .selectFrom("devices")
      .select("provider")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    const provider = device && this.providers.forDevice(device.provider);
    if (!provider) throw new ApiError("device.unavailable", "The device provider is unavailable.");
    return deviceHasOwner(provider);
  }

  async modeLevel(orgId: string, deviceId: string): Promise<DeviceModeLevel | null> {
    const row = await this.db
      .selectFrom("devices")
      .select(["id"])
      .where("id", "=", deviceId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (row === undefined) return null;
    const policy = await this.sandbox.devicePolicy({ orgId, deviceId });
    let mode = policy.mode;
    let network: DeviceNetwork = policy.network;
    const state = await this.sandbox.limitsState({ orgId, deviceId }, { policy });
    if (state.pendingFilesReset) {
      // an unknown record (an instance made before auto mode) may be wider than the effective
      // limits: tell the model the widest, never a narrower network than it may reach
      mode = state.applied === null ? "auto" : state.applied.mode;
      network = state.applied === null ? { kind: "open-public", hosts: [] } : state.applied.network;
    }
    const box = await this.facts.deviceSandbox(orgId, deviceId);
    return {
      mode,
      allowedMode: policy.allowedMode,
      network,
      local: box.boundary === "operation",
    };
  }

  /** Renames the device locked by {@link lockOwn} (`before`); see {@link rename}. */
  private async renameLocked(
    orgId: string,
    accountId: string,
    id: string,
    before: { name: string | null },
    name: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (before.name === name) return;
    // the same name in another case is this device's own: the index allows it
    if (before.name?.toLowerCase() !== name.toLowerCase()) {
      await this.assertNameFree(orgId, accountId, name);
    }
    try {
      await this.db
        .updateTable("devices")
        .set({ name, updated_at: sql<Date>`now()` })
        .where("id", "=", id)
        .where("org_id", "=", orgId)
        .execute();
    } catch (e) {
      if (isUniqueViolation(e, "devices_name_uq")) throw nameTaken();
      throw e;
    }
    await audit(this.db.db, {
      actorAccountId: accountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "device.renamed",
      target: id,
      detail: { from: before.name, to: name, ...auditDetail },
    });
  }

  /**
   * Deletes one of the person's live devices: soft delete, its IM default row cleared, and a
   * `sandbox-destroy-for` job owed in the same transaction (`device-destroy-<deviceId>`; the
   * worker waits for running commands, then destroys the instance and the files). Conversations bound to it keep pointing at it; their
   * sandbox tools then fail with `device.not_found`. A dial-in device's machine is
   * revoked in the same transaction; after the commit it is told `stop { reason: "deleted" }`
   * (while connected) and its connection is closed.
   *
   * The membership, the device row and the device's permission authority lock are the
   * transaction's ordered prelude (`withOrderedLocks`): inside a run's fence (the Platform tool's
   * `devices.delete`) they follow the org row and precede the conversation rows.
   */
  async remove(
    orgId: string,
    accountId: string,
    id: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    await withOrderedLocks(
      () => this.lockRemovalSubject(orgId, accountId, id),
      () => this.removeIn(orgId, accountId, id, actorTokenId, auditDetail),
    );
  }

  /** The prelude of {@link remove}: the membership, the device row, the device's write lock. */
  @Transactional({ propagation: "mandatory" })
  private async lockRemovalSubject(orgId: string, accountId: string, id: string): Promise<void> {
    await this.lockOwn(orgId, accountId, id);
    await this.ceilings.lock({ orgId, deviceId: id }, "device");
  }

  @Transactional()
  private async removeIn(
    orgId: string,
    accountId: string,
    id: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void> {
    // held since the prelude (the row and the lock are the same; naming them again re-checks)
    const before = await this.lockOwn(orgId, accountId, id);
    await this.retireLocked(orgId, accountId, id);
    await audit(this.db.db, {
      actorAccountId: accountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "device.deleted",
      target: id,
      detail: { name: before.name, isDefault: before.is_default, ...auditDetail },
    });
  }

  /** The erasure worker already holds the request and org fence. Former members have no
   * membership to lock, so verify the disabled account and ownership on the locked row. */
  @Transactional({ propagation: "mandatory" })
  async retireForErasure(orgId: string, accountId: string, id: string): Promise<void> {
    await this.db
      .selectFrom("devices as d")
      .innerJoin("accounts as a", "a.id", "d.owner_account_id")
      .select("d.id")
      .where("d.id", "=", id)
      .where("d.org_id", "=", orgId)
      .where("d.owner_kind", "=", "personal")
      .where("d.owner_account_id", "=", accountId)
      .where("d.deleted_at", "is", null)
      .where("a.status", "=", "disabled")
      .where("a.erasure_requested", "=", true)
      .forUpdate("d")
      .executeTakeFirstOrThrow();
    await this.retireLocked(orgId, accountId, id);
  }

  /** A stale action targets the old enrollment even if the same device has signed in again. */
  @Transactional()
  async signOutMachine(
    orgId: string,
    actorId: string,
    deviceId: string,
    machineId: string,
  ): Promise<void> {
    const member = await this.db
      .selectFrom("memberships")
      .select("role")
      .where("org_id", "=", orgId)
      .where("account_id", "=", actorId)
      .forShare()
      .executeTakeFirst();
    if (!member) throw deviceNotFound();
    const machine = await this.db
      .selectFrom("device_machines as m")
      .innerJoin("devices as d", "d.id", "m.device_id")
      .select(["m.account_id", "m.revoked_at"])
      .where("m.org_id", "=", orgId)
      .where("d.org_id", "=", orgId)
      .where("m.id", "=", machineId)
      .where("m.device_id", "=", deviceId)
      .where("d.owner_kind", "=", "personal")
      .whereRef("d.owner_account_id", "=", "m.account_id")
      .where("d.deleted_at", "is", null)
      .forNoKeyUpdate("d")
      .executeTakeFirst();
    if (!machine || (machine.account_id !== actorId && !roleAtLeast(member.role, "admin")))
      throw deviceNotFound();
    if (!machine.revoked_at)
      await this.machines.logOut(
        { orgId, deviceId, machineId, accountId: machine.account_id },
        actorId,
      );
  }

  /** Close one remaining enrollment under the deleted org's recovery fence. */
  @Transactional({ propagation: "mandatory" })
  async revokeOrgMachine(orgId: string): Promise<boolean> {
    const machine = await this.db
      .selectFrom("device_machines as m")
      .innerJoin("devices as d", "d.id", "m.device_id")
      .innerJoin("orgs as o", "o.id", "d.org_id")
      .select("m.device_id")
      .where("m.org_id", "=", orgId)
      .where("d.org_id", "=", orgId)
      .where("o.deleted_at", "is not", null)
      .where("m.revoked_at", "is", null)
      .orderBy("m.id")
      .limit(1)
      .forUpdate("d")
      .executeTakeFirst();
    if (!machine) return false;
    await this.machines.revokeActive(machine.device_id, "deleted");
    return true;
  }

  /** A historical enrollment may name the erased account on a different owner's device.
   * Revoke that credential by machine id without stopping or removing the surviving device. */
  @Transactional({ propagation: "mandatory" })
  async eraseHistoricalMachine(
    orgId: string,
    accountId: string,
  ): Promise<boolean | { blocked: string }> {
    const machine = await this.db
      .selectFrom("device_machines as m")
      .innerJoin("devices as d", "d.id", "m.device_id")
      .innerJoin("accounts as a", "a.id", "m.account_id")
      .select(["m.id", "m.revoked_at"])
      .where("m.org_id", "=", orgId)
      .where("d.org_id", "=", orgId)
      .where("a.id", "=", accountId)
      .where("a.status", "=", "disabled")
      .where("a.erasure_requested", "=", true)
      .where("d.owner_account_id", "!=", accountId)
      .where("m.legacy_settlement_fence", "is", null)
      .orderBy("m.id")
      .limit(1)
      .forUpdate("d")
      .executeTakeFirst();
    if (!machine) return false;
    if (!machine.revoked_at) {
      await this.machines.revokeMachine(machine.id);
    } else {
      // Only deleting the row loses ownership evidence: a replacement decision naming this
      // machine keeps it. Revoking the active credential above stays possible.
      const decision = await reloginMachineBlocker(this.db.db, machine.id);
      if (decision) return { blocked: decision };
      await this.db
        .deleteFrom("device_machines")
        .where("org_id", "=", orgId)
        .where("account_id", "=", accountId)
        .where("id", "=", machine.id)
        .where("revoked_at", "is not", null)
        .execute();
    }
    return true;
  }

  /** Recreate only the deterministic destruction intent when there are no handles to use.
   * A device with an unknown historical provider needs independent reconciliation. */
  @Transactional({ propagation: "mandatory" })
  async oweErasureVerification(orgId: string, id: string): Promise<string | undefined> {
    const device = await this.db
      .selectFrom("devices as d")
      .innerJoin("orgs as o", "o.id", "d.org_id")
      .select(["d.provider", "d.demoted_from_provider"])
      .where("d.id", "=", id)
      .where("d.org_id", "=", orgId)
      .where("d.files_destroyed_at", "is", null)
      .where((eb) =>
        eb.or([eb("d.deleted_at", "is not", null), eb("o.deleted_at", "is not", null)]),
      )
      .forUpdate("d")
      .executeTakeFirstOrThrow();
    const provider = this.providers.forDevice(device.provider);
    if (!provider || device.demoted_from_provider) return "device-provider-unavailable";
    if (servesDialIn(provider)) return "device-local-destruction-unverified";
    await this.db
      .insertInto("device_instances")
      .values({ device_id: id, org_id: orgId, provider: provider.plugin, status: "creating" })
      .onConflict((conflict) => conflict.column("device_id").doNothing())
      .execute();
    await oweDeviceDestroy(this.outbox, id, orgId);
    return undefined;
  }

  private async retireLocked(orgId: string, accountId: string, id: string): Promise<void> {
    await cancelProposalsOrRefuse(this.db.db, orgId, [id]);
    await this.ceilings.lock({ orgId, deviceId: id }, "device");
    await this.ceilings.publishLocked({ orgId, deviceId: id }, "device", true, true);
    await this.db
      .updateTable("devices")
      .set({ deleted_at: sql<Date>`now()`, updated_at: sql<Date>`now()`, files_destroyed_at: null })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .execute();
    await this.db
      .deleteFrom("device_defaults")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", id)
      .execute();
    await this.machines.revokeActive(id, "deleted");
    // its loopback port grants end with it (browser loopback port grants design §4)
    await revokeLoopbackGrantsOfDevice(this.db.db, this.outbox, { orgId, deviceId: id });
    await revokeSiteGrantsOfDevice(this.db.db, { orgId, deviceId: id });
    // its host services end with it (local agents spec, call 5): a removal and an erasure alike
    await oweHostServicesStopOnDevices(this.db.db, this.outbox, { orgId, deviceIds: [id] });
    await oweDeviceDestroy(this.outbox, id, orgId);
  }

  /**
   * Starts one of the person's devices over with empty files (after
   * `device.files_lost`): records the audit and owes the
   * `sandbox-reset-files` job (deterministic id per device), whose worker waits for running
   * commands and destroys any instance and the file system; the next use creates new ones. Its
   * provider must be on (`device.unavailable`) and offer a reset (its report's `reset`, else
   * `device.files_on_device`).
   */
  async resetFiles(
    orgId: string,
    accountId: string,
    id: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    await this.recordReset(orgId, accountId, id, actorTokenId, auditDetail);
  }

  /** The audit and reset obligation commit together, including under a run claim. */
  @Transactional()
  private async recordReset(
    orgId: string,
    accountId: string,
    id: string,
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    await this.access.usable(orgId, accountId, id);
    refuseDeviceReset(await this.reports.read(orgId, id));
    await audit(this.db.db, {
      actorAccountId: accountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "device.files_reset",
      target: id,
      ...(auditDetail !== undefined && { detail: auditDetail }),
    });
    const instance = await this.db
      .selectFrom("device_instances")
      .select(["fs_resets", "fs_status", "status"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", id)
      .executeTakeFirst();
    // A device with no instance yet has no files to wipe. Never target a future first use.
    if (!instance) return;
    if (instance.fs_resets > 0 && instance.fs_status === "none" && instance.status === "none")
      return;
    await oweFileReset(this.outbox, id, orgId, instance.fs_resets);
  }

  /**
   * The person's default device in the org: the live one if any, whatever its provider's state
   * (a default whose provider is off stays the default, unavailable, never demoted or replaced),
   * else a new default (named by the UI, `name` NULL) bound to the org's default provider
   * ({@link DeviceProviderSelection.defaultFor}), else null: no default provider on in the org, or
   * a dial-in one (a machine must sign in to make its device, so nothing is created for the person;
   * spec §6.4). An existing one is read without locking.
   *
   * Creating one first takes the person's membership row (`FOR SHARE`, after the org row), so an
   * offboarding that removes them cannot leave a live default behind; not a member (any more) →
   * `org.not_found`. Idempotent under concurrency: the partial unique index on the live default
   * makes a racing insert do nothing, and the select that follows reads the winner. It is the
   * person's baseline, so it is created even at `devices.maxPersonal`.
   */
  async ensureDefault(orgId: string, accountId: string): Promise<string | null> {
    const live = await this.defaultOf(orgId, accountId);
    if (live) return live.id;
    const provider = await this.selection.defaultFor(orgId);
    if (!provider || servesDialIn(provider)) return null;
    return this.insertDefault(orgId, accountId, provider.plugin);
  }

  @WithDeviceEnrollment()
  @Transactional()
  private async insertDefault(
    orgId: string,
    accountId: string,
    provider: string,
  ): Promise<string | null> {
    await this.lockMember(orgId, accountId, "share");
    const live = await this.defaultOf(orgId, accountId);
    if (live) return live.id;
    if (await this.selection.provisioningPaused(provider)) return null;
    await this.publication.assertCurrent();
    if (provider === "device-kubernetes") {
      const current = await this.selection.defaultFor(orgId);
      if (current?.plugin !== provider || servesDialIn(current))
        throw new ApiError(
          "device.unavailable",
          "The default device provider changed. Retry the request.",
        );
      await this.lockKubernetesEngine(orgId, accountId, provider);
    }
    await this.db
      .insertInto("devices")
      .values({
        id: randomUUID(),
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: accountId,
        name: null,
        is_default: true,
        provider,
      })
      .onConflict((oc) =>
        oc
          .columns(["org_id", "owner_account_id"])
          .where(sql<boolean>`is_default AND deleted_at IS NULL`)
          .doNothing(),
      )
      .execute();
    const row = await this.defaultOf(orgId, accountId);
    if (row === undefined) throw new Error("the default device was not created");
    // Direct default creation also runs outside list(), where there is no later view check.
    await this.publication.assertCurrent();
    return row.id;
  }

  /**
   * The person's IM default (what `/device` set): the device their next new IM conversation
   * uses. Null when none was set, or the chosen one is deleted (the row is cleared with it).
   */
  async imDefault(orgId: string, accountId: string): Promise<string | null> {
    const row = await this.db
      .selectFrom("device_defaults as d")
      .innerJoin("devices as e", "e.id", "d.device_id")
      .select("e.id")
      .where("d.org_id", "=", orgId)
      .where("d.account_id", "=", accountId)
      .where("e.org_id", "=", orgId)
      .where("e.owner_kind", "=", "personal")
      .where("e.owner_account_id", "=", accountId)
      .where("e.deleted_at", "is", null)
      .executeTakeFirst();
    return row?.id ?? null;
  }

  /**
   * Sets the person's IM default. Only one of their own live devices in the org, usable now
   * (`device.not_found` / `device.unavailable` otherwise); the row is written by one
   * statement that re-checks the device is live. There is no row lock, so a delete racing
   * past that check can leave a stale row; reads ignore it ({@link imDefault} joins on
   * `deleted_at IS NULL`).
   */
  async setImDefault(orgId: string, accountId: string, deviceId: string): Promise<void> {
    await this.access.usable(orgId, accountId, deviceId);
    const written = await this.db
      .insertInto("device_defaults")
      .columns(["org_id", "account_id", "device_id"])
      .expression(
        this.db
          .selectFrom("devices")
          .select([
            sql<string>`${orgId}::text`.as("org_id"),
            sql<string>`${accountId}::text`.as("account_id"),
            "id",
          ])
          .where("id", "=", deviceId)
          .where("org_id", "=", orgId)
          .where("owner_kind", "=", "personal")
          .where("owner_account_id", "=", accountId)
          .where("deleted_at", "is", null),
      )
      .onConflict((oc) =>
        oc
          .columns(["org_id", "account_id"])
          .doUpdateSet({ device_id: deviceId, updated_at: new Date() }),
      )
      .executeTakeFirst();
    if (Number(written.numInsertedOrUpdatedRows ?? 0) === 0) throw deviceNotFound();
  }

  /** The person's live default device in the org, if any. */
  private async defaultOf(orgId: string, accountId: string): Promise<{ id: string } | undefined> {
    return await this.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .where("is_default", "=", true)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
  }

  /** Read both revisions in one statement. Missing epoch rows start at zero. */
  private async policyEpochs(orgId: string) {
    const rows = await this.db
      .selectFrom("permission_authority_epochs")
      .select(["kind", "revision"])
      .where((eb) =>
        eb.or([eb.and({ kind: "platform", id: "platform" }), eb.and({ kind: "org", id: orgId })]),
      )
      .execute();
    return {
      platform: rows.find((r) => r.kind === "platform")?.revision ?? 0,
      org: rows.find((r) => r.kind === "org")?.revision ?? 0,
    };
  }

  /** Readers can already be inside a run fence. Avoid acquiring new authority locks after it.
   * Both PG writers advance their revision in the same transaction as the policy change. */
  private async views(orgId: string, accountId: string, id?: string): Promise<DeviceView[]> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await this.policyEpochs(orgId);
      await this.publication.assertCurrent();
      const views = await this.readViews(orgId, accountId, id);
      await this.publication.assertCurrent();
      const after = await this.policyEpochs(orgId);
      if (before.platform === after.platform && before.org === after.org) return views;
    }
    throw new ApiError("conflict", "Device access changed while reading. Refresh and try again.");
  }

  private async readViews(orgId: string, accountId: string, id?: string): Promise<DeviceView[]> {
    const all = await this.db
      .selectFrom("devices as e")
      .leftJoin("device_instances as i", (j) =>
        j.onRef("i.device_id", "=", "e.id").onRef("i.org_id", "=", "e.org_id"),
      )
      .leftJoin("device_machines as m", (j) =>
        j.onRef("m.device_id", "=", "e.id").on("m.revoked_at", "is", null),
      )
      .select([
        "e.id",
        "e.name",
        "e.is_default",
        "e.provider",
        "e.keep_awake",
        "e.logged_out_at",
        "e.created_at",
        "m.id as machine_id",
        "m.name as machine_name",
        "m.os as machine_os",
        "m.program_version as machine_program_version",
        "m.host_containment as machine_containment",
        "m.debt_key_unavailable as machine_debt_key_unavailable",
        "m.last_seen_at as machine_last_seen_at",

        "i.provider as instance_provider",
        "i.generation",
        "i.instance_limits",
        "i.fs_status",
        "i.handle",
        "i.status",
        "i.last_used_at",
      ])
      .where("e.org_id", "=", orgId)
      .where("e.owner_kind", "=", "personal")
      .where("e.owner_account_id", "=", accountId)
      .where("e.deleted_at", "is", null)
      .orderBy("e.is_default", "desc")
      .orderBy("e.created_at")
      .orderBy("e.id")
      .execute();
    const rows = id === undefined ? all : all.filter((r) => r.id === id);
    if (rows.length === 0) return [];
    const recent = await this.recentChanges(
      orgId,
      rows.map((r) => r.id),
    );
    // whether each provider serves the org now, evaluated once per provider and request
    const providerNames = [...new Set(rows.flatMap((r) => (r.provider ? [r.provider] : [])))];
    const on = new Map(
      await Promise.all(
        providerNames.map(async (p) => [p, await this.selection.isOnInOrg(orgId, p)] as const),
      ),
    );
    const unavailable = providerNames.filter((name) => !on.get(name));
    const incompatible = new Set(
      (await bootstrapRefusals(this.db.db, unavailable)).map((r) => r.name),
    );
    const providerNamesOf = await this.displayNames.many(providerNames);
    // Keep reports readable even if one provider cannot supply a policy.
    type ViewAccess = {
      owner: boolean;
      declarations: DeviceProviderDeclarations;
      version: string;
      limits: DeviceLimits;
      sandbox: DeviceSandboxView;
    };
    const perDevice = new Map<string, { report: DeviceReport | null; access: ViewAccess | null }>(
      await Promise.all(
        rows.map(async (r) => {
          const report = await this.reports.read(orgId, r.id);
          const unavailable = [r.id, { report, access: null }] as const;
          const entry = this.providers.forDevice(r.provider);
          if (
            !entry ||
            !r.provider ||
            !on.get(r.provider) ||
            (r.instance_provider !== null && r.instance_provider !== r.provider)
          )
            return unavailable;
          try {
            const subject = { orgId, deviceId: r.id };
            const { policy, owner, box, declarations } = await this.facts.deviceSandboxFacts(
              orgId,
              r.id,
            );
            const limits = await this.sandbox.deviceLimits(subject, { policy });
            const state = instanceLimitsState(
              policy,
              r.instance_provider === r.provider &&
                r.status !== null &&
                r.generation !== null &&
                r.fs_status !== null
                ? {
                    status: r.status,
                    handle: r.handle,
                    fs_status: r.fs_status,
                    generation: r.generation,
                    instance_limits: r.instance_limits,
                  }
                : undefined,
            );
            return [
              r.id,
              {
                report,
                access: {
                  owner,
                  version: entry.version,
                  declarations,
                  limits,
                  sandbox: sandboxViewOf(state, owner, box.outsideSandbox, recent.get(r.id) ?? []),
                },
              },
            ] as const;
          } catch (error) {
            if (error instanceof ApiError && error.code === "device.unavailable")
              return unavailable;
            throw error;
          }
        }),
      ),
    );
    // a dial-in device is online while a replica holds its machine's connection
    const dialIn = new Set(rows.filter((r) => this.isDialIn(r.provider)).map((r) => r.id));
    const online = new Map(
      await Promise.all(
        [...dialIn].map(async (deviceId) => [deviceId, await this.relay.online(deviceId)] as const),
      ),
    );
    return rows.map((r) => {
      const provider = r.provider;
      const live = (r.status === "running" || r.status === "suspended") && r.last_used_at;
      const device = perDevice.get(r.id);
      const current = this.providers.forDevice(provider);
      const declarations = current?.impl.declarations;
      const access =
        device?.access &&
        device.access.version === current?.version &&
        device.access.declarations === declarations
          ? device.access
          : null;
      return {
        id: r.id,
        name: r.name,
        isDefault: r.is_default,
        ownerKind: "personal",
        provider:
          provider === null
            ? null
            : {
                id: provider,
                displayName: providerNamesOf.get(provider) ?? null,
                declarations: typeof declarations?.owner === "boolean" ? declarations : null,
              },
        dialIn: dialIn.has(r.id),
        ...(provider &&
          incompatible.has(provider) && {
            unavailableReason: "incompatible_extension_point" as const,
          }),
        available: access !== null,
        report: device?.report ?? null,
        online: dialIn.has(r.id) ? (online.get(r.id) ?? false) : null,
        loggedOut: dialIn.has(r.id) && r.logged_out_at !== null,
        machine:
          dialIn.has(r.id) &&
          r.machine_id !== null &&
          r.machine_name !== null &&
          r.machine_os !== null
            ? {
                id: r.machine_id,
                name: r.machine_name,
                os: r.machine_os,
                programVersion: r.machine_program_version,
                ...(r.machine_debt_key_unavailable && { debtKeyUnavailable: true }),
                ...(r.machine_containment && { containment: r.machine_containment }),
                lastSeenAt: r.machine_last_seen_at?.toISOString() ?? null,
              }
            : null,
        sandbox: access?.sandbox ?? null,
        filesLost: r.fs_status === "lost",
        instance: live
          ? {
              status: r.status as "running" | "suspended",
              lastUsedAt: (r.last_used_at as Date).toISOString(),
            }
          : null,
        limits: access ? limitsView(access.limits) : null,
        keepAwake: access?.owner ? (r.keep_awake ?? "while-busy") : null,
        createdAt: r.created_at.toISOString(),
      };
    });
  }

  /** Whether `provider` (a device's `devices.provider`) serves its devices over dial-in. */
  private isDialIn(provider: string | null): boolean {
    const p = this.providers.forDevice(provider);
    return p !== undefined && servesDialIn(p);
  }

  /**
   * The last {@link RECENT_POLICY_CHANGES} setting changes of each device in the org (its
   * `device.network_changed` audit rows), newest first, with the deciding account's display name.
   */
  private async recentChanges(
    orgId: string,
    deviceIds: string[],
  ): Promise<Map<string, DeviceSettingChangeView[]>> {
    const out = new Map<string, DeviceSettingChangeView[]>();
    if (deviceIds.length === 0) return out;
    const ranked = this.db
      .selectFrom("audit_events as a")
      .select([
        "a.target",
        "a.at",
        "a.detail",
        "a.actor_account_id",
        sql<number>`row_number() OVER (PARTITION BY a.target ORDER BY a.at DESC, a.id DESC)`.as(
          "n",
        ),
      ])
      .where("a.org_id", "=", orgId)
      .where("a.action", "=", "device.network_changed")
      .where("a.target", "in", deviceIds);
    const rows = await this.db
      .selectFrom(ranked.as("r"))
      .leftJoin("accounts as ac", "ac.id", "r.actor_account_id")
      .select((eb) => [
        "r.target",
        "r.at",
        "r.detail",
        "r.actor_account_id",
        "ac.display_name",
        ...avatarColumns(eb, "ac", "actor"),
      ])
      .where("r.n", "<=", RECENT_POLICY_CHANGES)
      .orderBy("r.at", "desc")
      .execute();
    for (const r of rows) {
      if (r.target === null) continue;
      const list = out.get(r.target) ?? [];
      list.push(
        settingChangeOf(
          r.at,
          (r.detail ?? {}) as Record<string, unknown>,
          r.actor_account_id === null || r.display_name === null
            ? null
            : {
                id: r.actor_account_id,
                name: r.display_name,
                avatarUrl: personAvatarUrl(r, "actor", r.actor_account_id),
              },
        ),
      );
      out.set(r.target, list);
    }
    return out;
  }

  /**
   * Serializes the person's device writes in the org: the org row (`FOR SHARE`), then their
   * membership row (`FOR NO KEY UPDATE`, or `FOR SHARE` with `mode` share: enough to keep the
   * membership from being removed meanwhile), the order member removal locks them in. Not a
   * member (any more) → `org.not_found`, as the org guard answers.
   */
  private async lockMember(
    orgId: string,
    accountId: string,
    mode: "update" | "share" = "update",
  ): Promise<void> {
    assertNotSharedAdmission("locking a membership");
    const org = await this.db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", orgId)
      .where("deleted_at", "is", null)
      .forShare()
      .executeTakeFirst();
    const m =
      org &&
      (await this.db
        .selectFrom("memberships")
        .select("account_id")
        .where("org_id", "=", orgId)
        .where("account_id", "=", accountId)
        .$if(mode === "update", (q) => q.forNoKeyUpdate())
        .$if(mode === "share", (q) => q.forShare())
        .executeTakeFirst());
    if (!m) throw new ApiError("org.not_found", "Organization not found");
  }

  /** Locks one of the person's live devices (after their membership); else `not_found`. */
  private async lockOwn(
    orgId: string,
    accountId: string,
    id: string,
  ): Promise<{
    name: string | null;
    is_default: boolean;
  }> {
    await this.lockMember(orgId, accountId);
    const row = await this.db
      .selectFrom("devices")
      .select(["name", "is_default"])
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!row) throw deviceNotFound();
    return row;
  }

  private async assertNameFree(orgId: string, accountId: string, name: string): Promise<void> {
    const clash = await this.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("owner_account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .where(sql<boolean>`lower(name) = lower(${name})`)
      .executeTakeFirst();
    if (clash) throw nameTaken();
  }
}

/**
 * A device whose provider last reported no file reset (`report.reset` false, device-provider spec
 * §6.1): its files are kept where the provider keeps them and the platform never wipes them
 * (`device.files_on_device`, with the provider's own description). A device with no stored report
 * yet is not refused: its provider's reset decides.
 */
function refuseDeviceReset(report: DeviceReport | null): void {
  if (report !== null && !report.reset) {
    throw new ApiError(
      "device.files_on_device",
      `This device's provider does not reset its files from here (${report.description.en}).`,
    );
  }
}

/** A copy of `l` for a view (its lists not shared; the kernel-internal tier left out). */
const limitsView = (l: DeviceLimits): Omit<DeviceLimits, "mode"> => {
  const { mode: _kernelOnly, ...rest } = l;
  return { ...rest, network: { kind: l.network.kind, hosts: [...l.network.hosts] } };
};

/** One side of an audited network change. */
function networkSettingOf(v: unknown): DeviceNetworkSetting {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const mode = o.mode;
  return {
    mode: mode === "open" || mode === "allowlist" || mode === "none" ? mode : null,
    hosts: Array.isArray(o.hosts) ? o.hosts.filter((h): h is string => typeof h === "string") : [],
  };
}

/** One `device.network_changed` audit row as a {@link DeviceSettingChangeView}. */
function settingChangeOf(
  at: Date,
  d: Record<string, unknown>,
  by: PersonRef | null,
): DeviceSettingChangeView {
  const via: DeviceNetworkChangeVia =
    d.via === "im" || d.via === "token" || d.via === "agent" ? d.via : "web";
  return {
    at: at.toISOString(),
    kind: "network",
    network: { from: networkSettingOf(d.from), to: networkSettingOf(d.to) },
    by,
    via,
  };
}

/** An owner machine has no managed instance policy. Never substitute a target for missing evidence. */
export function sandboxViewOf(
  state: DeviceLimitsState,
  owner: boolean,
  outsideSandbox: boolean,
  recent: DeviceSettingChangeView[],
): DeviceSandboxView {
  const network = state.effective.network;
  const installed = owner ? null : state.applied?.network;
  return {
    network: network.kind === "open-public" ? "open" : "allowlist",
    hosts: [...network.hosts],
    appliedNetwork: installed
      ? {
          mode: installed.kind === "open-public" ? "open" : "allowlist",
          hosts: [...installed.hosts],
        }
      : null,
    outsideSandbox,
    pendingNextUse: !owner && state.pendingNextUse,
    pendingFilesReset: !owner && state.pendingFilesReset,
    recent,
  };
}

/**
 * Cancels the pending replacement decisions of devices that are being retired, in the retiring
 * transaction and before the authority locks and any ownership evidence. A decision whose owner
 * cannot be verified aborts the whole retirement: nothing is half-removed and nothing stays live.
 */
export async function cancelProposalsOrRefuse(
  db: KernelSchemaDb,
  orgId: string,
  deviceIds: readonly string[],
): Promise<void> {
  try {
    await cancelDeviceProposals(db, orgId, deviceIds);
  } catch (error) {
    if (!(error instanceof UnverifiableDecision)) throw error;
    throw new ApiError(
      "device.relogin_unverifiable",
      "A pending device replacement for this member cannot be verified, so nothing was removed. " +
        "Reconcile or purge that decision for the device, then retry.",
      undefined,
      { cause: error },
    );
  }
}
