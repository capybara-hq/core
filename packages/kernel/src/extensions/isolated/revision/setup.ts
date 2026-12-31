import { MODEL_PROVIDER_EXTENSION_POINT_V2 } from "@capybara-hq/plugin-sdk";
import type { z } from "zod";
import { secretValues } from "../../../config/fields.js";
import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import { pluginSchemaName } from "../../../db/plugin-schema-name.js";
import { createRedactor } from "../../../log.js";
import { packagePath } from "../../../packages/tgz.js";
import { createIsolatedBroker } from "../broker.js";
import type { ChildCallback } from "../child-protocol.js";
import {
  IdentityProbeLimiter,
  identityConfig,
  probeIdentityPolicy,
} from "../codecs/identity-source.js";
import { ConfigCredentialBroker } from "../credential-broker.js";
import { dispatchDeviceStep } from "../device-provider-broker.js";
import { type BrokerCall, IsolatedLanes } from "../lanes.js";
import { bindIsolatedModelProvider, type isolatedModelLanes } from "../model-lane.js";
import type { IsolatedDbCredential } from "../pg-credential.js";
import type { PgUpstreamRefusal, UpstreamTarget } from "../pg-upstream.js";
import { PushBroker } from "../push-broker.js";
import { IsolatedRpcError } from "../rpc.js";
import { reviewedSection } from "./database.js";
import { registeredCallbacks } from "./registration.js";
import { isolatedPoint, type RevisionOptions, readBoundedAdmissionPolicy } from "./types.js";

export function createPushBroker(
  options: RevisionOptions,
  ctx: KernelExtensionContext,
  deploymentSchema: z.ZodTypeAny | undefined,
): PushBroker | undefined {
  // abort-any(cached): built once per revision setup; lives as long as the instance
  const retired = AbortSignal.any([options.signal, ctx.signal]);
  const pushEgress = ctx.pushEgress;
  const checkPushPermission = ctx.checkPushPermission;
  if (
    !deploymentSchema ||
    !options.manifest.permissions?.pushDelivery?.length ||
    !pushEgress ||
    !checkPushPermission
  ) {
    return undefined;
  }
  const pushBroker = new PushBroker({
    revision: options.revision,
    schema: deploymentSchema,
    endpoints: options.manifest.permissions.pushDelivery,
    config: () => ctx.config,
    retired,
    authorize: checkPushPermission,
    network: (url) => options.broker.network(url),
    fetch: pushEgress.fetch,
    resetConnections: pushEgress.reset,
    rewritten: () => {
      options.observer?.credentialResponseRewrite({
        laneClass: "standard",
        mode: "deployment",
        role: "worker",
        orgId: undefined,
      });
    },
    logRewrite: () => {
      ctx.log.warn("Removed reflected push credentials from an upstream response", {
        revision: options.revision,
      });
    },
  });
  pushEgress.onConfigChange(() => pushBroker.configChanged());
  return pushBroker;
}

/**
 * Child text for a kernel log: the database and config secrets it may hold redacted. Since
 * #1880 a child never receives a config secret (its config versions are `withoutSecrets`),
 * so the config part finds nothing to redact and stays only as defence in depth.
 */
export function createRedactChildText(
  databaseSecrets: readonly string[],
  deploymentSchema: z.core.$ZodType | undefined,
): (message: string, effectiveConfig: unknown) => string {
  return (message: string, effectiveConfig: unknown): string => {
    const secrets = [
      ...databaseSecrets,
      ...(deploymentSchema ? secretValues(deploymentSchema, effectiveConfig) : []),
    ];
    if (secrets.some((value) => value.length > 0 && value.length < 4 && message.includes(value))) {
      return "[REDACTED]";
    }
    return createRedactor(secrets, 4)(message);
  };
}

