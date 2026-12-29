import {
  BAILIAN_REGION_PROFILE,
  type ChannelCredentialDeclaration,
  type CredentialOperationName,
  type CredentialPlacementDeclaration,
  credentialPlacementConfigError,
  credentialPlacementKey,
  isCanonicalSecretOrigin,
  vendorRegionBase,
  vendorRegionFields,
} from "@capybara-hq/plugin-sdk";
import type { z } from "zod";
import { configFields, getPath } from "../../config/fields.js";
import { bearerValue, jsonField } from "../../ctx/credential-placement.js";
import type { KernelExtensionNet, KernelNetCredential } from "../../ctx/net.js";
import { linkSignals } from "../../linked-signal.js";
import {
  dashScopeHeadersAllowed,
  declaredModelRoute,
  declaresVendorRow,
  modelIds,
  vendorRequestAllowed,
} from "../../net/model-routes.js";
import { isolatedConfigFingerprint } from "../effective-config.js";
import { fieldLevels, pathLevel } from "../org-levels.js";
import type { CodecInvocation, CodecScope } from "./codecs/index.js";
import { WEB_FETCH_MAX_MS } from "./codecs/web-fetch.js";
import {
  type ModelCredentialConfig,
  modelEndpoint,
  selectedModelKey,
} from "./model-credentials.js";
import { MAX_RPC_LEASE_MS } from "./rpc.js";
import { IsolatedRpcError } from "./rpc-frame.js";

const MAX_EXCHANGE_BYTES = 32 * 1024;
const MAX_CACHE_ENTRIES = 256;
const TTL_MARGIN_MS = 30_000;
/** A config reference must be claimed (used by one `net.fetch`) this soon after it is issued. */
export const CONFIG_REFERENCE_TTL_MS = 30_000;

/**
 * How long one credentialed request may run once its reference is claimed, by operation, the
 * response body read included; never past the invocation's own deadline. A new operation states
 * its budget here or the kernel does not compile (3.3a prerequisite (c)). `web-fetch.fetch` is a
 * leased codec method. Model ceilings follow the list, embedding and image config maxima
 * and the stream lease ceiling. The invocation enforces the actual caller and idle limits.
 */
export const CREDENTIAL_REQUEST_BUDGET_MS: Readonly<
  Record<CredentialOperationName | ChannelCredentialDeclaration["operation"], number>
> = {
  "channel.verify": 15_000,
  "channel.connect": 60_000,
  "channel.webhook": 10_000,
  "channel.send": 15_000,
  "channel.update": 15_000,
  "channel.sendFile": 120_000,
  "channel.setup.bot-token": 10_000,
  "channel.setup.bot-scopes": 10_000,
  "channel.setup.app-token": 10_000,
  "directory.listMembers": 30_000,
  "web-search.search": 30_000,
  "web-fetch.fetch": WEB_FETCH_MAX_MS,
  "model-provider.listModels": 300_000,
  "model-provider.stream": MAX_RPC_LEASE_MS,
  "model-provider.embed": 600_000,
  "model-provider.generateImage": 600_000,
};

const refuse = (): never => {
  throw new IsolatedRpcError("refused");
};

type Operation = CredentialPlacementDeclaration["operation"];
type Target = CredentialPlacementDeclaration["destination"];

export interface CredentialConfig {
  operation: Exclude<Operation, ModelCredentialConfig["operation"]>;
  config: unknown;
  source: "platform" | "copy";
}

type CallConfig = CredentialConfig | ModelCredentialConfig;

export function inheritedOrgModel(config: CallConfig | undefined): boolean {
  return !!config && "scope" in config && config.scope === "org" && config.source === "platform";
}

type Exchange = Extract<
  CredentialPlacementDeclaration,
  { scheme: "credential-exchange" }
>["exchange"];

