import { randomUUID } from "node:crypto";
import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  type DeviceProvider,
  type DeviceStream,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { E2B_DEVICE_METHODS } from "../ctx/device-provider-check.js";
import {
  type DeviceHostMethod,
  deviceCallArgs,
  sandboxNameOf,
} from "../extensions/isolated/codecs/device-arguments.js";
import {
  type DeviceCall,
  parseDeviceCall,
  parseDeviceDescriptor,
} from "../extensions/isolated/codecs/device-provider.js";
import { isolatedRevisionOf } from "../extensions/isolated/cold-start.js";
import { type ExtensionPointEntry, ExtensionRegistry } from "../extensions/registry.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { authorityGrant } from "./device-call-authority.js";
import type { DeviceCallScope } from "./isolated-device-seam.js";
import { networkGeneration, readInstanceLimits } from "./modes.js";
import { narrowAllows } from "./narrow-device-call.js";
import type { BoundDeviceCall } from "./provider-dispatch.js";
import { WORKER_METHODS } from "./provider-transports/local.js";
import { isStreamBinding } from "./stream-binding.js";

const provider = "device-e2b";
function requireBinding(ok: unknown): asserts ok {
  if (!ok) throw new Error("E2B device authority unavailable");
}

/** Bind the kernel's provider entry to one lease. Only the revision's broker owns the E2B client. */
@Injectable()
export class E2bDispatch {
  constructor(
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  facade(entry: ExtensionPointEntry) {
    const point = entry.impl as DeviceProvider;
    const current = this.registry.servingDeviceInstance(entry);
    const revision = isolatedRevisionOf(point);
    const descriptor = parseDeviceDescriptor(provider, {
      transport: "e2b",
      declarations: point.declarations,
      methods: E2B_DEVICE_METHODS,
    });
    return (scope?: DeviceCallScope): DeviceProvider => {
      const impl: Record<string, unknown> = { declarations: descriptor.declarations };
      for (const method of E2B_DEVICE_METHODS) {
        impl[method] = async (...positional: unknown[]) => {
          // Reports go directly to E2bMaintenance in DeviceReports, never through a child.
          requireBinding(
            method !== "report" &&
              entry.plugin === provider &&
              current?.isolated &&
              revision &&
              scope &&
              scope.deviceId === scope.lease.deviceId,
          );
          const { lease, deviceId } = scope;
          const auth = authorityGrant(scope.authority);
          const org = currentScope();
          requireBinding(auth && org?.kind === "org" && lease.token);
          const { orgId } = org;
          const { args, signal } = deviceCallArgs(method, positional);
          const call = parseDeviceCall(
            { method, args },
            { descriptor, maxWriteBytes: 8 * 1024 * 1024 },
          ) as Extract<DeviceCall, { method: DeviceHostMethod }>;
          const name = sandboxNameOf(call);
          requireBinding(name === undefined || name === `cap-device-${deviceId}`);
          const narrow = auth.narrow;
          const owner = narrow?.methods.includes(method) ? narrow : undefined;
          if (auth.base.kind === "worker" && !owner)
            requireBinding(WORKER_METHODS.some((m) => m === method));
          if (owner)
            requireBinding(
              owner.orgId === orgId && narrowAllows(owner, provider, deviceId, method, call.args),
            );
          const viewer = scope.stream;
          const stream = method === "openStream" ? scope.stream : undefined;
          if (method === "openStream") requireBinding(isStreamBinding(stream));
          if (viewer && call.method !== "openStream") {
            requireBinding(
              isStreamBinding(viewer) &&
                call.method === "ensureService" &&
                call.args.ifRunning === true &&
                viewer.service === call.args.spec.name &&
                viewer.deviceId === deviceId &&
                viewer.orgId === orgId &&
                viewer.provider === provider &&
                viewer.holdToken === lease.token &&
                auth.base.kind === "account" &&
                viewer.accountId === auth.base.accountId &&
                viewer.conversationId === auth.base.conversationId,
            );
          }
          const parentDeadline =
            viewer?.expiresAt ??
            performance.now() + (call.method === "exec" ? call.args.req.timeoutMs + 30000 : 60000);
          const dispatch = async (active: AbortSignal) => {
            const live = async () => {
              active.throwIfAborted();
              requireBinding(
                this.registry.servingDeviceInstance(entry) === current &&
                  (await current.confirmE2bProvider()) &&
                  (!owner || (await owner.live())) &&
                  (!viewer || (viewer.connectionLive() && (await viewer.holdLive()))) &&
                  (await lease.renew()) &&
                  this.registry.servingDeviceInstance(entry) === current &&
                  performance.now() < parentDeadline,
              );
              active.throwIfAborted();
            };
            const exclusive = lease.kind === "exclusive";
            return this.dispatch(point, call, {
              provider,
              revision,
              orgId,
              deviceId,
              point: DEVICE_PROVIDER_EXTENSION_POINT,
              principal: owner?.owner ?? auth.base,
              method,
              holder: lease.token,
              signal: active,
              check: live,
              parentDeadline,
              dispose: () => {},
              ...(exclusive && { exclusive: true }),
              ...(stream && { stream }),
            });
          };
          // abort-any(short): one call or viewer hold on this revision and lease.
          const lifetime = AbortSignal.any([signal, current.signal, lease.signal]);
          if (!stream) return entry.inflight.run(lifetime, dispatch);
          const held = entry.inflight.enter(lifetime);
          try {
            const opened = (await dispatch(held.signal)) as DeviceStream;
            void opened.closed.then(
              () => held.leave(),
              () => held.leave(),
            );
            return opened;
          } catch (err) {
            held.leave();
            throw err;
          }
        };
      }
      return impl as unknown as DeviceProvider;
    };
  }

  /** Resolve a single allocation under the caller's lease. The broker rechecks this
   * binding around each effect, including relay frames after the initial open. */
  private async dispatch(
    point: DeviceProvider,
    call: Extract<DeviceCall, { method: DeviceHostMethod }>,
    base: Omit<BoundDeviceCall, "instanceId" | "generation">,
  ) {
    const { check: live, orgId, deviceId, exclusive, stream, method } = base;
    await live();

    const remove = method === "destroyFileSystem" || method === "destroyFileSystemByName";
    const pause = method === "destroy" || method === "destroyByName";
    const provision = method === "createFileSystem";
    const lifecycle =
      provision ||
      remove ||
      pause ||
      method === "suspend" ||
      method === "resume" ||
      method === "create";
    if (lifecycle) requireBinding(exclusive);
    const instance = () => this.readE2bInstance(orgId, deviceId);
    const allocation = () => this.readActiveE2bAllocation(orgId, deviceId);
    const initial = await instance();
    const row = await allocation();
    if (remove) await this.assertNoOutstandingCreateIntents(orgId, deviceId, row);
    if (row) {
      requireBinding(
        row.state === "bound" && row.resource_role === "instance" && row.engine_resource_id,
      );
    }
    if (provision) requireBinding(initial.status === "creating" && !initial.fs_handle);
    if (!row && !provision) {
      await this.verifyRetiredRemoval(orgId, deviceId, initial, call, remove || pause, live);
      return;
    }
    const generation = row?.allocation_id ?? randomUUID();
    const instanceId = row?.engine_resource_id ?? `cap-device-${deviceId}`;
    validateBoundCallHandles(call, initial, instanceId, pause);
    const check = async () => {
      const state = await instance();
      checkLiveInstanceBinding(state, initial, call, method, lifecycle, instanceId);
      checkAllocationBinding(await allocation(), row, generation, instanceId);
      await live();
    };
    await check();
    // Recover a committed create whose holder lost its lease before publishing fs_handle.
    if (provision && row) {
      await this.db
        .selectFrom("device_create_intents")
        .select("allocation_id")
        .where("org_id", "=", orgId)
        .where("allocation_id", "=", generation)
        .where("phase", "=", "identified")
        .where("engine_resource_id", "=", instanceId)
        .executeTakeFirstOrThrow();
      await check();
      return { id: instanceId };
    }
    let receipt: Promise<boolean> | undefined;
    const bound: BoundDeviceCall = {
      ...base,
      generation,
      instanceId,
      check,
      ...(remove && {
        observeE2bRemoval: (confirmed: Promise<boolean>) => {
          receipt = confirmed;
        },
      }),
    };
    // Loading revision during registry initialization would cycle through DeviceProviders.
    const { invokeIsolatedDevice } = await import("../extensions/isolated/revision.js");
    let result: unknown;
    let confirmed = false;
    try {
      result = await invokeIsolatedDevice(point, bound, call);
    } finally {
      // The RPC may abort while the endpoint is answering. Hold the generation
      // fence through settlement, without issuing another request or requiring a grant.
      confirmed = !!(await receipt);
      if (confirmed) await this.retire(bound, initial.generation);
    }
    try {
      if (remove) requireBinding(confirmed);
      else await check();
    } catch (err) {
      if (stream) (result as DeviceStream).close("failed");
      throw err;
    }
    return result === null ? undefined : result;
  }

  /** Only confirmed filesystem removal ends the allocation. Destroying a handle just pauses it. */
  @Transactional()
  private async retire(
    { orgId, deviceId, generation, instanceId }: BoundDeviceCall,
    fence: number,
  ) {
    await this.db
      .selectFrom("device_instances")
      .select("generation")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("provider", "=", provider)
      .where("generation", "=", fence)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const intent = await this.db
      .updateTable("device_create_intents")
      .set({ phase: "deleted", claim_until: null })
      .where("org_id", "=", orgId)
      .where("allocation_id", "=", generation)
      .where("provider", "=", provider)
      .where("phase", "=", "identified")
      .where("engine_resource_id", "=", instanceId)
      .executeTakeFirst();
    requireBinding(intent.numUpdatedRows === 1n);
    const allocation = await this.db
      .updateTable("device_provider_allocations")
      .set({ state: "retired" })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("allocation_id", "=", generation)
      .where("provider", "=", provider)
      .where("state", "=", "bound")
      .where("engine_resource_id", "=", instanceId)
      .executeTakeFirst();
    requireBinding(allocation.numUpdatedRows === 1n);
  }

  private readE2bInstance(orgId: string, deviceId: string) {
    return this.db
      .selectFrom("device_instances")
      .select(["generation", "status", "handle", "fs_handle", "instance_limits"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("provider", "=", provider)
      .executeTakeFirstOrThrow();
  }

  private async readActiveE2bAllocation(orgId: string, deviceId: string) {
    const rows = await this.db
      .selectFrom("device_provider_allocations")
      .select(["allocation_id", "engine_resource_id", "state", "resource_role"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("provider", "=", provider)
      .where("state", "!=", "retired")
      .limit(2)
      .execute();
    requireBinding(rows.length <= 1);
    return rows[0];
  }

  private async assertNoOutstandingCreateIntents(
    orgId: string,
    deviceId: string,
    row: { allocation_id: string; state: string } | undefined,
  ): Promise<void> {
    // A retired allocation may still have a VM after reconcile abandoned a lost create.
    // Only the live allocation this call removes can still have an identified intent.
    let outstanding = this.db
      .selectFrom("device_create_intents as i")
      .innerJoin("device_provider_allocations as a", "a.allocation_id", "i.allocation_id")
      .select("i.allocation_id")
      .where("i.org_id", "=", orgId)
      .where("a.org_id", "=", orgId)
      .where("a.device_id", "=", deviceId)
      .where("a.provider", "=", provider)
      .where("i.phase", "not in", ["no_effect", "deleted"]);
    if (row?.state === "bound") {
      outstanding = outstanding.where((eb) =>
        eb.or([eb("i.allocation_id", "!=", row.allocation_id), eb("i.phase", "!=", "identified")]),
      );
    }
    if (await outstanding.executeTakeFirst()) {
      throw new Error(
        "An unresolved E2B create may still hold files. Restore access with the pinned E2B key and retry after the inventory sweep. Follow the documented E2B cleanup procedure. If the pinned key is retired or lost, escalate to the deployment owner. Manual deletion does not release the hold.",
      );
    }
  }

  private async verifyRetiredRemoval(
    orgId: string,
    deviceId: string,
    initial: { handle: { id: string } | null; fs_handle: { id: string } | null },
    call: Extract<DeviceCall, { method: DeviceHostMethod }>,
    allowMissing: boolean,
    live: () => Promise<void>,
  ): Promise<void> {
    requireBinding(allowMissing);
    // The DELETE transaction can commit before SandboxService clears its handles.
    // An outstanding handle requires both halves of the exact deletion evidence.
    const previous = initial.fs_handle?.id ?? initial.handle?.id;
    if ("h" in call.args) requireBinding(call.args.h.id === previous);
    if ("fileSystem" in call.args) requireBinding(call.args.fileSystem.id === previous);
    if (previous) {
      requireBinding(!initial.handle || initial.handle.id === previous);
      await this.db
        .selectFrom("device_create_intents as i")
        .innerJoin("device_provider_allocations as a", "a.allocation_id", "i.allocation_id")
        .select("a.allocation_id")
        .where("i.org_id", "=", orgId)
        .where("a.org_id", "=", orgId)
        .where("a.device_id", "=", deviceId)
        .where("a.provider", "=", provider)
        .where("a.resource_role", "=", "instance")
        .where("a.state", "=", "retired")
        .where("i.phase", "=", "deleted")
        .where("i.engine_resource_id", "=", previous)
        .where("a.engine_resource_id", "=", previous)
        .executeTakeFirstOrThrow();
    }
    await live();
  }
}

function validateBoundCallHandles(
  call: Extract<DeviceCall, { method: DeviceHostMethod }>,
  initial: {
    generation: number;
    status: string;
    handle: { id: string } | null;
    fs_handle: { id: string } | null;
  },
  instanceId: string,
  pause: boolean,
): void {
  if ("h" in call.args) {
    requireBinding(
      call.args.h.id === instanceId &&
        (initial.handle?.id === instanceId ||
          (pause && initial.status === "creating" && !initial.handle)),
    );
  }
  if ("fileSystem" in call.args) {
    requireBinding(call.args.fileSystem.id === instanceId && initial.fs_handle?.id === instanceId);
  }
  if (call.method === "create") {
    requireBinding(initial.status === "creating" && initial.generation === call.args.fence.token);
  }
  if (initial.fs_handle) requireBinding(initial.fs_handle.id === instanceId);
}

function checkLiveInstanceBinding(
  state: {
    generation: number;
    status: string;
    handle: { id: string } | null;
    instance_limits: unknown;
  },
  initial: { generation: number },
  call: Extract<DeviceCall, { method: DeviceHostMethod }>,
  method: DeviceCall["method"],
  lifecycle: boolean,
  instanceId: string,
): void {
  requireBinding(state.generation === initial.generation);
  if (lifecycle) return;
  // A pre-resume revocation targets the original handle and tag, even while
  // suspended. The backend records the stop without waking the sandbox.
  requireBinding(
    (state.status === "running" || (method === "kill" && state.status === "suspended")) &&
      state.handle?.id === instanceId,
  );
  if (method !== "kill" && "h" in call.args && call.args.h.networkFence) {
    const limits = readInstanceLimits(state.instance_limits);
    requireBinding(
      !limits.pending &&
        !limits.unapplied &&
        networkGeneration(state) === call.args.h.networkFence.token,
    );
  }
}

function checkAllocationBinding(
  now:
    | {
        allocation_id: string;
        state: string;
        engine_resource_id: string | null;
        resource_role: string;
      }
    | undefined,
  row: unknown,
  generation: string,
  instanceId: string,
): void {
  if (row) {
    requireBinding(
      now?.allocation_id === generation &&
        now.state === "bound" &&
        now.engine_resource_id === instanceId &&
        now.resource_role === "instance",
    );
  } else if (now) {
    requireBinding(
      now.allocation_id === generation &&
        now.resource_role === "instance" &&
        (now.state === "reserved" || now.state === "bound"),
    );
  }
}
