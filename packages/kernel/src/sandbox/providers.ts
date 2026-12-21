import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  type DeviceProvider,
  type DeviceProviderDeclarations,
  type DeviceRef,
  type DeviceReport,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { declaredProvider } from "../ctx/device-provider-check.js";
import { ApiError } from "../errors.js";
import { isIsolatedPoint } from "../extensions/isolated/cold-start.js";
import { type ExtensionPointEntry, ExtensionRegistry } from "../extensions/registry.js";
import { WORKER_AUTHORITY } from "./device-call-authority.js";
import { DockerDispatch } from "./docker-dispatch.js";
import { E2bDispatch } from "./e2b-dispatch.js";
import {
  type DeviceCallScope,
  type IsolatedDeviceWrap,
  isIsolatedDeviceWrap,
} from "./isolated-device-seam.js";
import { KubernetesDispatch } from "./kubernetes-dispatch.js";
import type { SandboxLease } from "./leases.js";
import { guardProviderConnection } from "./unreachable.js";

/**
 * An in-process provider name: it starts with `@`, which no extension name can
 * (`EXTENSION_NAME_RE`), so it never collides with a loaded `device-provider@2` plugin.
 */
export const isInProcessName = (name: string): boolean => name.startsWith("@");

/** The provider for personal computers connected to the platform. */
export const LOCAL_DEVICE_PROVIDER = "device-local";

/**
 * Whether a provider serves its devices over the dial-in channel: it implements
 * `DeviceProvider.dialIn` (an extension may only when it declares `permissions.dialIn`, checked
 * when it provides the point). Its devices are online while a gateway replica holds their machine's
 * connection (`DialInRelay.online`).
 */
export const servesDialIn = (entry: Pick<DeviceProviderEntry, "impl">): boolean =>
  entry.impl.dialIn !== undefined;

/** A device provider: its name (plugin name, or an in-process `@…` name) and implementation. */
export interface DeviceProviderEntry {
  plugin: string;
  /** The loaded extension's version; an in-process provider reports its own. */
  version: string;
  impl: DeviceProvider;
}

/**
 * The device providers of this process (a registry: which of them serve an org is
 * `DeviceProviderSelection`). A provider is a loaded `device-provider@2` extension, read from the
 * {@link ExtensionRegistry} at every call (providers are ready only after the extension load, and
 * change with installs). An in-process provider (an `@…` name, {@link register}) is code
 * registered in every replica, never shared state; the kernel ships none (tests register stubs).
 *
 * Every `device-provider@2` extension is handed out guarded: a network-level failure to reach it is
 * rethrown as `SandboxProviderUnreachableError` (`./unreachable.ts`), so the tools can tell it
 * apart. In-process providers are not.
 */
@Injectable()
export class DeviceProviders {
  private readonly inProcess = new Map<string, DeviceProviderEntry>();
  private readonly cloudEntries = new WeakMap<
    DeviceProviderEntry,
    (scope: DeviceCallScope) => DeviceProvider
  >();
  private isolated: IsolatedDeviceWrap | undefined;
  /** The isolated device point behind each entry handed out (bound per lease point). */
  private readonly points = new WeakMap<DeviceProviderEntry, DeviceProvider>();
  /** Bound entries cannot be bound again. Only a lifecycle report uses the original entry. */
  private readonly reportSources = new WeakMap<DeviceProviderEntry, DeviceProviderEntry>();

  private boot: IsolatedDeviceWrap | undefined;

  /**
   * The bound host entry every replica installs at boot (`installBootDeviceCalls`, from
   * `IsolatedDeviceWiring`). Isolated device points are handed out only through it; without it an
   * isolated point refuses every call.
   */
  installIsolated(wrap: IsolatedDeviceWrap): void {
    if (!isIsolatedDeviceWrap(wrap) || this.isolated)
      throw new Error("Isolated device wiring refused");
    this.isolated = wrap;
    this.boot = wrap;
  }

  /**
   * Test seam: the bound host entry made by `installIsolatedDeviceCalls` (its gate checks the
   * named test admission). It supersedes the boot entry, which its uninstall does not restore; a
   * second test entry is refused. Returns the uninstall.
   */
  installIsolatedForTest(wrap: IsolatedDeviceWrap): () => void {
    if (!isIsolatedDeviceWrap(wrap) || (this.isolated && this.isolated !== this.boot))
      throw new Error("Isolated device seam refused");
    this.boot = undefined;
    this.isolated = wrap;
    return () => {
      if (this.isolated === wrap) this.isolated = undefined;
    };
  }

  constructor(
    @Inject(ExtensionRegistry) private readonly registry: Pick<ExtensionRegistry, "list">,
    @Optional() @Inject(DockerDispatch) private readonly docker?: DockerDispatch,
    @Optional() @Inject(E2bDispatch) private readonly e2b?: E2bDispatch,
    @Optional() @Inject(KubernetesDispatch) private readonly kubernetes?: KubernetesDispatch,
  ) {}

  /** Registers an in-process provider (an `@…` name); a later registration replaces it. */
  register(entry: DeviceProviderEntry): void {
    if (!isInProcessName(entry.plugin)) {
      throw new Error(`an in-process device provider name starts with @: ${entry.plugin}`);
    }
    this.inProcess.set(entry.plugin, { ...entry, impl: declaredProvider(entry.impl) });
  }