export function createRevisionBroker(
  options: RevisionOptions,
  ctx: KernelExtensionContext,
  deploymentSchema: z.ZodTypeAny | undefined,
  pushBroker: PushBroker | undefined,
  redactChildText: (message: string, effectiveConfig: unknown) => string,
) {
  const { manifest } = options;
  const identityPolicy = manifest.permissions?.identityPolicy;
  const identityProbes = new IdentityProbeLimiter();
  return createIsolatedBroker({
    ...options.broker,
    modelUploadBudget: options.codecSinkBudget,
    revision: options.revision,
    ...(pushBroker && { pushBroker }),
    ctx,
    ...(identityPolicy && {
      identityProbe: (signal: AbortSignal) =>
        probeIdentityPolicy(
          ctx,
          identityPolicy,
          // the platform deployment config the kernel holds; only the probe reads its secret
          identityConfig(deploymentSchema, ctx.config, identityPolicy),
          { network: options.broker.network, limiter: identityProbes, signal },
        ),
    }),
    ...(deploymentSchema &&
      manifest.permissions?.credentialPlacements?.length && {
        credentials: new ConfigCredentialBroker({
          revision: options.revision,
          schema: deploymentSchema,
          declarations: manifest.permissions.credentialPlacements,
          // abort-any(cached): built once per revision setup (its credential broker's retirement)
          retired: AbortSignal.any([options.signal, ctx.signal]),
          authorize: (org, key) => {
            if (!ctx.scopedSecrets) throw new IsolatedRpcError("refused");
            return ctx.scopedSecrets.checkConfigReference(org, key);
          },
          authorizePlatformListing: (declaration) => {
            if (!ctx.scopedSecrets) throw new IsolatedRpcError("refused");
            return ctx.scopedSecrets.checkPlatformListing(declaration);
          },
          network: options.broker.network,
          fetch: ctx.net.fetch.bind(ctx.net),
        }),
      }),
    observer: options.observer,
    redactLog: redactChildText,
  });
}

export function createRevisionLanes(params: {
  options: RevisionOptions;
  ctx: KernelExtensionContext;
  model: ReturnType<typeof isolatedModelLanes>;
  upstream: UpstreamTarget;
  database: URL;
  childUrl: string;
  credential: IsolatedDbCredential;
  gateRefusal: ((reason: PgUpstreamRefusal) => void) | undefined;
  deviceRegistration: boolean;
  broker: ReturnType<typeof createIsolatedBroker>;
}): IsolatedLanes {
  const {
    options,
    ctx,
    model,
    upstream,
    database,
    childUrl,
    credential,
    gateRefusal,
    deviceRegistration,
    broker,
  } = params;
  const { identity, section, manifest } = options;
  return new IsolatedLanes({
    ...(model && { modelProvider: model }),
    backend: options.backend,
    profile: options.profile,
    session: options.session,
    package: options.package,
    postgres: options.deploymentOnly ? undefined : upstream,
    revision: options.revision,
    socketDir: options.socketDir,
    manifest: section.manifest,
    declaresTables: options.declaresTables === true,
    entry: packagePath(section.entry),
    configSchemas: section.configSchemas,
    credential: {
      login: identity.login,
      url: childUrl,
      database: decodeURIComponent(database.pathname.slice(1)),
      schema: pluginSchemaName(manifest.name),
      source: credential,
    },
    databaseTimeouts: options.databaseTimeouts,
    rls: options.rls,
    // abort-any(cached): built once per revision setup; lives as long as the instance
    signal: AbortSignal.any([options.signal, ctx.signal]),
    quota: options.quota,
    staged: options.staged,
    demand: options.demand,
    cleanupFault: options.cleanupFault,
    onMaskedInvokeError: (code) =>
      ctx.log.warn("Isolated invocation failed after its deadline", {
        revision: options.revision,
        originalCode: code,
      }),
    // the child's own error message, sanitized: in this warn log only, never in the caller's
    // answer, an event or an audit record (an identity source's callbacks are never reported)
    // as an extension's own log line: the bound invocation's sensitive values redacted, in
    // the org's handler-failure window, apart from the extension's own lines
    // (broker.childLogText)
    onHandlerFailed: ({ callback, invocation, message }) => {
      const childMessage = broker.childLogText(invocation, message);
      if (childMessage === undefined) return;
      ctx.log.warn("Isolated RPC handler failed", {
        revision: options.revision,
        callback,
        mode: invocation.mode,
        ...(invocation.orgId !== undefined && { orgId: invocation.orgId }),
        childMessage,
      });
    },
    onRequestBusDrop: (orgId) =>
      ctx.log.warn("Isolated request bus subscription dropped events", {
        revision: options.revision,
        ...(orgId !== undefined && { orgId }),
      }),
    ...(options.onCrash && { onCrash: options.onCrash }),
    ...(options.onStartFailure && { onStartFailure: options.onStartFailure }),
    ...(gateRefusal && { onPgUpstreamRefusal: gateRefusal }),
    observer: options.observer,
    nodeBudget: options.nodeBudget,
    // Device setup and display calls have no ticket. They must not fall through
    // to the generic broker, even if the child invents a callback name.
    broker: deviceRegistration
      ? (((method, args, scope, signal, requester) =>
          dispatchDeviceStep(method, args, scope, signal, requester, {
            plugin: manifest.name,
            revision: options.revision,
            current: options.broker.current,
          })) satisfies BrokerCall)
      : broker,
  });
}

