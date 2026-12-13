import { apiFetch } from "./api";
import type { LocalizedName } from "./catalog";
import { extensionLabel } from "./extension-label";
import type { SetupGuideRef } from "./setup-guides";

/**
 * The kernel's devices API (`packages/kernel/src/devices/devices.service.ts`; only the
 * fields the UI uses). Web code never imports kernel code.
 */

/** A device network: the open public network (private ranges and loopback blocked) or an allowlist. */
export type DeviceNetworkKind = "open-public" | "allowlist";

export interface DeviceLimits {
  cpu: number;
  memoryMb: number;
  diskMb: number;
  /** Mirrored from the kernel view; the web reads `sandbox` (the effective network) instead. */
  network: { kind: DeviceNetworkKind; hosts: string[] };
}

/** The machine signed in to a dial-in device (its unrevoked one). */
export interface DeviceMachine {
  id: string;
  name: string;
  /** As the program reports it: `darwin`, `linux`. */
  os: string;
  programVersion: string | null;
  lastSeenAt: string | null;
}

/** A cloud device's stored network (kernel `DeviceNetworkSetting`): `mode` null follows its org. */
export interface DeviceNetworkSetting {
  mode: DeviceNetworkMode | null;
  hosts: string[];
}

/** One setting change of a device (kernel `DeviceSettingChangeView`), newest first. */
export interface DeviceSettingChange {
  at: string;
  kind: "network";
  network: { from: DeviceNetworkSetting; to: DeviceNetworkSetting };
  /** The deciding account (null once the account is gone). */
  by: { id: string; name: string; avatarUrl: string | null } | null;
  /** `agent`: an agent's Platform tool call; `token`: an API token. */
  via: "web" | "im" | "agent" | "token";
}

/** A device sandbox network: the open internet (private networks blocked), an allowlist or closed. */
export type DeviceNetworkMode = "open" | "allowlist" | "none";

/**
 * The layer that set a sandbox ceiling: the platform (super admin), the organization (its
 * admins), the device (its own network choice) or the provider.
 */
export type DeviceSandboxLayer = "platform" | "org" | "device" | "provider";

/** When the computer of a device with an owner keeps itself awake (kernel `devices.keep_awake`). */
export type DeviceKeepAwake = "off" | "while-busy" | "connected";

/**
 * A device's sandbox in effect (kernel `DeviceSandboxView`, approval-only profiles design, "UI"),
 * the same under every permission profile.
 */
export interface DeviceSandboxView {
  network: DeviceNetworkMode;
  /** The widest network the platform, the org and the provider leave this device. */
  networkCeiling: DeviceNetworkMode;
  /** The allowlist hosts in effect (empty unless `network` is `allowlist`). */
  hosts: string[];
  /** The device's own network: its stored choice (null follows its org). */
  ownNetwork: DeviceNetworkMode | null;
  /** The device's own host list, which only narrows the org's (empty: it follows its org's hosts). */
  allowedDomains: string[];
  /** Whether a call may be granted running outside the sandbox (its provider decides it). */
  outsideSandbox: boolean;
  /** The layer that set each ceiling (a disabled option names it), null when nothing did. */
  layer: { network: DeviceSandboxLayer | null; outsideSandbox: DeviceSandboxLayer | null };
  /** A cloud device's instance runs another network: its next use applies this one. */
  pendingNextUse: boolean;
  /** Its provider applies limits at a file reset, so only that applies the new network. */
  pendingFilesReset: boolean;
  /** Its last setting changes, newest first. */
  recent: DeviceSettingChange[];
}

export interface Device {
  id: string;
  /**
   * null for the person's default device (shown as 个人设备 / "Personal"; english-comments-ok:
   * the zh UI label); see {@link deviceName}.
   */
  name: string | null;
  isDefault: boolean;
  ownerKind: "personal";
  /** The provider it is bound to for life. */
  provider: string | null;
  /** The provider's extension display name (also when the provider is off); null without one. */
  providerDisplayName: LocalizedName | null;
  /** Its provider serves its devices over the dial-in channel (a machine signs in to the device). */
  dialIn: boolean;
  /** Its provider serves the org now (on in the org). */
  available: boolean;
  /** What its provider last reported about it (the stored copy); null until a first one. */
  report: DeviceReport | null;
  /** A dial-in device: its machine is connected now; null for any other. */
  online: boolean | null;
  /**
   * A dial-in device whose machine logged out (`capybara-device logout`) and none signed in to it
   * since: shown as logged out, not offline. False for any other.
   */
  loggedOut: boolean;
  /**
   * A dial-in device's signed-in machine (its unrevoked one, whatever its connection); null for any
   * other, or when none is signed in.
   */
  machine: DeviceMachine | null;
  /** Its sandbox in effect (approval-only profiles design, "Settings model"). */
  sandbox: DeviceSandboxView;
  /** Its file system is gone at the provider; resetting the files makes it usable again. */
  filesLost: boolean;
  instance: { status: "running" | "suspended"; lastUsedAt: string } | null;
  limits: DeviceLimits;
  /**
   * A device with an owner: when its computer keeps itself awake (`while-busy` until set); null for
   * a device without an owner.
   */
  keepAwake: DeviceKeepAwake | null;
  /**
   * A device with an owner: what its computer's owner allowed for host services, on the computer
   * (read only): `state` its answer (null while none was reported) and the services allowed, each
   * with the digest of its files (`sha256:<hex>`). Null for a device without an owner.
   */
  hostServices: {
    state: "on" | "off" | "never" | null;
    services: { id: string; digest: string }[];
  } | null;
  createdAt: string;
}

