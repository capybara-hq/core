import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ARK_DISCOVERY_KEY,
  type ArkDiscovery,
  CHANNEL_EXTENSION_POINT,
  type Channel,
  DEVICE_PROVIDER_EXTENSION_POINT,
  type ExtensionContext,
  type ExtensionManifest,
  type ExtensionPointRef,
  FILE_PREVIEW_EXTENSION_POINT,
  type FilePreviewer,
  type FilePreviewProvider,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelCallOptions,
  type ModelProvider,
  OBJECT_STORE_EXTENSION_POINT,
  PRIVATE_ENDPOINT_KEY_PREFIX,
  PUSH_PROVIDER_EXTENSION_POINT,
  type PushProvider,
  permissionKeys,
  validateFilePreviewProvider,
} from "@capybara-hq/plugin-sdk";
import { brokeredChannel } from "../../channels/broker.js";
import { arkDiscovery } from "../../extensions/ark-discovery.js";
import { inheritIsolatedPoint } from "../../extensions/isolated/cold-start.js";
import { createModelGateway, type ModelGateway } from "../../extensions/isolated/model-gateway.js";
import { PushBroker } from "../../extensions/isolated/push-broker.js";
import type { RegistrationLedger } from "../../extensions/ledger.js";
import { fieldLevels, platformField } from "../../extensions/org-levels.js";
import { currentScope, withOrgScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import {
  bindPlatformRoute,
  modelRoute,
  type PlatformBoundFetch,
  type PlatformTransport,
  platformOrigin,
  type platformRoute,
} from "../../net/platform-routes.js";
import { withoutPaths } from "../../push/credential-mask.js";
import { inProcessBrokeredPush } from "../../push/in-process-brokered.js";
import { checkDeviceProvider, LEGACY_DEVICE_PROVIDER_ERROR } from "../device-provider-check.js";
import {
  createExtensionNet,
  createPushEgress,
  type KernelExtensionNet,
  unavailableUpgrades,
} from "../net.js";
import { checkObjectStoreProvider } from "../object-store-check.js";
import type { ExtensionAuthority } from "./authority.js";
import { createProviderGate } from "./provider-gate.js";
import type { ExtensionIdentity, KernelDeps, LiveConfig, UiResolution } from "./types.js";

/**
 * A `file-preview@1` provider must be valid when it is provided (setup fails otherwise): the shape
 * ({@link validateFilePreviewProvider}), and every `embed` names a ui contribution of this extension
 * with `kind: "embed"` that resolved to the slot `file.preview`. A previewer whose embed names an
 * embed contribution dropped at load (unknown slot or slot version, UI slots spec §3.2) is left out
 * instead, with one warn per load: the returned provider is what the kernel serves.
 */
function checkFilePreviewProvider(
  manifest: ExtensionManifest,
  impl: unknown,
  ui: UiResolution,
  log: KernelDeps["log"],
): unknown {
  const problems = validateFilePreviewProvider(impl);
  if (problems.length > 0) {
    throw new Error(
      `plugin ${manifest.name}: invalid ${FILE_PREVIEW_EXTENSION_POINT} provider: ${problems.join("; ")}`,
    );
  }
  const embeds = new Set(
    ui.resolved
      .filter((r) => r.contribution.kind === "embed" && r.slot.id === "file.preview")
      .map((r) => r.contribution.id),
  );
  const droppedEmbeds = new Map(
    ui.dropped
      .filter((d) => manifest.ui?.some((c) => c.id === d.id && c.kind === "embed"))
      .map((d) => [d.id, d] as const),
  );
  const provider = impl as FilePreviewProvider;
  const kept: FilePreviewer[] = [];
  const dropped: { previewer: string; embed: string; ref: string; reason: string }[] = [];
  provider.previewers.forEach((p, i) => {
    if (p.embed === undefined || embeds.has(p.embed)) {
      kept.push(p);
      return;
    }
    const d = droppedEmbeds.get(p.embed);
    if (d !== undefined) {
      dropped.push({ previewer: p.id, embed: p.embed, ref: d.ref, reason: d.reason });
      return;
    }
    problems.push(
      `previewers[${i}].embed "${p.embed}" is not a ui contribution { kind: "embed", slot: "file.preview" }`,
    );
  });
  if (problems.length > 0) {
    throw new Error(
      `plugin ${manifest.name}: invalid ${FILE_PREVIEW_EXTENSION_POINT} provider: ${problems.join("; ")}`,
    );
  }
  if (dropped.length === 0) return impl;
  log.warn("plugin file previewers dropped", {
    plugin: manifest.name,
    version: manifest.version,
    previewers: dropped,
  });
  return { ...provider, previewers: kept } satisfies FilePreviewProvider;
}

function validateProvidedImpl(
  manifest: ExtensionManifest,
  extensionPoint: ExtensionPointRef,
  impl: unknown,
  uiResolution: UiResolution,
  log: KernelDeps["log"],
): unknown {
  if (extensionPoint === FILE_PREVIEW_EXTENSION_POINT) {
    return checkFilePreviewProvider(manifest, impl, uiResolution, log);
  }
  if (extensionPoint === DEVICE_PROVIDER_EXTENSION_POINT) {
    return checkDeviceProvider(manifest.name, impl, manifest.permissions?.dialIn);
  }
  if (extensionPoint === OBJECT_STORE_EXTENSION_POINT) {
    return checkObjectStoreProvider(manifest.name, impl);
  }
  return impl;
}

export interface ProviderSupportOptions {
  deps: KernelDeps;
  manifest: ExtensionManifest;
  perms: NonNullable<ExtensionManifest["permissions"]>;
  identity: ExtensionIdentity;
  live: LiveConfig;
  hiddenPaths: readonly string[];
  route: ReturnType<typeof platformRoute>;
  authority: ExtensionAuthority;
  uiResolution: UiResolution;
  provided: Map<ExtensionPointRef, unknown>;
  ledger: RegistrationLedger;
  getCtxNet: () => KernelExtensionNet;
}

export interface ProviderSupport {
  net: KernelExtensionNet;
  modelGateway: ModelGateway | undefined;
  pushPermission: (key: string) => Promise<{ signal: AbortSignal; generation: number }>;
  channelHost: () => Parameters<typeof brokeredChannel>[1];
  withDiscovery: <T>(args: ModelCallOptions, run: (op: ArkDiscovery) => Promise<T>) => Promise<T>;
  provide: ExtensionContext["provide"];
  captureSignedFetch: (net: KernelExtensionNet) => void;
}

/**
 * Builds `ctx.net`, `modelGateway`, push brokering, channel brokering, Ark model discovery, and
 * `ctx.provide` for one extension instance.
 */
export function createProviderSupport(opts: ProviderSupportOptions): ProviderSupport {
  const {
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
    getCtxNet,
  } = opts;
  const name = manifest.name;
  const netKeys = perms.net && new Set(permissionKeys({ permissions: { net: perms.net } }));
  const privateEndpointDeclared = (alias: string): boolean =>
    netKeys?.has(`${PRIVATE_ENDPOINT_KEY_PREFIX}${alias}`) === true;

  const gateProvider = createProviderGate(authority);

  /** A push delivery's grant: the lease signal of its reviewed key and the grant generation. */
  const pushPermission = async (key: string) => {
    if (!authority.lease || currentScope()?.kind !== "platform") return authority.deny(key);
    await authority.revoked(key);
    const state = authority.lease.current();
    if (state?.generation === undefined) return authority.deny(key);
    return { signal: authority.lease.signal(key), generation: state.generation };
  };

  /**
   * An in-process revision with a brokered push implementation and reviewed push endpoints
   * delivers through the kernel's push broker, as an isolated one does (`inProcessBrokeredPush`);
   * the broker, its egress and its grant check stay off this extension's ctx. Any other provider
   * is served as given.
   */
  const brokeredPush = (served: unknown): unknown => {
    const brokered = (served as PushProvider | null | undefined)?.brokered;
    const schema = manifest.config?.deployment;
    const endpoints = perms.pushDelivery;
    if (identity.inProcess === false || !brokered || !deps.net || !endpoints?.length || !schema) {
      return served;
    }
    const declared = perms.network ?? [];
    const egress = createPushEgress(deps.net, authority.lifecycleSignal);
    const broker = new PushBroker({
      revision: identity.sha256 ?? `${name}@${manifest.version}`,
      schema,
      endpoints,
      config: () => live.value,
      retired: authority.lifecycleSignal,
      authorize: pushPermission,
      // the isolated broker's deployment rule: only hosts the revision declares
      network: async (url) => declared.some((v) => v === url.hostname || v === url.origin),
      fetch: egress.fetch,
      resetConnections: egress.reset,
      rewritten: () => {},
      logRewrite: () => {
        deps.log.warn("Removed reflected push credentials from an upstream response", {
          plugin: name,
        });
      },
    });
    return inProcessBrokeredPush({
      revision: identity.sha256 ?? `${name}@${manifest.version}`,
      schema,
      config: () => live.value,
      broker,
      brokered,
    });
  };

  const channelVersionKey = perms.channelCredentials?.length
    ? deps.keyring.deriveKey("channel-config-version").current
    : undefined;
  let platformFetch: PlatformBoundFetch | undefined;
  let channelFetch: KernelExtensionNet["fetch"] | undefined;
  let modelSend: PlatformTransport | undefined;
  const gateway = modelRoute(name, perms);
  const gatewayLevels = gateway && fieldLevels(manifest.config?.deployment);
  const modelGateway =
    identity.inProcess === false && gateway && privateEndpointDeclared(gateway.alias) && deps.net
      ? createModelGateway({
          route: gateway,
          schema: manifest.config?.deployment,
          read: () => live.value,
          origin: () => platformOrigin(gateway, deps.net?.config.get().net.privateEndpoints),
          declarations: perms.credentialPlacements ?? [],
          send: (request, current) => {
            if (!modelSend) throw new Error(gateway.error);
            return modelSend(request, current);
          },
          generation: () => authority.lease?.current()?.generation,
          grant: async (key, missing) => {
            if (
              gatewayLevels?.get(gateway.field) !== "override" ||
              gatewayLevels.get(gateway.model.key) !== "override" ||
              !authority.lease
            ) {
              throw new Error(gateway.error);
            }
            if (!(await authority.lease.confirm(key))) {
              if (missing && authority.lease.confirmedMissing(key)) {
                missing(() => authority.lease?.confirmedMissing(key) ?? false);
              }
              throw new Error(gateway.error);
            }
            return authority.lease.signal(key);
          },
          warn: (orgId, reason) => deps.log.warn(gateway.error, { plugin: name, orgId, reason }),
        })
      : undefined;

  const channelHost = () => {
    if (!perms.channelCredentials || !channelVersionKey) throw new Error("No channel policy");
    const ctxNet = getCtxNet();
    return {
      net: channelFetch ? { ...ctxNet, fetch: channelFetch } : ctxNet,
      platformFetch,
      network: perms.network ?? [],
      declarations: perms.channelCredentials,
      fixture: identity.channelFixture,
      org: () => {
        const scope = currentScope();
        if (scope?.kind !== "org") throw new Error("Channel requires an organization");
        return scope.orgId;
      },
      deployment: () => live.value,
      version: (value: unknown) =>
        createHmac("sha256", channelVersionKey)
          .update(
            JSON.stringify([
              name,
              identity.sha256 ?? identity.revision?.sha512 ?? manifest.version,
              value,
            ]),
          )
          .digest("hex"),
      grant: async (key: string) => {
        if (!authority.lease || !(await authority.lease.check(key))) return authority.refuse(key);
        return authority.leaseSignal(key);
      },
    };
  };

  // Capture the kernel transport before setup. A plugin replacing ctx.net.fetch never sees a signature.
  let signedFetch: KernelExtensionNet["fetch"] | undefined;

  const withDiscovery = async <T>(
    args: ModelCallOptions,
    run: (op: ArkDiscovery) => Promise<T>,
  ): Promise<T> => {
    const { orgId } = args;
    const read = async () =>
      orgId === undefined
        ? { ok: true as const, source: "platform" as const, config: live.value }
        : withOrgScope(orgId, () => deps.arkConfig?.(orgId, name));
    const snapshot = structuredClone(await read());
    const raw = snapshot?.ok ? snapshot.config : undefined;
    const controller = new AbortController();
    const link = linkSignals([controller.signal, args.signal, authority.lifecycleSignal]);
    try {
      const same =
        snapshot?.ok === true && isDeepStrictEqual(withoutPaths(raw, hiddenPaths), args.config);
      const discovery = arkDiscovery(same ? raw : undefined, {
        signal: link.signal,
        grant: async () =>
          !!authority.lease &&
          same &&
          isDeepStrictEqual(snapshot, await read()) &&
          (await authority.lease.confirm(ARK_DISCOVERY_KEY)) &&
          (await authority.lease.confirm(`provides:${MODEL_PROVIDER_EXTENSION_POINT_V2}`)) &&
          authority.lease.confirmedAllows(ARK_DISCOVERY_KEY),
        send: async (url, init) => {
          if (!signedFetch) throw new Error("Ark transport unavailable");
          return signedFetch(
            url,
            init,
            { ...(orgId !== undefined && { orgId }), publicOnly: true },
            undefined,
            undefined,
            authority.leaseSignal(ARK_DISCOVERY_KEY),
          );
        },
      });
      return await run(discovery);
    } finally {
      controller.abort();
      link.dispose();
    }
  };

  const withArkListing = (provider: ModelProvider): ModelProvider => {
    const shell = Object.create(provider) as ModelProvider;
    Object.defineProperty(shell, "listModels", {
      value: (callOpts: ModelCallOptions = {}) =>
        withDiscovery(callOpts, (op) => provider.listModels({ ...callOpts, arkDiscovery: op })),
    });
    return shell;
  };

  const wrapServedProvider = (extensionPoint: ExtensionPointRef, gated: unknown): unknown => {
    if (extensionPoint === PUSH_PROVIDER_EXTENSION_POINT) {
      return brokeredPush(gated);
    }
    if (extensionPoint === MODEL_PROVIDER_EXTENSION_POINT_V2 && perms.arkDiscovery) {
      return withArkListing(gated as ModelProvider);
    }
    return gated;
  };

  // A private endpoint alias requires both its declaration and its revision grant.
  const net: KernelExtensionNet = deps.net
    ? createExtensionNet({
        ...deps.net,
        log: deps.log,
        plugin: name,
        signal: authority.lifecycleSignal,
        privateEndpointDeclared,
        bindChannelFetch(fetch) {
          channelFetch = fetch;
        },
        ...(modelGateway && {
          bindPlatform(send: PlatformTransport) {
            modelSend = send;
          },
        }),
        ...(!gateway &&
          route &&
          privateEndpointDeclared(route.alias) &&
          platformField(manifest.config?.deployment)(route.field) && {
            bindPlatform(send: PlatformTransport) {
              platformFetch = bindPlatformRoute(
                route,
                () => (live.value as Record<string, unknown>)?.[route.field],
                send,
              );
            },
          }),
        reuseConnections: true,
        ...(identity.inProcess === false && { isolated: true }),
        privateEndpointDenied: (alias, reason) =>
          authority.auditDenial(`${reason} ${PRIVATE_ENDPOINT_KEY_PREFIX}${alias}`),
        privateEndpointGranted: async (alias) => {
          if (!authority.lease) return { allowed: false, reason: "unavailable" };
          const key = `${PRIVATE_ENDPOINT_KEY_PREFIX}${alias}`;
          if (await authority.lease.check(key)) {
            return { allowed: true, signal: authority.lease.signal(key) };
          }
          const refusal = authority.lease.refusalOf(key);
          return { allowed: false, reason: refusal === "undeclared" ? "ungranted" : refusal };
        },
      })
    : {
        async fetch() {
          throw new Error(`plugin ${name}: ctx.net is not available`);
        },
        ...unavailableUpgrades(() => new Error(`plugin ${name}: ctx.net is not available`)),
      };

  const provide: ExtensionContext["provide"] = (extensionPoint, impl) => {
    if (extensionPoint === "device-provider@1") throw new Error(LEGACY_DEVICE_PROVIDER_ERROR);
    if (!manifest.provides.includes(extensionPoint)) {
      throw new Error(
        `plugin ${name}: provided extension point ${extensionPoint} not declared in provides`,
      );
    }
    if (provided.has(extensionPoint)) {
      throw new Error(`plugin ${name}: extension point ${extensionPoint} provided more than once`);
    }
    const checked = validateProvidedImpl(manifest, extensionPoint, impl, uiResolution, deps.log);
    // every call into the provider passes the gate of its provides key
    const gated = gateProvider(
      extensionPoint === CHANNEL_EXTENSION_POINT && perms.channelCredentials?.length
        ? brokeredChannel(checked as Channel, channelHost())
        : checked,
      extensionPoint,
    );
    const served = wrapServedProvider(extensionPoint, gated);
    // the gate and the push broker serve other objects than `impl` (gateProvider's shell is an
    // Object.create of it): they keep its isolated mark, so callers get the lane start budget
    if (
      typeof impl === "object" &&
      impl !== null &&
      typeof served === "object" &&
      served !== null
    ) {
      inheritIsolatedPoint(impl, served);
    }
    provided.set(extensionPoint, served);
    ledger.add({
      kind: "provide",
      key: extensionPoint,
      dispose: async () => {
        if (provided.get(extensionPoint) === served) provided.delete(extensionPoint);
      },
    });
  };

  return {
    net,
    modelGateway,
    pushPermission,
    channelHost,
    withDiscovery,
    provide,
    captureSignedFetch(ctxNet: KernelExtensionNet) {
      if (perms.arkDiscovery) signedFetch = ctxNet.fetch.bind(ctxNet);
    },
  };
}