  declarations(providerId: string): DeviceProviderDeclarations {
    const entry = this.forDevice(providerId);
    if (!entry) throw new ApiError("device.unavailable", "The device provider is unavailable");
    return entry.impl.declarations;
  }

  /**
   * Whether `plugin` names a registered in-process provider: no catalog item and no org switch,
   * so it serves every org of this process (`DeviceProviderSelection.isOnInOrg`).
   */
  registered(plugin: string): boolean {
    return this.inProcess.has(plugin);
  }

  /**
   * The provider of a device, from its `devices.provider` (fixed at creation): a registered
   * in-process one, else the loaded `device-provider@2` extension of that plugin name,
   * on in no org in particular (whether it serves the device's org is
   * `DeviceProviderSelection.isOnInOrg`). Undefined when neither exists, or for a device without
   * a provider (`null`). Never another provider in its place.
   */
  forDevice(provider: string | null): DeviceProviderEntry | undefined {
    if (provider === null) return undefined;
    const own = this.inProcess.get(provider);
    if (own) return own;
    const e = this.registry
      .list("device-provider")
      .find((x) => x.capability === DEVICE_PROVIDER_EXTENSION_POINT && x.plugin === provider);
    return e ? this.guarded(e) : undefined;
  }

  /** Every loaded `device-provider@2` extension (no in-process ones), in registry order. */
  loaded(): DeviceProviderEntry[] {
    return this.registry
      .list("device-provider")
      .filter((x) => x.capability === DEVICE_PROVIDER_EXTENSION_POINT)
      .map((e) => this.guarded(e));
  }

  /**
   * Every provider of this process: the loaded `device-provider@2` extensions in registry order,
   * then the registered in-process ones (the sweeps go over each provider's own rows).
   */
  all(): DeviceProviderEntry[] {
    return [...this.loaded(), ...this.inProcess.values()];
  }

  /**
   * The entry one lease point calls the provider through. Cloud dispatch and the local
   * isolated wrap take the lease and authority explicitly. Other entries pass through.
   * An isolated point reached without a bound entry refuses.
   */
  bound(entry: DeviceProviderEntry, scope: DeviceCallScope): DeviceProviderEntry {
    const cloud = this.cloudEntries.get(entry);
    if (cloud) return { ...entry, impl: guardProviderConnection(cloud(scope)) };
    const point = this.points.get(entry);
    const wrap = this.isolated;
    if (!point || !wrap) return entry;
    const bound = {
      plugin: entry.plugin,
      version: entry.version,
      impl: guardProviderConnection(wrap(entry.plugin, point, scope)),
    };
    this.reportSources.set(bound, entry);
    return bound;
  }

  /** Expose only the worker report call, never the underlying point or a new actor entry. */
  isolatedReport(
    entry: DeviceProviderEntry,
  ):
    | ((ref: DeviceRef, lease: SandboxLease, signal: AbortSignal) => Promise<DeviceReport>)
    | undefined {
    const source = this.reportSources.get(entry) ?? entry;
    if (
      !this.isolatedLocal(source) &&
      !(source.plugin === "device-kubernetes" && this.cloudEntries.has(source))
    )
      return undefined;
    return (ref, lease, signal) => {
      const bound = this.bound(source, {
        deviceId: ref.deviceId,
        lease,
        authority: WORKER_AUTHORITY,
      });
      if (bound === source) throw new Error("Isolated device report requires a bound provider");
      return bound.impl.report(ref, signal);
    };
  }

  isolatedE2b(entry: DeviceProviderEntry) {
    return entry.plugin === "device-e2b" && this.cloudEntries.has(entry);
  }

  /**
   * Whether `entry` (from {@link forDevice}) is the isolated device-local point: it has no
   * lease-free binding, so the kernel's own direct paths serve what it cannot (an owed tree stop).
   */
  isolatedLocal(entry: DeviceProviderEntry): boolean {
    return this.points.has(entry);
  }

  private guarded(e: ExtensionPointEntry): DeviceProviderEntry {
    const impl = e.impl as DeviceProvider;
    if (e.plugin === "device-kubernetes" && !isIsolatedPoint(impl))
      throw new Error("Kubernetes devices require isolation");
    if (
      e.plugin === "device-kubernetes" ||
      e.plugin === "device-docker" ||
      (e.plugin === "device-e2b" && isIsolatedPoint(impl))
    ) {
      const dispatch =
        e.plugin === "device-docker"
          ? this.docker
          : e.plugin === "device-kubernetes"
            ? this.kubernetes
            : this.e2b;
      if (!dispatch) throw new Error("Cloud dispatch is unavailable");
      const facade = dispatch.facade(e);
      const entry = {
        plugin: e.plugin,
        version: e.version,
        impl: guardProviderConnection(facade()),
      };
      this.cloudEntries.set(entry, facade);
      return entry;
    }
    const entry = { plugin: e.plugin, version: e.version, impl: guardProviderConnection(impl) };
    if (isIsolatedPoint(impl) && e.plugin === LOCAL_DEVICE_PROVIDER) this.points.set(entry, impl);
    return entry;
  }
}
