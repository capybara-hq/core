import type { DeviceStream } from "@capybara-hq/plugin-sdk";
import { DEVICE_PROVIDER_EXTENSION_POINT, type DeviceProvider } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import {
  type DeviceHostMethod,
  deviceCallArgs,
} from "../extensions/isolated/codecs/device-arguments.js";
import {
  type DeviceCall,
  describeDeviceProvider,
  parseDeviceCall,
} from "../extensions/isolated/codecs/device-provider.js";
import { isIsolatedPoint, isolatedRevisionOf } from "../extensions/isolated/cold-start.js";
import { inProcessDocker, withDockerRow } from "../extensions/isolated/device-docker-host.js";
import { type ExtensionPointEntry, ExtensionRegistry } from "../extensions/registry.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { currentScope } from "../infra/database/org-scope.js";
import { authorityGrant } from "./device-call-authority.js";
import { DockerAllocations } from "./docker-allocations.js";
import { dockerServicesReleased } from "./docker-service-release.js";
import type { DeviceCallScope } from "./isolated-device-seam.js";
import type { BoundDeviceCall } from "./provider-dispatch.js";
import { AGENT_DIGEST as agentDigest } from "./provider-transports/agent-digest.js";
import { dockerServiceMethods } from "./provider-transports/docker.js";
import { WORKER_METHODS } from "./provider-transports/local.js";
import { isStreamBinding } from "./stream-binding.js";

// Loading revision.ts while the provider registry initializes would cycle through
// permission publication and DeviceProviders. Load it only on an isolated invocation.
async function invokeIsolatedDevice(
  ...args: Parameters<typeof import("../extensions/isolated/revision.js").invokeIsolatedDevice>
) {
  const revision = await import("../extensions/isolated/revision.js");
  return revision.invokeIsolatedDevice(...args);
}

function requireHost(ok: unknown): asserts ok {
  if (!ok) throw new Error("Docker device authority unavailable");
}

// The marker belongs to this exact host-created request. It cannot be encoded by a plugin.
const skillsWrites = new WeakSet<object>();
export function takeSkillsPreparation(request: object) {
  return skillsWrites.delete(request);
}
export function skillsPreparation<T extends object>(request: T): T {
  skillsWrites.add(request);
  return request;
}

@Injectable()
export class DockerDispatch {
  constructor(
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(DockerAllocations) private readonly allocations: DockerAllocations,
  ) {}

  facade(entry: ExtensionPointEntry) {
    const point = entry.impl as DeviceProvider;
    const { inflight } = entry;
    const plugin = "device-docker";
    const current = this.registry.servingDeviceInstance(entry);
    const descriptor = describeDeviceProvider(plugin, point);
    const isolated = isIsolatedPoint(point);
    const revision = isolatedRevisionOf(point) ?? current?.revisionKey;
    const grant = async () =>
      !!current &&
      current.isolated === isolated &&
      this.registry.servingDeviceInstance(entry) === current &&
      (await current.confirmDockerProvider()) &&
      this.registry.servingDeviceInstance(entry) === current;
    const noIsolation = async () =>
      !isolated && !this.config.get().extensionHost.isolation && (await grant());
    return (scope?: DeviceCallScope): DeviceProvider => {
      const impl: Record<string, unknown> = { declarations: descriptor.declarations };
      for (const name of descriptor.methods) {
        if (dockerServiceMethods.has(name) && !dockerServicesReleased(entry.version, agentDigest))
          continue;
        if (name === "report" && !isolated) {
          impl.report = async (...[device, signal]: Parameters<DeviceProvider["report"]>) => {
            requireHost(current && (await noIsolation()));
            // abort-any(short): one report on the serving revision.
            return inflight.run(AbortSignal.any([signal, current.signal]), async (active) => {
              active.throwIfAborted();
              requireHost(this.registry.servingDeviceInstance(entry) === current);
              return point.report(device, active);
            });
          };
          continue;
        }
        const method = name as DeviceHostMethod;
        impl[name] = async (...positional: unknown[]) => {
          requireHost(scope && scope.deviceId === scope.lease.deviceId && current && revision);
          const auth = authorityGrant(scope.authority);
          const org = currentScope();
          requireHost(auth && org?.kind === "org");
          if (!isolated && this.config.get().extensionHost.isolation)
            throw new Error("isolation_unavailable");
          const { args, signal } = deviceCallArgs(method, positional);
          const call = parseDeviceCall(
            { method, args },
            { descriptor, maxWriteBytes: 6 * 1024 * 1024 },
          ) as Extract<DeviceCall, { method: DeviceHostMethod }>;
          const { lease, deviceId } = scope;
          const narrow = auth.narrow;
          const owner = narrow?.methods.includes(method) ? narrow : undefined;
          if (narrow && !owner) requireHost(WORKER_METHODS.some((m) => m === method));
          if (owner)
            requireHost(
              owner.orgId === org.orgId &&
                owner.deviceId === deviceId &&
                owner.provider === plugin &&
                method === "backgroundStatus" &&
                call.method === "backgroundStatus" &&
                owner.tag === call.args.tag,
            );
          const principal = owner?.owner ?? auth.base;
          const skillsSync = method === "writeFile" && skillsWrites.delete(positional[1] as object);
          const stream = method === "openStream" ? scope.stream : undefined;
          if (method === "openStream") requireHost(isStreamBinding(stream));
          const deadline =
            stream?.expiresAt ??
            performance.now() + (call.method === "exec" ? call.args.req.timeoutMs + 30000 : 60000);
          const dispatch = async (active: AbortSignal) => {
            const check = async () => {
              active.throwIfAborted();
              requireHost(
                performance.now() < deadline &&
                  (await grant()) &&
                  (!owner || (await owner.live())) &&
                  (await lease.renew()),
              );
              active.throwIfAborted();
            };
            await check();
            const base = {
              orgId: org.orgId,
              provider: plugin,
              revision,
              method,
              point: DEVICE_PROVIDER_EXTENSION_POINT,
              deviceId,
              principal,
              signal: active,
              check,
              holder: lease.token,
              ...(stream && { stream }),
              parentDeadline: deadline,
              dispose: () => {},
              ...(lease.kind === "exclusive" && { exclusive: true as const }),
            } as const;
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
              isolated,
              skillsSync,
            );
            if (!prepared) return;
            const { deps, binding } = prepared;
            const bound: BoundDeviceCall = { ...base, ...binding };
            const result = isolated
              ? await withDockerRow(bound, deps, () => invokeIsolatedDevice(point, bound, call))
              : await inProcessDocker(deps, bound, call, noIsolation);
            try {
              await check();
              await prepared.finish();
            } catch (error) {
              if (stream) (result as DeviceStream).close("failed");
              throw error;
            }
            return result === null &&
              [
                "destroy",
                "destroyByName",
                "destroyFileSystem",
                "destroyFileSystemByName",
                "suspend",
                "stopService",
                "writeFile",
              ].includes(method)
              ? undefined
              : result;
          };
          // abort-any(short): one lease, held through stream close for viewer calls.
          const lifetime = AbortSignal.any([signal, lease.signal, current.signal]);
          if (!stream) return inflight.run(lifetime, dispatch);
          const entry = inflight.enter(lifetime);
          try {
            const opened = (await dispatch(entry.signal)) as DeviceStream;
            void opened.closed.then(
              () => entry.leave(),
              () => entry.leave(),
            );
            return opened;
          } catch (error) {
            entry.leave();
            throw error;
          }
        };
      }
      return impl as unknown as DeviceProvider;
    };
  }
}