/** A text in English with an optional Chinese translation (a provider's words for people). */
export interface DeviceText {
  en: string;
  zh?: string;
}

/** What a device's provider told about it: shown as is, never used for enforcement. */
export interface DeviceReport {
  revision: string;
  description: DeviceText;
  home: string | null;
  limits: { label: DeviceText; value: DeviceText }[];
  reset: boolean;
  /** Who can change the device's limits and how, in its provider's words; absent when none. */
  changeHint?: DeviceText;
}

/** The text in the page language (English when it has no translation). */
export const deviceText = (t: DeviceText, locale: "zh" | "en"): string =>
  locale === "zh" ? (t.zh ?? t.en) : t.en;

/** A device provider a new device may be created on. */
export interface DeviceProviderOption {
  plugin: string;
  displayName: LocalizedName | null;
  description: DeviceText | null;
  dialIn: boolean;
  guide: SetupGuideRef | null;
}

export interface DeviceList {
  items: Device[];
  defaultId: string | null;
  lastUsedId: string | null;
  /** The device providers on in the org: a new device names one. */
  providers: DeviceProviderOption[];
  /** The provider a new device gets when it names none; null when there is none. */
  defaultProvider: string | null;
}

/**
 * What a device is doing, in the order the page decides (and the kernel's `devices.list` states): a
 * missing provider wins, then a dial-in device whose machine logged out, then lost files, then a
 * dial-in device is online or offline according to its machine's connection.
 */
export type DeviceState =
  | "unavailable"
  | "filesLost"
  | "running"
  | "suspended"
  | "notStarted"
  | "online"
  | "offline"
  | "loggedOut";

export function deviceState(e: Device): DeviceState {
  if (!e.available) return "unavailable";
  if (e.loggedOut) return "loggedOut";
  if (e.filesLost) return "filesLost";
  if (e.online !== null) return e.online ? "online" : "offline";
  return e.instance?.status ?? "notStarted";
}

/** A device's provider for people: its display name in the page language, else the plugin name. */
export const providerLabel = (
  e: Pick<Device, "provider" | "providerDisplayName">,
  locale: "zh" | "en",
): string =>
  e.provider === null
    ? ""
    : extensionLabel({ name: e.provider, displayName: e.providerDisplayName }, locale);

/** How often the device page reads a device while a file reset it requested is pending. */
export const RESET_POLL_MS = 1500;
/** How long the page polls after a file reset at most: a marker that stays set never polls forever. */
export const RESET_POLL_DEADLINE_MS = 120_000;

/**
 * The device page's poll after a file reset (`startedAt`: when it was requested, null for none):
 * every {@link RESET_POLL_MS} while the files are lost, a change waits for the reset,
 * and never past {@link RESET_POLL_DEADLINE_MS}.
 */
export function resetPollInterval(
  d:
    | (Pick<Device, "filesLost"> & {
        sandbox: Pick<DeviceSandboxView, "pendingFilesReset">;
      })
    | undefined,
  startedAt: number | null,
  now: number,
): number | false {
  if (d === undefined || startedAt === null || now - startedAt >= RESET_POLL_DEADLINE_MS)
    return false;
  return d.filesLost || d.sandbox.pendingFilesReset ? RESET_POLL_MS : false;
}

/**
 * Whether a person owns the device's machine (device model simplification §5.1): its rules are the
 * §5.2 owner column, it remembers approvals and has keep awake instead of a network setting. In
 * phase 1 a device whose provider serves dial-in (`device-local`), as the kernel's
 * `deviceHasOwner`; phase 3 reads the provider's `owner` declaration here.
 */
export const deviceHasOwner = (e: Pick<Device, "dialIn">): boolean => e.dialIn;

/** A device's name for people: its own name, else the localized "Personal" for the default. */
export const deviceName = (e: Pick<Device, "name">, personal: string): string => e.name ?? personal;

