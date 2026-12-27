import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  type ExtensionManifest,
  type ExtensionPointRef,
  type HttpPermission,
  identityExchangeKey,
  identityTenantExchangeKey,
  type ObjectStore,
  routeKey,
} from "@capybara-hq/plugin-sdk";
import { pluginSchemaName } from "../db/extension-db.js";
import type { ServiceEventHandler } from "../device-access/service-events.js";
import type { RegisteredHook } from "../extensions/hooks.js";
import { InflightTracker } from "../extensions/inflight.js";
import { RegistrationLedger } from "../extensions/ledger.js";
import { platformHiddenPaths, platformRoute } from "../net/platform-routes.js";
import { hiddenConfigPaths, withoutPaths } from "../push/credential-mask.js";
import { createBus } from "./bus.js";
import { createExtensionAuthority } from "./create-ctx/authority.js";
import {
  createDeviceAccessApis,
  createDevicesApi,
  createDialInApi,
  routeDeviceAccessOf,
  setRouteDeviceAccess,
} from "./create-ctx/device-access.js";
import { createDurableApis, snapshotTriggerEvent } from "./create-ctx/durable.js";
import { createProviderSupport } from "./create-ctx/providers.js";
import {
  currentOrgRole,
  currentPlatformAccount,
  queryEnabledPlugins,
} from "./create-ctx/queries.js";
import {
  createModelsApi,
  createPluginReadsApis,
  createSecretsApis,
  createStorageApi,
} from "./create-ctx/reads-and-models.js";
import {
  createHooksApi,
  createHttpRoutes,
  createSetupApi,
  createToolsApi,
} from "./create-ctx/registrations.js";
import {
  type DeviceAccessBackend,
  type DeviceAccessRoute,
  type ExtensionIdentity,
  type GatedKey,
  type InboxBackend,
  type KernelDeps,
  type KernelExtensionContext,
  type ListingHistorySource,
  LiveConfig,
  type LoopbackListingSupport,
  type PluginReadsBackend,
  type RegisteredSetupCheck,
  type RegisteredTool,
  type Route,
  type SilentToolInvocation,
  type TriggersBackend,
  type UiResolution,
  type VerifiedEmbedClaims,
} from "./create-ctx/types.js";
import { createUiApis } from "./create-ctx/ui.js";
import { createWithdraw } from "./create-ctx/withdraw.js";
import { guardDb } from "./guard-db.js";
import { createKv } from "./kv.js";
import { createLock } from "./lock.js";
import { createPushEgress } from "./net.js";
import { createQueue } from "./queue.js";

export {
  currentOrgRole,
  currentPlatformAccount,
  type DeviceAccessBackend,
  type DeviceAccessRoute,
  type InboxBackend,
  type KernelDeps,
  type KernelExtensionContext,
  type ListingHistorySource,
  LiveConfig,
  type LoopbackListingSupport,
  type PluginReadsBackend,
  pluginSchemaName,
  queryEnabledPlugins,
  type RegisteredSetupCheck,
  type RegisteredTool,
  type Route,
  routeDeviceAccessOf,
  type SilentToolInvocation,
  setRouteDeviceAccess,
  snapshotTriggerEvent,
  type TriggersBackend,
  type UiResolution,
  type VerifiedEmbedClaims,
};