interface BrokerOptions {
  revision: string;
  schema: z.ZodTypeAny;
  declarations: readonly CredentialPlacementDeclaration[];
  authorize(org: string, key: string): Promise<{ signal: AbortSignal; generation: number }>;
  authorizePlatformListing?(
    declaration: CredentialPlacementDeclaration,
  ): Promise<{ signal: AbortSignal; generation: number }>;
  network(url: URL, org: string): Promise<boolean>;
  fetch: KernelExtensionNet["fetch"];
  retired: AbortSignal;
  now?: () => number;
}

interface CacheEntry {
  token: string;
  expires: number;
  fingerprint: string;
  generation: number;
  dispose(): void;
  signal: AbortSignal;
}

interface PendingExchange {
  stop: AbortController;
  result: Promise<string>;
  waiters: number;
}

class ConfigReference {
  constructor(
    readonly declaration: CredentialPlacementDeclaration,
    readonly key: string,
    readonly config: CallConfig,
    readonly org: string | undefined,
    readonly generation: number,
    readonly origin: string,
    readonly prefix: string,
    readonly exchangeUrl: URL | undefined,
    readonly endpoint: string | undefined,
  ) {}
}

function containsPath(prefix: string, path: string): boolean {
  return (
    prefix === "/" ||
    prefix === path ||
    path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)
  );
}

function checkedPath(url: URL): void {
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    /%2f|%5c|%2e|%25/i.test(url.pathname)
  )
    refuse();
}

async function responseJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    return refuse();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_EXCHANGE_BYTES) return refuse();
      chunks.push(value);
    }
    signal.throwIfAborted();
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)),
    );
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export type WorkspaceRefusal = (
  code: "workspace_origin" | "workspace_redirect" | "workspace_config" | "workspace_epoch",
) => void;
export interface WorkspaceBinding {
  epoch: "sameEpoch";
  refused: WorkspaceRefusal;
}

export class ConfigCredentialBroker {
  private readonly declarations = new Map<string, CredentialPlacementDeclaration>();
  private readonly fields: ReadonlyMap<string, boolean>;
  private readonly levels: ReturnType<typeof fieldLevels>;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, PendingExchange>();
  private readonly now: () => number;

  constructor(private readonly options: BrokerOptions) {
    for (const declaration of options.declarations)
      this.declarations.set(declaration.id, declaration);
    this.fields = new Map(
      configFields(options.schema).map((field) => [field.path, field.meta?.secret === true]),
    );
    this.levels = fieldLevels(options.schema);
    this.now = options.now ?? (() => performance.now());
    options.retired.addEventListener(
      "abort",
      () => {
        for (const key of this.cache.keys()) this.remove(key);
      },
      { once: true },
    );
  }

  private validate(declaration: CredentialPlacementDeclaration) {
    const error = credentialPlacementConfigError(declaration, (path) => {
      const secret = this.fields.get(path);
      const level = pathLevel(this.levels, path);
      if (secret === undefined || level === undefined) return;
      return { secret, platformOnly: level === "platform" };
    });
    if (error) return refuse();
  }

  private level(field: string) {
    const level = pathLevel(this.levels, field);
    if (level === undefined || !this.fields.has(field)) return refuse();
    return level;
  }

  private resolveDestinationLevel(
    target: Exclude<Target, { kind: "origin" }>,
    config: CallConfig,
    fields: readonly string[],
  ) {
    // Each field choosing the destination follows the config URL field rules.
    const sources =
      target.kind === "vendor-region" ? vendorRegionFields(target.profile) : [target.field];
    let level: ReturnType<typeof this.level> | undefined;
    for (const source of sources) {
      const own = this.level(source);
      if (this.fields.get(source) !== false || (level !== undefined && own !== level))
        return refuse();
      level = own;
    }
    // Only an override-level pair can be inherited from the same platform snapshot.
    if (inheritedOrgModel(config) && level !== "override") return refuse();
    if (
      level === "override" &&
      (fields.some((field) => this.level(field) === "platform") ||
        (config.source === "platform" && !inheritedOrgModel(config)))
    )
      return refuse();
    return level;
  }

