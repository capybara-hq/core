import {
  CONVERSATION_TARGET_EXTENSION_POINT,
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  DEVICE_LOOPBACK_PORTS_KEY,
  DEVICE_PROVIDER_EXTENSION_POINT,
  DEVICE_SITE_ACCESS_KEY,
  type DeviceAccessCtx,
  DeviceAccessError,
  type DevicesCtx,
  DIAL_IN_KEY_PREFIX,
  type DialInChannel,
  type ExtensionManifest,
  ExtensionPermissionError,
} from "@capybara-hq/plugin-sdk";
import type { DeviceAccessCaller } from "../../device-access/device-access.service.js";
import type {
  ServiceEventHandler,
  ServiceEventsBackend,
} from "../../device-access/service-events.js";
import { expectedConnection } from "../../dial-in/access.js";
import { fullAccessKey } from "../../extensions/execution-realm.js";
import type { RegistrationLedger } from "../../extensions/ledger.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import {
  currentRouteDeadline,
  currentRouteSignal,
  currentViewer,
} from "../../ui/viewer-binding.js";
import type { ExtensionAuthority } from "./authority.js";
import type {
  DeviceAccessBackend,
  DeviceAccessRoute,
  ExtensionIdentity,
  KernelDeps,
  LoopbackListingSupport,
} from "./types.js";

/**
 * The revision's `ctx.deviceAccess` for one brokered route invocation (5.1e PR 3b), host-only
 * (#2275 F5): kept off the ctx object an extension receives, so an in-process extension cannot
 * pass a viewer of its own. Present with `permissions.deviceAccess`.
 */
const routeDeviceAccess = new WeakMap<object, (route: DeviceAccessRoute) => DeviceAccessCtx>();

/** Registers a ctx's route device access (the ctx builder; a broker unit test's fake ctx). */
export function setRouteDeviceAccess(
  ctx: object,
  access: (route: DeviceAccessRoute) => DeviceAccessCtx,
): void {
  routeDeviceAccess.set(ctx, access);
}

/** The host's route device access of a ctx built by {@link createExtensionContext}. */
export function routeDeviceAccessOf(
  ctx: object,
): ((route: DeviceAccessRoute) => DeviceAccessCtx) | undefined {
  return routeDeviceAccess.get(ctx);
}

/**
 * Builds `ctx.dialIn`: only with `permissions.dialIn`, and each call only for a device this
 * extension serves (`devices.provider` is this extension and the extension is enabled in the
 * device's org, read per call).
 */
