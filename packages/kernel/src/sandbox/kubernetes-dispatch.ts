import {
  DEFAULT_SANDBOX_ROOTS,
  DEVICE_PROVIDER_EXTENSION_POINT,
  type DeviceProvider,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import {
  type DeviceHostMethod,
  deviceCallArgs,
  sandboxNameOf,
} from "../extensions/isolated/codecs/device-arguments.js";
import {
  type DeviceCall,
  describeDeviceProvider,
  parseDeviceCall,
} from "../extensions/isolated/codecs/device-provider.js";
import { isolatedRevisionOf, kubernetesImagesOf } from "../extensions/isolated/cold-start.js";
import { withKubernetesRow } from "../extensions/isolated/device-kubernetes-host.js";
import { type ExtensionPointEntry, ExtensionRegistry } from "../extensions/registry.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { currentScope } from "../infra/database/org-scope.js";
import { authorityGrant, WORKER_AUTHORITY } from "./device-call-authority.js";
import { takeSkillsPreparation } from "./docker-dispatch.js";
import type { DeviceCallScope } from "./isolated-device-seam.js";
import { KubernetesAllocations } from "./kubernetes-allocations.js";
import { narrowAllows } from "./narrow-device-call.js";
import { WORKER_METHODS } from "./provider-transports/local.js";

const provider = "device-kubernetes";
function requireBinding(ok: unknown): asserts ok {
  if (!ok) throw new Error("Kubernetes device authority unavailable");
}

@Injectable()
export class KubernetesDispatch {
  constructor(
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KubernetesAllocations) private readonly allocations: KubernetesAllocations,
  ) {}

  facade(entry: ExtensionPointEntry) {
    const point = entry.impl as DeviceProvider;
    const current = this.registry.servingDeviceInstance(entry);
    const revision = isolatedRevisionOf(point);
    const pins = kubernetesImagesOf(point);
    const descriptor = describeDeviceProvider(provider, point);
    return (scope?: DeviceCallScope): DeviceProvider => {
      const impl: Record<string, unknown> = { declarations: descriptor.declarations };
      for (const name of descriptor.methods) {
        const method = name as DeviceHostMethod;
        impl[name] = async (...positional: unknown[]) => {
          requireBinding(
            entry.plugin === provider &&
              current?.isolated &&
              revision &&
              pins &&
              scope &&
              !scope.stream &&
              scope.deviceId === scope.lease.deviceId &&
              scope.lease.token,
          );
          const { deviceId, lease } = scope;
          const auth = authorityGrant(scope.authority);
          const org = currentScope();
          requireBinding(auth && org?.kind === "org");
          const { args, signal } = deviceCallArgs(method, positional);
          const call = parseDeviceCall(
            { method, args },
            { descriptor, maxWriteBytes: 6 * 1024 * 1024 },
          ) as Extract<DeviceCall, { method: DeviceHostMethod }>;
          const resource = sandboxNameOf(call);
          requireBinding(resource === undefined || resource === `cap-device-${deviceId}`);
          const owner = auth.narrow?.methods.includes(method) ? auth.narrow : undefined;
          if (owner)
            requireBinding(
              owner.orgId === org.orgId &&
                narrowAllows(owner, provider, deviceId, method, call.args),
            );
          if (auth.base.kind === "worker" && !owner)
            requireBinding(
              method === "report" ||
                (scope.authority === WORKER_AUTHORITY &&
                  (method === "backgroundStatus" ||
                    method === "backgroundTail" ||
                    (call.method === "stat" &&
                      lease.kind === "exclusive" &&
                      call.args.h.networkFence &&
                      call.args.path ===
                        (call.args.h.roots ?? DEFAULT_SANDBOX_ROOTS).workspace))) ||
                WORKER_METHODS.some((m) => m === method) ||
                (call.method === "syncServiceNetwork" && call.args.snapshot.scopes.length === 0),
            );
          const skillsSync =
            method === "writeFile" && takeSkillsPreparation(positional[1] as object);
          const parentDeadline =
            performance.now() +
            (call.method === "exec"
              ? call.args.req.timeoutMs + 30000
              : call.method === "create"
                ? this.config.get().devices.kubernetes.launchWaitMs + 60000
                : 60000);
          // abort-any(short): one invocation of this serving revision under the device lease.
          const lifetime = AbortSignal.any([signal, current.signal, lease.signal]);
          return entry.inflight.run(lifetime, async (active) => {
            const check = async () => {
              active.throwIfAborted();
              requireBinding(
                this.registry.servingDeviceInstance(entry) === current &&
                  (await current.confirmKubernetesProvider()) &&
                  (!owner || (await owner.live())) &&
                  (await lease.renew()) &&
                  this.registry.servingDeviceInstance(entry) === current &&
                  performance.now() < parentDeadline,
              );
              active.throwIfAborted();
            };
            await check();
            const base = {
              orgId: org.orgId,
              provider,
              revision,
              method,
              point: DEVICE_PROVIDER_EXTENSION_POINT,
              deviceId,
              principal: owner?.owner ?? auth.base,
              signal: active,
              check,
              holder: lease.token,
              parentDeadline,
              dispose: () => {},
              ...(lease.kind === "exclusive" && { exclusive: true as const }),
            } as const;
            // Load lazily to avoid the provider registry's initialization cycle.
            const { invokeIsolatedDevice } = await import("../extensions/isolated/revision.js");
            if (call.method === "report")
              return invokeIsolatedDevice(
                point,
                {
                  ...base,
                  instanceId: call.args.device.handle?.id ?? deviceId,
                  generation: revision,
                },
                call,
              );
            const prepared = await this.allocations.prepare(
              base,
              call,
              current.config,
              pins,
              skillsSync,
            );
            if (!prepared) return;
            if (call.method === "syncServiceNetwork") {
              // No service proxy exists in v1. Only an empty snapshot can be acknowledged.
              const { service, epoch, revision, scopes } = call.args.snapshot;
              requireBinding(!scopes.length);
              await check();
              return { service, epoch, revision };
            }
            const bound = { ...base, ...prepared.binding };
            const result = await withKubernetesRow(bound, prepared.deps, () =>
              invokeIsolatedDevice(point, bound, call),
            );
            await check();
            await prepared.finish();
            return result === null &&
              [
                "destroy",
                "destroyByName",
                "destroyFileSystem",
                "destroyFileSystemByName",
                "suspend",
                "writeFile",
              ].includes(method)
              ? undefined
              : result;
          });
        };
      }
      return impl as unknown as DeviceProvider;
    };
  }
}
