import {
  type DeviceProviderDeclarations,
  type DeviceReport,
  type LocalizedName,
  pluginDescription,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { deviceOffline } from "../../dial-in/device-offline.js";
import { ApiError } from "../../errors.js";
import { bootstrapRefusals } from "../../extensions/bootstrap-refusals.js";
import type { SetupGuideRef } from "../../extensions/plugin-guides.js";
import { avatarColumns, personAvatarUrl } from "../../identity/account-avatar.js";
import type { OrgRole } from "../../orgs/roles.js";
import { deviceHasOwner } from "../../sandbox/device-owner.js";
import type { DeviceLimits, DeviceNetwork } from "../../sandbox/modes.js";
import { servesDialIn } from "../../sandbox/providers.js";
import { instanceLimitsState } from "../../sandbox/sandbox.service.js";
import { deviceNotFound } from "../errors.js";
import { limitsView, sandboxViewOf, settingChangeOf } from "./helpers.js";
import type { DevicesHost } from "./host.js";
import {
  type DeviceList,
  type DeviceMachineView,
  type DeviceModeLevel,
  type DeviceSandboxView,
  type DeviceSettingChangeView,
  type DeviceView,
  RECENT_POLICY_CHANGES,
} from "./types.js";

type ViewAccess = {
  owner: boolean;
  declarations: DeviceProviderDeclarations;
  version: string;
  limits: DeviceLimits;
  sandbox: DeviceSandboxView;
};

type DeviceViewRow = Awaited<ReturnType<typeof queryDeviceViewRows>>[number];

/**
 * The person's live devices in the org, the default first, then by creation, with the device
 * providers on in the org and its default one. With a default provider serving the org the
 * default device is created first if missing (its first need, spec §4.2 item 7; an existing one
 * is only read, whatever its provider's state). `role` is the caller's role in the org: it
 * decides which setup guides the org's catalog shows them (none without it).
 */
export async function listDevices(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  role?: OrgRole,
): Promise<DeviceList> {
  const on = await host.selection.onInOrg(orgId);
  const plugins = on.map((e) => e.plugin);
  const [names, descriptions, guides] = await Promise.all([
    host.displayNames.many(plugins),
    catalogDescriptions(host, plugins),
    role === undefined
      ? new Map<string, SetupGuideRef>()
      : host.guides.deviceGuides(plugins, { orgId, role }),
  ]);
  const providers = on.map((e) => ({
    plugin: e.plugin,
    displayName: names.get(e.plugin) ?? null,
    description: descriptions.get(e.plugin) ?? null,
    dialIn: servesDialIn(e),
    guide: guides.get(e.plugin) ?? null,
  }));
  const defaultProvider = (await host.selection.defaultFor(orgId))?.plugin ?? null;
  // The implicit default and any failing view validation must commit or roll back together.
  const defaultId = await host.ensureDefault(orgId, accountId);
  const items = await views(host, orgId, accountId);
  const last = await host.db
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
async function catalogDescriptions(
  host: DevicesHost,
  names: string[],
): Promise<Map<string, { en: string; zh?: string }>> {
  const out = new Map<string, { en: string; zh?: string }>();
  if (names.length === 0) return out;
  const rows = await host.db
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

/** One of the person's live devices; anyone else's (or a missing one) -> `not_found`. */
export async function getDevice(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
): Promise<DeviceView> {
  const [view] = await views(host, orgId, accountId, id);
  if (!view) throw deviceNotFound();
  return view;
}

/** How many of the person's conversations work in the device (read only). */
export async function boundConversations(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
): Promise<number> {
  const { n } = await host.db
    .selectFrom("conversations")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("device_id", "=", id)
    .executeTakeFirstOrThrow();
  return Number(n);
}

export async function supportsOwnerOperation(
  host: DevicesHost,
  orgId: string,
  deviceId: string,
  capability: "privateHosts" | "outsideSandbox",
): Promise<boolean> {
  const row = await host.db
    .selectFrom("devices")
    .select("provider")
    .where("org_id", "=", orgId)
    .where("id", "=", deviceId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  const declarations = row && host.providers.forDevice(row.provider)?.impl.declarations;
  return !!(declarations?.owner && declarations[capability]);
}

export async function needsOwnerDecision(
  host: DevicesHost,
  orgId: string,
  deviceId: string,
): Promise<boolean> {
  const device = await host.db
    .selectFrom("devices")
    .select("provider")
    .where("org_id", "=", orgId)
    .where("id", "=", deviceId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  const provider = device && host.providers.forDevice(device.provider);
  if (!provider) throw new ApiError("device.unavailable", "The device provider is unavailable.");
  return deviceHasOwner(provider);
}

export async function modeLevel(
  host: DevicesHost,
  orgId: string,
  deviceId: string,
): Promise<DeviceModeLevel | null> {
  const row = await host.db
    .selectFrom("devices")
    .select(["id"])
    .where("id", "=", deviceId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (row === undefined) return null;
  const policy = await host.sandbox.devicePolicy({ orgId, deviceId });
  let mode = policy.mode;
  let network: DeviceNetwork = policy.network;
  const state = await host.sandbox.limitsState({ orgId, deviceId }, { policy });
  if (state.pendingFilesReset) {
    // An unknown record (an instance made before auto mode) may be wider than the effective
    // limits: tell the model the widest, never a narrower network than it may reach.
    mode = state.applied === null ? "auto" : state.applied.mode;
    network = state.applied === null ? { kind: "open-public", hosts: [] } : state.applied.network;
  }
  const box = await host.facts.deviceSandbox(orgId, deviceId);
  return {
    mode,
    allowedMode: policy.allowedMode,
    network,
    local: box.boundary === "operation",
  };
}

/** Read both revisions in one statement. Missing epoch rows start at zero. */
async function policyEpochs(host: DevicesHost, orgId: string) {
  const rows = await host.db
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

/**
 * Readers can already be inside a run fence. Avoid acquiring new authority locks after it.
 * Both PG writers advance their revision in the same transaction as the policy change.
 */
async function views(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id?: string,
): Promise<DeviceView[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await policyEpochs(host, orgId);
    await host.publication.assertCurrent();
    const result = await readViews(host, orgId, accountId, id);
    await host.publication.assertCurrent();
    const after = await policyEpochs(host, orgId);
    if (before.platform === after.platform && before.org === after.org) return result;
  }
  throw new ApiError("conflict", "Device access changed while reading. Refresh and try again.");
}

function queryDeviceViewRows(host: DevicesHost, orgId: string, accountId: string) {
  return host.db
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
}

async function readViews(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id?: string,
): Promise<DeviceView[]> {
  const all = await queryDeviceViewRows(host, orgId, accountId);
  const rows = id === undefined ? all : all.filter((r) => r.id === id);
  if (rows.length === 0) return [];
  const recent = await recentChanges(
    host,
    orgId,
    rows.map((r) => r.id),
  );
  // Whether each provider serves the org now, evaluated once per provider and request.
  const providerNames = [...new Set(rows.flatMap((r) => (r.provider ? [r.provider] : [])))];
  const on = new Map(
    await Promise.all(
      providerNames.map(async (p) => [p, await host.selection.isOnInOrg(orgId, p)] as const),
    ),
  );
  const unavailable = providerNames.filter((name) => !on.get(name));
  const incompatible = new Set((await bootstrapRefusals(host.db, unavailable)).map((r) => r.name));
  const providerNamesOf = await host.displayNames.many(providerNames);
  // Keep reports readable even if one provider cannot supply a policy.
  const perDevice = new Map<string, { report: DeviceReport | null; access: ViewAccess | null }>(
    await Promise.all(rows.map((r) => loadDeviceViewEntry(host, orgId, r, on, recent))),
  );
  // A dial-in device is online while a replica holds its machine's connection.
  const dialIn = new Set(rows.filter((r) => isDialIn(host, r.provider)).map((r) => r.id));
  const online = new Map(
    await Promise.all(
      [...dialIn].map(
        async (deviceId) =>
          [deviceId, (await deviceOffline(host.relay, deviceId)) === false] as const,
      ),
    ),
  );
  return rows.map((r) =>
    toDeviceView(host, r, {
      perDevice,
      providerNamesOf,
      incompatible,
      dialIn,
      online,
    }),
  );
}

async function loadDeviceViewEntry(
  host: DevicesHost,
  orgId: string,
  r: DeviceViewRow,
  on: Map<string, boolean>,
  recent: Map<string, DeviceSettingChangeView[]>,
): Promise<readonly [string, { report: DeviceReport | null; access: ViewAccess | null }]> {
  const report = await host.reports.read(orgId, r.id);
  const unavailable = [r.id, { report, access: null }] as const;
  const entry = host.providers.forDevice(r.provider);
  if (
    !entry ||
    !r.provider ||
    !on.get(r.provider) ||
    (r.instance_provider !== null && r.instance_provider !== r.provider)
  ) {
    return unavailable;
  }
  try {
    const subject = { orgId, deviceId: r.id };
    const { policy, owner, box, declarations } = await host.facts.deviceSandboxFacts(orgId, r.id);
    const limits = await host.sandbox.deviceLimits(subject, { policy });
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
    if (error instanceof ApiError && error.code === "device.unavailable") return unavailable;
    throw error;
  }
}

function machineViewOf(isDialInDevice: boolean, r: DeviceViewRow): DeviceMachineView | null {
  if (
    !isDialInDevice ||
    r.machine_id === null ||
    r.machine_name === null ||
    r.machine_os === null
  ) {
    return null;
  }
  return {
    id: r.machine_id,
    name: r.machine_name,
    os: r.machine_os,
    programVersion: r.machine_program_version,
    ...(r.machine_debt_key_unavailable && { debtKeyUnavailable: true }),
    ...(r.machine_containment && { containment: r.machine_containment }),
    lastSeenAt: r.machine_last_seen_at?.toISOString() ?? null,
  };
}

function toDeviceView(
  host: DevicesHost,
  r: DeviceViewRow,
  ctx: {
    perDevice: Map<string, { report: DeviceReport | null; access: ViewAccess | null }>;
    providerNamesOf: Map<string, LocalizedName | null>;
    incompatible: Set<string>;
    dialIn: Set<string>;
    online: Map<string, boolean>;
  },
): DeviceView {
  const provider = r.provider;
  const live = (r.status === "running" || r.status === "suspended") && r.last_used_at;
  const device = ctx.perDevice.get(r.id);
  const current = host.providers.forDevice(provider);
  const declarations = current?.impl.declarations;
  const access =
    device?.access &&
    device.access.version === current?.version &&
    device.access.declarations === declarations
      ? device.access
      : null;
  const providerSummary =
    provider === null
      ? null
      : {
          id: provider,
          displayName: ctx.providerNamesOf.get(provider) ?? null,
          declarations: typeof declarations?.owner === "boolean" ? declarations : null,
        };
  const isDialInDevice = ctx.dialIn.has(r.id);
  return {
    id: r.id,
    name: r.name,
    isDefault: r.is_default,
    ownerKind: "personal",
    provider: providerSummary,
    dialIn: isDialInDevice,
    ...(provider &&
      ctx.incompatible.has(provider) && {
        unavailableReason: "incompatible_extension_point" as const,
      }),
    available: access !== null,
    report: device?.report ?? null,
    online: isDialInDevice ? (ctx.online.get(r.id) ?? false) : null,
    loggedOut: isDialInDevice && r.logged_out_at !== null,
    machine: machineViewOf(isDialInDevice, r),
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
}

/** Whether `provider` (a device's `devices.provider`) serves its devices over dial-in. */
function isDialIn(host: DevicesHost, provider: string | null): boolean {
  const p = host.providers.forDevice(provider);
  return p !== undefined && servesDialIn(p);
}

/**
 * The last {@link RECENT_POLICY_CHANGES} setting changes of each device in the org (its
 * `device.network_changed` audit rows), newest first, with the deciding account's display name.
 */
async function recentChanges(
  host: DevicesHost,
  orgId: string,
  deviceIds: string[],
): Promise<Map<string, DeviceSettingChangeView[]>> {
  const out = new Map<string, DeviceSettingChangeView[]>();
  if (deviceIds.length === 0) return out;
  const ranked = host.db
    .selectFrom("audit_events as a")
    .select([
      "a.target",
      "a.at",
      "a.detail",
      "a.actor_account_id",
      sql<number>`row_number() OVER (PARTITION BY a.target ORDER BY a.at DESC, a.id DESC)`.as("n"),
    ])
    .where("a.org_id", "=", orgId)
    .where("a.action", "=", "device.network_changed")
    .where("a.target", "in", deviceIds);
  const rows = await host.db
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
