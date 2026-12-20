import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { z } from "zod";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { CREATE_FENCE_MS } from "../sandbox/e2b-create.js";
import { E2bMarkers } from "../sandbox/e2b-markers.js";
import { confirmsE2bNetwork } from "../sandbox/provider-transports/e2b-egress.js";
import { isE2bError } from "../sandbox/provider-transports/e2b-endpoint.js";
import { e2bRequestDigest, e2bResponseDomain } from "../sandbox/provider-transports/e2b-profile.js";
import {
  type Access,
  CloudErasureHost,
  type Observation,
  type Receipt,
  type Request,
  type Stopped,
  type Target,
} from "./cloud-recovery.js";
import { E2B_ENDPOINT_SOURCE, type E2bEndpointSource } from "./e2b-inventory.js";

function refuse(): never {
  throw new Error("Unverified E2B cleanup");
}
const owned = {
  independentExactInspection: true,
  exclusiveImmutable: true,
  uniqueMatch: true,
  fullMarkerAndRole: true,
};
const sandboxId = z.string().regex(/^[a-z0-9]{1,56}$/);
const name = "capybara-sandbox-name",
  deployment = "capybara-deployment";

@Injectable()
export class E2bCloudErasure extends CloudErasureHost {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(E2bMarkers) private readonly markers: E2bMarkers,
    @Inject(E2B_ENDPOINT_SOURCE) private readonly source: E2bEndpointSource,
  ) {
    super();
  }

  private async route(pin: Request | Target, access: Access) {
    const id = "allocation_id" in pin ? pin.allocation_id : pin.allocationId;
    if (
      pin.provider !== "device-e2b" ||
      pin.credential_origin !== "platform" ||
      !pin.credential_version ||
      !id ||
      !access.credential
    )
      refuse();
    const endpoint = this.source
      .e2bEndpoint()
      .cleanup(
        pin.endpoint_digest,
        pin.e2b_private_policy,
        "engine_resource_id" in pin ? pin.engine_resource_id : undefined,
      );
    const { domain } = await endpoint.resolve(pin.endpoint_digest);
    const markers = await this.markers.markers();
    const own = markers.sandbox(id),
      team = markers.deployment(pin.deployment_id);
    const { apiKey } = z
      .object({ apiKey: z.string().min(1) })
      .parse(JSON.parse(access.credential.toString("utf8")));
    const send = (
      method: string,
      path: string,
      query: Record<string, string> = {},
      body?: unknown,
    ) => {
      access.signal.throwIfAborted();
      return endpoint.requestFor(
        pin.endpoint_digest,
        ({ apiOrigin }) =>
          JSON.stringify({
            origin: apiOrigin,
            method,
            path,
            query,
            headers: {
              "X-API-Key": apiKey,
              ...(body !== undefined && { "Content-Type": "application/json" }),
            },
            body,
          }),
        access.signal,
      );
    };
    const identity = z.object({
      sandboxID: sandboxId,
      metadata: z.object({ [name]: z.literal(own), [deployment]: z.literal(team) }),
    });
    const list = async () => {
      const ids = new Set<string>(),
        seen = new Set<string>();
      let nextToken: string | undefined;
      for (let page = 0; page < 10; page++) {
        const reply = await send("GET", "/v2/sandboxes", {
          metadata: name + "=" + own,
          state: "running,paused",
          limit: "100",
          ...(nextToken && { nextToken }),
        });
        if (reply.status !== 200) refuse();
        const pageItems = z.array(identity).max(100).parse(reply.body);
        if (!pageItems.length && reply.nextToken !== undefined) refuse();
        for (const item of pageItems) ids.add(item.sandboxID);
        nextToken = reply.nextToken;
        if (nextToken === undefined) return [...ids];
        if (!nextToken || seen.has(nextToken)) refuse();
        seen.add(nextToken);
      }
      return refuse();
    };
    const inspect = async (resource: string, requireClosed = false) => {
      const reply = await send("GET", "/sandboxes/" + sandboxId.parse(resource));
      if (reply.status === 404 && isE2bError(reply)) return;
      if (reply.status !== 200) refuse();
      const vm = identity
        .extend({
          sandboxID: z.literal(resource),
          domain: e2bResponseDomain(domain),
          templateID: z.string().min(1),
          state: z.enum(["running", "paused"]),
        })
        .parse(reply.body);
      if (requireClosed && !confirmsE2bNetwork(reply.body, { allow_internet_access: false }))
        refuse();
      return {
        ...vm,
        digest: e2bRequestDigest({
          domain,
          templateID: vm.templateID,
          sandboxMarker: own,
          deploymentMarker: team,
        }),
      };
    };
    return { list, inspect, send };
  }

  // The terminal handoff can outlive the org. The immutable copy of dispatch_until
  // survives it. Allow an extra millisecond for the driver's timestamp truncation.
  private async evidence(pin: Request | Target) {
    const id = "allocation_id" in pin ? pin.allocation_id : pin.allocationId;
    if (!id) refuse();
    // org-filter: deployment-wide verify one terminal allocation and all outstanding stop evidence.
    return asPlatform("Verify E2B terminal handoff", async () => {
      const {
        rows: [row],
      } = await sql<{ closed: boolean; clear: boolean; fenced: boolean; final: boolean }>`
        SELECT NOT EXISTS (
          SELECT FROM capybara.device_provider_allocations
          WHERE allocation_id=${id} AND state NOT IN ('retiring','retired')
        ) AS closed,
        NOT EXISTS (
          SELECT FROM capybara.device_provider_stop_evidence
          WHERE allocation_id=${id} AND settled_at IS NULL AND retired_at IS NULL
        ) AS clear,
        clock_timestamp() > ${pin.dispatchUntil ?? null}::timestamptz
          + ${CREATE_FENCE_MS + 1} * interval '1 millisecond' AS fenced,
        NOT EXISTS (
          SELECT FROM capybara.device_create_intents
          WHERE allocation_id=${id} AND (phase='pending'
            OR dispatch_until + ${CREATE_FENCE_MS} * interval '1 millisecond' >= clock_timestamp())
        ) AS final
      `.execute(this.db.db);
      if (!row?.closed) refuse();
      return { ...row, final: row.fenced && row.final };
    });
  }
  override async lookup(pin: Request, access: Access): Promise<Receipt | undefined> {
    if (pin.provider !== "device-e2b" || pin.resource_role !== "instance") return;
    const evidence = await this.evidence(pin);
    const route = await this.route(pin, access);
    if (!evidence.fenced) return;
    const ids = await route.list();
    const proof = { ...pin, authenticated: true, terminal: true, lateSendExcluded: true };
    if (!ids.length && evidence.final) return { ...proof, result: "no_effect" };
    if (ids.length !== 1 || !ids[0]) return;
    const vm = await route.inspect(ids[0]);
    if (!vm || !pin.requestDigest?.equals(vm.digest)) return;
    return {
      ...proof,
      result: "identified",
      engine_resource_id: vm.sandboxID,
      inspected: { ...pin, ...owned, engine_resource_id: vm.sandboxID },
    };
  }
  override async inspect(pin: Target, access: Access): Promise<Observation | undefined> {
    if (pin.provider !== "device-e2b") return;
    const evidence = await this.evidence(pin);
    const route = await this.route(pin, access);
    const vm = await route.inspect(pin.engine_resource_id);
    const proof = { ...pin, authenticated: true, fresh: true, futureStartsExcluded: true };
    if (vm)
      return {
        ...proof,
        ...owned,
        state: vm.state === "paused" ? "stopped" : "running",
        dependenciesCleared: evidence.clear,
      };
    if (!evidence.final || (await route.list()).length) return;
    return {
      ...proof,
      state: "absent",
      documentedMissing: true,
      noOutstandingCreate: true,
      noOwnershipMatches: true,
      inventory: "e2b_running_and_paused",
    };
  }
  override async stop(pin: Target, access: Access) {
    await this.evidence(pin);
    const route = await this.route(pin, access);
    const before = await route.inspect(pin.engine_resource_id);
    if (before?.state !== "running") refuse();
    const path = "/sandboxes/" + pin.engine_resource_id;
    if (
      (await route.send("PUT", path + "/network", {}, { allow_internet_access: false })).status !==
      204
    )
      refuse();
    const after = await route.inspect(pin.engine_resource_id, true);
    if (!after || !after.digest.equals(before.digest)) refuse();
    if ((await route.send("POST", path + "/pause", {}, { memory: false })).status !== 204) refuse();
  }
  protected override async remove({ target }: Stopped, access: Access) {
    const evidence = await this.evidence(target);
    if (!evidence.clear) refuse();
    const route = await this.route(target, access);
    if ((await route.inspect(target.engine_resource_id))?.state !== "paused") refuse();
    if ((await route.send("DELETE", "/sandboxes/" + target.engine_resource_id)).status !== 204)
      refuse();
  }
}