  private destination(
    target: Target,
    config: CallConfig,
    fields: readonly string[],
    workspaceRefused?: WorkspaceRefusal,
  ): { url: URL; endpoint?: string } {
    if (target.kind === "origin") {
      if (!isCanonicalSecretOrigin(target.origin)) return refuse();
      return { url: new URL(target.origin) };
    }
    const level = this.resolveDestinationLevel(target, config, fields);
    if (target.kind === "vendor-region") {
      // The profile derives the origin; no URL from config, the plugin or the child.
      const base = "scope" in config ? vendorRegionBase(target.profile, config.config) : undefined;
      if (!base) {
        if (target.profile === "bailian-v1") workspaceRefused?.("workspace_origin");
        return refuse();
      }
      return { url: new URL(base.prefix, base.origin) };
    }
    let endpoint: ReturnType<typeof modelEndpoint> | undefined;
    if (target.kind === "model-endpoint") {
      if (!("scope" in config) || fields.some((field) => this.level(field) !== level))
        return refuse();
      endpoint = modelEndpoint(config, target.field);
    }
    const value = endpoint?.baseUrl ?? getPath(config.config, target.field);
    if (typeof value !== "string") return refuse();
    const url = new URL(value);
    checkedPath(url);
    if (url.href.includes("?") || url.href.includes("#")) return refuse();
    return endpoint ? { url, endpoint: endpoint.name } : { url };
  }

  private authorize(
    config: CallConfig,
    org: string | undefined,
    declaration: CredentialPlacementDeclaration,
  ) {
    if ("scope" in config && config.scope === "platform") {
      if (
        org !== undefined ||
        config.operation !== "model-provider.listModels" ||
        config.source !== "platform" ||
        declaration.operation !== config.operation ||
        !this.options.authorizePlatformListing
      )
        return refuse();
      return this.options.authorizePlatformListing(declaration);
    }
    if (!org || ("scope" in config && (config.scope !== "org" || config.orgId !== org)))
      return refuse();
    return this.options.authorize(org, credentialPlacementKey(declaration));
  }

  async issue(
    id: unknown,
    config: CallConfig,
    invocation: CodecInvocation<unknown, unknown>,
    org: string | undefined,
    signal: AbortSignal,
    workspaceRefused?: WorkspaceRefusal,
  ) {
    const lane = invocation.laneScope();
    const modelCall = "scope" in config;
    const declaration = typeof id === "string" ? this.declarations.get(id) : undefined;
    if (
      !declaration ||
      declaration.operation !== config.operation ||
      lane.revision !== this.options.revision ||
      lane.orgId !== org ||
      lane.mode !== (org === undefined ? "deployment" : "org") ||
      declaration.operation.startsWith("model-provider.") !== modelCall
    )
      return refuse();
    this.validate(declaration);
    if (declaration.destination.kind === "vendor-region" && !declaresVendorRow(declaration))
      return refuse();
    const key = credentialPlacementKey(declaration);
    if (modelCall) {
      if (declaration.scheme !== "bearer" || declaration.placement.kind === "body-field")
        return refuse();
      // A fixed origin still requires a secret belonging to the invoking model scope.
      if (this.level(declaration.field) !== (config.scope === "platform" ? "platform" : "override"))
        return refuse();
    }
    const lease = await this.authorize(config, org, declaration);
    // Only a check: each source is read, no composite is built over these long-lived signals.
    for (const source of [lease.signal, signal, invocation.signal, this.options.retired]) {
      source.throwIfAborted();
    }
    const fields =
      declaration.scheme === "credential-exchange"
        ? declaration.exchange.fields
            .map(({ configField }) => configField)
            .filter((field) => {
              this.level(field);
              return this.fields.get(field) === true;
            })
        : [declaration.field];
    if (fields.length === 0 || fields.some((field) => this.fields.get(field) !== true))
      return refuse();
    const { url: base, endpoint } = this.destination(
      declaration.destination,
      config,
      fields,
      workspaceRefused,
    );
    if (
      endpoint &&
      (declaration.scheme !== "bearer" ||
        !selectedModelKey(config.config, declaration.field, endpoint))
    )
      return refuse();
    const prefix =
      declaration.pathPrefix === "/"
        ? base.pathname
        : base.pathname.replace(/\/$/, "") + declaration.pathPrefix;
    let exchangeUrl: URL | undefined;
    if (declaration.scheme === "credential-exchange") {
      const { url: exchangeBase } = this.destination(
        declaration.exchange.destination,
        config,
        fields,
      );
      exchangeUrl = new URL(exchangeBase.origin);
      exchangeUrl.pathname = exchangeBase.pathname.replace(/\/$/, "") + declaration.exchange.path;
      checkedPath(exchangeUrl);
    }
    const expires = Math.min(invocation.deadline, this.now() + CONFIG_REFERENCE_TTL_MS);
    return invocation.issueHandle(
      new ConfigReference(
        declaration,
        key,
        config,
        org,
        lease.generation,
        base.origin,
        prefix,
        exchangeUrl,
        endpoint,
      ),
      expires,
    );
  }

