import {
  CONNECTOR_EXTENSION_POINT,
  CONVERSATION_TARGET_EXTENSION_POINT,
  EXTENSION_POINTS,
  type ExtensionManifest,
  type ExtensionPointRef,
  parseExtensionPoint,
} from "@capybara-hq/plugin-sdk";
import { Injectable, Module } from "@nestjs/common";
import { type KeyedInflight, registrationKeys, type TrackOptions, trackCalls } from "./inflight.js";
import type { ExtensionInstance } from "./instance.js";
import { inheritIsolatedPoint, isIsolatedPoint } from "./isolated/cold-start.js";
import { LocalLaneDrain, SupersededBeforeAdmission } from "./isolated/rpc-frame.js";
import type { ExtensionSource } from "./sources.js";

/**
 * What changed for an extension ({@link ExtensionRegistry.onChange}): its instance was activated,
 * replaced or removed (`instance`), or its current instance withdrew registrations whose
 * permission was revoked (`registrations`, plan task 1.3e).
 */
export type ExtensionChange = "instance" | "registrations";

/** One item of {@link ExtensionRegistry.list}. */
export interface ExtensionPointEntry {
  plugin: string;
  capability: ExtensionPointRef;
  impl: unknown;
  /** 插件清单的 version。 */
  version: string;
  /** 部署配置摘要，见 `deploymentConfigHash`。 */
  configHash: string;
  /**
   * The provider instance's in-flight tracker bound to this point's `provides:<point>` key, so a
   * call entered through it is aborted when the point's registration is withdrawn (plan task 1.5c).
   * A tracked point's `impl` (connector, sandbox, model-provider, web-search, web-fetch, ...) is
   * already a proxy counted in it; untracked points (channels, file previewers) call through it.
   */
  inflight: KeyedInflight;
}

interface LocalReadPublication {
  owner: ExtensionInstance;
  raw: object;
  signal: AbortSignal;
}

/** 内核消费的提供方能力：调用计入提供方实例的在途计数（撤销 / 升级时排空，C17）。 */
const TRACKED_EXTENSION_POINTS: Record<string, TrackOptions> = {
  connector: { sessions: ["open"] },
  sandbox: {},
  "model-provider": {},
  "web-search": {},
  "web-fetch": {},
  "push-provider": {},
};

/**
 * The extension instances in effect in this process (by extension name, one each). One provider
 * per process (decision R6 of the Nest kernel spec): the extension host writes it, other domains
 * read extension points and manifests from it, never from the host. The order is the order of
 * first activation (the host loads in dependency order; a replaced instance keeps its place). It
 * is only this process's view: the desired state across replicas is in PG (the install records),
 * and each replica reconciles itself.
 */
@Injectable()
export class ExtensionRegistry {
  private readonly instances = new Map<string, ExtensionInstance>();
  private readonly deviceInstances = new WeakMap<ExtensionPointEntry, ExtensionInstance>();
  private readonly localReadEntries = new WeakMap<ExtensionPointEntry, LocalReadPublication>();
  private localReadPublication: LocalReadPublication | undefined;
  private readonly connectorInstances = new WeakMap<object, ExtensionInstance>();
  private readonly listeners = new Set<(name: string, change: ExtensionChange) => void>();
  private rev = 0;
  /** The config-declared extension names of this process (the startup config `extensions` list). */
  private declaredNames = new Map<string, ExtensionSource>();

  /**
   * Records the config-declared extensions (the host at load; before it, the start sequence for
   * the bootstrap step; the CLI from its inspection). Install records cannot take these names and
   * the admin operations refuse them (C15).
   */
  declare(names: Iterable<string>): void {
    this.declaredNames = new Map([...names].map((n) => [n, "config" as const]));
  }

  /** The config-declared extension names → source (see {@link declare}). */
  declared(): Map<string, ExtensionSource> {
    return new Map(this.declaredNames);
  }