export function createDialInApi(
  deps: KernelDeps,
  name: string,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  authority: ExtensionAuthority,
): DialInChannel | undefined {
  if (!perms.dialIn) return undefined;
  const access = deps.dialIn;
  const dialInKey = `${DIAL_IN_KEY_PREFIX}${perms.dialIn.protocol}`;
  const inServedOrg = async <T>(
    deviceId: string,
    run: (dialIn: NonNullable<typeof access>) => Promise<T>,
  ): Promise<T> => {
    if (!access) throw new Error(`plugin ${name}: ctx.dialIn is not available`);
    await authority.revoked(dialInKey);
    const orgId = typeof deviceId === "string" ? await access.servedOrg(name, deviceId) : undefined;
    if (orgId === undefined) {
      authority.auditDenial(`dialIn:device ${String(deviceId)}`);
      const e = new ExtensionPermissionError(name, "permissions.dialIn");
      e.message = `device ${String(deviceId)} is not served by ${name}`;
      throw e;
    }
    return withOrgScope(orgId, () => run(access));
  };
  return {
    request: (deviceId, frame, opts) =>
      inServedOrg(deviceId, async (dialIn) => {
        const call = authority.leaseLink(dialInKey, opts?.signal);
        try {
          const expectedConnectionId = expectedConnection(opts?.expectedConnectionId);
          return await dialIn.request(deviceId, frame, {
            ...(expectedConnectionId !== undefined && { expectedConnectionId }),
            timeoutMs: Number(opts?.timeoutMs),
            signal: call?.signal ?? authority.lifecycleSignal,
          });
        } finally {
          call?.dispose();
        }
      }),
    online: (deviceId) => inServedOrg(deviceId, (dialIn) => dialIn.online(deviceId)),
    capacity: (deviceId) => inServedOrg(deviceId, (dialIn) => dialIn.capacity(deviceId)),
    stop: async (deviceId, reason) => {
      if (reason !== "drain" && reason !== "stop") {
        throw new TypeError(`plugin ${name}: ctx.dialIn.stop reason must be drain or stop`);
      }
      await inServedOrg(deviceId, (dialIn) => dialIn.stop(deviceId, reason));
    },
    // Only the gateway replica holding the machine's socket opens the stream.
    // The extension's end closes its streams.
    openStream: (deviceId, body, opts) =>
      inServedOrg(deviceId, async (dialIn) => {
        if (!(opts?.signal instanceof AbortSignal)) {
          throw new TypeError(`plugin ${name}: ctx.dialIn.openStream needs opts.signal`);
        }
        // the stream closes when the instance stops or its dial-in permission is revoked
        const held = authority.leaseSignal(dialInKey);
        // the stream's own signal follows the instance, the lease and the extension's
        // signal until the stream closes (linked-signal.ts)
        const link = linkSignals([held, opts.signal]);
        let stream: Awaited<ReturnType<typeof dialIn.openStream>>;
        try {
          stream = await dialIn.openStream(
            deviceId,
            body,
            link.signal,
            expectedConnection(opts.expectedConnectionId),
          );
        } catch (error) {
          link.dispose();
          throw error;
        }
        void stream.closed.then(
          () => link.dispose(),
          () => link.dispose(),
        );
        const onEnd = () =>
          stream.close(
            authority.lifecycleSignal.aborted
              ? "extension stopped"
              : "extension permission revoked",
          );
        if (held.aborted) onEnd();
        else {
          held.addEventListener("abort", onEnd, { once: true });
          void stream.closed.then(() => held.removeEventListener("abort", onEnd));
        }
        return stream;
      }),
  };
}

/**
 * Builds `ctx.devices`: only for a device provider, and each call only for a device bound to it
 * (`devices.provider`, read per call).
 */
export function createDevicesApi(
  deps: KernelDeps,
  name: string,
  manifest: ExtensionManifest,
  authority: ExtensionAuthority,
): DevicesCtx | undefined {
  if (!manifest.provides.includes(DEVICE_PROVIDER_EXTENSION_POINT)) return undefined;
  const denyNotServed = (deviceId: unknown): never => {
    authority.auditDenial(`devices:device ${String(deviceId)}`);
    const err = new ExtensionPermissionError(name, `provides ${DEVICE_PROVIDER_EXTENSION_POINT}`);
    err.message = `device ${String(deviceId)} is not served by ${name}`;
    throw err;
  };
  return {
    // stored with its owed delivery (ServiceEvents); resolves once committed, so the provider
    // acks the machine only then. An event of a service the kernel did not place there as a
    // host service resolves too (dropped, logged): the machine stops sending it
    serviceEvent: async (args) => {
      const events = deps.serviceEvents?.();
      if (!events) throw new Error(`plugin ${name}: ctx.devices.serviceEvent is not available`);
      // one snapshot, read once: what is checked is what is stored
      const e = {
        deviceId: args?.deviceId,
        service: args?.service,
        seq: args?.seq,
        body: args?.body,
      } as Parameters<ServiceEventsBackend["record"]>[1];
      const outcome = await events.record(name, e);
      if (outcome === "not-served") denyNotServed(e.deviceId);
    },
    reportChanged: async (deviceId) => {
      const reports = deps.devices;
      if (!reports) throw new Error(`plugin ${name}: ctx.devices is not available`);
      const outcome =
        typeof deviceId === "string"
          ? await reports.changed(name, deviceId, authority.lifecycleSignal)
          : "not-served";
      if (outcome === "not-served") denyNotServed(deviceId);
    },
  };
}