  private assertClaimRequest(
    ref: ConfigReference,
    url: URL,
    method: string,
    redirect: "follow" | "error" | "manual",
    headers: RequestInit["headers"] | undefined,
    workspaceOrigin: boolean,
    workspaceRefused?: WorkspaceRefusal,
  ): void {
    const d = ref.declaration;
    if (ref.origin !== url.origin) {
      if (workspaceOrigin) workspaceRefused?.("workspace_origin");
      refuse();
    }
    if (workspaceOrigin && redirect !== "error") {
      workspaceRefused?.("workspace_redirect");
      refuse();
    }
    if (
      method !== d.method ||
      (d.platformCredential
        ? redirect !== "error" || url.href !== ref.origin + ref.prefix
        : !containsPath(ref.prefix, url.pathname)) ||
      (d.destination.kind === "vendor-region" &&
        (!("scope" in ref.config) ||
          !vendorRequestAllowed(
            d,
            {
              config: ref.config.config,
              model: "model" in ref.config ? ref.config.model : undefined,
            },
            url,
            method,
            headers,
          )))
    )
      refuse();
    if (
      "scope" in ref.config &&
      d.destination.kind !== "vendor-region" &&
      !dashScopeHeadersAllowed(new Headers(headers))
    )
      refuse();
    const route = declaredModelRoute(d);
    if ("scope" in ref.config && route) {
      const path = url.pathname.slice(ref.prefix.length - d.pathPrefix.length);
      if (
        url.href !== url.origin + url.pathname + url.search ||
        route.policy(d.operation, path + url.search, "", method, modelIds(route, ref.config))
          ?.declared !== d.pathPrefix
      )
        refuse();
    }
  }

