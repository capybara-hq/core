import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import { CloudKeys } from "../erasure/cloud-keys.js";
import { E2B_ENDPOINT_SOURCE, type E2bEndpointSource } from "../erasure/e2b-inventory.js";
import { verifiedKill } from "../extensions/isolated/e2b-work.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import {
  authorityGrant,
  type DeviceCallAuthority,
  WORKER_AUTHORITY,
} from "./device-call-authority.js";
import { E2bCreateIntents } from "./e2b-create.js";
import type { CommandStopBinding } from "./provider-emergency-stop.js";
import { AGENT_DIGEST, agentFrame } from "./provider-transports/e2b-agent.js";
import { e2bResponseDomain } from "./provider-transports/e2b-profile.js";

type Key = { orgId: string; deviceId: string; instanceId: string; allocationId: string };
function refuse(): never {
  throw new Error("Unverified E2B maintenance target");
}

@Injectable()
export class E2bMaintenance {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(E2bCreateIntents) private readonly intents: E2bCreateIntents,
    @Inject(CloudKeys) private readonly keys: CloudKeys,
    @Inject(E2B_ENDPOINT_SOURCE) private readonly source: E2bEndpointSource,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}
  async route(key: Key, report = false) {
    const scope = currentScope();
    if (
      scope?.kind !== "org" ||
      scope.orgId !== key.orgId ||
      !/^[a-z0-9]{1,56}$/.test(key.instanceId)
    )
      refuse();
    const a = await this.db
      .selectFrom("device_provider_allocations")
      .selectAll()
      .where("org_id", "=", key.orgId)
      .where("device_id", "=", key.deviceId)
      .where("allocation_id", "=", key.allocationId)
      .where("provider", "=", "device-e2b")
      .where("resource_role", "=", "instance")
      .where("engine_resource_id", "=", key.instanceId)
      .where("state", "in", report ? ["bound"] : ["bound", "retiring"])
      .executeTakeFirstOrThrow();
    if (
      !a.cleanup_credential_ref ||
      a.deployment_id !== this.config.get().deployment.id ||
      a.credential_origin !== "platform"
    )
      refuse();
    return {
      orgId: key.orgId,
      deviceId: key.deviceId,
      allocationId: key.allocationId,
      resourceId: key.instanceId,
      provider: a.provider,
      generation: a.instance_generation,
      role: a.resource_role,
      engineId: a.engine_id,
      deploymentId: a.deployment_id,
      fence: a.fence,
      cleanupCredentialRef: a.cleanup_credential_ref,
      profileDigest: a.profile_digest,
    };
  }
  private async client(key: Key, signal: AbortSignal, check: () => Promise<void>, report = false) {
    const route = await this.route(key, report);
    const info = z
      .object({
        orgId: z.literal(key.orgId),
        allocationId: z.literal(key.allocationId),
        deviceId: z.literal(key.deviceId),
        provider: z.literal("device-e2b"),
        name: z.literal("device-e2b"),
        namespace: z.literal("kernel"),
        version: z.literal(route.cleanupCredentialRef),
        engineId: z.literal(route.engineId),
        deploymentId: z.literal(route.deploymentId),
        endpointDigest: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(await this.intents.store.describe(key.orgId, key.allocationId));
    const pin = Buffer.from(info.endpointDigest, "hex");
    const live = this.source.e2bEndpoint();
    // org-filter: deployment-wide one immutable cleanup route, selected by the original version.
    const endpoint = report
      ? live
      : await asPlatform("Resolve the E2B stop policy", async () => {
          const saved = await this.db
            .selectFrom("device_cleanup_routes as r")
            .innerJoin("device_cleanup_credentials as c", "c.route_version", "r.route_version")
            .select("r.e2b_private_policy")
            .where("c.version_id", "=", info.version)
            .where("r.endpoint_digest", "=", pin)
            .where("r.engine_id", "=", route.engineId)
            .where("r.deployment_id", "=", route.deploymentId)
            .where("r.provider", "=", "device-e2b")
            .executeTakeFirstOrThrow();
          return live.cleanup(pin, saved.e2b_private_policy, key.instanceId);
        });
    const { domain } = await endpoint.resolve(pin);
    const markers = await this.intents.markers();
    // org-filter: deployment-wide only the credential pinned by this allocation and its route.
    const plain = await asPlatform("Open the original E2B worker credential", () =>
      this.keys.openPlatform(info.version),
    );
    let apiKey: string;
    try {
      apiKey = z
        .object({ apiKey: z.string().min(1) })
        .parse(JSON.parse(plain.toString("utf8"))).apiKey;
    } finally {
      plain.fill(0);
    }
    const inspect = async () => {
      await check();
      signal.throwIfAborted();
      const result = await endpoint.requestFor(
        pin,
        ({ apiOrigin }) =>
          JSON.stringify({
            origin: apiOrigin,
            method: "GET",
            headers: { "X-API-Key": apiKey },
            path: "/sandboxes/" + key.instanceId,
            query: {},
          }),
        signal,
      );
      await check();
      signal.throwIfAborted();
      if (result.status !== 200) refuse();
      return z
        .object({
          sandboxID: z.literal(key.instanceId),
          domain: e2bResponseDomain(domain),
          metadata: z.object({
            "capybara-sandbox-name": z.literal(markers.sandbox(key.allocationId)),
            "capybara-deployment": z.literal(markers.deployment(route.deploymentId)),
          }),
          state: z.enum(["running", "paused"]),
          envdAccessToken: z.string().min(1).optional(),
        })
        .parse(result.body);
    };
    const token = async () => {
      const vm = await inspect();
      if (vm.state !== "running" || !vm.envdAccessToken) refuse();
      return vm.envdAccessToken;
    };
    const agent = (verb: string, fields: Record<string, unknown> = {}, tags: string[] = []) =>
      endpoint.runAgent(pin, key.instanceId, [verb, ...tags], agentFrame(fields), token, signal);
    return { inspect, agent };
  }
  get reportCap() {
    return this.config.get().sandbox.maxConcurrentCommands;
  }
  async report(
    key: Key,
    authority: DeviceCallAuthority,
    signal: AbortSignal,
    check: () => Promise<void>,
  ) {
    if (authority !== WORKER_AUTHORITY || authorityGrant(authority)?.base.kind !== "worker")
      refuse();
    const vm = await this.client(key, signal, check, true);
    const { state } = await vm.inspect();
    return {
      revision: "e2b-v2-" + AGENT_DIGEST,
      description: {
        en: `E2B sandbox is ${state}. Files persist while paused. Network changes cannot undo earlier transfers.`,
      },
      home: null,
      limits: [],
      reset: true,
    };
  }
  async kill(key: Key, tags: string[], signal: AbortSignal, check: () => Promise<void>) {
    if (!tags.length || tags.length > 4096) refuse();
    await check();
    const vm = await this.client(key, signal, check);
    for (let i = 0; i < tags.length; i += 1000)
      await this.intents.stopTags(key, tags.slice(i, i + 1000));
    await check();
    z.object({ contract: z.literal(2), treeSha256: z.literal(AGENT_DIGEST) }).parse(
      await vm.agent("version"),
    );
    for (let i = 0; i < tags.length; i += 1000) await verifiedKill(vm, tags.slice(i, i + 1000));
    await check();
  }
  async binding(key: Key): Promise<CommandStopBinding> {
    const cloud = await this.route(key);
    return {
      cloud,
      transport: {
        stop: async (target, signal, track) => {
          if (
            target.transport.kind !== "e2b" ||
            target.transport.allocationId !== key.allocationId ||
            target.instanceId !== key.instanceId ||
            target.generation !== cloud.generation ||
            target.orgId !== key.orgId ||
            target.deviceId !== key.deviceId ||
            target.obligation.kind !== "kill"
          )
            refuse();
          const send = this.kill(key, [target.obligation.tag], signal, target.check);
          track?.(send);
          await send;
          return { target, admissionFenced: true, descendantsExited: true };
        },
      },
    };
  }
}
