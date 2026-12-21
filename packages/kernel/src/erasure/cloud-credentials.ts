import { randomUUID, timingSafeEqual } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { DeviceCredentialStore } from "../extensions/isolated/device-provider-credentials.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { CloudKeys } from "./cloud-keys.js";

function refuse(): never {
  throw new Error("Cloud credential unavailable");
}

/**
 * Retained platform credential versions (E2B transport spec §3.2). The only path that seals an
 * engine key, and the production read-only `DeviceCredentialStore`: `describe` and `open` start
 * from the allocation's own pin, never from a caller-selected or latest version.
 */
@Injectable()
export class CloudCredentials implements DeviceCredentialStore {
  constructor(
    @Inject(KernelDb) readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(CloudKeys) private readonly keys: CloudKeys,
  ) {}

  get db() {
    return this.kdb;
  }

  /**
   * The version a create pins for the live key, inside the create-intent transaction. The route
   * row lock serializes snapshots of one route. Only the head (highest seq) is compared, under its
   * own fingerprint key version: a match reuses it, anything else appends a new head, so A → B → A
   * gives three versions and the live key is always the head. A key matching any retired
   * version of the route (its tombstone outlives the version) refuses: it must change.
   */
  @Transactional({ propagation: "mandatory" })
  async snapshot(routeVersion: string, apiKey: string): Promise<string> {
    if (!apiKey) refuse();
    // org-filter: deployment-wide retained versions of one route; the intent stays org-scoped.
    return asPlatform("device-e2b credential snapshot", async () => {
      const route = await this.kdb
        .selectFrom("device_cleanup_routes")
        .select(["route_version", "credential_origin"])
        .where("route_version", "=", routeVersion)
        .forUpdate()
        .executeTakeFirst();
      if (!route || route.credential_origin !== "platform") refuse();
      // A retired key stays refused after release deleted its version, and after other keys.
      const tombstones = await this.kdb
        .selectFrom("device_cleanup_retired_fingerprints")
        .select(["fingerprint_key_version", "fingerprint"])
        .where("route_version", "=", routeVersion)
        .execute();
      const digests = new Map<string, Buffer>();
      for (const tombstone of tombstones) {
        const keyVersion = tombstone.fingerprint_key_version;
        let digest = digests.get(keyVersion);
        if (!digest) {
          digest = (await this.keys.fingerprint(routeVersion, apiKey, keyVersion)).digest;
          digests.set(keyVersion, digest);
        }
        if (timingSafeEqual(digest, tombstone.fingerprint)) refuse();
      }
      // FOR SHARE: a reused head cannot be released before the caller's reservation pins it.
      const head = await this.kdb
        .selectFrom("device_cleanup_credentials")
        .select(["version_id", "fingerprint", "fingerprint_key_version", "retired_at"])
        .where("route_version", "=", routeVersion)
        .orderBy("seq", "desc")
        .limit(1)
        .forShare()
        .executeTakeFirst();
      if (head?.fingerprint && head.fingerprint_key_version) {
        const { digest } = await this.keys.fingerprint(
          routeVersion,
          apiKey,
          head.fingerprint_key_version,
        );
        if (timingSafeEqual(digest, head.fingerprint)) {
          if (head.retired_at) refuse();
          return head.version_id;
        }
      }
      const version = randomUUID();
      const mark = await this.keys.fingerprint(routeVersion, apiKey);
      const plain = Buffer.from(JSON.stringify({ apiKey }));
      try {
        await this.kdb
          .insertInto("device_cleanup_credentials")
          .values({
            version_id: version,
            route_version: routeVersion,
            ...this.keys.sealPlatform(routeVersion, version, plain),
            fingerprint: mark.digest,
            fingerprint_key_version: mark.key_version,
          })
          .execute();
      } finally {
        plain.fill(0);
      }
      return version;
    });
  }

  /** The independently retained destination of an allocation's pin: its route, never a secret. */
  async describe(orgId: string, allocationId: string) {
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== orgId) refuse();
    const row = await this.kdb
      .selectFrom("device_provider_allocations")
      .select([
        "device_id",
        "provider",
        "engine_id",
        "deployment_id",
        "credential_origin",
        "platform_credential_ref",
      ])
      .where("org_id", "=", orgId)
      .where("allocation_id", "=", allocationId)
      .executeTakeFirst();
    if (!row || row.credential_origin !== "platform" || !row.platform_credential_ref) return;
    const version = row.platform_credential_ref;
    // org-filter: deployment-wide the route of one retained version named by the org's own pin.
    const route = await asPlatform("describe a device credential pin", () =>
      this.kdb
        .selectFrom("device_cleanup_credentials as c")
        .innerJoin("device_cleanup_routes as r", "r.route_version", "c.route_version")
        .select(["r.provider", "r.engine_id", "r.deployment_id", "r.endpoint_digest"])
        .where("c.version_id", "=", version)
        .executeTakeFirst(),
    );
    if (
      !route ||
      route.provider !== row.provider ||
      route.engine_id !== row.engine_id ||
      route.deployment_id !== row.deployment_id
    )
      return;
    return {
      orgId,
      deviceId: row.device_id,
      allocationId,
      provider: row.provider,
      engineId: row.engine_id,
      deploymentId: row.deployment_id,
      version,
      namespace: "kernel" as const,
      name: row.provider,
      endpointDigest: route.endpoint_digest.toString("hex"),
    };
  }

  /** Opens the allocation's own pinned version for its create or work: refused for a retired
   * version, another allocation's version, or an allocation that is no longer live. */
  async open(
    orgId: string,
    allocationId: string,
    namespace: "kernel",
    name: "device-docker" | "device-e2b" | "device-kubernetes",
    version: string,
  ): Promise<unknown> {
    const scope = currentScope();
    if (
      scope?.kind !== "org" ||
      scope.orgId !== orgId ||
      namespace !== "kernel" ||
      name === "device-kubernetes"
    )
      refuse();
    const row = await this.kdb
      .selectFrom("device_provider_allocations")
      .select(["provider", "state", "credential_origin", "platform_credential_ref"])
      .where("org_id", "=", orgId)
      .where("allocation_id", "=", allocationId)
      .executeTakeFirst();
    if (
      !row ||
      row.provider !== name ||
      row.credential_origin !== "platform" ||
      row.platform_credential_ref !== version ||
      (row.state !== "reserved" && row.state !== "bound")
    )
      refuse();
    // org-filter: deployment-wide one retained version, the allocation's own pin.
    const plain = await asPlatform("open a device credential pin", () =>
      this.keys.openPlatform(version),
    );
    try {
      return JSON.parse(plain.toString("utf8"));
    } catch {
      refuse();
    } finally {
      plain.fill(0);
    }
  }
}