  claim(
    id: string,
    url: URL,
    method: string,
    invocation: CodecInvocation<unknown, unknown>,
    requester: CodecScope,
    signal: AbortSignal,
    protect: (value: string) => void,
    rewritten: () => void,
    redirect: "follow" | "error" | "manual" = "error",
    confirmSnapshot?: (binding?: WorkspaceBinding) => Promise<void>,
    headers?: RequestInit["headers"],
    workspaceRefused?: WorkspaceRefusal,
  ): KernelNetCredential | undefined {
    const ref = invocation.resolveHandle(id, requester);
    if (!(ref instanceof ConfigReference)) return;
    if (!invocation.releaseHandle(id, requester)) return refuse();
    this.validate(ref.declaration);
    if (credentialPlacementKey(ref.declaration) !== ref.key) return refuse();
    checkedPath(url);
    if (requester.revision !== this.options.revision || requester.orgId !== ref.org)
      return refuse();
    const d = ref.declaration;
    // The issued origin came from the profile. Fixed origins still need network permission.
    const workspaceOrigin =
      d.destination.kind === "vendor-region" &&
      d.destination.profile === "bailian-v1" &&
      !Object.values(BAILIAN_REGION_PROFILE.shared).some((origin) => origin === ref.origin);
    this.assertClaimRequest(ref, url, method, redirect, headers, workspaceOrigin, workspaceRefused);
    // The request may run for its operation's budget from the claim, within the invocation's
    // deadline (the reference's own expiry only bounded when it could be claimed).
    const ends = Math.min(
      invocation.deadline,
      this.now() + CREDENTIAL_REQUEST_BUDGET_MS[ref.declaration.operation],
    );
    // The request's signal, the invocation and the revision bound this credential's use and
    // outlive the claim. Nothing composes over them (plan 2.7a-4): guard checks them, the exchange
    // runs under a linked signal detached when it returns, and resolve() hands them to the request
    // as sources it follows until it ends.
    const bounds = [signal, invocation.signal, this.options.retired];
    const remaining = () => Math.max(0, Math.floor(ends - this.now()));
    const guard = async () => {
      invocation.remainingMs();
      if (this.now() >= ends) return refuse();
      for (const bound of bounds) bound.throwIfAborted();
      const lease = await this.authorize(ref.config, ref.org, ref.declaration);
      invocation.remainingMs();
      if (this.now() >= ends || ref.generation !== lease.generation) return refuse();
      for (const bound of [...bounds, lease.signal]) bound.throwIfAborted();
      return { lease: lease.signal };
    };
    return {
      origin: ref.origin,
      ...(workspaceOrigin && { workspaceOrigin: true as const }),
      ...(ref.org === undefined && { platformListing: true as const }),
      authorityKey: ref.key,
      placement: ref.declaration.placement,
      rewritten,
      resolve: async () => {
        const { lease } = await guard();
        let value: string;
        let additional: string[] | undefined;
        if (ref.declaration.scheme === "credential-exchange") {
          const live = linkSignals([...bounds, lease]);
          live.deadline(remaining());
          try {
            const exchanged = await this.exchange(
              ref,
              ref.declaration.exchange,
              live.signal,
              lease,
              protect,
            );
            value = exchanged.token;
            additional = exchanged.sources;
          } finally {
            live.dispose();
          }
        } else {
          value = ref.endpoint
            ? (selectedModelKey(ref.config.config, ref.declaration.field, ref.endpoint) ?? refuse())
            : this.read(ref.config.config, ref.declaration.field);
        }
        if (workspaceOrigin) {
          if (!confirmSnapshot || !workspaceRefused) return refuse();
          await confirmSnapshot({ epoch: "sameEpoch", refused: workspaceRefused });
        } else if (inheritedOrgModel(ref.config)) {
          if (!confirmSnapshot) return refuse();
          await confirmSnapshot();
        }
        const final = await guard();
        protect(value);
        return {
          value,
          authoritySignal: final.lease,
          sources: [...new Set([...bounds, lease, final.lease])],
          timeoutMs: remaining(),
          ...(additional && { additional }),
        };
      },
    };
  }

  private read(config: unknown, path: string): string {
    this.level(path);
    const value = getPath(config, path);
    if (typeof value !== "string" || value.length === 0 || value.length > 4096) return refuse();
    return value;
  }

  private remove(key: string) {
    this.cache.get(key)?.dispose();
    this.cache.delete(key);
  }

