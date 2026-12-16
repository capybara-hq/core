import { createHash } from "node:crypto";
import { SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { z } from "zod";
import type { KernelConfig } from "../config/schema.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { NetworkModeSchema, PlatformNetworkHostsSchema } from "../orgs/device-network-setting.js";
import {
  AllowedProfilesSchema,
  type ConfiguredDeviceSandbox,
  readStoredDeviceSandbox,
  resolveDeviceSandboxSettings,
} from "./device-sandbox-settings.js";
import { PermissionCeilingWrites } from "./permission-ceiling-writes.js";

/** Whether a field comes from the startup config (with its value) or the deployment setting. */
const SettingSource = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("deployment-setting") }).strict(),
    z.object({ kind: z.literal("configured"), value }).strict(),
  ]);
// Schema order fixes the compact bytes shared with the migration.
const ProjectionSchema = z.strictObject({
  version: z.literal(4),
  allowedProfiles: AllowedProfilesSchema.optional(),
  network: z.strictObject({
    mode: SettingSource(NetworkModeSchema),
    hosts: SettingSource(PlatformNetworkHostsSchema),
  }),
});
export type PermissionConfigProjection = z.infer<typeof ProjectionSchema>;
const bounded = <T>(projection: T): T => {
  if (Buffer.byteLength(JSON.stringify(projection)) > 65536)
    throw new SandboxScopeDeniedError("Permission configuration projection exceeds 64 KiB");
  return projection;
};
export function parsePermissionConfigProjection(input: unknown): PermissionConfigProjection {
  return bounded(ProjectionSchema.parse(input));
}
export function permissionConfigProjection(config: KernelConfig): PermissionConfigProjection {
  const { network, allowedProfiles } = config.devices;
  const source = (value: unknown) =>
    value === undefined ? { kind: "deployment-setting" } : { kind: "configured", value };
  return parsePermissionConfigProjection({
    version: 4,
    ...(allowedProfiles !== undefined && { allowedProfiles }),
    network: { mode: source(network.mode), hosts: source(network.hosts) },
  });
}
/** A configured value of the projection, or undefined when the deployment setting decides. */
const configuredOf = <T>(s: { kind: "deployment-setting" } | { kind: "configured"; value: T }) =>
  s.kind === "configured" ? s.value : undefined;
/** The projection as the settings reader's startup config input. */
const configuredView = (projection: PermissionConfigProjection): ConfiguredDeviceSandbox => {
  const fileSource = (s: { kind: string }) => (s.kind === "configured" ? "file" : undefined);
  return {
    networkMode: configuredOf(projection.network.mode),
    networkHosts: configuredOf(projection.network.hosts),
    allowedProfiles: projection.allowedProfiles,
    sources: {
      networkMode: fileSource(projection.network.mode),
      networkHosts: fileSource(projection.network.hosts),
      allowedProfiles: projection.allowedProfiles === undefined ? undefined : "file",
    },
  } as const;
};
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function permissionProjectionFingerprint(projection: PermissionConfigProjection): string {
  return sha256(parsePermissionConfigProjection(projection));
}
/** Only independent platform permission inputs, never resource sizing, secrets or resolved PG fallback. */
export function permissionConfigFingerprint(config: KernelConfig): string {
  return permissionProjectionFingerprint(permissionConfigProjection(config));
}
export type PermissionConfigInitialization =
  | {
      outcome: "initialized" | "matching" | "already-active" | "activated";
      activeHash: string;
    }
  | { outcome: "mismatch"; activeHash: string; candidateHash: string };
