import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import {
  type Access,
  CloudErasureHost,
  type Observation,
  type Receipt,
  type Request,
  type Stopped,
  type Target,
} from "./cloud-recovery.js";
import { E2bCloudErasure } from "./e2b-cloud-erasure.js";
import {
  type Cluster,
  deviceObjectUuid,
  identify,
  KubernetesObjects,
  type Listed,
} from "./kubernetes-objects.js";

function refuse(): never {
  throw new Error("Unverified Kubernetes cleanup");
}
const owned = {
  independentExactInspection: true,
  exclusiveImmutable: true,
  uniqueMatch: true,
  fullMarkerAndRole: true,
};

@Injectable()
export class KubernetesCloudErasure extends CloudErasureHost {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KubernetesObjects) private readonly objects: KubernetesObjects,
  ) {
    super();
  }

  private async visit<T>(
    pin: Request | Target,
    access: Access,
    fn: (cluster: Cluster, items: Listed[], clear: boolean) => Promise<T>,
  ) {
    const id = "allocation_id" in pin ? pin.allocation_id : pin.allocationId;
    if (
      pin.provider !== "device-kubernetes" ||
      pin.credential_origin !== "keyless" ||
      access.credential !== null ||
      pin.credential_version !== null ||
      !id ||
      !deviceObjectUuid.test(id)
    )
      refuse();
    if ("engine_resource_id" in pin) {
      const resource = pin.engine_resource_id;
      if (
        !deviceObjectUuid.test(resource) &&
        !(
          resource.startsWith("cap-device-") &&
          deviceObjectUuid.test(resource.slice("cap-device-".length))
        )
      )
        refuse();
    } else if (!pin.instance_generation || !deviceObjectUuid.test(pin.instance_generation))
      refuse();
    // org-filter: deployment-wide terminal handoff and unverified stops of the pinned allocation.
    const {
      rows: [e],
    } = await asPlatform("verify Kubernetes terminal handoff", () =>
      sql<{ closed: boolean; clear: boolean }>`
 SELECT NOT EXISTS(SELECT FROM capybara.device_provider_allocations a WHERE a.allocation_id=${id}
 AND (a.provider<>'device-kubernetes' OR a.engine_id<>${pin.engine_id} OR a.deployment_id<>${pin.deployment_id}
 OR a.state NOT IN ('retiring','retired') OR (a.engine_resource_id IS NOT NULL AND a.engine_resource_id IS DISTINCT FROM ${"engine_resource_id" in pin ? pin.engine_resource_id : null}::text))) AND NOT EXISTS(
 SELECT FROM capybara.device_create_intents WHERE allocation_id=${id} AND dispatch_until>=clock_timestamp()) AS closed,
 NOT EXISTS(SELECT FROM capybara.device_provider_stop_evidence WHERE allocation_id=${id}
 AND settled_at IS NULL AND retired_at IS NULL) AS clear`.execute(this.db.db),
    );
    if (!e?.closed) refuse();
    return this.objects.visit(pin.engine_id, pin.deployment_id, access.signal, async (cluster) => {
      const all = await cluster.list();
      const items: Listed[] = [];
      const devices = new Set<string>(),
        generations = new Set<string>(),
        names = new Set<string>();
      for (const item of all) {
        const { meta, kind } = item;
        const match = meta.labels?.["capybara.dev/allocation"] === id;
        const identity = identify(item, cluster.namespace, cluster.deploymentId);
        if (
          "engine_resource_id" in pin &&
          (meta.uid === pin.engine_resource_id ||
            (kind === "pvc" && meta.name === pin.engine_resource_id)) &&
          !match
        )
          refuse();
        if (!match) continue;
        if (!identity || names.has(`${kind}:${meta.name}`)) refuse();
        names.add(`${kind}:${meta.name}`);
        devices.add(identity.device);
        if (identity.generation) generations.add(identity.generation);
        if ("engine_resource_id" in pin) {
          if (
            kind === "pvc"
              ? meta.name !== pin.engine_resource_id
              : pin.engine_resource_id.startsWith("cap-device-") ||
                (identity.role === "instance" && meta.uid !== pin.engine_resource_id)
          )
            refuse();
        } else if (
          (kind === "pvc" ? "workspace" : "instance") !== pin.resource_role ||
          (identity.generation && identity.generation !== pin.instance_generation)
        )
          refuse();
        items.push(item);
      }
      if (devices.size > 1 || generations.size > 1) refuse();
      return fn(cluster, items, e.clear);
    });
  }
  override lookup(pin: Request, access: Access): Promise<Receipt | undefined> {
    if (pin.resource_role !== "instance" && pin.resource_role !== "workspace") refuse();
    return this.visit<Receipt | undefined>(pin, access, async (_, items, clear) => {
      if (!clear) return;
      const proof = { ...pin, authenticated: true, terminal: true, lateSendExcluded: true };
      if (!items.length) return { ...proof, result: "no_effect" };
      const primary = items.find(
        (i) => i.kind === "pvc" || i.meta.labels?.["capybara.dev/role"] === "instance",
      );
      if (!primary) return;
      const engine_resource_id = primary.kind === "pvc" ? primary.meta.name : primary.meta.uid;
      return {
        ...proof,
        result: "identified",
        engine_resource_id,
        inspected: { ...pin, ...owned, engine_resource_id },
      };
    });
  }
  override inspect(pin: Target, access: Access): Promise<Observation | undefined> {
    return this.visit<Observation | undefined>(pin, access, async (cluster, items, clear) => {
      if (!clear || items.some((i) => i.meta.deletionTimestamp)) return;
      const proof = { ...pin, authenticated: true, fresh: true, futureStartsExcluded: true };
      if (!items.length)
        return {
          ...proof,
          state: "absent",
          documentedMissing: true,
          noOutstandingCreate: true,
          noOwnershipMatches: true,
          inventory: "kubernetes_pods_pvcs_policies",
        };
      const pvc = items.find((i) => i.kind === "pvc");
      if (
        pvc &&
        (await cluster.hasPods(
          identify(pvc, cluster.namespace, cluster.deploymentId)?.device ?? refuse(),
        ))
      )
        return;
      return {
        ...proof,
        ...owned,
        state: items.some((i) => i.kind === "pod") ? "running" : "stopped",
        dependenciesCleared: clear,
      };
    });
  }
  override stop(pin: Target, access: Access) {
    return this.visit(pin, access, async (cluster, items, clear) => {
      if (!clear) refuse();
      for (const item of items) if (item.kind === "pod") await cluster.remove(item);
    });
  }
  protected override remove({ target }: Stopped, access: Access) {
    return this.visit(target, access, async (cluster, items, clear) => {
      if (!clear || items.some((i) => i.kind === "pod")) refuse();
      for (const item of items) await cluster.remove(item);
    });
  }
}

@Injectable()
export class ProviderCloudErasure extends CloudErasureHost {
  constructor(
    @Inject(E2bCloudErasure) private readonly e2b: E2bCloudErasure,
    @Inject(KubernetesCloudErasure) private readonly kubernetes: KubernetesCloudErasure,
  ) {
    super();
  }
  private host(pin: Request | Target): CloudErasureHost {
    if (pin.provider === "device-e2b") return this.e2b;
    if (pin.provider === "device-kubernetes") return this.kubernetes;
    return refuse();
  }
  override lookup(pin: Request, access: Access) {
    return this.host(pin).lookup(pin, access);
  }
  override inspect(pin: Target, access: Access) {
    return this.host(pin).inspect(pin, access);
  }
  override stop(pin: Target, access: Access) {
    return this.host(pin).stop(pin, access);
  }
  override deleteStopped(handle: Stopped, access: Access) {
    return this.host(handle.target).deleteStopped(handle, access);
  }
}
