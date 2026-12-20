import { createHash, randomUUID } from "node:crypto";
import { StaleFenceError } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import type { DeviceProviderAllocationsTable } from "../db/kernel-schema.js";
import type { DeviceCall } from "../extensions/isolated/codecs/device-provider.js";
import type { DockerRowDeps } from "../extensions/isolated/device-docker-host.js";
import { reviewedDockerConfig } from "../extensions/isolated/docker-config.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import { currentStore, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { DeviceEnginePairings } from "./device-engine-pairing/pairings.js";
import { DeviceEngineRoutes } from "./device-engine-pairing/routes.js";
import { type DockerResources, dockerResources } from "./docker-resources.js";
import { networkGeneration, readInstanceLimits } from "./modes.js";
import { reserveDeviceAllocation } from "./provider-allocation.js";
import type { BoundDeviceCall } from "./provider-dispatch.js";
import {
  type DockerProfile,
  dockerNames,
  dockerServiceMethods,
} from "./provider-transports/docker.js";

// Reviewed release pins. Update the two guard defaults and the P2 tree pin together.
const sandbox =
  "ghcr.io/capybara-hq/capybara-sandbox@sha256:260175271444e313209ce5ed76f9067da584c847bc30d4689dae36668e22da4d";
const egressImage =
  "ghcr.io/capybara-hq/capybara-sandbox-egress@sha256:bc8b096d463eb4280dca8cdf597f2fa7e5dc3c418ed90e146e24e3ddc45f98ba";
// /opt/cap from the bootstrap marketplace commit (plugins 2bc3b9b61, device-docker rc.45).
export const agentDigest = "589f5fdb82ab0db3dd84fbdf914a96c32f6da3ba77c55e84bea7581edbb6fd67";
type Row = Selectable<DeviceProviderAllocationsTable>;
type Base = Omit<BoundDeviceCall, "instanceId" | "generation">;
type Config = ReturnType<typeof reviewedDockerConfig>;
function requireRow(ok: unknown): asserts ok {
  if (!ok) throw new Error("Docker allocation unavailable");
}
function workspace(call: DeviceCall) {
  return (
    call.method === "createFileSystem" ||
    call.method === "destroyFileSystem" ||
    call.method === "destroyFileSystemByName"
  );
}
function disk(value: unknown): number {
  requireRow(
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647,
  );
  return value;
}
export function validateAllocation(row: Row, base: Base, call: DeviceCall) {
  const fs = workspace(call);
  const a = call.args;
  const create = call.method === "create" || call.method === "createFileSystem";
  requireRow(
    row.org_id === base.orgId &&
      row.provider === "device-docker" &&
      row.provider === base.provider &&
      row.device_id === base.deviceId &&
      row.credential_origin === "keyless" &&
      row.cleanup_credential_ref === null &&
      row.resource_role === (fs ? "workspace" : "instance") &&
      (fs ? row.parent_fs_allocation_id === null : !!row.parent_fs_allocation_id) &&
      (create
        ? row.state === "reserved" && row.engine_resource_id === null
        : row.state === "bound" && !!row.engine_resource_id) &&
      (!("h" in a) || a.h.id === row.engine_resource_id) &&
      (!fs || create || row.engine_resource_id === `cap-device-${base.deviceId}`),
  );
}

export function dockerProfile(row: Row, limits: DockerResources, config: Config): DockerProfile {
  const fs = row.resource_role === "workspace";
  return {
    identity: {
      orgId: row.org_id,
      provider: row.provider,
      deviceId: row.device_id,
      engineId: row.engine_id,
      deploymentId: row.deployment_id,
      role: fs ? "workspace" : "instance",
      generation: row.instance_generation,
      allocationId: row.allocation_id,
      resourceId: fs ? "" : (row.engine_resource_id ?? ""),
      fence: row.fence,
    },
    fileSystem: { allocationId: row.parent_fs_allocation_id ?? row.allocation_id },
    memory: limits.memoryMb * 1024 * 1024,
    nanoCpus: limits.cpu * 1e9,
    diskMb: limits.diskMb,
    runtime: config.runtime,
    image: config.sandboxImage ?? sandbox,
    egressImage,
    agentDigest,
    egress: {
      network: config.network,
      deniedCidrs: config.deniedCidrs,
      refuseOpenNetwork: config.refuseOpenNetwork,
    },
    ...(config.volumeDriver && { volumeDriver: config.volumeDriver }),
  };
}
function digest(origin: string, config: Config, limits: DockerResources, fs: boolean) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        origin,
        config.volumeDriver,
        fs
          ? [limits.diskMb]
          : [
              config.sandboxImage ?? sandbox,
              egressImage,
              agentDigest,
              config.runtime,
              limits.cpu,
              limits.memoryMb,
              limits.diskMb,
            ],
      ]),
    )
    .digest("hex");
}

