import { isRecord } from "./parse-helpers.js";
import { DEFAULT_SANDBOX_ROOTS, type SandboxRoots } from "./paths.js";

/** Device provider extension point ref. */
export const DEVICE_PROVIDER_EXTENSION_POINT = "device-provider@2";

/**
 * The resource limits lifecycle calls carry (`createFileSystem`, `create`). There is no network
 * here: what a command may reach comes with each call's {@link OperationRules}.
 */
export interface SandboxLimits {
  cpu: number;
  memoryMb: number;
  diskMb: number;
  /**
   * The longest one command may run, in seconds. Every `exec` and background start carries its own
   * `timeoutMs`, at most this; a provider may use it as the instance-wide bound of its in-sandbox
   * time limit.
   */
  maxCommandSeconds: number;
}

/**
 * The device generation used for lifecycle calls and {@link SandboxHandle.networkFence}.
 * The kernel passes the lifecycle fence to `create`,
 * `destroy` and `destroyByName` made under the device's exclusive lease, so a provider can refuse a
 * call from a holder whose lease ended while the call was in flight.
 */
export interface DeviceFence {
  /**
   * The device's fencing generation as the calling holder last wrote it: a non-negative safe
   * integer, strictly higher for every later exclusive holder of the device, never lower for later
   * calls of the same holder.
   */
  readonly token: number;
}

/** The provider's instance handle. */
export interface SandboxHandle {
  /** The provider's instance id. */
  id: string;
  /** The instance's roots; absent means {@link DEFAULT_SANDBOX_ROOTS}. */
  roots?: SandboxRoots;
  /**
   * Reserved for the kernel. Discard any provider-returned value. On every call carrying
   * rules after creation, the kernel stamps a fresh handle copy with the device generation
   * committed for those rules. Never retag delayed work with a newer generation.
   * Every provider declaring `egressAllowlist` must enforce this fence at publication
   * (see {@link DeviceProvider}). Other providers may ignore it.
   */
  networkFence?: DeviceFence;
}

/** The roots of an instance, falling back to {@link DEFAULT_SANDBOX_ROOTS}. */
export function rootsOf(h: SandboxHandle): SandboxRoots {
  return h.roots ?? DEFAULT_SANDBOX_ROOTS;
}

/** The provider's file system handle (a device's files, independent of any instance). */
export interface FileSystemHandle {
  /** The provider's file system id. */
  id: string;
}

/**
 * What a provider can enforce, declared once and never changed at run time (design §5.1). The
 * kernel reads them at registration ({@link assertDeviceProviderDeclarations}) and never sends a
 * provider rules it did not declare it can enforce.
 */
export interface DeviceProviderDeclarations {
  /**
   * The device belongs to one person, whose machine it is (a dial-in device). The provider gets
   * write roots, never `"instance"`, and an open public network, never an allowlist.
   *
   * Apply the machine owner's local consent and fixed restrictions to every operation.
   */
  owner: boolean;
  /**
   * The provider can run an approved call outside its sandbox (`rules.outsideSandbox`). Requires
   * `owner`.
   */
  outsideSandbox: boolean;
  /**
   * The provider can admit named private-network hosts (`rules.privateHosts`) and reports the
   * private hosts a command was refused and reached. Without it the kernel sends no private hosts
   * and every private address stays closed.
   */
  privateHosts: boolean;
  /**
   * The provider can hold the public network to an allowlist (`rules.publicNetwork.allowlist`).
   * Declaring this always requires network fencing, even for open rules and test providers.
   * Owner devices get open public networking. A non-owner provider without this capability
   * is unavailable in an org whose device network is an allowlist.
   */
  egressAllowlist: boolean;
  /**
   * The provider can run device services on the owner's machine outside the sandbox
   * (`DeviceServiceSpec.host`). Requires `owner`.
   */
  hostServices: boolean;
}

const DECLARATION_KEYS = [
  "owner",
  "outsideSandbox",
  "privateHosts",
  "egressAllowlist",
  "hostServices",
] as const;

/**
 * Checks a provider's declarations and returns a frozen copy: a plain object with exactly the five
 * keys of {@link DeviceProviderDeclarations}, each a boolean; `outsideSandbox` and `hostServices`
 * require `owner`. Throws a `TypeError` with a sentence naming the broken rule.
 */
export function assertDeviceProviderDeclarations(d: unknown): DeviceProviderDeclarations {
  if (!isRecord(d)) throw new TypeError("device provider declarations must be an object");
  const proto = Object.getPrototypeOf(d);
  if (proto !== Object.prototype && proto !== null)
    throw new TypeError("device provider declarations must be a plain object");
  for (const k of Reflect.ownKeys(d))
    if (!(DECLARATION_KEYS as readonly PropertyKey[]).includes(k))
      throw new TypeError(`device provider declarations: unknown key ${String(k)}`);
  const out = {} as DeviceProviderDeclarations;
  for (const k of DECLARATION_KEYS) {
    const value = Object.getOwnPropertyDescriptor(d, k)?.value;
    if (typeof value !== "boolean")
      throw new TypeError(`device provider declarations: ${k} must be a boolean`);
    out[k] = value;
  }
  if (out.outsideSandbox && !out.owner)
    throw new TypeError(
      "device provider declarations: outsideSandbox requires owner (only a device with an owner runs calls outside its sandbox)",
    );
  if (out.hostServices && !out.owner)
    throw new TypeError(
      "device provider declarations: hostServices requires owner (only a device with an owner runs host services)",
    );
  return Object.freeze(out);
}

/** The permission profile selected for a conversation. */
export type PermissionProfile = "request-approval" | "approve-for-me" | "full-access";

/** Accepts only the supported permission profile names. */
export function isPermissionProfile(value: unknown): value is PermissionProfile {
  return value === "request-approval" || value === "approve-for-me" || value === "full-access";
}