/**
 * The one mark a device carries in lists, its page and a conversation's properties: whether a
 * call may be granted running outside its sandbox there (neutral), never a daily mode.
 */
export const deviceCeilingMark = (e: Pick<Device, "sandbox">): "outside" | "sandbox" =>
  e.sandbox.outsideSandbox ? "outside" : "sandbox";

/**
 * Whether a new conversation can be bound to it now: its provider is there, its files are not
 * lost and, for a dial-in device, its machine is online.
 */
export const devicePickable = (e: Device): boolean => !deviceStateBlocksUse(deviceState(e));

/** The states in which nothing can run on a device now (shown with a warning tone). */
export const deviceStateBlocksUse = (state: DeviceState): boolean =>
  state === "unavailable" || state === "filesLost" || state === "offline" || state === "loggedOut";

/**
 * Whether the person may create a device: a device provider is on in the org (creating needs the
 * same role as reading the list, so whoever reads it may create one). The Devices page's "New device"
 * and the composer's device picker share it.
 */
export const canCreateDevice = (list: DeviceList): boolean => list.providers.length > 0;

/**
 * Whether the new conversation's device picker shows at all: a device provider is on in the org, or
 * the person has a device (with none, the picker only offers "New device").
 */
export const deviceChoiceShown = (list: DeviceList): boolean =>
  canCreateDevice(list) || list.items.length > 0;

/**
 * The device a new conversation starts on (environments design §4.1 item 2): the one `picked`,
 * else the last used, else the default, else the first pickable one; never one that cannot be
 * picked now. Undefined when none can (or the picker is not shown). The route's prefetch of its
 * projects and the composer's picker share it.
 */
export function chosenDeviceId(
  list: DeviceList,
  picked: string | null = null,
  /** Devices that cannot be chosen for another reason (a local agent not ready on them). */
  blocked: ReadonlySet<string> = new Set(),
): string | undefined {
  if (!deviceChoiceShown(list)) return undefined;
  const usable = (id: string | null | undefined) =>
    list.items.find((e) => e.id === id && devicePickable(e) && !blocked.has(e.id))?.id;
  return (
    usable(picked) ??
    usable(list.lastUsedId) ??
    usable(list.defaultId) ??
    list.items.find((e) => devicePickable(e) && !blocked.has(e.id))?.id
  );
}

/** A device name as the kernel limits it (trimmed, 1-64 characters). */
export const isDeviceName = (s: string): boolean => {
  const n = s.trim().length;
  return n >= 1 && n <= 64;
};

const org = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}/devices`;
const enc = encodeURIComponent;

export const listDevices = (orgId: string) => apiFetch<DeviceList>(org(orgId));

export const getDevice = (orgId: string, id: string) =>
  apiFetch<{ device: Device }>(`${org(orgId)}/${enc(id)}`);

export const createDevice = (orgId: string, body: { name: string; provider: string }) =>
  apiFetch<{ device: Device }>(org(orgId), {
    method: "POST",
    body: JSON.stringify({ name: body.name.trim(), provider: body.provider }),
  });

export const renameDevice = (orgId: string, id: string, name: string) =>
  apiFetch<{ device: Device }>(`${org(orgId)}/${enc(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ name: name.trim() }),
  });

export const deleteDevice = (orgId: string, id: string) =>
  apiFetch<void>(`${org(orgId)}/${enc(id)}`, { method: "DELETE" });

export const revokeDeviceMachine = (orgId: string, id: string, machineId: string) =>
  apiFetch<void>(`${org(orgId)}/${enc(id)}/machines/${enc(machineId)}/revoke`, { method: "POST" });

export const resetDeviceFiles = (orgId: string, id: string) =>
  apiFetch<void>(`${org(orgId)}/${enc(id)}/files/reset`, { method: "POST" });

/**
 * A device's network (`PATCH …/devices/:id`), by its owner only, in either direction within the
 * platform and org ceilings (`device.network_not_allowed` above them): `none` closes it, an
 * allowlist's hosts only narrow the organization's list (empty follows it), `mode: null` follows the
 * organization.
 */
export const setDeviceNetwork = (
  orgId: string,
  id: string,
  network: { mode: DeviceNetworkMode | null; hosts?: string[] },
) =>
  apiFetch<{ device: Device }>(`${org(orgId)}/${enc(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ network }),
  });

/**
 * When the computer of a device with an owner keeps itself awake (`PATCH …/devices/:id`); any
 * other device refuses it (`device.setting_not_allowed`).
 */
export const setDeviceKeepAwake = (orgId: string, id: string, keepAwake: DeviceKeepAwake) =>
  apiFetch<{ device: Device }>(`${org(orgId)}/${enc(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ keepAwake }),
  });

/**
 * A private host a device with an owner remembers (kernel `DevicePrivateHost`, device model
 * simplification §5.2): its owner's approval in a conversation, valid on the device until revoked.
 */