  /** 原子替换：登记新实例，返回被替换的旧实例（由调用方 dispose）。 */
  activate(inst: ExtensionInstance, beforeNotify?: () => void): ExtensionInstance | undefined {
    const old = this.instances.get(inst.name);
    this.instances.set(inst.name, inst);
    if (inst.name === "local-agents") this.localReadPublication = undefined;
    // Publish before waking frozen arrivals. Fence the predecessor before listeners run.
    beforeNotify?.();
    this.changed(inst.name, "instance");
    return old;
  }

  /** 摘下：返回被摘下的实例（由调用方 dispose）；不在时返回 undefined。 */
  deactivate(name: string): ExtensionInstance | undefined {
    const old = this.instances.get(name);
    if (!old) return undefined;
    this.instances.delete(name);
    if (name === "local-agents") this.localReadPublication = undefined;
    this.changed(name, "instance");
    return old;
  }

  current(name: string): ExtensionInstance | undefined {
    return this.instances.get(name);
  }

  /** A provider implementation and its revision key may both be reused after activation. */
  servingDeviceInstance(entry: ExtensionPointEntry): ExtensionInstance | undefined {
    const owner = this.deviceInstances.get(entry);
    return owner && this.current(entry.plugin) === owner ? owner : undefined;
  }

  /** A list entry pins one publication, even when setup reuses the same implementation. */
  servingLocalReadInstance(entry: ExtensionPointEntry): ExtensionInstance | undefined {
    const publication = this.localReadEntries.get(entry);
    if (!publication || !this.servesLocalRead(publication)) return undefined;
    const { owner } = publication;
    return owner.version === entry.version && owner.configHash === entry.configHash
      ? owner
      : undefined;
  }

  private servesLocalRead(publication: LocalReadPublication): boolean {
    if (publication !== this.localReadPublication) return false;
    const { owner, raw, signal } = publication;
    if (
      owner.name !== "local-agents" ||
      this.current(owner.name) !== owner ||
      owner.isolated !== isIsolatedPoint(raw) ||
      owner.provided.get(CONVERSATION_TARGET_EXTENSION_POINT) !== raw ||
      owner.disposed ||
      owner.signal.aborted ||
      signal.aborted
    ) {
      this.localReadPublication = undefined;
      return false;
    }
    return true;
  }

  /** Resolves the instance behind a kernel-held connector implementation while it still serves. */
  servingConnectorInstance(connector: object): ExtensionInstance | undefined {
    const instance = this.connectorInstances.get(connector);
    if (
      instance &&
      this.current(instance.name) === instance &&
      instance.provided.has(CONNECTOR_EXTENSION_POINT)
    )
      return instance;
    return undefined;
  }

  /**
   * An active extension's deployment config (validated against its manifest's schema, secrets
   * included), passed back as `config` when the kernel calls its extension points (such as the
   * login config of `identity-source@1`); undefined when it is not active. Never echo it in a
   * response or a log.
   */
  /**
   * A running extension's deployment config as the extension may see it (what the kernel passes
   * back when it calls the extension, e.g. `identity-source@1`): without the push credentials an
   * in-process push provider leaves to the kernel's broker. Kernel code that needs the raw values
   * reads `current(name)?.config`.
   */
  deploymentConfig(name: string): unknown {
    return this.instances.get(name)?.extensionConfig;
  }

  all(): ExtensionInstance[] {
    return [...this.instances.values()];
  }

  /**
   * 列出提供某能力（任意主版本）的所有插件及实现；`extensionPointName` 为能力名（不含主版本），
   * 同一插件提供多个主版本时各占一项，由调用方按主版本选择。
   * 每项带插件版本与部署配置摘要，供调用方做「插件升级 / 改配置即失效」的缓存键。
   * 实时取自注册表：调用方不要缓存实现对象（插件撤销 / 升级后旧实现不再有效）。
   */
  list(extensionPointName: string): ExtensionPointEntry[] {
    if (!Object.hasOwn(EXTENSION_POINTS, extensionPointName)) {
      throw new Error(`unknown extension point: ${extensionPointName}`);
    }
    const out: ExtensionPointEntry[] = [];
    const tracked = TRACKED_EXTENSION_POINTS[extensionPointName];
    for (const i of this.instances.values()) {
      if (extensionPointName === "object-store" && i.storageReady?.() === false) return [];
      for (const [cap, impl] of i.provided) {
        if (parseExtensionPoint(cap).name === extensionPointName) {
          out.push(this.buildPointEntry(extensionPointName, i, cap, impl, tracked));
        }
      }
    }
    return out;
  }