export interface DeviceAccessState {
  isDisposing: () => boolean;
  isToolsSealed: () => boolean;
  serviceEventHandlers: Map<string, ServiceEventHandler>;
  ledger: RegistrationLedger;
}

export interface DeviceAccessApis {
  deviceAccessFor: ((route?: DeviceAccessRoute) => DeviceAccessCtx) | undefined;
  deviceAccessApi: DeviceAccessCtx | undefined;
  loopbackListingSupport: LoopbackListingSupport | undefined;
}

function getDeviceAccessBackend(deps: KernelDeps): DeviceAccessBackend {
  const b = deps.deviceAccess?.();
  if (!b) {
    throw new DeviceAccessError(
      "capability_missing",
      "Device services are not available in this process.",
    );
  }
  return b;
}

function buildDeviceAccessCaller(
  name: string,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  identity: ExtensionIdentity,
  authority: ExtensionAuthority,
  isDisposing: () => boolean,
  loopbackPorts: boolean,
) {
  return {
    extension: name,
    services: [...(perms.deviceAccess?.services ?? [])],
    sha256: identity.sha256,
    ...(identity.revision !== undefined && { revision: identity.revision }),
    // a draining instance (its successor is loaded) never rolls a service back to its files
    superseded: () => isDisposing() || authority.lifecycleSignal.aborted,
    // read from the approved manifest: an upgrade adding it waits for approval again
    loopbackPorts,
    siteAccess: perms.deviceAccess?.siteAccess === true,
    // read from the approved manifest: only these may run outside the device sandbox
    hostServices: [...(perms.deviceAccess?.hostServices ?? [])],
  };
}

// Capture only the invoking lease. Missing evidence leaves ordinary host services available.
function localReadGrant(
  name: string,
  service: unknown,
  { inProcess }: ExtensionIdentity,
  { lease }: ExtensionAuthority,
): DeviceAccessCaller["localReadGrant"] {
  if (name !== "local-agents" || service !== "agents" || typeof inProcess !== "boolean" || !lease)
    return;
  const state = lease.current();
  if (!state || (state.status !== "approved" && state.status !== "partially_revoked")) return;
  const { generation } = state;
  if (generation === undefined || !Number.isSafeInteger(generation) || generation <= 0) return;
  const keys = [
    DEVICE_ACCESS_KEY_PREFIX + service,
    DEVICE_HOST_KEY_PREFIX + service,
    `provides:${CONVERSATION_TARGET_EXTENSION_POINT}`,
  ];
  if (inProcess) keys.push(fullAccessKey("server"));
  if (!keys.every((key) => state.serving.has(key) && lease.confirmedAllows(key))) return;
  return { generation, realm: inProcess ? "in-process" : "isolated" };
}