  private async exchange(
    ref: ConfigReference,
    exchange: Exchange,
    signal: AbortSignal,
    lease: AbortSignal,
    protect: (value: string) => void,
  ) {
    const url = ref.exchangeUrl;
    if (!url || ref.org === undefined || !(await this.options.network(url, ref.org)))
      return refuse();
    signal.throwIfAborted();
    const payload: Record<string, string> = Object.create(null);
    const sources: string[] = [];
    for (const { name, configField } of exchange.fields) {
      const value = this.read(ref.config.config, configField);
      payload[name] = value;
      if (this.fields.get(configField)) {
        sources.push(value);
        protect(value);
      }
    }
    const fingerprint = isolatedConfigFingerprint(
      ref.org,
      JSON.stringify([ref.config.source, url.href, payload, ref.config.config]),
    );
    // Keep one config fingerprint per org, revision and reviewed operation.
    const key = JSON.stringify([
      ref.org,
      this.options.revision,
      ref.declaration.operation,
      ref.key,
    ]);
    const cached = this.cache.get(key);
    if (
      cached &&
      cached.fingerprint === fingerprint &&
      cached.generation === ref.generation &&
      cached.expires > this.now() &&
      !cached.signal.aborted
    )
      return { token: cached.token, sources };
    this.remove(key);
    const flight = JSON.stringify([key, fingerprint, ref.generation]);
    const token = await this.joinExchange(flight, signal, lease, (shared) =>
      this.fetchToken(ref, exchange, url, payload, shared, lease, key, fingerprint),
    );
    return { token, sources };
  }

  private async joinExchange(
    key: string,
    caller: AbortSignal,
    lease: AbortSignal,
    fetchToken: (signal: AbortSignal) => Promise<string>,
  ): Promise<string> {
    caller.throwIfAborted();
    let pending = this.pending.get(key);
    if (!pending || pending.stop.signal.aborted) {
      if (this.pending.size >= MAX_CACHE_ENTRIES) throw new IsolatedRpcError("overloaded");
      const stop = new AbortController();
      // abort-any(rare): once per token exchange cache miss
      const shared = AbortSignal.any([stop.signal, lease, this.options.retired]);
      const created: PendingExchange = {
        stop,
        waiters: 0,
        result: Promise.resolve()
          .then(() => fetchToken(shared))
          .finally(() => {
            if (this.pending.get(key) === created) this.pending.delete(key);
          }),
      };
      this.pending.set(key, created);
      pending = created;
    }
    pending.waiters++;
    let abort = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(caller.reason);
      caller.addEventListener("abort", abort, { once: true });
    });
    try {
      const result = await Promise.race([pending.result, cancelled]);
      caller.throwIfAborted();
      return result;
    } finally {
      caller.removeEventListener("abort", abort);
      if (--pending.waiters === 0 && this.pending.get(key) === pending) {
        this.pending.delete(key);
        pending.stop.abort(new IsolatedRpcError("cancelled"));
      }
    }
  }

  private async fetchToken(
    ref: ConfigReference,
    exchange: Exchange,
    url: URL,
    payload: Record<string, string>,
    signal: AbortSignal,
    lease: AbortSignal,
    key: string,
    fingerprint: string,
  ): Promise<string> {
    signal.throwIfAborted();
    if (ref.org === undefined) return refuse();
    const response = await this.options.fetch(
      url.href,
      {
        method: "POST",
        redirect: "error",
        body: JSON.stringify(payload),
        headers: { "content-type": "application/json" },
        signal,
      },
      { orgId: ref.org },
      undefined,
      undefined,
      lease,
    );
    const result = await responseJson(response, signal);
    if (exchange.successCodePath && jsonField(result, exchange.successCodePath) !== 0)
      return refuse();
    const token = jsonField(result, exchange.tokenPath);
    const seconds = jsonField(result, exchange.expiresInPath);
    if (
      typeof token !== "string" ||
      typeof seconds !== "number" ||
      !Number.isFinite(seconds) ||
      seconds <= 0
    )
      return refuse();
    bearerValue(token);
    const ttl = Math.min(seconds * 1000, 24 * 60 * 60 * 1000) - TTL_MARGIN_MS;
    signal.throwIfAborted();
    if (ttl > 0) {
      this.remove(key);
      if (this.cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.remove(oldest);
      }
      const evict = () => this.remove(key);
      lease.addEventListener("abort", evict, { once: true });
      this.cache.set(key, {
        token,
        fingerprint,
        generation: ref.generation,
        expires: this.now() + ttl,
        signal: lease,
        dispose: () => lease.removeEventListener("abort", evict),
      });
    }
    return token;
  }
}