export async function bindModelProviderRevision(
  options: RevisionOptions,
  ctx: KernelExtensionContext,
  model: NonNullable<ReturnType<typeof isolatedModelLanes>>,
  callbacks: unknown,
  instance: IsolatedLanes,
  bindDescriptor: (descriptor: ChildCallback) => Promise<void>,
): Promise<void> {
  const { section, manifest } = options;
  if (!options.codecSinkBudget || !reviewedSection(section) || !Array.isArray(callbacks))
    throw new IsolatedRpcError("refused");
  // Beside its one provider descriptor, a model provider registers setup checks only: they
  // bind through the same path as every other isolated setup check (the child's ctx.net
  // probes under the revision's grant, the setup-check timeout, no other projection).
  // Anything else reaches the provider binding, whose strict one-descriptor tuple refuses
  // it: tools, hooks and every other registration.
  const isCheck = (entry: unknown) =>
    !!entry && typeof entry === "object" && (entry as { kind?: unknown }).kind === "setup.check";
  const checks = registeredCallbacks(callbacks.filter(isCheck), [], {
    refused: (descriptor, rule) =>
      ctx.log.warn("Isolated extension registration refused", {
        plugin: manifest.name,
        descriptor,
        rule,
      }),
  });
  const reviewedModel = { section, sha512: model.sha512, grant: options.grant };
  const point = bindIsolatedModelProvider(
    reviewedModel,
    callbacks.filter((entry) => !isCheck(entry)),
    instance,
    {
      revision: options.revision,
      roles: options.roles,
      quota: options.quota,
      budget: options.codecSinkBudget,
      draining: ctx.draining,
      modelGateway: ctx.modelGateway,
      log: ctx.log,
      authorize: options.authorize,
      config: async (orgId) =>
        orgId === undefined
          ? { ok: true, config: ctx.config, source: "platform" }
          : options.effective(orgId),
      policy: (orgId, signal, deadline) =>
        readBoundedAdmissionPolicy(
          () => options.readOrgAdmissionPolicy?.(orgId) ?? Promise.resolve(undefined),
          signal,
          deadline,
          manifest.name,
          ctx.log,
          options.observer,
        ),
    },
    options.testModelLoadMember,
  );
  await options.beforeBind?.(instance, false);
  ctx.provide(MODEL_PROVIDER_EXTENSION_POINT_V2, isolatedPoint({ ...point }));
  for (const descriptor of checks) await bindDescriptor(descriptor);
}