function createLoopbackListingSupport(
  deps: KernelDeps,
  name: string,
  manifest: ExtensionManifest,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  identity: ExtensionIdentity,
  authority: ExtensionAuthority,
  isDisposing: () => boolean,
): LoopbackListingSupport | undefined {
  // The revision label is the content hash, else name@version as the host labels a path-loaded
  // revision elsewhere. A replaced ctx is never the live one: `active()` refuses it.
  if (perms.deviceAccess?.loopbackPorts !== true) return undefined;
  const revision = identity.sha256 ?? `${name}@${manifest.version}`;
  const caller = buildDeviceAccessCaller(name, perms, identity, authority, isDisposing, true);
  const backend = () => getDeviceAccessBackend(deps);
  return {
    extension: name,
    revision,
    services: Object.freeze([...caller.services]),
    lookup: async (expected, service) => {
      await authority.revoked(DEVICE_LOOPBACK_PORTS_KEY);
      return backend().loopbackListing(caller, expected, service);
    },
    live: (binding) => backend().listingLive(binding),
    active: () => !caller.superseded(),
    permissions: async () =>
      !authority.lease || (await authority.lease.check(DEVICE_LOOPBACK_PORTS_KEY))
        ? [DEVICE_LOOPBACK_PORTS_KEY]
        : [],
    history: async (expected) => {
      const source = deps.listingHistory?.();
      if (!source) {
        throw new DeviceAccessError(
          "capability_missing",
          "Device services are not available in this process.",
        );
      }
      const { chain, provider } = await backend().listingHistoryScope(expected);
      // a device that is gone (or has no provider) has no history to compare: refused
      if (provider === null) {
        throw new DeviceAccessError("invalid_request", "The listing's binding no longer holds.");
      }
      const read = await source.read({
        orgId: expected.orgId,
        chain,
        deviceId: expected.deviceId,
        provider,
        rootConversationId: expected.rootConversationId,
        serviceId: expected.serviceId,
      });
      return { ...read, provider };
    },
    loadedProvider: (provider) => {
      const b = deps.deviceAccess?.();
      return b ? b.loadedProvider(provider) : undefined;
    },
  };
}

/**
 * Builds `ctx.deviceAccess` (both default and per-route brokered view) and `ctx.loopbackListing`.
 */