  private buildPointEntry(
    extensionPointName: string,
    i: ExtensionInstance,
    cap: ExtensionPointRef,
    impl: unknown,
    tracked: TrackOptions | undefined,
  ): ExtensionPointEntry {
    const inflight = i.inflight.keyed(registrationKeys.provider(cap));
    let publication: LocalReadPublication | undefined;
    if (
      i.name === "local-agents" &&
      cap === CONVERSATION_TARGET_EXTENSION_POINT &&
      typeof impl === "object" &&
      impl !== null
    ) {
      publication = this.localReadPublication;
      if (!publication || publication.owner !== i || publication.raw !== impl) {
        publication = { owner: i, raw: impl, signal: inflight.signal };
        this.localReadPublication = publication;
      }
    }
    const registered =
      tracked && typeof impl === "object" && impl !== null
        ? trackCalls(impl, i.inflight, { ...tracked, keys: registrationKeys.provider(cap) })
        : impl;
    const bound =
      typeof registered === "object" && registered && isIsolatedPoint(registered)
        ? this.servingPoint(i, cap, registered, tracked, publication)
        : registered;
    if (extensionPointName === "connector" && typeof bound === "object" && bound !== null) {
      this.connectorInstances.set(bound, i);
    }
    const entry: ExtensionPointEntry = {
      plugin: i.name,
      capability: cap,
      // provider calls the kernel consumes count in the instance's in-flight tracker:
      // drained on disable / upgrade and aborted at the limit (C17);
      // a revoked `provides:<point>` key aborts only this point's calls (plan task 1.5c)
      impl: bound,
      version: i.version,
      configHash: i.configHash,
      inflight,
    };
    if (extensionPointName === "device-provider") this.deviceInstances.set(entry, i);
    if (publication) this.localReadEntries.set(Object.freeze(entry), publication);
    return entry;
  }

  private readonly servingPoints = new WeakMap<object, object>();

  /** Only a fresh top-level method may follow a publication. A returned session,
   * iterator or nested adapter remains with the generation that created it. */
  private servingPoint(
    i: ExtensionInstance,
    cap: ExtensionPointRef,
    point: object,
    tracked: TrackOptions | undefined,
    publication: LocalReadPublication | undefined,
  ) {
    // An isolated local target wrapper captures the owner and must expire with its publication.
    const cacheKey = publication ?? point;
    const cached = this.servingPoints.get(cacheKey);
    if (cached) return cached;
    const proxy = new Proxy(point, {
      get: (obj, key, receiver) => {
        const method = Reflect.get(obj, key, receiver);
        // events is synchronous metadata. Multi-batch visibility and identity callbacks
        // must never restart partway through the operation.
        // Model resolution pins the revision and the stream factory is synchronous. The lane
        // waits through a freeze, resumes on rollback and reports typed drain on publication.
        // Never rebind a resolved call to another revision through the install gate.
        if (
          typeof method !== "function" ||
          key === "events" ||
          key === "visible" ||
          cap === "model-provider@2" ||
          cap.startsWith("identity-source@")
        )
          return method;
        if (!Object.hasOwn(obj, key)) return method;
        // Local evidence belongs only to the registration selected before the install wait.
        const pinnedRead =
          cap === CONVERSATION_TARGET_EXTENSION_POINT &&
          (key === "readLocalCommands" || key === "readLocalGoal");
        return async (...args: unknown[]) => {
          const prior = i.inflight;
          const first = args[0] as
            | { signal?: AbortSignal; orgId?: string; config?: unknown }
            | undefined;
          const signal =
            first?.signal instanceof AbortSignal
              ? first.signal
              : args.find((a): a is AbortSignal => a instanceof AbortSignal);
          try {
            if (prior.installGate && !prior.installGate.target)
              await prior.installGate.wait(signal);
            if (pinnedRead) {
              signal?.throwIfAborted();
              if (publication && !this.servesLocalRead(publication)) throw new LocalLaneDrain();
              if (this.current(i.name) !== i || i.provided.get(cap) !== point)
                throw new LocalLaneDrain();
            }
            return await Reflect.apply(method, obj, args);
          } catch (error) {
            if (pinnedRead || !(error instanceof SupersededBeforeAdmission)) throw error;
            return this.rebindSupersededCall(i, cap, key, args, first, signal, tracked, error);
          }
        };
      },
    });
    inheritIsolatedPoint(point, proxy);
    this.servingPoints.set(cacheKey, proxy);
    return proxy;
  }