export interface PermissionConfigInitializeOptions {
  activation?: Readonly<{ expectedActiveHash: string }>;
  startup?: { signal: AbortSignal; remainingMs: () => number };
}
export function validatePermissionConfigActivation(activation: unknown): void {
  if (activation === undefined) return;
  if (
    activation === null ||
    typeof activation !== "object" ||
    !("expectedActiveHash" in activation) ||
    typeof activation.expectedActiveHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(activation.expectedActiveHash)
  )
    throw new Error("Permission configuration activation requires a lowercase 64-hex active hash");
}
export class PermissionConfigActivationConflict extends Error {
  constructor(activeHash: string | undefined, candidateHash: string) {
    super(
      activeHash === undefined
        ? "Permission configuration is not initialized; run the first startup normally without --activate-permission-config"
        : `Permission configuration differs from the active deployment configuration. active=${activeHash}; candidate=${candidateHash}. To intentionally activate this resolved startup configuration, run: capybara start --activate-permission-config ${activeHash}`,
    );
    this.name = "PermissionConfigActivationConflict";
  }
}
@Injectable()
export class PermissionConfigPublication {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Optional() @Inject(KERNEL_LOGGER) private readonly log?: Pick<KernelLogger, "warn">,
  ) {}
  /** Capture the actual validated startup projection once, before waiting for authority. */
  async initialize(
    options: PermissionConfigInitializeOptions = {},
  ): Promise<PermissionConfigInitialization> {
    validatePermissionConfigActivation(options.activation);
    const projection = permissionConfigProjection(this.config.get());
    const initialize = () => this.initializeLocked(projection, options.activation);
    if (options.startup) {
      const { url, connectTimeoutMs, rls } = this.config.get().db;
      return this.txHost.runStartupActivation(initialize, {
        connectionString: url,
        connectTimeoutMs,
        rls,
        ...options.startup,
      });
    }
    return this.txHost.run(initialize, { propagation: "requires_new" });
  }
  @Transactional({ propagation: "mandatory" })
  private async initializeLocked(
    projection: PermissionConfigProjection,
    activation?: Readonly<{ expectedActiveHash: string }>,
  ): Promise<PermissionConfigInitialization> {
    await this.ceilings.lock({}, "platform");
    const candidateHash = permissionProjectionFingerprint(projection);
    const row = await this.db
      .selectFrom("permission_config_publication")
      .select(["fingerprint", "projection"])
      .where("id", "=", "platform")
      .executeTakeFirst();
    if (activation) {
      if (!row) throw new PermissionConfigActivationConflict(undefined, candidateHash);
      const outcome = await this.publishLocked(activation.expectedActiveHash, projection);
      return {
        outcome: outcome === "matching" ? "already-active" : "activated",
        activeHash: candidateHash,
      };
    }
    if (row) {
      this.validateStored(row);
      if (row.fingerprint === candidateHash)
        return { outcome: "matching", activeHash: candidateHash };
      return { outcome: "mismatch", activeHash: row.fingerprint, candidateHash };
    }
    await this.db
      .insertInto("permission_config_publication")
      .values({
        id: "platform",
        fingerprint: candidateHash,
        projection: JSON.stringify(projection),
      })
      .onConflict((oc) => oc.column("id").doNothing())
      .execute();
    const inserted = await this.db
      .selectFrom("permission_config_publication")
      .select("fingerprint")
      .where("id", "=", "platform")
      .executeTakeFirstOrThrow();
    if (inserted.fingerprint !== candidateHash)
      return { outcome: "mismatch", activeHash: inserted.fingerprint, candidateHash };
    return { outcome: "initialized", activeHash: candidateHash };
  }
  /** CAS publication precedes exposing the new local config. Same-next replicas converge idempotently. */
  @Transactional({ propagation: "requires_new" })
  async publish(before: KernelConfig, next: KernelConfig): Promise<void> {
    await this.ceilings.lock({}, "platform");
    try {
      await this.publishLocked(
        permissionConfigFingerprint(before),
        permissionConfigProjection(next),
      );
    } catch (error) {
      if (error instanceof PermissionConfigActivationConflict)
        throw new SandboxScopeDeniedError(
          "Permission configuration changed on another replica; wait for its current source revision",
        );
      throw error;
    }
  }
  private validateStored(row: {
    projection: unknown;
    fingerprint: string;
  }): PermissionConfigProjection {
    const stored = row.projection as { version?: unknown } | null;
    const version = stored?.version;
    if (version !== 4) {
      const label =
        version === undefined ? "1" : typeof version === "number" ? String(version) : "invalid";
      throw new SandboxScopeDeniedError(`unsupported permission publication version ${label}`);
    }
    const projection = parsePermissionConfigProjection(row.projection);
    if (sha256(projection) !== row.fingerprint) {
      throw new SandboxScopeDeniedError(
        "Published permission projection does not match its fingerprint",
      );
    }
    return projection;
  }
  /** Compare-and-set of the publication row; the caller holds the platform write lock. */
  @Transactional({ propagation: "mandatory" })
  private async replaceLocked(previous: string, next: PermissionConfigProjection): Promise<void> {
    const fingerprint = permissionProjectionFingerprint(next);
    const changed = await this.db
      .updateTable("permission_config_publication")
      .set({ fingerprint, projection: JSON.stringify(next), updated_at: new Date() })
      .where("id", "=", "platform")
      .where("fingerprint", "=", previous)
      .executeTakeFirstOrThrow();
    if (changed.numUpdatedRows !== 1n)
      throw new PermissionConfigActivationConflict(previous, fingerprint);
  }
  @Transactional({ propagation: "mandatory" })
  private async publishLocked(
    previous: string,
    next: PermissionConfigProjection,
  ): Promise<"matching" | "activated"> {
    return asPlatform("platform permission publication spans every org", async () => {
      const fingerprint = permissionProjectionFingerprint(next);
      const row = await this.db
        .selectFrom("permission_config_publication")
        .select(["fingerprint", "projection"])
        .where("id", "=", "platform")
        .executeTakeFirst();
      if (!row) throw new PermissionConfigActivationConflict(undefined, fingerprint);
      const before = this.validateStored(row);
      if (row.fingerprint === fingerprint) return "matching";
      if (row.fingerprint !== previous)
        throw new PermissionConfigActivationConflict(row.fingerprint, fingerprint);
      // Network changes require the scoped revocation writer before the CAS can commit.
      if (JSON.stringify(before.network) !== JSON.stringify(next.network))
        throw new SandboxScopeDeniedError("Network changes require scoped network publication");
      await this.replaceLocked(previous, next);
      const storedChoice = await readStoredDeviceSandbox(this.db.db, this.log);
      const effective = (projection: PermissionConfigProjection) =>
        resolveDeviceSandboxSettings(configuredView(projection), storedChoice);
      const beforeView = effective(before),
        nextView = effective(next);
      await this.ceilings.reconcileAllowedProfilesLocked(
        {},
        "platform",
        beforeView.allowedProfiles.value,
        nextView.allowedProfiles.value,
      );
      await this.ceilings.publishLocked({}, "platform", false);
      return "activated";
    });
  }
  async assertCurrent(): Promise<void> {
    const row = await this.db
      .selectFrom("permission_config_publication")
      .select("fingerprint")
      .where("id", "=", "platform")
      .executeTakeFirst();
    if (!row || row.fingerprint !== permissionConfigFingerprint(this.config.get()))
      throw new SandboxScopeDeniedError(
        "This replica has not applied the current permission configuration",
      );
  }
}
