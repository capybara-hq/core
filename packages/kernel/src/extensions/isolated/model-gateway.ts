import { isDeepStrictEqual } from "node:util";
import {
  type CredentialPlacementDeclaration,
  credentialPlacementKey,
} from "@capybara-hq/plugin-sdk";
import type { z } from "zod";
import type { KernelNetCredential } from "../../ctx/net.js";
import { currentScope } from "../../infra/database/org-scope.js";
import {
  childSetsAuthority,
  type ModelRoute,
  matchesModelDeclaration,
  modelBinding,
  modelConsentKey,
  modelIds,
} from "../../net/model-routes.js";
import { bindPlatformRoute, type PlatformTransport } from "../../net/platform-routes.js";
import { type ModelCredentialConfig, modelEndpoint, modelKeyPresent } from "./model-credentials.js";
import { IsolatedRpcError } from "./rpc-frame.js";

/** Host-only, one instance per stream. Ambiguous callbacks cannot establish attribution. */
export class ModelRouteEvidence {
  private request?: AbortSignal;
  private ambiguous = false;
  private valid?: () => boolean;

  enter(method: string, signal: AbortSignal) {
    if (method === "broker.net.fetch") {
      if (this.request) this.invalidate();
      else this.request = signal;
      return;
    }
    // Staging one body is not another request. The child also discards its
    // upload handle after a refused fetch, even if the host already took it.
    if (method === "broker.net.upload" || method === "broker.net.chunk") {
      if (this.request) this.invalidate();
      return;
    }
    if (method === "broker.net.discard" && this.valid) return;
    if (
      !["broker.model.input", "broker.log.info", "broker.log.warn", "broker.log.error"].includes(
        method,
      )
    )
      this.invalidate();
  }
  invalidate() {
    this.ambiguous = true;
  }
  denied(current: () => boolean) {
    if (!this.ambiguous && this.request && !this.request.aborted && current()) this.valid = current;
  }
  confirmed() {
    try {
      return !this.ambiguous && !this.request?.aborted && this.valid?.() === true;
    } catch {
      // Unavailable authority at settlement cannot establish a denial.
      return false;
    }
  }
}

/** A non-routable SDK base. Only a verified model invocation can redeem this marker. */
const marker = "https://model-route.invalid";
interface Host {
  route: ModelRoute;
  schema?: z.ZodTypeAny | undefined;
  declarations: readonly CredentialPlacementDeclaration[];
  read(): unknown;
  origin(): string | undefined;
  send: PlatformTransport;
  generation(): number | undefined;
  grant(key: string, missing?: (current: () => boolean) => void): Promise<AbortSignal>;
  warn(org: string, reason: string): void;
}
export type ModelGateway = ReturnType<typeof createModelGateway>;