export function createDeviceAccessApis(
  deps: KernelDeps,
  name: string,
  manifest: ExtensionManifest,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  identity: ExtensionIdentity,
  authority: ExtensionAuthority,
  state: DeviceAccessState,
): DeviceAccessApis {
  const deviceAccessFor: ((route?: DeviceAccessRoute) => DeviceAccessCtx) | undefined =
    perms.deviceAccess
      ? (() => {
          const caller = buildDeviceAccessCaller(
            name,
            perms,
            identity,
            authority,
            state.isDisposing,
            perms.deviceAccess?.loopbackPorts === true,
          );
          const backend = () => getDeviceAccessBackend(deps);
          // revocation: a call naming a service needs that service's key; the others need any of
          // the services still granted (plan task 1.3e)
          const serviceKeys = caller.services.map((svc) => `${DEVICE_ACCESS_KEY_PREFIX}${svc}`);
          const service = (svc: unknown) =>
            authority.revoked(`${DEVICE_ACCESS_KEY_PREFIX}${String(svc)}`);
          const host = (svc: unknown) =>
            authority.revoked(`${DEVICE_HOST_KEY_PREFIX}${String(svc)}`);
          const anyService = () => authority.revokedAll(serviceKeys, "permissions.deviceaccess");
          const nameOf = (spec: unknown) => (spec as { name?: unknown } | null)?.name;
          const serviceOf = (req: unknown) => (req as { service?: unknown } | null)?.service;
          // The viewer travels explicitly (routes design, 5.1e PR 3b): a route invocation brokered for
          // an isolated child passes the snapshot its handler read and its deadline; in process
          // both are read from the current request at each call, never kept past it.
          return (route?: DeviceAccessRoute): DeviceAccessCtx => {
            const who = (): DeviceAccessCaller => {
              const routeDeadline = route ? route.deadline : currentRouteDeadline();
              const routeSignal = route ? route.signal : currentRouteSignal();
              return {
                ...caller,
                viewer: route ? route.viewer : (currentViewer() ?? null),
                ...(routeDeadline !== undefined && { routeDeadline }),
                ...(routeSignal !== undefined && { routeSignal }),
              };
            };
            return {
              ensureService: async (call, spec) => {
                await service(nameOf(spec));
                return backend().ensureService(who(), call, spec);
              },
              request: async (at, req) => {
                await service(serviceOf(req));
                return backend().request(who(), at, req);
              },
              reportBlockedHosts: async (call, hosts, opts) => {
                await anyService();
                return backend().reportBlockedHosts(who(), call, hosts, opts);
              },
              streamTicket: async (scope) => {
                await anyService();
                return backend().streamTicket(who(), scope);
              },
              addNetworkHosts: async (scope) => {
                await anyService();
                return backend().addNetworkHosts(who(), scope);
              },
              answerHandoff: async (scope) => {
                await anyService();
                return backend().answerHandoff(who(), scope);
              },
              grantLoopbackPort: async (scope) => {
                await authority.revoked(DEVICE_LOOPBACK_PORTS_KEY);
                return backend().grantLoopbackPort(who(), scope);
              },
              // withdrawing a grant stays possible after the permission is revoked
              revokeLoopbackPort: async (scope) => backend().revokeLoopbackPort(who(), scope),
              loopbackPorts: async (scope) => {
                await authority.revoked(DEVICE_LOOPBACK_PORTS_KEY);
                return backend().loopbackPorts(who(), scope);
              },
              requestSiteAccess: async (call, ask) => {
                await authority.revoked(DEVICE_SITE_ACCESS_KEY);
                return backend().requestSiteAccess(who(), call, ask);
              },
              siteGrants: async (scope) => {
                await authority.revoked(DEVICE_SITE_ACCESS_KEY);
                return backend().siteGrants(who(), scope);
              },
              revokeSiteGrant: async (scope) => backend().revokeSiteGrant(who(), scope),
              // host services: the approved manifest's hostServices, on the person's own machine
              ensureHostService: async (at, spec) => {
                const svc = nameOf(spec);
                await host(svc);
                const current = who();
                const grant = localReadGrant(name, svc, identity, authority);
                if (grant) current.localReadGrant = grant;
                return backend().ensureHostService(current, at, spec);
              },
              hostRequest: async (at, req) => {
                const snap = { ...req };
                await host(serviceOf(snap));
                return backend().hostRequest(who(), at, snap);
              },
              // stopping stays possible after the permission is revoked
              stopHostService: async (at, svc) => backend().stopHostService(who(), at, svc),
              personalDevices: async (args) => {
                await anyService();
                return backend().personalDevices(who(), args);
              },
              // during setup only, for a host service of the approved manifest: the deliveries
              // (ServiceEvents, worker role) call it on whichever replica takes the job
              onServiceEvent: (svc, handler) => {
                if (state.isToolsSealed()) {
                  throw new Error(
                    `plugin ${name}: deviceAccess.onServiceEvent is only allowed during setup; setup has completed`,
                  );
                }
                if (typeof svc !== "string" || !caller.hostServices.includes(svc)) {
                  throw new DeviceAccessError(
                    "host_not_declared",
                    `The host service ${JSON.stringify(svc)} is not declared in permissions.deviceAccess.hostServices.`,
                  );
                }
                if (typeof handler !== "function") {
                  throw new Error(
                    `plugin ${name}: onServiceEvent("${svc}") needs a handler function`,
                  );
                }
                if (state.serviceEventHandlers.has(svc)) {
                  throw new Error(`plugin ${name}: duplicate onServiceEvent handler for "${svc}"`);
                }
                const gatedHandler = authority.gate(handler, `${DEVICE_HOST_KEY_PREFIX}${svc}`);
                state.serviceEventHandlers.set(svc, gatedHandler);
                state.ledger.add({
                  kind: "service.event",
                  key: svc,
                  dispose: async () => {
                    if (state.serviceEventHandlers.get(svc) === gatedHandler) {
                      state.serviceEventHandlers.delete(svc);
                    }
                  },
                });
              },
            };
          };
        })()
      : undefined;

  return {
    deviceAccessFor,
    deviceAccessApi: deviceAccessFor?.(),
    loopbackListingSupport: createLoopbackListingSupport(
      deps,
      name,
      manifest,
      perms,
      identity,
      authority,
      state.isDisposing,
    ),
  };
}
