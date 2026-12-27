import type {
  DeviceProvider,
  DeviceRef,
  DeviceReport,
  ExtensionManifest,
  LowerCeiling,
  MachineConsent,
} from "@capybara-hq/plugin-sdk";
import type { KernelExtensionContext } from "../../ctx/create-ctx.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import type { ExecCredentials } from "../../sandbox/provider-transports/credentials.js";
import { isStreamBinding } from "../../sandbox/stream-binding.js";
import { assertIsolatedSection, isolatedDeploymentSchema } from "./admission.js";
import type { ChildCallback } from "./child-protocol.js";
import {
  type DeviceHostMethod,
  invokeDeviceMethod,
  sandboxNameOf,
} from "./codecs/device-arguments.js";
import { type DeviceCall, deviceProviderCodec } from "./codecs/device-provider.js";
import { isIsolatedPoint } from "./cold-start.js";
import { DeviceStreamHold } from "./device-provider-stream.js";
import type { IsolatedLanes } from "./lanes.js";
import { isolatedModelLanes } from "./model-lane.js";
import { IsolatedDbCredential, refusalWarnings } from "./pg-credential.js";
import { resolveUpstreamTarget } from "./pg-upstream-target.js";
import { bindCallback } from "./revision/bind.js";
import { childSocketUrl, verifyDatabase } from "./revision/database.js";
import {
  registeredCallbacks,
  validateDeviceRegistration,
  validateRegisteredDescriptors,
} from "./revision/registration.js";
import {
  bindModelProviderRevision,
  createPushBroker,
  createRedactChildText,
  createRevisionBroker,
  createRevisionLanes,
} from "./revision/setup.js";
import { type FixtureIO, fixtureCalls, type RevisionOptions } from "./revision/types.js";
import { IsolatedRpcError } from "./rpc.js";

export { deviceProviderRoles, deviceWriteLimit } from "./revision/device.js";
export { gatewayReopenDelay, MAX_GATEWAY_GRANT_REOPENS } from "./revision/gateway.js";
export {
  type RegistrationReport,
  registeredCallbacks,
  schemaPathLabel,
} from "./revision/registration.js";
export { routeScopeOf } from "./revision/types.js";

/** A manifest whose setup only installs reviewed kernel adapters and whose dispose closes its lanes. */
export async function isolatedRevision(options: RevisionOptions): Promise<ExtensionManifest> {
  if (Boolean(options.deploymentOnly) !== Boolean(options.storageAdmission))
    throw new IsolatedRpcError("refused");
  assertIsolatedSection(options.section, options.grant);
  // a model provider binds to the reviewed archive, never to a child descriptor or a test pin
  const model = isolatedModelLanes(
    options.section,
    options.manifest,
    options.reviewed,
    options.roles,
  );
  const { identity, section, manifest } = options;
  const deviceRegistration = validateDeviceRegistration(options);
  // a configuration that would reach PostgreSQL without verified TLS refuses the start here
  const upstream = await resolveUpstreamTarget({
    url: identity.url,
    socket: options.postgresSocket,
    allowInsecureLoopback: options.allowInsecureLoopback ?? false,
  });
  await verifyDatabase(options, upstream);
  options.profile?.assertFresh();
  const database = new URL(identity.url);
  // The password stays in the host: the gate logs in upstream with it, the child gets tokens.
  const childUrl = childSocketUrl(identity.url, upstream.port);
  const databaseSecrets = [identity.url, database.password, decodeURIComponent(database.password)];
  const deployment = section.configSchemas?.deployment;
  const config =
    deployment === undefined
      ? undefined
      : {
          deployment: isolatedDeploymentSchema(deployment),
        };
  // one limiter per revision, shared by its lanes' gates
  const gateRefusal = options.onPgUpstreamRefusal && refusalWarnings(options.onPgUpstreamRefusal);
  let lanes: IsolatedLanes | undefined;
  let gateCredential: IsolatedDbCredential | undefined;
  return {
    ...manifest,
    ...(config && { config }),
    async setup(base) {
      const ctx = base as KernelExtensionContext;
      const credential = new IsolatedDbCredential(identity.login, identity, options.credentials);
      gateCredential = credential;
      const pushBroker = createPushBroker(options, ctx, config?.deployment);
      const redactChildText = createRedactChildText(databaseSecrets, config?.deployment);
      const broker = createRevisionBroker(
        options,
        ctx,
        config?.deployment,
        pushBroker,
        redactChildText,
      );
      const instance = createRevisionLanes({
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
      });
      lanes = instance;
      options.onLanes?.(instance);
      ctx.ledger.add({
        kind: "isolated.lanes",
        key: manifest.name,
        dispose: () => instance.close().finally(() => credential.close()),
      });
      credential.open();
      const callbacks = await instance.register();
      const bindDescriptor = (descriptor: ChildCallback) =>
        bindCallback(
          ctx,
          instance,
          descriptor,
          options.effective,
          options.authorize,
          options.roles,
          options.quota,
          options.observer,
          {
            manifest,
            revision: options.revision,
            pushBroker,
            readOrgAdmissionPolicy: options.readOrgAdmissionPolicy,
            webFetchMaxChars: options.webFetchMaxChars,
            codecSinkBudget: options.codecSinkBudget,
            policyInputBudget: options.policyInputBudget,
            deviceEngines: options.deviceEngines,
            network: options.broker.network,
            storageGate: options.storageGate,
            storageAdmission: options.storageAdmission,
            deploymentSchema: config?.deployment,
          },
        );
      if (model) {
        await bindModelProviderRevision(options, ctx, model, callbacks, instance, bindDescriptor);
        return;
      }
      const descriptors = registeredCallbacks(
        callbacks,
        manifest.permissions?.tools ?? [],
        {
          refused: (descriptor, rule) =>
            ctx.log.warn("Isolated extension registration refused", {
              plugin: manifest.name,
              descriptor,
              rule,
            }),
        },
        manifest.permissions?.http ?? [],
        manifest.permissions?.policyHooks ?? [],
      );
      validateRegisteredDescriptors(descriptors, manifest, section, deviceRegistration);
      // Even queue definitions and bus subscriptions stay behind the publication decision.
      await options.beforeBind?.(
        instance,
        descriptors.some((d) => d.kind === "hook.policy"),
      );
      for (const descriptor of descriptors) await bindDescriptor(descriptor);
    },
    async dispose() {
      try {
        await lanes?.close();
      } finally {
        gateCredential?.close();
      }
    },
  };
}