/**
 * Builds the namespaced ctx for one extension from its permission manifest, and returns its
 * registered routes, provided extension points and a close function.
 * `deploymentConfig` may be a {@link LiveConfig} (shared by the instance, replaceable in place);
 * otherwise a fixed value is wrapped.
 * - Nothing is granted implicitly (#1519). `kv`, `lock`, `bus`, `queue` (and `outbox`) serve only
 *   while the lease serves `permissions.<name>`, a key the grant holds only when the manifest
 *   declares it, and one a revocation can withdraw. `queue.define` and `oweQueueJob` also check
 *   the flag itself. An undeclared use throws the actionable `ExtensionPermissionError`.
 *   `provide` only for a point in `provides`, every way in gated on `provides:<ref>`. `db` is
 *   the extension's own `plugin_<name>` schema, its tables only from reviewed migrations.
 *   `config` is the validated deployment config, its fields recorded in the approval. `log` is
 *   always present, and so is `net` (through `deps.net`, see `ctx/net.ts`), whose private
 *   endpoint aliases need their declaration and grant;
 * - `secrets` with a declared write, reference or raw-read capability, `storage` with `permissions.storage`, `models`
 *   only with `permissions.models` (`embed` only its `embedding` purposes, `generateImage` only its
 *   `image_generation` ones, through `deps.models`); `dialIn` only with `permissions.dialIn`, each
 *   call only for a device whose provider is this extension and that it serves in the device's org
 *   (through `deps.dialIn`; another device throws `ExtensionPermissionError`); `devices` only for
 *   an extension that provides `device-provider@2`, `reportChanged` only for a live device bound to
 *   this extension (through `deps.devices`; another device throws `ExtensionPermissionError`);
 *   `triggers` only with `permissions.triggers`, each emit only of a declared event type, stored
 *   in the event's org scope, and `causeOf` handles bound to this extension (through
 *   `deps.triggers`); `inbox` only with `permissions.inbox`,
 *   posting and resolving only as this extension, in the item's org scope (through `deps.inbox`);
 *   `http.route`
 *   only the method + path declared in `permissions.http` (the record carries the declared access and
 *   its mount, see {@link Route}); `tools.register` only names declared in
 *   `permissions.tools`; `ui.view` / `ui.action` only ids declared in `permissions.ui.views` or
 *   `permissions.ui.components` (a component's server view; during setup only); `setup.check` only
 *   ids declared in `permissions.setupChecks` (during setup only, `place` and `run` read once and
 *   frozen); `ui.invalidate` sends a refresh over the kernel bus (namespace `kernel`), across
 *   replicas; `ui.verifyEmbedToken` checks an embed token the kernel signed: `claims.plugin` must be
 *   this extension, the extension still enabled in that org and the caller still an active member of
 *   the org (org not deleted); returns the current role;
 * - `hooks.on` only during setup, only mount points declared in `permissions.hooks` and available
 *   (`HOOKS_AVAILABLE`), `policy` only on `POLICY_HOOKS` declared in `permissions.policyHooks`; kept on the ctx (`registeredHooks`, read by
 *   the host's `HookRegistry` from active instances only) and recorded in the ledger.
 * An undeclared access throws `ExtensionPermissionError` and audits `extension.permission_denied`
 * (once per extension and item).
 */
