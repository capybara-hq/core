import type {
  DeviceProviderDeclarations,
  DeviceReport,
  LocalizedName,
} from "@capybara-hq/plugin-sdk";
import type { SetupGuideRef } from "../../extensions/plugin-guides.js";
import type { PersonRef } from "../../identity/account-avatar.js";
import type { DeviceLimits, DeviceNetwork, SandboxMode } from "../../sandbox/modes.js";

/** The effective mode and network of a device, with its provider's boundary. */
export interface DeviceModeLevel {
  mode: SandboxMode;
  allowedMode: SandboxMode;
  network: DeviceNetwork;
  local: boolean;
}

/** A device as its owner sees it (`GET /orgs/:orgId/devices`). */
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