export interface DevicePrivateHost {
  id: string;
  host: string;
  /** The conversation approval that remembered it; null when it has none. */
  approvalId: string | null;
  /** The account that approved it (the device's owner). */
  grantedBy: string;
  createdAt: string;
}

/** `GET …/devices/:id/private-hosts`: its owner or an org admin (anyone else: `device.not_found`). */
export const listDevicePrivateHosts = (orgId: string, id: string) =>
  apiFetch<{ items: DevicePrivateHost[] }>(`${org(orgId)}/${enc(id)}/private-hosts`);

/**
 * Revokes one remembered private host: the device's running commands are stopped
 * (`device.private_host_not_found` when it is no longer remembered).
 */
export const revokeDevicePrivateHost = (orgId: string, id: string, hostId: string) =>
  apiFetch<void>(`${org(orgId)}/${enc(id)}/private-hosts/${enc(hostId)}`, { method: "DELETE" });

/** A project on a device (project root §4.1; kernel `DeviceProjectView`). */
export interface DeviceProject {
  name: string;
  /** The absolute path on the device. */
  path: string;
  createdAt: string;
}

/** `GET …/devices/:id/projects` (kernel `DeviceProjectList`). */
export interface DeviceProjectList {
  projects: DeviceProject[];
  /** The base a relative path is resolved against; null when it is not known. */
  base: string | null;
  /** The device offers projects (a machine announcing `projects`, a provider with list / scan). */
  supported: boolean;
}

/** One suggestion of `GET …/devices/:id/projects/candidates`. */
export interface DeviceProjectCandidate {
  path: string;
  /** `path` relative to the base (empty for the base itself): what the add form takes. */
  relativePath: string;
  suggestedName: string;
}

export interface DeviceProjectCandidates {
  candidates: DeviceProjectCandidate[];
  base: string | null;
  supported: boolean;
}

/**
 * The fixed prefix the add form shows before the relative path (project root §4.2): the base the
 * kernel returned (the provider-reported home, else the workspace), ending in one `/`.
 */
export const projectBasePrefix = (base: string): string => `${base.replace(/\/+$/, "")}/`;

/** The relative path as sent: trimmed, without a leading `./` or trailing slashes. */
export const normalizeProjectPath = (p: string): string =>
  p
    .trim()
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");

/** The name a project gets when none is typed: the last segment of its path (or of the base). */
export const defaultProjectName = (relative: string, base: string | null): string => {
  const seg = (s: string) =>
    s
      .split("/")
      .filter((x) => x !== "" && x !== ".")
      .at(-1) ?? "";
  return seg(normalizeProjectPath(relative)) || seg(base ?? "");
};

export const listDeviceProjects = (orgId: string, id: string) =>
  apiFetch<DeviceProjectList>(`${org(orgId)}/${enc(id)}/projects`);

/** Asks the device (`scan`): it starts or resumes it, so it is read only when the add form opens. */
export const listDeviceProjectCandidates = (orgId: string, id: string) =>
  apiFetch<DeviceProjectCandidates>(`${org(orgId)}/${enc(id)}/projects/candidates`);

/** One entry of a project directory (kernel `ProjectFileEntry`): `path` is relative to the root. */
export interface ProjectFileEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
  /** Bytes, when the device reports them. */
  size?: number;
}

/** `GET …/devices/:id/projects/:name/files` (composer menus §5; kernel `ProjectFileList`). */
export interface ProjectFileList {
  entries: ProjectFileEntry[];
  /** More entries matched than the kernel lists (200): the picker hints to filter. */
  truncated: boolean;
}

/**
 * One directory of a device project (owner only): `path` relative to the project root (empty: the
 * root), `q` filters the names in it. Lists through the device, which is started for its owner.
 */
export const listDeviceProjectFiles = (
  orgId: string,
  id: string,
  name: string,
  opts: { path: string; q: string },
) => {
  const q = new URLSearchParams();
  if (opts.path !== "") q.set("path", opts.path);
  if (opts.q !== "") q.set("q", opts.q);
  const s = q.toString();
  return apiFetch<ProjectFileList>(
    `${org(orgId)}/${enc(id)}/projects/${enc(name)}/files${s === "" ? "" : `?${s}`}`,
  );
};

export const addDeviceProject = (
  orgId: string,
  id: string,
  input: { path: string; name?: string; signingRequestId?: string },
) =>
  apiFetch<{ project: DeviceProject }>(`${org(orgId)}/${enc(id)}/projects`, {
    method: "POST",
    body: JSON.stringify(input),
  });

export const removeDeviceProject = (orgId: string, id: string, name: string) =>
  apiFetch<void>(`${org(orgId)}/${enc(id)}/projects/${enc(name)}`, { method: "DELETE" });