  private async rebindSupersededCall(
    i: ExtensionInstance,
    cap: ExtensionPointRef,
    key: string | symbol,
    args: unknown[],
    first: { signal?: AbortSignal; orgId?: string; config?: unknown } | undefined,
    signal: AbortSignal | undefined,
    tracked: TrackOptions | undefined,
    error: SupersededBeforeAdmission,
  ) {
    const prior = i.inflight;
    const next = this.current(i.name);
    const gate = prior.installGate;
    const impl = next?.provided.get(cap);
    if (
      !next ||
      !gate ||
      !prior.canRebind(error, next.inflight, signal) ||
      !isIsolatedPoint(impl) ||
      typeof impl !== "object" ||
      !impl
    )
      throw error;
    const orgId = key === "configured" ? args[2] : first?.orgId;
    if (orgId !== undefined && typeof orgId !== "string") throw error;
    const config = await gate.config(orgId);
    if (key === "configured") args[0] = config;
    else if (first && Object.hasOwn(first, "config")) args[0] = { ...first, config };
    if (key === "report") args[2] = { config };
    if (
      this.current(i.name) !== next ||
      next.provided.get(cap) !== impl ||
      !prior.canRebind(error, next.inflight, signal)
    )
      throw error;
    const target = tracked
      ? trackCalls(impl, next.inflight, {
          ...tracked,
          keys: registrationKeys.provider(cap),
        })
      : impl;
    const handler = Reflect.get(target, key);
    if (typeof handler !== "function") throw error;
    return Reflect.apply(handler, target, args);
  }

  /** 已加载插件的清单（按加载顺序，即依赖拓扑序）。 */
  manifests(): ExtensionManifest[] {
    return this.all().map((i) => i.manifest);
  }

  /** Incremented on every change (for derived views cached by revision, such as the plugin route table). */
  revision(): number {
    return this.rev;
  }

  /**
   * An active instance withdrew registrations (a revoked permission, plan task 1.3e): derived views
   * cached by {@link revision} rebuild and the change listeners refresh (the gateway's channel
   * supervisor and webhook cache; the HTTP dispatcher aborts only the requests of routes no longer
   * served, plan task 1.5c). The withdrawn registrations' tracked calls were already aborted
   * through the instance's in-flight tracker.
   */
  registrationsChanged(name: string): void {
    // Withdrawal deletes the point before notifying. Forget it even if the same raw object
    // is restored before the next read, but keep an unrelated registration change harmless.
    if (name === "local-agents" && this.localReadPublication)
      this.servesLocalRead(this.localReadPublication);
    this.changed(name, "registrations");
  }

  /**
   * 订阅变化（激活 / 替换 / 摘下，参数为插件名）。只通知本进程的消费方（渠道 supervisor、界面等），不跨副本。
   * 监听函数同步调用，抛错被吞掉（不影响注册表与其他监听方）。返回取消订阅函数。
   */
  onChange(listener: (name: string, change: ExtensionChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private changed(name: string, change: ExtensionChange): void {
    this.rev += 1;
    for (const l of [...this.listeners]) {
      try {
        l(name, change);
      } catch {
        // 监听方自己记日志；这里不让它影响注册表
      }
    }
  }
}

/** The one {@link ExtensionRegistry}: every domain that reads extension points imports this. */
@Module({ providers: [ExtensionRegistry], exports: [ExtensionRegistry] })
export class ExtensionRegistryModule {}