@Injectable()
export class DockerAllocations {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(DeviceEnginePairings) private readonly pairings: DeviceEnginePairings,
    @Inject(DeviceEngineRoutes) private readonly routes: DeviceEngineRoutes,
    @Inject(KernelConfigService) private readonly settings: KernelConfigService,
    @Inject(LockService) private readonly locks?: LockService,
  ) {}
  @Transactional()
  private async fenced<T>(base: Base, generation: number, write: () => Promise<T>) {
    const locked = await this.db
      .selectFrom("device_instances")
      .select(["generation", "provider"])
      .where("org_id", "=", base.orgId)
      .where("device_id", "=", base.deviceId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (locked.generation !== generation || locked.provider !== base.provider)
      throw new StaleFenceError("The Docker lease changed.");
    return write();
  }
  async prepare(
    base: Base,
    call: DeviceCall,
    raw: unknown,
    isolated: boolean,
    skillsSync: boolean,
  ) {
    const scope = currentScope();
    const { deviceId, orgId, provider } = base;
    requireRow(
      scope?.kind === "org" &&
        scope.orgId === orgId &&
        !currentStore() &&
        provider === "device-docker" &&
        base.method === call.method,
    );
    const config = reviewedDockerConfig(raw, isolated ? "isolated" : "device-only");
    const settings = this.settings.get();
    const url = settings.sandbox.dockerEngine.url;
    requireRow(url && !settings.sandbox.image);
    const origin = new URL(url).origin;
    const pair = await this.pairings.read();
    requireRow(pair && pair.deployment_id === settings.deployment.id);
    const fs = workspace(call);
    const create = call.method === "create" || call.method === "createFileSystem";
    const destroy =
      call.method === "destroy" ||
      call.method === "destroyByName" ||
      call.method === "destroyFileSystem" ||
      call.method === "destroyFileSystemByName";
    if (create || destroy || call.method === "suspend" || call.method === "resume")
      requireRow(base.exclusive);
    const instance = () =>
      this.db
        .selectFrom("device_instances")
        .select(["generation", "provider", "instance_limits", "status", "handle", "fs_handle"])
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId);
    const current = await instance().executeTakeFirstOrThrow();
    requireRow(current.provider === provider);
    // Before commitHandle, cleanup can use only the ID bound by the create below.
    // validateAllocation checks it against the ledger even for this unpublished case.
    if ("h" in call.args)
      requireRow(
        current.handle?.id === call.args.h.id ||
          (call.method === "destroy" && current.status === "creating" && current.handle === null),
      );
    if (call.method === "create")
      requireRow(
        call.args.image === undefined &&
          current.generation === call.args.fence.token &&
          current.status === "creating" &&
          current.fs_handle?.id === call.args.fileSystem.id,
      );
    const allocation = (role: string) =>
      this.db
        .selectFrom("device_provider_allocations")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("provider", "=", provider)
        .where("resource_role", "=", role)
        .where("state", "in", ["reserved", "bound"]);
    const role = fs ? "workspace" : "instance";
    const rows = await allocation(role).limit(2).execute();
    requireRow(rows.length <= 1);
    let row = rows[0];
    if (!row && (call.method === "destroyByName" || call.method === "destroyFileSystemByName"))
      return;
    const parent = fs
      ? undefined
      : await allocation("workspace").where("state", "=", "bound").executeTakeFirst();
    if (!fs)
      requireRow(
        parent &&
          parent.engine_resource_id === `cap-device-${deviceId}` &&
          parent.engine_id === pair.engine_id &&
          parent.deployment_id === pair.deployment_id,
      );
    // A deployment change may prevent new work, but must not strand an older allocation.
    // Cleanup still requires a well-formed ledger entry and the original dimensions.
    const cleanup = destroy || call.method === "suspend" || call.method === "kill";
    const limits = create
      ? dockerResources({ docker: call.args.limits }, settings.sandbox.limits)
      : fs
        ? { cpu: 0, memoryMb: 0, diskMb: disk(row?.docker_disk_mb) }
        : dockerResources(current.instance_limits, cleanup ? undefined : settings.sandbox.limits);
    const hash = cleanup ? row?.profile_digest : digest(origin, config, limits, fs);
    requireRow(typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash));
    await base.check();
    if (create && !row) {
      row = await this.fenced(base, current.generation, async () => {
        requireRow(!(await allocation(role).executeTakeFirst()));
        const reserved = await reserveDeviceAllocation(this.db, {
          org_id: orgId,
          device_id: deviceId,
          provider,
          engine_id: pair.engine_id,
          deployment_id: pair.deployment_id,
          resource_role: role,
          profile_digest: hash,
          instance_generation: randomUUID(),
          fence: current.generation,
          credential_origin: "keyless",
          cleanup_credential_ref: null,
          parent_fs_allocation_id: parent?.allocation_id ?? null,
          ...(fs && { docker_disk_mb: limits.diskMb }),
        });
        return reserved.row;
      });
    }
    requireRow(
      row &&
        row.engine_id === pair.engine_id &&
        row.deployment_id === pair.deployment_id &&
        row.profile_digest === hash &&
        row.parent_fs_allocation_id === (parent?.allocation_id ?? null),
    );
    validateAllocation(row, base, call);
    const profile = dockerProfile(row, limits, config);
    profile.fileSystem.diskMb = disk((parent ?? row).docker_disk_mb);
    const names = dockerNames(deviceId, row.instance_generation);
    const allocationId = row.allocation_id;
    const binding = {
      generation: allocationId,
      instanceId: fs
        ? names.fileSystem
        : create || call.method === "destroyByName"
          ? names.container
          : profile.identity.resourceId,
    };
    const live =
      call.method === "resume"
        ? await this.db
            .selectFrom("device_work_bindings")
            .select("tag")
            .where("org_id", "=", orgId)
            .where("device_id", "=", deviceId)
            .where("instance_id", "=", binding.instanceId)
            .where("tag", "is not", null)
            .where("status", "not in", ["stopped", "stopping"])
            .limit(4097)
            .execute()
        : [];
    if (call.method === "resume") {
      const keep = await this.db
        .selectFrom("device_docker_service_tags as t")
        .innerJoin("device_work_bindings as b", (j) =>
          j.onRef("b.org_id", "=", "t.org_id").onRef("b.id", "=", "t.binding_id"),
        )
        .select("t.tag")
        .where("t.org_id", "=", orgId)
        .where("t.device_id", "=", deviceId)
        .where("b.instance_id", "=", binding.instanceId)
        .where("b.docker_allocation_id", "=", allocationId)
        .where("b.status", "=", "running")
        .limit(4097)
        .execute();
      live.push(...keep);
    }
    const change = async (
      action: { state: "bound"; engine_resource_id: string } | { state: "retired" },
    ) => {
      await base.check();
      await this.fenced(base, current.generation, async () => {
        const result = await this.db
          .updateTable("device_provider_allocations")
          .set(action)
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .where("allocation_id", "=", allocationId)
          .where("state", "=", action.state === "bound" ? "reserved" : "bound")
          .executeTakeFirstOrThrow();
        if (result.numUpdatedRows !== 1n)
          throw new StaleFenceError("The Docker allocation changed.");
        // Preserve pending network state. A crash before commitHandle must still leave
        // enough evidence for the next lease holder to inspect and remove this instance.
        if (!fs && action.state === "bound") {
          const saved = await this.db
            .updateTable("device_instances")
            .set({
              instance_limits: sql<string>`coalesce(instance_limits, '{}'::jsonb) || ${JSON.stringify({ docker: limits })}::jsonb`,
            })
            .where("org_id", "=", orgId)
            .where("device_id", "=", deviceId)
            .where("generation", "=", current.generation)
            .where("status", "=", "creating")
            .executeTakeFirstOrThrow();
          requireRow(saved.numUpdatedRows === 1n);
        }
      });
    };
    const boundAllocation = () =>
      allocation("instance")
        .where("allocation_id", "=", allocationId)
        .where("state", "=", "bound")
        .where("engine_id", "=", pair.engine_id)
        .where("deployment_id", "=", pair.deployment_id)
        .where("profile_digest", "=", hash);
    const openingPin = row.docker_incarnation;
    const deps: DockerRowDeps = {
      ...((call.method === "create" || call.method === "resume") && {
        verifiedIncarnation: async (value: string) => {
          await base.check();
          await this.fenced(base, current.generation, async () => {
            const existing = await boundAllocation().forUpdate().executeTakeFirstOrThrow();
            if (existing.docker_incarnation === value) return;
            // Only a verified resume may advance an existing pin. A delayed callback
            // must never overwrite a newer settle by another replica.
            requireRow(
              existing.docker_incarnation === openingPin &&
                (openingPin === null ||
                  (call.method === "resume" && existing.engine_resource_id === binding.instanceId)),
            );
            await this.db
              .updateTable("device_provider_allocations")
              .set({
                docker_incarnation: value,
                ...(openingPin === null && { docker_config: JSON.stringify(config) }),
              })
              .where("org_id", "=", orgId)
              .where("device_id", "=", deviceId)
              .where("allocation_id", "=", allocationId)
              .where("state", "=", "bound")
              .where("docker_incarnation", openingPin === null ? "is" : "=", openingPin)
              .returning("allocation_id")
              .executeTakeFirstOrThrow();
          });
        },
      }),
      profile,
      config,
      live: live.flatMap((r) => (r.tag ? [r.tag] : [])),
      ...(skillsSync && { skillsSync: true as const }),
      open: (o) => this.routes.open(o),
      bind: async (id, resource, signal) => {
        signal.throwIfAborted();
        requireRow(
          create &&
            id === allocationId &&
            (fs ? resource === names.fileSystem : /^[a-f0-9]{64}$/.test(resource)),
        );
        await change({ state: "bound", engine_resource_id: resource });
        return true;
      },
      // Only keyless allocations use this store. Registry credentials must go through CloudCredentials.
      store: {
        db: this.db,
        describe: async (org, id) => {
          requireRow(org === orgId && id === allocationId);
          return {
            orgId,
            deviceId,
            allocationId,
            provider,
            engineId: pair.engine_id,
            deploymentId: pair.deployment_id,
            version: null,
            namespace: "kernel",
            name: provider,
            origin,
          };
        },
        open: async () => {
          throw new Error("Docker uses keyless credentials");
        },
      },
    };
    if (dockerServiceMethods.has(call.method)) {
      const incarnation = row.docker_incarnation;
      requireRow(incarnation && "h" in call.args && call.args.h.networkFence);
      const token = call.args.h.networkFence.token;
      const locks = this.locks;
      requireRow(locks);
      let lost: AbortSignal | undefined;
      const check = async () => {
        lost?.throwIfAborted();
        const state = await instance().executeTakeFirstOrThrow();
        const limits = readInstanceLimits(state.instance_limits);
        requireRow(
          state.provider === provider &&
            state.status === "running" &&
            state.handle?.id === binding.instanceId &&
            !limits.pending &&
            !limits.unapplied &&
            networkGeneration(state) === token,
        );
        await boundAllocation()
          .where("engine_resource_id", "=", binding.instanceId)
          .where("docker_incarnation", "=", incarnation)
          .executeTakeFirstOrThrow();
        lost?.throwIfAborted();
      };
      deps.service = {
        incarnation,
        check,
        admission: this,
        run: async (fn) => {
          if (call.method !== "ensureService" && call.method !== "stopService") return fn();
          return locks.run(
            `docker-service:${allocationId}`,
            { ttlMs: 15000, waitMs: 5000, signal: base.signal },
            async (handle) => {
              lost = handle.lost;
              await check();
              return fn();
            },
          );
        },
      };
    }
    return {
      deps,
      binding,
      finish: async () => {
        if (destroy) await change({ state: "retired" });
      },
    };
  }
  /** Resolve only a durable debt, without loading the revision or its live grant. */
  async stopLaunches(
    b: import("../devices/grant-lifecycle.js").Binding,
    tags: readonly string[],
    signal: AbortSignal,
    check: () => Promise<void>,
  ) {
    const { org_id: org, device_id: device, docker_allocation_id: id } = b;
    requireRow(id && b.status === "stopping" && b.tree_id && b.placement_id && b.service);
    const resolve = async () => {
      await check();
      const owed = await this.db
        .selectFrom("device_docker_service_tags as t")
        .innerJoin("device_provider_stop_evidence as e", (j) =>
          j
            .onRef("e.org_id", "=", "t.org_id")
            .onRef("e.device_id", "=", "t.device_id")
            .onRef("e.source_id", "=", "t.binding_id"),
        )
        .select("t.tag")
        .where("t.org_id", "=", org)
        .where("t.device_id", "=", device)
        .where("t.binding_id", "=", b.id)
        .where("t.tag", "in", tags)
        .where("e.source_kind", "=", "binding")
        .where("e.target_kind", "=", "tree")
        .where("e.target_id", "=", JSON.stringify([b.placement_id, b.tree_id]))
        .where("e.allocation_id", "=", id)
        .where("e.retired_at", "is", null)
        .where("e.settled_at", "is", null)
        .execute();
      requireRow(owed.length === tags.length && tags.length > 0);
      const row = await this.db
        .selectFrom("device_provider_allocations")
        .selectAll()
        .where("org_id", "=", org)
        .where("device_id", "=", device)
        .where("allocation_id", "=", id)
        .where("provider", "=", "device-docker")
        .where("resource_role", "=", "instance")
        .where("state", "=", "bound")
        .where("engine_resource_id", "=", b.instance_id)
        .executeTakeFirstOrThrow();
      requireRow(
        row.docker_incarnation &&
          row.docker_config &&
          row.parent_fs_allocation_id &&
          row.credential_origin === "keyless" &&
          row.cleanup_credential_ref === null,
      );
      // A failed resume can leave the DB suspended after Engine unpause.
      // For owed stops only, stopDockerLaunches verifies the exact running container.
      const instance = await this.db
        .selectFrom("device_instances")
        .select(["instance_limits", "handle"])
        .where("org_id", "=", org)
        .where("device_id", "=", device)
        .where("provider", "=", "device-docker")
        .executeTakeFirstOrThrow();
      requireRow(instance.handle?.id === b.instance_id);
      const url = this.settings.get().sandbox.dockerEngine.url;
      const config = reviewedDockerConfig(row.docker_config, "device-only");
      const limits = dockerResources(instance.instance_limits);
      requireRow(url && digest(new URL(url).origin, config, limits, false) === row.profile_digest);
      return dockerProfile(row, limits, config);
    };
    const profile = await resolve();
    await this.routes.stopLaunches(profile, tags, signal, async () => {
      await resolve();
      signal.throwIfAborted();
    });
  }

  @Transactional()
  async admitService(
    key: BoundDeviceCall,
    writer: string,
    accountId: string,
    service: string,
    tag: string,
  ) {
    requireRow(key.provider === "device-docker" && key.holder === writer && !!writer);
    await this.db
      .selectFrom("devices as d")
      .innerJoin("device_provider_allocations as a", (j) =>
        j.onRef("a.org_id", "=", "d.org_id").onRef("a.device_id", "=", "d.id"),
      )
      .select("d.id")
      .where("d.org_id", "=", key.orgId)
      .where("d.id", "=", key.deviceId)
      .where("d.owner_account_id", "=", accountId)
      .where("d.provider", "=", "device-docker")
      .where("a.provider", "=", "device-docker")
      .where("a.allocation_id", "=", key.generation)
      .where("a.engine_resource_id", "=", key.instanceId)
      .where("a.resource_role", "=", "instance")
      .where("a.state", "=", "bound")
      .forUpdate()
      .executeTakeFirstOrThrow();
    const active = await this.db
      .selectFrom("device_work_bindings")
      .select(["id", "status", "account_id"])
      .where("org_id", "=", key.orgId)
      .where("device_id", "=", key.deviceId)
      .where("docker_allocation_id", "=", key.generation)
      .where("instance_id", "=", key.instanceId)
      .where("service", "=", service)
      .where("status", "!=", "stopped")
      .limit(2)
      .forUpdate()
      .execute();
    const current = active[0];
    if (
      active.length > 1 ||
      (current && (current.status !== "running" || current.account_id !== accountId))
    )
      throw new Error("Docker service tree unavailable");
    const id = current?.id ?? randomUUID();
    if (!current)
      await this.db
        .insertInto("device_work_bindings")
        .values({
          id,
          org_id: key.orgId,
          device_id: key.deviceId,
          account_id: accountId,
          instance_id: key.instanceId,
          docker_allocation_id: key.generation,
          service,
          placement_id: randomUUID(),
          tree_id: randomUUID(),
          status: "running",
          required_scope: "{}",
        })
        .execute();
    await this.db
      .insertInto("device_docker_service_tags")
      .values({ org_id: key.orgId, device_id: key.deviceId, binding_id: id, tag })
      .execute();
    requireRow(key.provider === "device-docker" && key.holder === writer && !!writer);
    return id;
  }

  /** A verified service.stop retires only the matching live tree. A competing
   * stopBinding owns its own evidence and must settle through the stop worker. */
  @Transactional()
  async serviceStopped(key: BoundDeviceCall, writer: string, service: string) {
    requireRow(key.provider === "device-docker" && key.holder === writer && !!writer);
    await this.db
      .updateTable("device_work_bindings")
      .set({ status: "stopped", stopped_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
      .where("org_id", "=", key.orgId)
      .where("device_id", "=", key.deviceId)
      .where("docker_allocation_id", "=", key.generation)
      .where("instance_id", "=", key.instanceId)
      .where("status", "=", "running")
      .where("service", "=", service)
      .execute();
    requireRow(key.provider === "device-docker" && key.holder === writer && !!writer);
  }
}
