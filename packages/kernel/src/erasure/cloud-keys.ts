import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import {
  cleanupDigestAad,
  cleanupFields,
  cleanupPlatformAad,
  cleanupResourceAad,
  type Keyring,
  orgCleanupCipher,
} from "../ctx/secrets.js";
import type {
  DeviceCleanupDigestKeysTable,
  DeviceCleanupDigestsTable,
  DeviceCleanupRecoveryTable,
  DeviceCleanupResourcesTable,
  DeviceCreateIntentsTable,
} from "../db/kernel-schema.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KEYRING } from "../infra/tokens.js";

type Intent = Selectable<DeviceCreateIntentsTable>;
type Key = DeviceCleanupDigestsTable;
type Resource = Omit<DeviceCleanupResourcesTable, keyof Key>;
type Pin = Pick<Intent, "provider" | "route_version" | "credential_origin" | "platform_version">;
type Lookup = Omit<Resource, "engine_resource_id"> &
  Pin &
  Pick<Intent, "allocation_id" | "resource_role" | "instance_generation" | "fence"> & {
    created_at_exact: string;
  };
type Binding = Lookup | Resource;
type Work = (Resource & Selectable<DeviceCleanupRecoveryTable>) | (Lookup & Key);

function refuse(): never {
  throw new Error("Cloud cleanup material unavailable");
}
function requirePlatform() {
  if (currentScope()?.kind !== "platform") refuse();
}

function message(binding: Binding): string {
  if ("engine_resource_id" in binding && binding.engine_resource_id != null) {
    return `device-cleanup/resource/v1\0${cleanupResourceAad(binding)}`;
  }
  if (!("allocation_id" in binding) || binding.credential_origin === "org") refuse();
  // extract(epoch from created_at)::text keeps the original microseconds across replicas.
  const fields = cleanupFields(
    binding.allocation_id,
    binding.provider,
    binding.deployment_id,
    binding.engine_id,
    binding.instance_generation,
    binding.resource_role,
    binding.created_at_exact,
    binding.route_version,
    binding.credential_origin,
    binding.platform_version ?? "",
    binding.fence,
  );
  return `device-cleanup/lookup/v1\0${fields}`;
}

