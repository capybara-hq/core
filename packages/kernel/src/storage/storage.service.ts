import { createHmac } from "node:crypto";
import {
  ExtensionPointUnavailableError,
  type ExtensionStorage,
  OBJECT_STORE_EXTENSION_POINT,
  type ObjectHead,
  type ObjectStore,
  type PresignGetOptions,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { Keyring } from "../ctx/secrets.js";
import { ApiError } from "../errors.js";
import { everGrantedPluginNames } from "../extensions/approved-permissions.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { KEYRING } from "../infra/tokens.js";
import { canonicalJson } from "../tools/canonical-json.js";
import { KeySpace, kernelPrefix, normalizeOrgId, pluginPrefix } from "./prefix.js";

export { StorageKeyError } from "./prefix.js";

/** 部署级对象的键前缀（见 {@link StorageService.deployment}）。 */
export const DEPLOYMENT_PREFIX = "deployment/";

/** True for the errors that mean "no object store right now": `storage.unavailable` or an unavailable provider. */
export const isStorageUnavailable = (e: unknown): boolean =>
  (e instanceof ApiError && e.code === "storage.unavailable") ||
  e instanceof ExtensionPointUnavailableError;

/** 没有对象存储提供方时的错误（HTTP 层映射为 `storage.unavailable`，503）。 */
export const storageUnavailable = (): ExtensionPointUnavailableError =>
  new ExtensionPointUnavailableError(
    "storage.unavailable: object storage is not available in this deployment",
  );

/** 预签名 URL 的有效期上限（秒）：SigV4 预签名最长 7 天。 */
export const MAX_PRESIGN_TTL_SECONDS = 604_800;

/** 把预签名有效期取整并限制在 1..{@link MAX_PRESIGN_TTL_SECONDS}；不是有限数时抛 RangeError。 */
export function clampPresignTtl(ttlSeconds: number): number {
  if (typeof ttlSeconds !== "number" || !Number.isFinite(ttlSeconds)) {
    throw new RangeError("storage: ttlSeconds must be a finite number");
  }
  return Math.min(MAX_PRESIGN_TTL_SECONDS, Math.max(1, Math.floor(ttlSeconds)));
}

/** Where a {@link PrefixedStorage} gets its object store and the extensions that may hold data. */
export interface StorageSource {
  /** 当前的 `object-store@1` 提供方；每次调用时取（提供方在插件加载过程中才就绪）。 */
  provider: () => ObjectStore | undefined;
  erasureTarget?: () => { store: ObjectStore; identity: string } | undefined;
  /** 可能存过数据的插件名（删除组织数据时逐个删 `plugins/<插件>/<orgId>/`）。 */
  plugins: () => Promise<string[]>;
}

/**
 * 前缀隔离的对象存储（扩展模型 §5）：在 `object-store@1` 提供方之上加前缀隔离。A plain class over a
 * {@link StorageSource}: the kernel's one instance is the {@link StorageService} provider; an
 * extension's `ctx.storage` and the CLI build their own over their own source.
 * - 插件经 {@link forPlugin} 拿到 `ctx.storage`：键落在 `plugins/<插件>/<orgId>/` 下；
 * - 内核功能经 {@link kernel} 用 `kernel/<orgId>/`；
 * - 返回给调用方的键（`head` / `get` / `put` / `list`）都去掉前缀，列举结果只保留本前缀下的对象。
 * 没有提供方时各方法 reject `storage.unavailable`（{@link available} 为 false）。本身无状态，可多副本共用。
 */
export class PrefixedStorage {
  constructor(private readonly d: StorageSource) {}

  /** 是否有对象存储提供方。 */
  get available(): boolean {
    return this.d.provider() !== undefined;
  }

  /** 依赖存储的 HTTP 功能在入口调用：没有提供方时抛 `ApiError("storage.unavailable")`（503）。 */
  assertAvailable(): void {
    if (!this.available) {
      throw new ApiError(
        "storage.unavailable",
        "Object storage is not available in this deployment; install an object-store plugin",
      );
    }
  }

  /** 插件的 `ctx.storage`：每个方法先校验 orgId 与键，再加前缀 `plugins/<plugin>/<orgId>/`。 */
  forPlugin(plugin: string): ExtensionStorage {
    // 先按一个合法的组织 id 校验插件名：名字不合法时立即抛错，而不是等到第一次调用
    pluginPrefix(plugin, "00000000-0000-0000-0000-000000000000");
    const space = (orgId: string) => new KeySpace(pluginPrefix(plugin, orgId));
    const run = async <T>(orgId: string, fn: (s: ScopedStore) => Promise<T>): Promise<T> => {
      const store = this.require();
      return fn(new ScopedStore(store, space(orgId)));
    };
    return {
      put: (orgId, key, body, opts) => run(orgId, (s) => s.put(key, body, opts)),
      get: (orgId, key, opts) => run(orgId, (s) => s.get(key, opts)),
      head: (orgId, key) => run(orgId, (s) => s.head(key)),
      delete: (orgId, key) => run(orgId, (s) => s.delete(key)),
      deletePrefix: (orgId, prefix) => run(orgId, (s) => s.deletePrefix(prefix)),
      list: (orgId, prefix, opts) => run(orgId, (s) => s.list(prefix, opts)),
      presignGet: (orgId, key, opts) => run(orgId, (s) => s.presignGet(key, opts)),
      presignPut: (orgId, key, opts) => run(orgId, (s) => s.presignPut(key, opts)),
    };
  }

  /** 内核在该组织下的存储（前缀 `kernel/<orgId>/`）。orgId 不是 UUID 时立即抛 StorageKeyError。 */
  kernel(orgId: string): ObjectStore {
    return this.scopedStore(new KeySpace(kernelPrefix(orgId)));
  }

  /**
   * 内核的部署级存储（前缀 {@link DEPLOYMENT_PREFIX}，不属于任何组织，如插件包
   * `deployment/plugins/blobs/<sha256>.tgz`）。{@link deleteOrg} 不触及。
   */
  deployment(): ObjectStore {
    return this.scopedStore(new KeySpace(DEPLOYMENT_PREFIX));
  }

  private scopedStore(ks: KeySpace): ObjectStore {
    const scoped = () => new ScopedStore(this.require(), ks);
    const store: ObjectStore = {
      put: async (key, body, opts) => scoped().put(key, body, opts),
      get: async (key, opts) => scoped().get(key, opts),
      head: async (key) => scoped().head(key),
      delete: async (key) => scoped().delete(key),
      deletePrefix: async (prefix) => scoped().deletePrefix(prefix),
      list: async (prefix, opts) => scoped().list(prefix, opts),
      presignGet: async (key, opts) => scoped().presignGet(key, opts),
      presignPut: async (key, opts) => scoped().presignPut(key, opts),
    };
    // the unsigned URI of a key (`s3://bucket/key`, no credentials) comes from the provider when it
    // has one and carries the prefix; without it `uri` stays absent (the caller falls back)
    const provider = this.d.provider();
    const uri = provider?.uri;
    if (provider !== undefined && uri !== undefined) {
      store.uri = async (key) => {
        const full = ks.key(key);
        if (this.require() !== provider) throw new Error("Object storage provider changed");
        return uri.call(provider, full);
      };
    }
    return store;
  }

  /** 删除该组织的全部对象：`kernel/<orgId>/` 与每个插件的 `plugins/<插件>/<orgId>/`。返回删除数。 */
  async deleteOrg(orgId: string): Promise<number> {
    const store = this.require();
    normalizeOrgId(orgId);
    let n = await store.deletePrefix(kernelPrefix(orgId));
    for (const plugin of new Set(await this.d.plugins())) {
      n += await store.deletePrefix(pluginPrefix(plugin, orgId));
    }
    return n;
  }

  /** Keyed fingerprint of the provider version and its full validated configuration. */
  erasureIdentity(): string | null {
    return this.d.erasureTarget?.()?.identity ?? null;
  }

  private requireErasureTarget(identity: string): ObjectStore {
    const target = this.d.erasureTarget?.();
    if (target?.identity !== identity)
      throw new Error("Object storage provider changed or cannot be verified");
    return target.store;
  }

  /** Run erasure I/O on one verified provider instance. */
  async verifyErasureObjects(
    orgId: string,
    identity: string,
    verify: (store: ObjectStore) => Promise<void>,
  ): Promise<void> {
    const store = this.requireErasureTarget(identity);
    await verify(new ScopedStore(store, new KeySpace(kernelPrefix(orgId))));
    this.assertSameErasureTarget(identity, store);
  }

  private assertSameErasureTarget(identity: string, store: ObjectStore) {
    if (this.requireErasureTarget(identity) !== store)
      throw new Error("Object storage provider changed during erasure");
  }

  /** Verify the exact account prefix with a single provider instance. */
  async deleteVerifiedAccountAvatars(accountId: string, identity: string): Promise<void> {
    const store = this.requireErasureTarget(identity);
    const prefix = `${DEPLOYMENT_PREFIX}account-avatars/${normalizeOrgId(accountId)}/`;
    await store.deletePrefix(prefix);
    await this.verifyAbsent(store, prefix);
    this.assertSameErasureTarget(identity, store);
  }

  private async verifyAbsent(store: ObjectStore, prefix: string) {
    const remaining = await store.list(prefix, { limit: 1 });
    if (remaining.items.length !== 0 || remaining.cursor !== undefined)
      throw new Error("Organization storage is still present or could not be verified");
  }

  /** Verify each deleted prefix with the same provider before confirming the external phase. */
  async deleteVerifiedOrg(
    orgId: string,
    capturedPlugins: readonly string[],
    identity: string,
  ): Promise<number> {
    const plugins = new Set([...capturedPlugins, ...(await this.d.plugins())]);
    const store = this.requireErasureTarget(identity);
    const prefixes = [
      kernelPrefix(orgId),
      ...[...plugins].sort().map((p) => pluginPrefix(p, orgId)),
    ];
    let removed = 0;
    for (const prefix of prefixes) {
      removed += await store.deletePrefix(prefix);
      await this.verifyAbsent(store, prefix);
    }
    this.assertSameErasureTarget(identity, store);
    return removed;
  }

  private require(): ObjectStore {
    const store = this.d.provider();
    if (!store) throw storageUnavailable();
    return store;
  }
}

function selectedStore(registry: ExtensionRegistry) {
  return registry
    .list("object-store")
    .find((entry) => entry.capability === OBJECT_STORE_EXTENSION_POINT);
}

/** Registration of the selected object store on the replica serving the request. */
export interface StorageStatus {
  extension: string;
  configurationHref: string;
}

/**
 * The kernel's object storage (one provider): the object store is the first loaded `object-store@1`
 * provider in the {@link ExtensionRegistry} (read per call: it is ready only after the extensions
 * load); the extensions that may hold data are those with grant history (including
 * uninstalled ones) plus the loaded ones.
 */
@Injectable()
export class StorageService extends PrefixedStorage {
  constructor(
    @Inject(ExtensionRegistry) registry: ExtensionRegistry,
    @Inject(KernelDb) db: KernelDb,
    @Inject(KEYRING) keyring: Keyring,
  ) {
    const key = keyring.deriveKey("erasure-storage-location").current;
    const selected = () => selectedStore(registry);
    super({
      provider: () => selected()?.impl as ObjectStore | undefined,
      erasureTarget: () => {
        const entry = selected();
        if (!entry) return undefined;
        // the raw config, credentials included (never passed to the extension)
        const config = registry.current(entry.plugin)?.config;
        if (config == null) return undefined;
        const store = entry.impl as ObjectStore;
        // The registry's public hash deliberately omits credentials. A credential can select
        // a private namespace, so use a dedicated keyed digest and never persist the config.
        const identity = createHmac("sha256", key)
          .update(canonicalJson([entry.plugin, entry.version, config]))
          .digest("hex");
        return { store, identity };
      },
      plugins: async () => {
        // every plugin ever granted (any state): its data may be stored whatever its grant now
        const granted = await everGrantedPluginNames(db);
        return [...granted, ...registry.manifests().map((m) => m.name)];
      },
    });
  }
}

/** Reports the selected store from the local registry. It does not contact the backend. */
@Injectable()
export class StorageStatusService {
  constructor(@Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry) {}

  status(): StorageStatus {
    const entry = selectedStore(this.registry);
    if (!entry) {
      throw new ApiError(
        "storage.unavailable",
        "No object storage provider is registered on this replica",
      );
    }
    return {
      extension: entry.plugin,
      configurationHref: `/admin/plugins/extensions/${encodeURIComponent(entry.plugin)}`,
    };
  }
}

/** 一个前缀下的 ObjectStore 视图：键先校验再拼接，返回的键去掉前缀。 */
class ScopedStore implements ObjectStore {
  constructor(
    private readonly store: ObjectStore,
    private readonly space: KeySpace,
  ) {}

  private rel(h: ObjectHead, key: string): ObjectHead {
    return { ...h, key };
  }

  async put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    opts: { contentType: string; size?: number; signal?: AbortSignal },
  ): Promise<ObjectHead> {
    return this.rel(await this.store.put(this.space.key(key), body, opts), key);
  }

  async get(key: string, opts?: { signal?: AbortSignal; range?: { start: number; end?: number } }) {
    const r = await this.store.get(this.space.key(key), opts);
    return r ? { head: this.rel(r.head, key), body: r.body } : null;
  }

  async head(key: string): Promise<ObjectHead | null> {
    const h = await this.store.head(this.space.key(key));
    return h ? this.rel(h, key) : null;
  }

  async delete(key: string): Promise<void> {
    await this.store.delete(this.space.key(key));
  }

  async deletePrefix(prefix: string): Promise<number> {
    return this.store.deletePrefix(this.space.listPrefix(prefix));
  }

  async list(prefix: string, opts?: { cursor?: string; limit?: number }) {
    const r = await this.store.list(this.space.listPrefix(prefix), opts);
    // 防御：提供方返回了前缀之外的键时丢掉，调用方永远看不到别的前缀
    const items = r.items
      .filter((i) => this.space.owns(i.key))
      .map((i) => this.rel(i, this.space.strip(i.key)));
    return r.cursor === undefined ? { items } : { items, cursor: r.cursor };
  }

  async presignGet(key: string, opts: PresignGetOptions) {
    const ttlSeconds = clampPresignTtl(opts.ttlSeconds);
    return this.store.presignGet(this.space.key(key), { ...opts, ttlSeconds });
  }

  async presignPut(
    key: string,
    opts: { contentType: string; maxSize: number; ttlSeconds: number },
  ) {
    const ttlSeconds = clampPresignTtl(opts.ttlSeconds);
    return this.store.presignPut(this.space.key(key), { ...opts, ttlSeconds });
  }
}