function assertDeviceCallAllowed(
  point: DeviceProvider,
  bound: BoundDeviceCall,
  call: Extract<DeviceCall, { method: DeviceHostMethod }>,
  io: FixtureIO | undefined,
): void {
  const ambient = currentScope();
  const args = call.args as Record<string, unknown>;
  const device = args.device as DeviceRef | undefined;
  const handle = (args.h ?? device?.handle) as { id?: unknown } | null | undefined;
  const name = sandboxNameOf(call);
  if (
    !isIsolatedPoint(point) ||
    !Number.isFinite(bound.parentDeadline) ||
    bound.parentDeadline <= performance.now() ||
    bound.point !== deviceProviderCodec.point ||
    bound.method !== call.method ||
    !bound.holder ||
    !bound.generation
  )
    throw new IsolatedRpcError("refused");
  if (device && (bound.deviceId !== device.deviceId || bound.orgId !== device.orgId))
    throw new IsolatedRpcError("refused");
  if (handle && bound.instanceId !== handle.id) throw new IsolatedRpcError("refused");
  if (name !== undefined && name !== `cap-device-${bound.deviceId}`)
    throw new IsolatedRpcError("refused");
  if (call.method !== "report" && !io && bound.provider === "device-local")
    throw new IsolatedRpcError("refused");
  if (call.method === "lowerCeiling" && !io?.ceiling) throw new IsolatedRpcError("refused");
  if (ambient?.kind !== "org" || ambient.orgId !== bound.orgId || bound.signal.aborted)
    throw new IsolatedRpcError("refused");
}

/** The one host entry for an isolated device provider call. The caller supplies the bound
 * kernel authority. Device-local also requires the captured gateway route for broker work. */
export async function invokeIsolatedDevice(
  point: DeviceProvider,
  bound: BoundDeviceCall,
  call: Extract<DeviceCall, { method: DeviceHostMethod }>,
  io?: FixtureIO,
  credentials?: ExecCredentials,
) {
  const link = linkSignals([bound.signal]);
  // a bound stream carries its own byte cap; an unbound one keeps the unary life below
  const boundStream = isStreamBinding(bound.stream) ? bound.stream : undefined;
  const hold =
    call.method === "openStream"
      ? new DeviceStreamHold(undefined, boundStream?.maxBytes)
      : undefined;
  try {
    assertDeviceCallAllowed(point, bound, call, io);
    fixtureCalls.set(link.signal, { bound, io, credentials, ...(hold && { hold }) });
    const value = await invokeDeviceMethod(point, call, link.signal);
    // A stream keeps the caller's link and binding: its close ends them.
    if (hold && value !== hold.stream) throw new IsolatedRpcError("refused");
    return value;
  } catch (error) {
    hold?.close("failed");
    throw error;
  } finally {
    fixtureCalls.delete(link.signal);
    const end = () => {
      link.abort();
      bound.dispose();
    };
    if (hold) hold.release(end);
    else end();
  }
}

export function invokeDeviceFixture(
  point: DeviceProvider,
  bound: BoundDeviceCall,
  device: DeviceRef,
): Promise<DeviceReport>;
export function invokeDeviceFixture(
  point: DeviceProvider,
  bound: BoundDeviceCall,
  device: DeviceRef,
  reduction: { lower: LowerCeiling; io: FixtureIO },
): Promise<MachineConsent>;
export function invokeDeviceFixture(
  point: DeviceProvider,
  bound: BoundDeviceCall,
  device: DeviceRef,
  reduction?: { lower: LowerCeiling; io: FixtureIO },
): Promise<DeviceReport | MachineConsent>;
export function invokeDeviceFixture(
  point: DeviceProvider,
  bound: BoundDeviceCall,
  device: DeviceRef,
  reduction?: { lower: LowerCeiling; io: FixtureIO },
): Promise<unknown> {
  if (bound.method === "report" && !reduction)
    return invokeIsolatedDevice(point, bound, { method: "report", args: { device } } as never);
  if (bound.method === "lowerCeiling" && reduction)
    return invokeIsolatedDevice(
      point,
      bound,
      { method: "lowerCeiling", args: { device, lower: reduction.lower } } as never,
      reduction.io,
    );
  bound.dispose();
  return Promise.reject(new IsolatedRpcError("refused"));
}
