import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { rootsOf, StaleFenceError } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import type { DeviceInstancesTable } from "../db/kernel-schema.js";
import type { DeviceCall } from "../extensions/isolated/codecs/device-provider.js";
import type {
  KubernetesImages,
  KubernetesRowDeps,
} from "../extensions/isolated/device-kubernetes-host.js";
import { kubernetesDeployment } from "../extensions/isolated/docker-config.js";
import {
  kubernetesWorkspace,
  podUid,
  validateKubernetesAllocation,
} from "../extensions/isolated/kubernetes-allocation.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import { currentStore, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { dockerResources } from "./docker-resources.js";
import { DeviceKubernetesEnrollment } from "./kubernetes/enrollment.js";
import { networkGeneration, readInstanceLimits } from "./modes.js";
import { baselineRules } from "./operation-rules.js";
import { reserveDeviceAllocation } from "./provider-allocation.js";
import type { BoundDeviceCall } from "./provider-dispatch.js";
import { DOCKER_TRANSPORT_DECLARATIONS, dockerNames } from "./provider-transports/docker.js";

type Base = Omit<BoundDeviceCall, "instanceId" | "generation">;
type Engine = { engineId: string; deploymentId: string };
function requireRow(ok: unknown): asserts ok {
  if (!ok) throw new Error("Kubernetes device allocation unavailable");
}

