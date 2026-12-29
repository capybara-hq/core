import { createHash, createHmac } from "node:crypto";
import type { PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { Keyring } from "../ctx/secrets.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KEYRING } from "../infra/tokens.js";
import { canonicalJson } from "../tools/canonical-json.js";
import type { BootstrapRevisionInput } from "./bootstrap-review.js";
import {
  DEPLOYMENT_SECRETS_ORG,
  mergeDeploymentConfig,
  readStoredDeploymentConfig,
  SECRETS_NAMESPACE,
  schemaFields,
  secretKey,
  secretPathsOf,
} from "./deployment-config-store.js";
import { isolatedDeploymentSchema } from "./isolated/admission.js";
import { reviewedStorageConfig } from "./isolated/s3-transport.js";
import { PluginDeploymentConfigLock, PluginInstallLock } from "./locks.js";
import { parseLoadGate } from "./org-levels.js";
import { type PersonalStorageIdentity, STORAGE_PLUGIN } from "./personal-storage.js";
import { CleanupFenceError, StorageCleanupPolicy } from "./storage-cleanup-policy.js";
import {
  deploymentCleanupScope,
  type StorageCleanupReview,
  storageCleanupReview,
} from "./storage-cleanup-review.js";

function digest(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

type Capture = {
  pin: PersonalStorageIdentity;
  signing: unknown;
  lease: { incarnation: string; profile_generation: string };
  generation: number;
  original?: { epoch: string; credential_generation: string };
};

@Injectable()
export class StorageCleanupConsent {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(PluginInstallLock) private readonly installs: PluginInstallLock,
    @Inject(PluginDeploymentConfigLock) private readonly configs: PluginDeploymentConfigLock,
    @Inject(StorageCleanupPolicy) private readonly policy: StorageCleanupPolicy,
  ) {}

  async epoch() {
    return (await this.policy.current())?.epoch;
  }

  /** Lock absent installs too. Finish all grant writes before the profile and epoch stages. */
  @Transactional({ propagation: "mandatory" })
  async lockBatch(inputs: readonly BootstrapRevisionInput[]) {
    const names = [...new Set([...inputs.map((input) => input.name), STORAGE_PLUGIN])].sort();
    for (const name of names) await this.installs.lock(name);
    const db = this.kdb.db;
    await db
      .selectFrom("extension_installs")
      .select("name")
      .where("name", "in", names)
      .orderBy("name")
      .forUpdate()
      .execute();
    await this.lockAfterInstalls(names);
  }

  private async lockAfterInstalls(names: readonly string[]) {
    const db = this.kdb.db;
    await this.configs.lock(STORAGE_PLUGIN);
    await db
      .selectFrom("extension_deployment_configs")
      .select("plugin")
      .where("plugin", "=", STORAGE_PLUGIN)
      .forUpdate()
      .execute();
    // org-filter: deployment-wide credentials in the reserved platform namespace.
    await asPlatform("Lock personal storage deployment secrets", () =>
      db
        .selectFrom("secrets")
        .select("key")
        .where("namespace", "=", SECRETS_NAMESPACE)
        .where("org_id", "=", DEPLOYMENT_SECRETS_ORG)
        .where("key", "like", secretKey(STORAGE_PLUGIN, "%"))
        .orderBy("key")
        .forUpdate()
        .execute(),
    );
    await db
      .selectFrom("extension_revision_grants")
      .select("generation")
      .where("plugin", "in", names)
      .orderBy("plugin")
      .orderBy("version")
      .orderBy("sha512")
      .orderBy("generation")
      .forUpdate()
      .execute();
    // org-filter: deployment-wide grant scope rows are part of the batch lock set.
    await asPlatform("Lock bootstrap grant scopes in revision order", () =>
      db
        .selectFrom("extension_revision_grant_orgs")
        .select("org_id")
        .where("plugin", "in", names)
        .orderBy("plugin")
        .orderBy("version")
        .orderBy("sha512")
        .orderBy("generation")
        .orderBy("org_id")
        .forUpdate()
        .execute(),
    );
  }

  private async effective(schemaInput: unknown) {
    const schema = isolatedDeploymentSchema(schemaInput);
    const fields = schemaFields(schema);
    const stored = await readStoredDeploymentConfig(this.kdb.db, this.keyring, STORAGE_PLUGIN, {
      secretPaths: secretPathsOf(fields),
    });
    const cfg = this.config.get();
    const startup = cfg.extensionConfig[STORAGE_PLUGIN];
    const merged = mergeDeploymentConfig(
      stored,
      startup,
      fields.map((f) => f.path),
    );
    return { schema, stored, startup, merged, cfg };
  }

  async scope(inputs: readonly BootstrapRevisionInput[]) {
    const input = inputs.find(
      (i) => i.name === STORAGE_PLUGIN && i.origin === "manifest" && i.required,
    );
    if (input?.artifact.kind !== "extension" || !input.artifact.personalStorage)
      return deploymentCleanupScope(this.config.get());
    const schema = input.artifact.pkg.section.configSchemas?.deployment;
    if (!schema) return deploymentCleanupScope(this.config.get());
    const { merged, cfg } = await this.effective(schema);
    return deploymentCleanupScope({ ...cfg, extensionConfig: { [STORAGE_PLUGIN]: merged } });
  }

  /** No raw config, signing key or comparison tag crosses the operator boundary. */
  private async snapshot(schemaInput: unknown, signing?: string) {
    try {
      const { schema, stored, startup, merged, cfg } = await this.effective(schemaInput);
      const deployment = cfg.deployment.id;
      const parsed = parseLoadGate(schema, merged);
      if (!deployment || !parsed.success) throw new CleanupFenceError();
      const value = reviewedStorageConfig(schema, parsed.data);

      const scope = deploymentCleanupScope({
        ...cfg,
        extensionConfig: { [STORAGE_PLUGIN]: value },
      });
      const clause = storageCleanupReview(scope);
      const key = this.keyring.deriveKey("personal-storage-cleanup-v1");
      const files = this.config.extensionFiles
        .filter((p) => p === STORAGE_PLUGIN || p.startsWith(`${STORAGE_PLUGIN}.`))
        .sort();
      const { httpsProxy, noProxy, proxyResolvesNames, allowPrivateHosts, allowInsecureLoopback } =
        cfg.net;
      const transport = {
        httpsProxy,
        noProxy,
        proxyResolvesNames,
        allowPrivateHosts,
        allowInsecureLoopback,
      };
      const tag = createHmac("sha256", key.current)
        .update(
          canonicalJson({
            deployment,
            plugin: STORAGE_PLUGIN,
            files,
            startup,
            stored,
            value,
            transport,
          }),
        )
        .digest("hex");
      return {
        signingMatches: signing === undefined || canonicalJson(value) === signing,
        binding: {
          deployment,
          alias: scope.scope === "private" ? scope.alias : null,
          key_id: key.currentId,
          credential_tag: tag,
          policy_digest: digest(clause),
        },
      };
    } catch {
      throw new CleanupFenceError();
    }
  }

  /** Use a separate commit so a failed bootstrap cannot undo the credential fence. */
  @Transactional({ propagation: "requires_new" })
  async checkStartup() {
    return (await this.checkReplica()).valid;
  }

  /** The caller must return normally on disagreement, without creating a lease. */
  @Transactional({ propagation: "mandatory" })
  async checkReplica(expected?: Capture) {
    await this.lockBatch([]);
    return this.checkLockedReplica(expected);
  }

  private async resolveStoragePackage(
    p: NonNullable<Awaited<ReturnType<StorageCleanupPolicy["current"]>>>,
  ): Promise<
    { ok: false } | { ok: true; pkg: { section: unknown; package_name: string | null } | undefined }
  > {
    // During a deferred upgrade the disabled policy keeps the predecessor's receipt.
    // Parse the new signing configuration with the installed target's reviewed schema.
    const installed =
      p.state === "disabled"
        ? await this.kdb.db
            .selectFrom("extension_installs")
            .select(["version", "sha256", "approved_sha512", "migrated_sha"])
            .where("name", "=", STORAGE_PLUGIN)
            .where("source", "=", "bootstrap")
            .where("required", "=", true)
            .where("candidate_version", "is", null)
            .whereRef("approved_version", "=", "version")
            .executeTakeFirst()
        : undefined;
    const upgrading = installed && installed.version !== p.version;
    if (
      upgrading &&
      (!installed.approved_sha512 ||
        (installed.migrated_sha !== p.sha256 && installed.migrated_sha !== installed.sha256))
    )
      return { ok: false };
    const pkg = await this.kdb.db
      .selectFrom("extension_packages")
      .select(["section", "package_name"])
      .where("name", "=", STORAGE_PLUGIN)
      .where("version", "=", upgrading ? installed.version : p.version)
      .where("sha256", "=", upgrading ? installed.sha256 : p.sha256)
      .where("sha512", "=", upgrading ? (installed.approved_sha512 ?? "") : p.sha512)
      .where("blob_store", "=", "pg")
      .executeTakeFirst();
    return { ok: true, pkg };
  }

  private async checkLockedReplica(expected?: Capture) {
    const p = await this.policy.current();
    if (expected) {
      const { original, lease, generation } = expected;
      if (
        !p ||
        p.profile_generation !== lease.profile_generation ||
        p.grant_generation !== generation ||
        (original &&
          (p.epoch !== original.epoch ||
            p.credential_generation !== original.credential_generation))
      )
        throw new CleanupFenceError();
      await this.policy.lockCapture({ ...p, ...lease }, !original);
    }
    // Pending has no installed schema and cannot serve. Acquisition requires installation.
    // A withdrawn binding still constrains new leases. Otherwise a mismatched
    // replica could outlive withdrawal and share a later same-config approval.
    if (!p || p.state === "pending") return { valid: true };
    const resolved = await this.resolveStoragePackage(p);
    if (!resolved.ok) return { valid: false };
    const { pkg } = resolved;
    const section = pkg?.section as PluginExtensionSection | undefined;
    if (
      expected &&
      (pkg?.package_name !== expected.pin.npm ||
        section?.entry !== expected.pin.entry ||
        p.sha256 !== expected.pin.sha256 ||
        p.version !== expected.pin.version ||
        p.tree_digest !== expected.pin.treeDigest ||
        expected.pin.integrity !== `sha512-${Buffer.from(p.sha512, "hex").toString("base64")}`)
    )
      throw new CleanupFenceError();
    const snapshot = await this.snapshot(
      section?.configSchemas?.deployment,
      expected ? canonicalJson(expected.signing) : undefined,
    ).catch(() => undefined);
    const local = snapshot?.binding;
    if (
      local &&
      local.deployment === p.deployment &&
      local.alias === p.alias &&
      local.key_id === p.key_id &&
      local.credential_tag === p.credential_tag &&
      local.policy_digest === p.policy_digest
    ) {
      // Stale request material does not imply a divergent replica.
      if (!snapshot.signingMatches) throw new CleanupFenceError();
      return { valid: true, policy: p };
    }
    if (p.state === "disabled") return { valid: false };
    await this.kdb.db
      .insertInto("extension_storage_cleanup_changes")
      .values({ kind: "credential" })
      .execute();
    return { valid: false };
  }

  /** Commit any divergence independently. reserve() compares this exact snapshot again. */
  @Transactional({ propagation: "requires_new" })
  private async capture(expected: Capture) {
    return (await this.checkReplica(expected)).policy;
  }

  // Waiting for config must not block the owner's rolling install readers.
  // Only a reserved DELETE can use this path. Keep the entire downstream
  // lock order and commit any credential fence before rejecting the caller.
  @Transactional({ propagation: "requires_new" })
  private async captureDelete(expected: Capture & { original: NonNullable<Capture["original"]> }) {
    await this.installs.shared(STORAGE_PLUGIN);
    const install = await this.kdb.db
      .selectFrom("extension_installs")
      .select("name")
      .where("name", "=", STORAGE_PLUGIN)
      .forShare()
      .executeTakeFirst();
    if (!install) throw new CleanupFenceError();
    await this.lockAfterInstalls([STORAGE_PLUGIN]);
    return (await this.checkLockedReplica(expected)).policy;
  }

  async reserve(
    pin: PersonalStorageIdentity,
    generation: number,
    role: string,
    lease: { incarnation: string; profile_generation: string },
    signing: unknown,
    remainingMs: number,
  ) {
    const cfg = this.config.get();
    if (
      !cfg.extensionHost.personalStorage ||
      cfg.extensionHost.isolation ||
      cfg.roles.length !== 1 ||
      cfg.roles[0] !== role ||
      !["api", "worker", "gateway"].includes(role) ||
      !signing
    )
      throw new CleanupFenceError();
    const expected = { pin, signing, lease, generation };
    const p = await this.capture(expected);
    if (
      p?.state !== "enabled" ||
      p.profile_generation !== lease.profile_generation ||
      p.grant_generation !== generation
    )
      throw new CleanupFenceError();
    return this.policy.reserve({ ...p, ...lease }, remainingMs, async (method = "POST") => {
      if (method !== "POST" && method !== "DELETE") throw new CleanupFenceError();
      const bound = { ...expected, original: p };
      const current =
        method === "DELETE" ? await this.captureDelete(bound) : await this.capture(bound);
      if (
        !current ||
        current.epoch !== p.epoch ||
        current.credential_generation !== p.credential_generation ||
        current.credential_tag !== p.credential_tag ||
        current.policy_digest !== p.policy_digest
      )
        throw new CleanupFenceError();
    });
  }

  @Transactional({ propagation: "mandatory" })
  async approve(
    inputs: readonly BootstrapRevisionInput[],
    identity: PersonalStorageIdentity,
    clause: StorageCleanupReview,
    batch: string,
    via: "config" | "cli",
    newlyGranted: number | undefined,
    expectedEpoch?: string,
  ): Promise<"approved" | "deferred"> {
    const input = inputs.find(
      (i) => i.name === STORAGE_PLUGIN && i.origin === "manifest" && i.required,
    );
    if (input?.artifact.kind !== "extension" || !input.artifact.personalStorage)
      throw new CleanupFenceError();
    const { binding: snapshot } = await this.snapshot(
      input.artifact.pkg.section.configSchemas?.deployment,
    );
    if (snapshot.policy_digest !== digest(clause)) throw new CleanupFenceError();
    const db = this.kdb.db;
    const grant = await db
      .selectFrom("extension_revision_grants")
      .select("generation")
      .where("plugin", "=", STORAGE_PLUGIN)
      .where("version", "=", input.version)
      .where("sha512", "=", input.sha512)
      .orderBy("generation", "desc")
      .executeTakeFirstOrThrow();
    const profile = await db
      .selectFrom("extension_profile")
      .select("generation")
      .where("singleton", "=", true)
      .executeTakeFirstOrThrow();
    const before = await this.epoch();
    const binding = {
      ...snapshot,
      batch,
      profile_generation: profile.generation,
      version: input.version,
      sha512: input.sha512,
      sha256: identity.sha256,
      tree_digest: identity.treeDigest,
      grant_generation: grant.generation,
    };
    if (
      via === "cli" &&
      expectedEpoch !== undefined &&
      newlyGranted === grant.generation &&
      (await this.policy.deferForInstall(binding, expectedEpoch))
    )
      return "deferred";
    const approved = await this.policy.approve(binding, expectedEpoch);
    if (approved.epoch !== before)
      await audit(db, {
        action: "extension.permissions_approved",
        target: STORAGE_PLUGIN,
        detail: {
          actor: `operator (${via})`,
          batchHash: batch,
          version: input.version,
          sha512: input.sha512,
          generation: grant.generation,
          cleanup: clause,
          epoch: approved.epoch,
          previousEpoch: before,
          profileGeneration: profile.generation,
          deployment: snapshot.deployment,
        },
      });
    return "approved";
  }
}