export function createExtensionContext(
  deps: KernelDeps,
  manifest: ExtensionManifest,
  deploymentConfig: unknown,
  objectStore: () => ObjectStore | undefined = () => undefined,
  /** The package this instance was loaded from (null: not from an install record). */
  identity: ExtensionIdentity = { sha256: null },
): KernelExtensionContext {
  const name = manifest.name;
  const perms = manifest.permissions ?? {};
  const inflight = identity.inflight ?? new InflightTracker(name);
  const live =
    deploymentConfig instanceof LiveConfig ? deploymentConfig : new LiveConfig(deploymentConfig);

  // An in-process push provider with reviewed push endpoints never reads their credentials: the
  // kernel's push broker does (decided from the manifest, so from the first read in setup)
  const hiddenPaths = hiddenConfigPaths(manifest, identity.inProcess !== false);
  const route = platformRoute(name, perms);
  hiddenPaths.push(...platformHiddenPaths(name, manifest.permissions));
  let shown: { source: unknown; view: unknown } | undefined;
  /** The deployment config as the extension sees it (a copy without hidden paths, per value). */
  const extensionConfig = (): unknown => {
    if (hiddenPaths.length === 0) return live.value;
    if (shown === undefined || shown.source !== live.value) {
      shown = { source: live.value, view: withoutPaths(live.value, hiddenPaths) };
    }
    return shown.view;
  };

  const routes: Route[] = [];
  const provided = new Map<ExtensionPointRef, unknown>();
  const registeredTools: RegisteredTool[] = [];
  const registeredHooks: RegisteredHook[] = [];
  const setupChecks = new Map<string, RegisteredSetupCheck>();
  const serviceEventHandlers = new Map<string, ServiceEventHandler>();
  let toolsSealed = false;
  /** Admits queue jobs once the lease exists (it is opened below). */
  let admitJob: (() => boolean | Promise<boolean>) | undefined;
  const queue = createQueue(deps.redisUrl, name, {
    runWorkers: deps.runWorkers,
    log: deps.log,
    ...(deps.startWorker !== undefined && { startWorker: deps.startWorker }),
    admit: () => admitJob?.() ?? true,
  });
  const bus = createBus(deps.redis, deps.busSubscriber, name, deps.log);
  // UI refreshes go to the kernel namespace (conversation topic conv.<id>, org topic
  // org-ui.<orgId>), not the plugin's own namespace
  const kernelBus = createBus(deps.redis, deps.busSubscriber, "kernel", deps.log);
  const ledger = new RegistrationLedger(name);
  const lifecycle = new AbortController();
  /** When queue workers stop draining on dispose (epoch ms); undefined: wait (shutdown). */
  let drainDeadline: number | undefined;
  /** Set once this instance begins to be disposed (an upgrade or unload drains it). */
  let disposing = false;
  const draining = new AbortController();
  const lock = createLock(deps.locks, name);
  const tag = (fields?: Record<string, unknown>) => ({ ...fields, plugin: name });
  let closing: Promise<void> | undefined;

  const authority = createExtensionAuthority(deps, name, identity, lifecycle.signal);
  // a queue job runs only while the lease serves permissions.queue (refused: retried later
  // without spending an attempt, ctx/queue.ts)
  admitJob = () => authority.dispatchable(["permissions.queue"]);

  const { scopedSecrets, secretsApi } = createSecretsApis(deps, name, perms, authority);
  const storageApi = createStorageApi(name, perms, objectStore, authority);
  const modelsApi = createModelsApi(deps, name, perms, authority);
  const dialInApi = createDialInApi(deps, name, perms, authority);
  const devicesApi = createDevicesApi(deps, name, manifest, authority);
  const { deviceAccessFor, deviceAccessApi, loopbackListingSupport } = createDeviceAccessApis(
    deps,
    name,
    manifest,
    perms,
    identity,
    authority,
    {
      isDisposing: () => disposing,
      isToolsSealed: () => toolsSealed,
      serviceEventHandlers,
      ledger,
    },
  );
  const {
    effectTransactions,
    addOutbox,
    checkQueuePermission,
    oweQueueJob,
    admitStagedEffect,
    triggersApi,
    inboxApi,
  } = createDurableApis(deps, name, perms, authority, queue.hasDefined);
  const { agentsApi, conversationsApi, peopleApi, closeDrafts } = createPluginReadsApis(
    deps,
    name,
    manifest,
    perms,
    identity,
    authority,
  );

  // "METHOD path" (the handler ID) -> the route the approved manifest declares
  const declaredRoutes = new Map<string, HttpPermission>(
    (perms.http ?? []).map((r) => [routeKey(r), r]),
  );
  const { uiReg, uiResolution, verifyEmbedToken, ui } = createUiApis(
    deps,
    name,
    manifest,
    perms,
    authority,
    kernelBus,
    ledger,
    inflight,
  );
  const withdraw = createWithdraw({
    deps,
    name,
    declaredRoutes,
    routes,
    registeredTools,
    registeredHooks,
    uiReg,
    setupChecks,
    provided,
    serviceEventHandlers,
    ledger,
    inflight,
  });
  // Registrations made during setup are withdrawn at seal time if already revoked; later
  // revocations withdraw as the lease sees them.
  authority.lease?.onRefused((keys) => {
    if (toolsSealed) withdraw(keys);
  });

  const http = createHttpRoutes(
    name,
    declaredRoutes,
    identity,
    authority,
    routes,
    ledger,
    verifyEmbedToken,
  );
  let ctxRef: Omit<KernelExtensionContext, GatedKey> | undefined;
  const providers = createProviderSupport({
    deps,
    manifest,
    perms,
    identity,
    live,
    hiddenPaths,
    route,
    authority,
    uiResolution,
    provided,
    ledger,
    getCtxNet: () => ctxRef?.net ?? providers.net,
  });
  const tools = createToolsApi(name, perms, authority, registeredTools, ledger, () => toolsSealed);
  const setup = createSetupApi(name, perms, authority, setupChecks, ledger, () => toolsSealed, {
    channelHost: providers.channelHost,
    withDiscovery: providers.withDiscovery,
  });
  const hooks = createHooksApi(name, perms, authority, registeredHooks, ledger, () => toolsSealed);

  const enqueueJob = queue.add;
  const ctx: Omit<KernelExtensionContext, GatedKey> = {
    ...(identity.inProcess === false &&
      name === "device-local" &&
      perms.dialIn &&
      deps.devices?.connected && {
        refreshConnectionReport: deps.devices.connected.bind(deps.devices),
      }),
    ...(identity.inProcess === false && scopedSecrets !== undefined && { scopedSecrets }),
    ...(providers.modelGateway && { modelGateway: providers.modelGateway }),
    ...(identity.inProcess === false &&
      deps.net !== undefined &&
      perms.pushDelivery?.length && {
        pushEgress: createPushEgress(deps.net, lifecycle.signal, { isolated: true }),
        checkPushPermission: providers.pushPermission,
      }),
    ...(identity.inProcess === false &&
      perms.identityPolicy !== undefined && {
        async identityExchangeGrant(key: string) {
          if (
            !authority.lease ||
            !perms.identityPolicy ||
            (identityExchangeKey(perms.identityPolicy) !== key &&
              identityTenantExchangeKey(perms.identityPolicy) !== key)
          ) {
            return authority.refuse(key);
          }
          await authority.revoked(key);
          return authority.leaseSignal(key);
        },
      }),
    kv: authority.leased(createKv(deps.redis, name, deps.beforeKvWrite), "permissions.kv"),
    lock: {
      // record the lease taken: the instance's disposal releases it if still held; the
      // extension's own release clears the record
      async acquire(key, opts) {
        await authority.revoked("permissions.lock");
        const held = await lock.acquire(key, opts);
        if (!held) return null;
        const settle = ledger.add({ kind: "lease", key, dispose: () => held.release() });
        return {
          renew: () => held.renew(),
          async release() {
            settle();
            await held.release();
          },
        };
      },
    },
    net: providers.net,
    bus: {
      async publish(topic, payload) {
        await authority.revoked("permissions.bus");
        return bus.publish(topic, payload);
      },
      async subscribe(topic, handler) {
        await authority.revoked("permissions.bus");
        const closedError = () =>
          new Error(`plugin ${name}: ctx is closed; bus.subscribe is not allowed after close`);
        if (closing || ledger.sealed) throw closedError();
        // a message is not delivered while the lease does not serve permissions.bus
        const un = await bus.subscribe(
          topic,
          authority.gate(handler, "permissions.bus", "promise", () => undefined as never),
        );
        // If ctx was closed or disposal began while subscribing, the ledger is sealed: unsubscribe
        // here so no unmanaged subscription is left behind.
        if (closing || ledger.sealed) {
          await un();
          throw closedError();
        }
        const settle = ledger.add({ kind: "bus", key: topic, dispose: un });
        return async () => {
          settle();
          await un();
        };
      },
    },
    queue: {
      define(qname, handler, o) {
        // a worker is a handle under permissions.queue: the manifest must declare it
        if (!perms.queue) authority.refuse("permissions.queue", "permissions.queue", "undeclared");
        queue.define(qname, handler, o);
        ledger.add({
          kind: "queue",
          key: qname,
          dispose: () => queue.stopWorker(qname, drainDeadline),
        });
      },
      // ctx/queue.ts's own add (a free function), behind the revocation check
      add: (async (...args: Parameters<typeof queue.add>) => {
        await authority.revoked("permissions.queue");
        return enqueueJob(...args);
      }) as typeof queue.add,
    },
    db: guardDb(
      (identity.db ?? deps.db).withSchema(pluginSchemaName(name)),
      name,
      effectTransactions,
    ),
    hasEffectQueue: queue.hasDefined,
    checkQueuePermission,
    dispatchEffectQueue: queue.dispatchEffect,
    outbox: { add: addOutbox },
    oweQueueJob,
    admitStagedEffect,
    http,
    tools,
    setup,
    hooks,
    ui,
    provide: providers.provide,
    signal: lifecycle.signal,
    // a getter: a hot field change replaces the value in place (C10), read when the extension
    // uses it
    get config(): unknown {
      return extensionConfig();
    },
    log: {
      info: (msg, fields) => deps.log.info(msg, tag(fields)),
      warn: (msg, fields) => deps.log.warn(msg, tag(fields)),
      error: (msg, fields) => deps.log.error(msg, tag(fields)),
    },
    routes,
    provided,
    registeredTools,
    registeredHooks,
    uiResolution,
    uiViews: uiReg.views,
    uiActions: uiReg.actions,
    uiQueries: uiReg.queries,
    setupChecks,
    serviceEventHandlers,
    ledger,
    draining: draining.signal,
    pauseWorkers: () => queue.pauseWorkers(),
    async beginDispose(deadline) {
      drainDeadline = deadline;
      disposing = true;
      draining.abort();
      await queue.pauseWorkers();
    },
    drainQueues: (deadline) => queue.drainWorkers(deadline),
    abort() {
      if (!lifecycle.signal.aborted) lifecycle.abort();
    },
    sealTools() {
      toolsSealed = true;
      uiReg.seal();
      if (authority.lease) withdraw(authority.lease.refusedKeys());
    },
    async refreshLeaseAfterSetup() {
      await authority.lease?.refreshAfterSetup();
    },
    /** Idempotent: repeated or concurrent calls share the same close sequence. */
    close() {
      closing ??= (async () => {
        if (!lifecycle.signal.aborted) lifecycle.abort();
        // no revocation callback reaches an instance that is closing; its checks stay right
        closeDrafts();
        authority.lease?.detach();
        await ledger.disposeAll((r, err) =>
          deps.log.warn("plugin registration dispose failed", {
            plugin: name,
            kind: r.kind,
            key: r.key,
            err,
          }),
        );
        try {
          // the queue jobs still finishing keep their permissions: the lease closes after them
          await queue.close();
          await authority.awaitAudits();
        } finally {
          authority.lease?.close();
          await identity.db?.destroy();
        }
      })();
      return closing;
    },
  };
  ctxRef = ctx;
  providers.captureSignedFetch(ctx.net);

  // secrets / storage / models / dialIn / devices / deviceAccess / triggers / inbox / agents /
  // conversations / people: a plain property when declared; otherwise a non-enumerable getter
  // that throws, so spreading or printing ctx triggers no denial and no audit
  const gated = (key: GatedKey, api: unknown, item = `permissions.${key}`): void => {
    if (api) {
      Object.assign(ctx, { [key]: api });
      return;
    }
    Object.defineProperty(ctx, key, {
      get: () => authority.deny(item),
      enumerable: false,
      configurable: false,
    });
  };
  gated("secrets", secretsApi);
  gated("storage", storageApi);
  gated("models", modelsApi);
  gated("dialIn", dialInApi);
  gated("devices", devicesApi, `provides ${DEVICE_PROVIDER_EXTENSION_POINT}`);
  gated("deviceAccess", deviceAccessApi);
  if (loopbackListingSupport) Object.assign(ctx, { loopbackListing: loopbackListingSupport });
  if (deviceAccessFor) setRouteDeviceAccess(ctx, (r) => deviceAccessFor(r));
  gated("triggers", triggersApi);
  gated("inbox", inboxApi);
  gated("agents", agentsApi);
  gated("conversations", conversationsApi);
  gated("people", peopleApi);
  return ctx as KernelExtensionContext;
}