@Injectable()
export class KubernetesAllocations {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(DeviceKubernetesEnrollment) private readonly enrollment: DeviceKubernetesEnrollment,
    @Inject(KernelConfigService) private readonly settings: KernelConfigService,
  ) {}

  @Transactional()
  private async fenced<T>(
    base: Base,
    engine: Engine,
    generation: number,
    write: (locked: Selectable<DeviceInstancesTable>) => Promise<T>,
  ) {
    // Lock in the same order as cluster-lost. A stale enrollment must fail before reservation.
    await this.db
      .selectFrom("device_kubernetes_engines")
      .select("engine_id")
      .where("engine_id", "=", engine.engineId)
      .where("deployment_id", "=", engine.deploymentId)
      .where("namespace", "=", this.settings.get().devices.kubernetes.namespace)
      .where("retired_at", "is", null)
      .forShare()
      .executeTakeFirstOrThrow();
    if (base.method === "destroyByName")
      await this.db
        .selectFrom("devices")
        .select("id")
        .where("org_id", "=", base.orgId)
        .where("id", "=", base.deviceId)
        .where("provider", "=", base.provider)
        .where("engine_unauthorized_at", "is", null)
        .where("kubernetes_lost_allocation_id", "is", null)
        .forUpdate()
        .executeTakeFirstOrThrow();
    const locked = await this.db
      .selectFrom("device_instances")
      .selectAll()
      .where("org_id", "=", base.orgId)
      .where("device_id", "=", base.deviceId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (locked.generation !== generation || locked.provider !== base.provider)
      throw new StaleFenceError("The Kubernetes lease changed.");
    return write(locked);
  }

  async prepare(
    base: Base,
    call: DeviceCall,
    raw: unknown,
    pins: KubernetesImages,
    skillsSync: boolean,
  ) {
    const scope = currentScope();
    const { orgId, deviceId, provider } = base;
    requireRow(
      !currentStore() &&
        scope?.kind === "org" &&
        scope.orgId === orgId &&
        provider === "device-kubernetes" &&
        base.method === call.method,
    );
    const config = kubernetesDeployment.parse(raw);
    const settings = this.settings.get();
    const image = config.sandboxImage ?? pins.sandboxImage;
    requireRow(!settings.sandbox.image && image.split("@")[1] === pins.sandboxImage.split("@")[1]);
    const fs = kubernetesWorkspace(call);
    const role = fs ? "workspace" : "instance";
    const create = call.method === "create" || call.method === "createFileSystem";
    const byName = call.method === "destroyByName" || call.method === "destroyFileSystemByName";
    const destroy = byName || call.method === "destroy" || call.method === "destroyFileSystem";
    const lifecycle = create || destroy || call.method === "resume" || call.method === "suspend";
    if (lifecycle) requireRow(base.exclusive);
    const current = await this.db
      .selectFrom("device_instances")
      .select(["provider", "generation", "instance_limits", "status", "handle", "fs_handle"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .executeTakeFirstOrThrow();
    const generation = current.generation;
    requireRow(current.provider === provider);
    if (create) requireRow(current.status === "creating" && !current.handle);
    if (call.method === "create")
      requireRow(
        call.args.image === undefined &&
          call.args.fence.token === generation &&
          current.fs_handle?.id === call.args.fileSystem.id,
      );
    if ("h" in call.args) {
      requireRow(
        current.handle?.id === call.args.h.id ||
          (call.method === "destroy" && current.status === "creating" && !current.handle),
      );
      if (!lifecycle && call.method !== "kill") {
        requireRow(current.status === "running");
        if (call.method === "stat") requireRow(call.args.h.networkFence);
        if (call.args.h.networkFence) {
          const limits = readInstanceLimits(current.instance_limits);
          const token = call.args.h.networkFence.token;
          // markPending advances the row generation before applying the new baseline.
          // A repair without a policy change uses the last confirmed network token.
          if (limits.pending) requireRow(token === generation);
          else requireRow(!limits.unapplied && networkGeneration(current) === token);
          if (limits.pending || (call.method === "stat" && base.principal.kind === "worker")) {
            const target = limits.pending ?? limits.applied;
            requireRow(
              base.exclusive &&
                call.method === "stat" &&
                current.handle &&
                call.args.path === rootsOf(current.handle).workspace &&
                isDeepStrictEqual(call.args.h.roots, current.handle.roots) &&
                target &&
                isDeepStrictEqual(
                  call.args.rules,
                  baselineRules(DOCKER_TRANSPORT_DECLARATIONS, target.network),
                ),
            );
          }
        }
      }
    }
    const engine = await this.enrollment.current(base.signal);
    requireRow(engine.deploymentId === settings.deployment.id);
    const history = (resource: string) =>
      this.db
        .selectFrom("device_provider_allocations")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("provider", "=", provider)
        .where("resource_role", "=", resource);
    const allocation = (resource: string) =>
      history(resource).where("state", "in", ["reserved", "bound"]);
    const rows = await allocation(role).limit(2).execute();
    requireRow(rows.length <= 1);
    let row = rows[0];
    if (!row && destroy) {
      // Idle teardown clears the limits but keeps the handle. A failed PVC cleanup
      // can also replay both destroys. Only the current engine can prove retirement:
      // cluster loss retires allocations without confirming destruction.
      await base.check();
      await this.fenced(base, engine, generation, async (locked) => {
        const latest = async (resource: string) => {
          const record = await history(resource)
            .orderBy(sql`state <> 'retired'`, "desc")
            .orderBy("created_at", "desc")
            .limit(1)
            .forShare()
            .executeTakeFirst();
          if (record)
            requireRow(
              record.deployment_id === engine.deploymentId &&
                record.credential_origin === "keyless" &&
                record.cleanup_credential_ref === null,
            );
          return record;
        };
        const receipt = await latest(role);
        if (!receipt && byName) return;
        requireRow(receipt?.state === "retired");
        const name = `cap-device-${deviceId}`;
        if (receipt.engine_id !== engine.engineId) {
          // A reset can crash after reserving the replacement PVC, before reserving
          // its first pod. Prove absence on this engine, never destruction on the old one.
          requireRow(
            call.method === "destroyByName" &&
              call.args.name === name &&
              call.args.fence?.token === locked.generation &&
              locked.fs_resets > 0 &&
              locked.status === "creating" &&
              locked.handle === null &&
              locked.prev_handle === null &&
              locked.prev_provider === null &&
              ((locked.fs_status === "none" && locked.fs_handle === null) ||
                (locked.fs_status === "ready" && locked.fs_handle?.id === name)),
          );
          const workspace = await latest("workspace");
          requireRow(
            workspace &&
              workspace.engine_id === engine.engineId &&
              workspace.parent_fs_allocation_id === null &&
              workspace.state !== "retiring" &&
              ((workspace.engine_resource_id === name && workspace.state !== "reserved") ||
                (!locked.fs_handle &&
                  workspace.engine_resource_id === null &&
                  workspace.state !== "bound")),
          );
          await this.db
            .selectFrom("device_kubernetes_engines")
            .select("engine_id")
            .where("engine_id", "=", receipt.engine_id)
            .where("deployment_id", "=", engine.deploymentId)
            .where("retired_reason", "=", "cluster_lost")
            .where(
              "retired_at",
              "<",
              this.db
                .selectFrom("device_provider_allocations")
                .select("created_at")
                .where("org_id", "=", orgId)
                .where("device_id", "=", deviceId)
                .where("allocation_id", "=", workspace.allocation_id),
            )
            .executeTakeFirstOrThrow();
          const conflict = await this.db
            .selectFrom("device_provider_allocations")
            .select("allocation_id")
            .where("org_id", "=", orgId)
            .where("device_id", "=", deviceId)
            .where("allocation_id", "!=", workspace.allocation_id)
            .where((eb) =>
              eb.or([
                eb("state", "!=", "retired"),
                eb.and([
                  eb("engine_id", "=", engine.engineId),
                  eb("resource_role", "=", "instance"),
                ]),
              ]),
            )
            .forShare()
            .executeTakeFirst();
          requireRow(!conflict);
          return;
        }
        if (byName) requireRow(call.args.name === name);
        else if (call.method === "destroyFileSystem")
          requireRow(
            current.fs_handle?.id === name &&
              call.args.fileSystem.id === name &&
              receipt.engine_resource_id === name &&
              receipt.parent_fs_allocation_id === null,
          );
        else {
          requireRow(
            call.method === "destroy" &&
              podUid.test(call.args.h.id) &&
              receipt.engine_resource_id === call.args.h.id,
          );
          const workspace = await latest("workspace");
          requireRow(
            workspace &&
              workspace.engine_id === engine.engineId &&
              (workspace.state === "bound" || workspace.state === "retired") &&
              workspace.allocation_id === receipt.parent_fs_allocation_id &&
              workspace.engine_resource_id === name,
          );
        }
      });
      return;
    }
    const parent = fs
      ? undefined
      : await allocation("workspace").where("state", "=", "bound").executeTakeFirstOrThrow();
    if (parent)
      requireRow(
        parent.engine_id === engine.engineId &&
          parent.deployment_id === engine.deploymentId &&
          parent.credential_origin === "keyless" &&
          parent.cleanup_credential_ref === null &&
          parent.engine_resource_id === `cap-device-${deviceId}`,
      );
    const cleanup = destroy || call.method === "kill" || call.method === "suspend";
    const limits = create
      ? dockerResources({ docker: call.args.limits }, settings.sandbox.limits)
      : fs
        ? { cpu: 1, memoryMb: 16, diskMb: 1 }
        : dockerResources(current.instance_limits, cleanup ? undefined : settings.sandbox.limits);
    const hash = cleanup
      ? row?.profile_digest
      : createHash("sha256")
          .update(
            JSON.stringify(
              fs
                ? [settings.devices.kubernetes.storageClass, limits.diskMb]
                : [
                    image,
                    pins.egressImage,
                    pins.agentDigest,
                    limits.cpu,
                    limits.memoryMb,
                    limits.diskMb,
                  ],
            ),
          )
          .digest("hex");
    requireRow(hash && /^[0-9a-f]{64}$/.test(hash));
    await base.check();
    if (create && !row) {
      row = await this.fenced(base, engine, generation, async () => {
        requireRow(!(await allocation(role).executeTakeFirst()));
        if (parent)
          await allocation("workspace")
            .where("allocation_id", "=", parent.allocation_id)
            .where("state", "=", "bound")
            .forShare()
            .executeTakeFirstOrThrow();
        const reserved = await reserveDeviceAllocation(this.db, {
          org_id: orgId,
          device_id: deviceId,
          provider,
          engine_id: engine.engineId,
          deployment_id: engine.deploymentId,
          resource_role: role,
          profile_digest: hash,
          instance_generation: randomUUID(),
          fence: generation,
          credential_origin: "keyless",
          cleanup_credential_ref: null,
          parent_fs_allocation_id: parent?.allocation_id ?? null,
        });
        // A crash before bind still owes cleanup by name with the original dimensions.
        if (!fs)
          await this.db
            .updateTable("device_instances")
            .set({
              instance_limits: sql<string>`coalesce(instance_limits, '{}'::jsonb) || ${JSON.stringify({ docker: limits })}::jsonb`,
            })
            .where("org_id", "=", orgId)
            .where("device_id", "=", deviceId)
            .where("status", "=", "creating")
            .returning("device_id")
            .executeTakeFirstOrThrow();
        return reserved.row;
      });
    }
    requireRow(
      row &&
        row.engine_id === engine.engineId &&
        row.deployment_id === engine.deploymentId &&
        row.profile_digest === hash &&
        row.parent_fs_allocation_id === (parent?.allocation_id ?? null),
    );
    validateKubernetesAllocation(row, base, call);
    if (call.method === "create") requireRow(row.fence === String(generation));
    const names = dockerNames(deviceId, row.instance_generation);
    const allocationId = row.allocation_id;
    const resourceId = fs ? "" : (row.engine_resource_id ?? "");
    const binding = {
      generation: allocationId,
      instanceId: fs ? names.fileSystem : create || byName ? names.container : resourceId,
    };
    const live =
      call.method === "resume"
        ? await this.db
            .selectFrom("device_work_bindings")
            .select("tag")
            .where("org_id", "=", orgId)
            .where("device_id", "=", deviceId)
            .where("instance_id", "=", resourceId)
            .where("kubernetes_allocation_id", "=", allocationId)
            .where("tag", "is not", null)
            .where("status", "not in", ["stopped", "stopping"])
            .limit(4097)
            .execute()
        : [];
    requireRow(live.length <= 4096);
    const update = () =>
      this.db
        .updateTable("device_provider_allocations")
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("allocation_id", "=", allocationId)
        .where("provider", "=", provider)
        .where("engine_id", "=", engine.engineId);
    const state = row.state;
    let boundResource = row.engine_resource_id;
    const deps: KubernetesRowDeps = {
      profile: {
        identity: {
          orgId,
          deviceId,
          provider,
          ...engine,
          role,
          generation: row.instance_generation,
          allocationId,
          resourceId,
          fence: row.fence,
        },
        fileSystem: { allocationId: parent?.allocation_id ?? allocationId },
        memory: limits.memoryMb * 1024 * 1024,
        nanoCpus: limits.cpu * 1e9,
        diskMb: limits.diskMb,
        runtime: "runsc",
        image,
        egressImage: pins.egressImage,
        agentDigest: pins.agentDigest,
        egress: {
          network: "cap-sandbox",
          deniedCidrs: config.deniedCidrs,
          refuseOpenNetwork: config.refuseOpenNetwork,
        },
        ...(row.kubernetes_incarnation && { incarnation: row.kubernetes_incarnation }),
      },
      config,
      live: live.flatMap((r) => (r.tag ? [r.tag] : [])),
      ...(skillsSync && { skillsSync: true }),
      bind: async (id, resource, signal) => {
        signal.throwIfAborted();
        requireRow(
          create &&
            id === allocationId &&
            (fs ? resource === names.fileSystem : podUid.test(resource)),
        );
        await base.check();
        if (boundResource) return boundResource === resource;
        await this.fenced(base, engine, generation, async () => {
          await update()
            .set({ state: "bound", engine_resource_id: resource })
            .where("state", "=", "reserved")
            .returning("allocation_id")
            .executeTakeFirstOrThrow();
        });
        boundResource = resource;
        return true;
      },
      verifiedIncarnation: async (value) => {
        requireRow(
          (call.method === "create" || call.method === "resume") &&
            boundResource &&
            value.length > 0,
        );
        const pod = boundResource;
        await base.check();
        await this.fenced(base, engine, generation, async () => {
          // A replacement pod always gets a new generation. Never advance this UID's pin.
          await update()
            .set({ kubernetes_incarnation: value })
            .where("state", "=", "bound")
            .where("engine_resource_id", "=", pod)
            .where((eb) =>
              eb.or([
                eb("kubernetes_incarnation", "is", null),
                eb("kubernetes_incarnation", "=", value),
              ]),
            )
            .returning("allocation_id")
            .executeTakeFirstOrThrow();
        });
      },
    };
    return {
      binding,
      deps,
      finish: async () => {
        if (destroy)
          await this.fenced(base, engine, generation, async () => {
            await update()
              .set({ state: "retired" })
              .where("state", "=", state)
              .returning("allocation_id")
              .executeTakeFirstOrThrow();
          });
      },
    };
  }
}