/** No model id, alias, origin or credential from a child chooses a private destination. */
export function createModelGateway(host: Host) {
  const { route } = host;
  function project(config: Record<string, unknown>) {
    const origin = host.origin();
    if (!origin) return config;
    const hide = (value: unknown) => {
      if (typeof value !== "string") return value;
      try {
        return new URL(value).origin === origin ? marker : value;
      } catch {
        return marker;
      }
    };
    if (route.field === "endpoints" && Array.isArray(config.endpoints))
      return {
        ...config,
        endpoints: config.endpoints.map((e) => ({ ...e, baseUrl: hide(e.baseUrl) })),
      };
    if (route.field === "baseUrl" && config.baseUrl !== undefined)
      return { ...config, baseUrl: hide(config.baseUrl) };
    return config;
  }
  function destination(call: ModelCredentialConfig) {
    const config = call.config as Record<string, unknown> | undefined;
    const selected = route.field === "endpoints" ? modelEndpoint(call, route.field) : undefined;
    return { value: selected?.baseUrl ?? config?.baseUrl, endpoint: selected?.name };
  }
  function privateTarget(call: ModelCredentialConfig) {
    const origin = host.origin();
    if (!origin || (route.field === "endpoints" && !("model" in call))) return false;
    const { value } = destination(call);
    return typeof value === "string" && new URL(value).origin === origin;
  }
  async function beforeIssue(
    call: ModelCredentialConfig,
    id: unknown,
    confirm: () => Promise<void>,
  ) {
    if (!privateTarget(call)) return;
    const d = host.declarations.find((item) => item.id === id);
    if (!d || !matchesModelDeclaration(route, d) || d.operation !== call.operation)
      throw new Error(route.error);
    // The declared prefix only names the placement; no request path is derived from it here.
    const target = open(call, d.pathPrefix, () => d);
    await target.checkConsent(confirm);
  }
  function select(call: ModelCredentialConfig, url: URL, verb: string) {
    const origin = host.origin();
    if (url.origin !== marker) {
      if ((origin && url.origin === origin) || privateTarget(call)) return refuse("direct");
      return;
    }
    const path = url.pathname + url.search;
    if (url.href !== marker + path) return refuse("snapshot");
    return open(call, path, () => {
      // The table matches the exact request path; the declaration must name the matched row.
      const ids = modelIds(route, call);
      const policy = route.policy(call.operation, path, "", verb, ids);
      if (!policy) return;
      return host.declarations.find(
        (d) =>
          matchesModelDeclaration(route, d) &&
          d.operation === call.operation &&
          d.method === verb &&
          d.pathPrefix === policy.declared,
      );
    });
  }
  function refuse(reason: string): never {
    const scope = currentScope();
    if (scope?.kind === "org") host.warn(scope.orgId, reason);
    throw new Error(route.error);
  }
  function open(
    call: ModelCredentialConfig,
    pathname: string,
    pick: () => CredentialPlacementDeclaration | undefined,
  ) {
    const origin = host.origin();
    const scope = currentScope();
    const org = scope?.kind === "org" ? scope.orgId : undefined;
    function deny(reason: string): never {
      if (org) host.warn(org, reason);
      throw new Error(route.error);
    }
    if (!origin || !org || call.scope !== "org" || call.orgId !== org || call.source !== "platform")
      return deny("source");
    if (!isDeepStrictEqual(call.config, host.read())) return deny("snapshot");
    const declaration = pick();
    if (!declaration) return deny("operation");
    const key = credentialPlacementKey(declaration);
    const config = call.config as Record<string, unknown>;
    const { value, endpoint } = destination(call);
    const binding = modelBinding(origin, value, endpoint);
    if (!binding) return deny("binding");
    const keyless =
      endpoint !== undefined && !modelKeyPresent(host.schema, config, route.model.key, endpoint);
    const generation = host.generation();
    if (generation === undefined) return deny("generation");
    const target = new URL(binding.prefix + pathname, origin);
    const operation = call.operation;
    const method = pathname;
    const ids = modelIds(route, call);
    const current = () =>
      host.generation() === generation &&
      isDeepStrictEqual(host.read(), call.config) &&
      host.origin() === origin;
    return {
      url: target,
      async checkConsent(confirm: () => Promise<void>) {
        try {
          const signal = await host.grant(modelConsentKey(route, binding));
          await confirm();
          if (signal.aborted || !current()) throw new Error(route.error);
        } catch {
          return deny("consent");
        }
      },
      async send(
        init: RequestInit,
        placed: KernelNetCredential | undefined,
        confirm: () => Promise<void>,
        authority: AbortSignal | undefined,
        idleTimeoutMs?: number,
        evidence?: ModelRouteEvidence,
      ) {
        if (
          keyless
            ? placed !== undefined
            : !placed ||
              placed.authorityKey !== key ||
              placed.origin !== origin ||
              !isDeepStrictEqual(placed.placement, route.model.placement)
        )
          return deny("placement");
        // Authorization, Cookie and X-Api-Key are the host's alone, on keyless calls too.
        if (childSetsAuthority(init.headers)) return deny("headers");
        const sources: AbortSignal[] = [];
        const privateValues: string[] = binding.prefix ? [binding.prefix] : [];
        let reason = "consent";
        // Construct the private binding for this request only. Never store it in a codec handle.
        const bound = bindPlatformRoute(
          route,
          () => (current() ? call.config : undefined),
          host.send,
        );
        const credential: KernelNetCredential = {
          origin,
          placement: route.model.placement,
          authorityKey: key,
          rewritten: () => placed?.rewritten?.(),
          async resolve() {
            reason = "snapshot";
            const resolved = await placed?.resolve();
            await confirm();
            if (!current() || sources.some((s) => s.aborted)) throw new Error(route.error);
            reason = "dispatch";
            return {
              ...resolved,
              value: resolved?.value ?? "",
              sources: [...sources, ...(resolved?.sources ?? [])],
              additional: [...privateValues, ...(resolved?.additional ?? [])],
            };
          },
        };
        try {
          return await bound(
            {
              origin,
              org,
              operation,
              method,
              credential: "",
              model: { binding, ids, credential, authority, keyless },
              init,
              ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
            },
            async (consent) => {
              const placement = await host.grant(key);
              placement.throwIfAborted();
              sources.push(placement);
              const record =
                keyless && call.operation === "model-provider.stream" && evidence
                  ? (missing: () => boolean) =>
                      evidence.denied(
                        () =>
                          current() &&
                          !init.signal?.aborted &&
                          !authority?.aborted &&
                          !placement.aborted &&
                          missing(),
                      )
                  : undefined;
              const approved = await host.grant(consent, record);
              approved.throwIfAborted();
              sources.push(approved);
              reason = "snapshot";
              await confirm();
              if (!current()) throw new Error(route.error);
              reason = "transport";
            },
            privateValues,
          );
        } catch {
          return deny(reason);
        }
      },
    };
  }
  return {
    project,
    select,
    beforeIssue,
    async guard<T>(call: ModelCredentialConfig, requested: unknown, run: () => Promise<T>) {
      let privateCall = false;
      try {
        privateCall = privateTarget(call);
        if (!privateCall && typeof requested === "string") {
          const origin = new URL(requested).origin;
          privateCall = origin === marker || origin === host.origin();
        }
      } catch {
        privateCall = true;
      }
      if (!privateCall) return run();
      try {
        return await run();
      } catch {
        const scope = currentScope();
        if (scope?.kind === "org" && call.scope === "org" && scope.orgId === call.orgId)
          host.warn(scope.orgId, "refused");
        throw new IsolatedRpcError("refused");
      }
    },
  };
}