@Injectable()
export class CloudKeys {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KEYRING) private readonly ring: Keyring,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  private unwrap(master: string, data: Buffer, aad: string) {
    try {
      return this.ring.unwrap(master, data, aad);
    } catch {
      refuse();
    }
  }

  private digest(version: DeviceCleanupDigestKeysTable, input: string): Key {
    const key = this.unwrap(
      version.master_key_id,
      version.ciphertext,
      cleanupDigestAad(version.version_id),
    );
    try {
      if (key.length !== 32) refuse();
      return {
        key_version: version.version_id,
        digest: createHmac("sha256", key).update(input).digest(),
      };
    } finally {
      key.fill(0);
    }
  }

  /** All digest key versions, newest (the write key) first, bootstrapping the first one. Excludes
   * concurrent key rotation until the caller's transaction commits. */
  private async versions() {
    await sql`lock table capybara.device_cleanup_digest_keys in share row exclusive mode`.execute(
      this.db.db,
    );
    // Use the highest version UUID as the write key.
    const versions = await this.db
      .selectFrom("device_cleanup_digest_keys")
      .selectAll()
      .orderBy("version_id", "desc")
      .execute();
    if (!versions.length) {
      const version_id = randomUUID();
      const key = randomBytes(32);
      try {
        const wrapped = this.ring.wrap(key, cleanupDigestAad(version_id));
        const row = { version_id, master_key_id: wrapped.masterKeyId, ciphertext: wrapped.data };
        await this.db.insertInto("device_cleanup_digest_keys").values(row).execute();
        versions.push(row);
      } finally {
        key.fill(0);
      }
    }
    return versions;
  }

  /** Serialize even the empty-key bootstrap. The caller's insert burns the digest via 0282. */
  @Transactional({ propagation: "mandatory" })
  async register(binding: Binding): Promise<Key> {
    requirePlatform();
    const input = message(binding);
    const versions = await this.versions();
    let current: Key | undefined;
    let replay: Key | undefined;
    for (const version of versions) {
      const key = this.digest(version, input);
      current ??= key;
      // The registry includes retired identities indefinitely.
      const used = await this.db
        .selectFrom("device_cleanup_digests")
        .select("key_version")
        .where("key_version", "=", key.key_version)
        .where("digest", "=", key.digest)
        .executeTakeFirst();
      if (!used) continue;
      const table =
        "engine_resource_id" in binding && binding.engine_resource_id != null
          ? "device_cleanup_resources"
          : "device_cleanup_lookups";
      // A live replay retains the original index and deadline.
      const live = await this.db
        .selectFrom(table)
        .select("key_version")
        .where("key_version", "=", key.key_version)
        .where("digest", "=", key.digest)
        .forShare()
        .executeTakeFirst();
      if (!live || replay) refuse();
      replay = key;
    }
    return replay ?? current ?? refuse();
  }

  async check(binding: Binding, key: Key): Promise<void> {
    requirePlatform();
    const version = await this.db
      .selectFrom("device_cleanup_digest_keys")
      .selectAll()
      .where("version_id", "=", key.key_version)
      .executeTakeFirst();
    if (
      !version ||
      key.digest.length !== 32 ||
      !timingSafeEqual(this.digest(version, message(binding)).digest, key.digest)
    )
      refuse();
  }

  @Transactional({ propagation: "mandatory" })
  async sealOrg(
    pin: Pick<Intent, "org_id" | "allocation_id" | "route_version" | "org_version">,
    plain: Buffer,
  ) {
    const scope = currentScope();
    if (scope?.kind !== "platform" && (scope?.kind !== "org" || scope.orgId !== pin.org_id))
      refuse();
    try {
      return await orgCleanupCipher(this.db.db, this.ring, pin, "seal", plain);
    } catch {
      refuse();
    }
  }

  /** The keyed fingerprint of a platform secret for head-only dedupe on one route (§3.2): under
   * `keyVersion` when comparing with a stored head, else under the newest digest key. */
  @Transactional({ propagation: "mandatory" })
  async fingerprint(route: string, secret: string, keyVersion?: string): Promise<Key> {
    requirePlatform();
    const input = `device-cleanup/credential/v1\0${cleanupFields(route, secret)}`;
    if (keyVersion === undefined) {
      const [newest] = await this.versions();
      return this.digest(newest ?? refuse(), input);
    }
    const version = await this.db
      .selectFrom("device_cleanup_digest_keys")
      .selectAll()
      .where("version_id", "=", keyVersion)
      .executeTakeFirst();
    return this.digest(version ?? refuse(), input);
  }

  sealPlatform(route: string, version: string, plain: Buffer) {
    requirePlatform();
    const sealed = this.ring.wrap(plain, cleanupPlatformAad(route, version));
    return { master_key_id: sealed.masterKeyId, ciphertext: sealed.data };
  }

  /** Opens a retained platform version for creates and work: never a retired one. The caller has
   * matched the allocation pin first (`CloudCredentials.open`). */
  async openPlatform(version: string): Promise<Buffer> {
    requirePlatform();
    const row = await this.db
      .selectFrom("device_cleanup_credentials")
      .selectAll()
      .where("version_id", "=", version)
      .where("retired_at", "is", null)
      .executeTakeFirst();
    if (!row) refuse();
    return this.unwrap(
      row.master_key_id,
      row.ciphertext,
      cleanupPlatformAad(row.route_version, row.version_id),
    );
  }

  private async deploymentCredential(pin: Pin) {
    if (
      pin.credential_origin === "keyless" &&
      (pin.provider === "device-docker" || pin.provider === "device-kubernetes") &&
      pin.platform_version === null
    )
      return null;
    if (pin.credential_origin !== "platform" || !pin.platform_version) refuse();
    const row = await this.db
      .selectFrom("device_cleanup_credentials")
      .selectAll()
      .where("route_version", "=", pin.route_version)
      .where("version_id", "=", pin.platform_version)
      .executeTakeFirst();
    if (!row) refuse();
    return this.unwrap(
      row.master_key_id,
      row.ciphertext,
      cleanupPlatformAad(row.route_version, row.version_id),
    );
  }

  async orgCredential(intent: Intent): Promise<Buffer | null> {
    requirePlatform();
    if (intent.credential_origin !== "org") {
      if (
        intent.org_version != null ||
        intent.org_ciphertext != null ||
        intent.org_key_owner != null
      )
        refuse();
      return this.deploymentCredential(intent);
    }
    if (
      intent.org_key_owner !== intent.org_id ||
      !intent.org_ciphertext ||
      intent.platform_version != null
    )
      refuse();
    try {
      return await orgCleanupCipher(this.db.db, this.ring, intent, "open", intent.org_ciphertext);
    } catch {
      refuse();
    }
  }

  @Transactional({ propagation: "mandatory" })
  async reseal(intent: Intent) {
    requirePlatform();
    if (!intent.engine_resource_id) refuse();
    // Staging must lock the irreversible tombstone and original snapshot.
    const row = await this.db
      .selectFrom("orgs as o")
      .innerJoin("device_erasure_passes as p", "p.org_id", "o.id")
      .innerJoin("device_create_intents as i", "i.org_id", "o.id")
      .selectAll("i")
      .where("i.org_id", "=", intent.org_id)
      .where("o.deleted_at", "is not", null)
      .where("p.phase", "=", "staging")
      .where("i.allocation_id", "=", intent.allocation_id)
      .where("i.phase", "=", "identified")
      .where("i.engine_resource_id", "=", intent.engine_resource_id)
      .forUpdate()
      .executeTakeFirst();
    if (
      !row ||
      row.provider !== intent.provider ||
      row.engine_id !== intent.engine_id ||
      row.deployment_id !== intent.deployment_id ||
      row.fence !== intent.fence ||
      row.route_version !== intent.route_version ||
      row.credential_origin !== intent.credential_origin ||
      row.org_version !== intent.org_version ||
      row.platform_version !== intent.platform_version
    )
      refuse();
    if (row.credential_origin !== "org") return { master_key_id: null, ciphertext: null };
    const plain = await this.orgCredential(row);
    if (!plain) refuse();
    try {
      const sealed = this.ring.wrap(
        plain,
        cleanupResourceAad({ ...row, engine_resource_id: intent.engine_resource_id }),
      );
      return { master_key_id: sealed.masterKeyId, ciphertext: sealed.data };
    } finally {
      plain.fill(0);
    }
  }

  async credential(work: Work): Promise<Buffer | null> {
    await this.check(work, work);
    if (work.credential_origin !== "org") {
      if ("ciphertext" in work && (work.ciphertext !== null || work.master_key_id !== null))
        refuse();
      return this.deploymentCredential(work);
    }
    if (
      !("engine_resource_id" in work) ||
      !work.master_key_id ||
      !work.ciphertext ||
      work.platform_version !== null
    )
      refuse();
    return this.unwrap(work.master_key_id, work.ciphertext, cleanupResourceAad(work));
  }
}
