import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import { dockerNames } from "../../sandbox/provider-transports/docker.js";
import type { kubernetesRoute } from "../../sandbox/provider-transports/kubernetes.js";
import type { SandboxStartOptions } from "./backend.js";
import type { DeviceCall } from "./codecs/device-provider.js";
import { dockerWork } from "./device-docker-host.js";
import { kubernetesDeployment, pinnedDeviceImage } from "./docker-config.js";
import { IsolatedRpcError } from "./rpc-frame.js";

function insist(ok: unknown): asserts ok {
  if (!ok) throw new IsolatedRpcError("refused");
}

const images = z.strictObject({
  sandboxImage: pinnedDeviceImage,
  egressImage: pinnedDeviceImage,
  agentDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type KubernetesImages = Readonly<z.infer<typeof images>>;

export async function reviewedKubernetesImages(pkg: SandboxStartOptions["package"]) {
  const digest = pkg.files.get("images.json");
  insist(digest);
  const data = await readFile(join(pkg.root, "images.json"));
  insist(data.length <= 4096 && createHash("sha256").update(data).digest("hex") === digest);
  return Object.freeze(images.parse(JSON.parse(data.toString("utf8"))));
}

type RouteArgs = Parameters<typeof kubernetesRoute>;
export type KubernetesHost = RouteArgs[0];
export interface KubernetesRowDeps {
  profile: RouteArgs[1];
  bind: RouteArgs[2];
  verifiedIncarnation: RouteArgs[3];
  live: readonly string[];
  config: z.infer<typeof kubernetesDeployment>;
  skillsSync?: true;
}

// Only the lease facade can attach a row. The child cannot encode this object identity.
const rows = new WeakMap<BoundDeviceCall, KubernetesRowDeps>();
export function hasKubernetesRow(bound: BoundDeviceCall) {
  return bound.provider === "device-kubernetes" && rows.has(bound);
}
export async function withKubernetesRow<T>(
  bound: BoundDeviceCall,
  deps: KubernetesRowDeps,
  invoke: () => Promise<T>,
) {
  insist(bound.provider === "device-kubernetes" && !rows.has(bound));
  rows.set(bound, deps);
  try {
    return await invoke();
  } finally {
    rows.delete(bound);
  }
}

export function takeKubernetesRow(
  bound: BoundDeviceCall,
  call: DeviceCall,
  host: KubernetesHost | undefined,
  effective: unknown,
) {
  const deps = rows.get(bound);
  rows.delete(bound);
  insist(
    host &&
      deps &&
      bound.provider === "device-kubernetes" &&
      !bound.connection &&
      bound.method === call.method,
  );
  const { profile, config } = deps;
  const i = profile.identity;
  const names = dockerNames(bound.deviceId, i.generation);
  const fs = i.role === "workspace";
  const a = call.args;
  insist(
    i.provider === bound.provider &&
      i.orgId === bound.orgId &&
      i.deviceId === bound.deviceId &&
      i.deploymentId === host.deploymentId &&
      i.allocationId === bound.generation &&
      bound.instanceId ===
        (fs
          ? names.fileSystem
          : call.method === "create" || call.method === "destroyByName"
            ? names.container
            : i.resourceId) &&
      (!("h" in a) || a.h.id === bound.instanceId) &&
      (!("fileSystem" in a) || a.fileSystem.id === names.fileSystem) &&
      (!("name" in a) || a.name === names.fileSystem) &&
      isDeepStrictEqual(kubernetesDeployment.parse(effective), config) &&
      profile.runtime === "runsc" &&
      !profile.volumeDriver &&
      profile.egress.network === "cap-sandbox" &&
      profile.egress.refuseOpenNetwork === config.refuseOpenNetwork &&
      isDeepStrictEqual(profile.egress.deniedCidrs, config.deniedCidrs),
  );
  return {
    kind: "device-kubernetes" as const,
    load: () => import("../../sandbox/provider-transports/kubernetes.js"),
    host,
    profile,
    call,
    work: dockerWork(call, deps.live),
    bind: deps.bind,
    verifiedIncarnation: deps.verifiedIncarnation,
    skillsSync: deps.skillsSync,
  };
}
