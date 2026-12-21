import { Inject, Injectable } from "@nestjs/common";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { KubernetesClient, listAll } from "../kubernetes/client.js";
import { loadInClusterConnection } from "../kubernetes/in-cluster.js";
import type { ObjectMeta } from "../kubernetes/types.js";
import { attestDeviceCluster } from "../sandbox/kubernetes/attest.js";
import { gracefulDelete } from "../sandbox/provider-transports/kubernetes.js";

export type Kind = "pod" | "networkpolicy" | "pvc";
export type Listed = { kind: Kind; meta: ObjectMeta };
export const deviceObjectUuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function identify({ kind, meta }: Listed, namespace: string, deployment: string) {
  const label = (key: string) => meta.labels?.[`capybara.dev/${key}`];
  const device = label("device"),
    allocation = label("allocation"),
    role = label("role"),
    generation = label("generation"),
    fence = label("fence"),
    rules = label("rules");
  if (
    meta.namespace !== namespace ||
    !deviceObjectUuid.test(meta.uid) ||
    label("owner") !== "kernel" ||
    label("deployment") !== deployment ||
    !device ||
    !deviceObjectUuid.test(device) ||
    !allocation ||
    !deviceObjectUuid.test(allocation)
  )
    return;
  const base = `cap-device-${device}`;
  if (kind === "pod") {
    if (
      !generation ||
      !deviceObjectUuid.test(generation) ||
      !fence ||
      !/^(0|[1-9][0-9]*)$/.test(fence) ||
      !Number.isSafeInteger(Number(fence))
    )
      return;
    if (role === "instance") {
      if (meta.name !== `${base}-g${generation}` || rules !== undefined) return;
    } else if (
      role !== "egress" ||
      meta.name !== `${base}-egress` ||
      !rules ||
      !/^r[A-Za-z0-9_-]{43}r$/.test(rules)
    )
      return;
  } else {
    if (generation !== undefined || fence !== undefined || rules !== undefined) return;
    if (
      kind === "pvc"
        ? role !== "filesystem" || meta.name !== base
        : role !== "policy" || (meta.name !== base && meta.name !== `${base}-egress`)
    )
      return;
  }
  return { device, allocation, role, generation };
}

export type Cluster = {
  namespace: string;
  deploymentId: string;
  engineId: string;
  list: () => Promise<Listed[]>;
  hasPods: (device: string) => Promise<boolean>;
  remove: (item: Listed) => Promise<void>;
};

@Injectable()
export class KubernetesObjects {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}
  async visit<T>(
    engineId: string,
    deploymentId: string,
    signal: AbortSignal,
    fn: (cluster: Cluster) => Promise<T>,
  ) {
    const cfg = this.config.get();
    const config = cfg.devices.kubernetes;
    if (
      !engineId ||
      !deploymentId ||
      cfg.deployment.id !== deploymentId ||
      cfg.extensionHost.isolation?.backend !== "kubernetes" ||
      !config
    )
      throw new Error("Unavailable Kubernetes device engine");
    const client = new KubernetesClient(await loadInClusterConnection());
    try {
      const attest = () =>
        attestDeviceCluster({ db: this.db, config, deploymentId }, client, signal, engineId);
      const { namespace } = await attest();
      const options = {
        signal,
        limit: 500,
        labelSelector: `capybara.dev/deployment=${deploymentId}`,
      };
      const result = await fn({
        namespace,
        deploymentId,
        engineId,
        async list() {
          const all: Listed[] = [];
          for (const { metadata: meta } of await listAll(client.pods, namespace, options))
            all.push({ kind: "pod", meta });
          for (const { metadata: meta } of await listAll(
            client.networkPolicies,
            namespace,
            options,
          ))
            all.push({ kind: "networkpolicy", meta });
          for (const { metadata: meta } of await listAll(
            client.persistentVolumeClaims,
            namespace,
            options,
          ))
            all.push({ kind: "pvc", meta });
          return all;
        },
        async hasPods(device) {
          const pods = await listAll(client.pods, namespace, {
            signal,
            limit: 500,
            labelSelector: `capybara.dev/device=${device}`,
          });
          return pods.length > 0;
        },
        async remove(item) {
          const id = identify(item, namespace, deploymentId);
          if (!id || item.meta.deletionTimestamp) throw new Error("Unverified device object");
          await attest();
          if (item.kind === "pvc" && (await this.hasPods(id.device)))
            throw new Error("Device pods remain");
          const resource = {
            pod: client.pods,
            networkpolicy: client.networkPolicies,
            pvc: client.persistentVolumeClaims,
          }[item.kind];
          await resource.delete(namespace, item.meta.name, gracefulDelete(item.meta.uid, signal));
        },
      });
      await attest();
      return result;
    } finally {
      await client.close();
    }
  }
}
