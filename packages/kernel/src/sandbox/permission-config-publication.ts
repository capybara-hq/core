import { createHash } from "node:crypto";
import {
  narrowerProjectReach,
  SandboxScopeDeniedError,
  validateAllowHost,
} from "@capybara-hq/plugin-sdk";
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
import { hostGrantable, hostGrantCeiling } from "./device-sandbox.js";
import {
  AllowedProfilesSchema,
  type ConfiguredDeviceSandbox,
  orgDeviceSandboxOf,
  ProjectReachSchema,
  readStoredDeviceSandbox,
  resolveDeviceSandboxSettings,
} from "./device-sandbox-settings.js";
import { coversHost, orgEffectiveHosts } from "./modes.js";
import {
  devicesFollowingDefault,
  hostsNarrowed,
  needsFullCeiling,
  needsOpenNetwork,
  PermissionCeilingWrites,
  reachNarrowed,
} from "./permission-ceiling-writes.js";

/** Whether a field comes from the startup config (with its value) or the deployment setting. */
const SettingSource = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("deployment-setting") }).strict(),
    z.object({ kind: z.literal("configured"), value }).strict(),
  ]);
const PermissionSource = SettingSource(z.enum(["allowed", "off"]));
const NetworkSource = SettingSource(z.enum(["open", "allowlist"]));
const AllowHosts = z
  .array(
    z
      .string()
      .max(253)
      .refine((host) => validateAllowHost(host).length === 0),
  )
  .max(4096);
/**
 * The current projection (version 3, approval-only profiles design): the platform's device sandbox
 * inputs (`devices.outsideSandbox`, `devices.network.default` / `ceiling`) and the network limits.
 */
const ProjectionSchema = z
  .object({
    version: z.literal(3),
    outsideSandbox: PermissionSource,
    allowedProfiles: AllowedProfilesSchema.optional(),
    projectReach: ProjectReachSchema.optional(),
    network: z.object({ default: NetworkSource, ceiling: NetworkSource }).strict(),
    egress: z.enum(["none", "allowlist"]),
    orgHosts: z.enum(["extend", "within"]),
    allowHosts: AllowHosts,
  })
  .strict();
export type PermissionConfigProjection = z.infer<typeof ProjectionSchema>;
const bounded = <T>(projection: T): T => {
  if (Buffer.byteLength(JSON.stringify(projection)) > 65536)
    throw new SandboxScopeDeniedError("Permission configuration projection exceeds 64 KiB");
  return projection;
};
const sortedHosts = (hosts: readonly string[]) => [...new Set(hosts)].sort();
/** Validated nonsecret winning config inputs; PG fallback is read separately under the writer lock. */
export function parsePermissionConfigProjection(input: unknown): PermissionConfigProjection {
  const parsed = ProjectionSchema.parse(input);
  // the fixed property order is the canonical form the fingerprint hashes
  return bounded({
    version: 3,
    outsideSandbox: parsed.outsideSandbox,
    ...(parsed.allowedProfiles !== undefined && { allowedProfiles: parsed.allowedProfiles }),
    ...(parsed.projectReach !== undefined && { projectReach: parsed.projectReach }),
    network: { default: parsed.network.default, ceiling: parsed.network.ceiling },
    egress: parsed.egress,
    orgHosts: parsed.orgHosts,
    allowHosts: sortedHosts(parsed.allowHosts),
  });
}
export function permissionConfigProjection(config: KernelConfig): PermissionConfigProjection {
  const { egress, orgHosts, allowHosts } = config.sandbox.limits;
  const source = <T extends string>(value: T | undefined) =>
    value === undefined
      ? ({ kind: "deployment-setting" } as const)
      : ({ kind: "configured", value } as const);
  return parsePermissionConfigProjection({
    version: 3,
    outsideSandbox: source(config.devices.outsideSandbox),
    ...(config.devices.allowedProfiles !== undefined && {
      allowedProfiles: config.devices.allowedProfiles,
    }),
    ...(config.devices.projectReach?.ceiling !== undefined && {
      projectReach: config.devices.projectReach.ceiling,
    }),
    network: {
      default: source(config.devices.network.default),
      ceiling: source(config.devices.network.ceiling),
    },
    egress,
    orgHosts,
    allowHosts,
  });
}
/** A configured value of the projection, or undefined when the deployment setting decides. */
const configuredOf = <T>(s: { kind: "deployment-setting" } | { kind: "configured"; value: T }) =>
  s.kind === "configured" ? s.value : undefined;
/** The projection as the settings reader's startup config input. */
const configuredView = (projection: PermissionConfigProjection): ConfiguredDeviceSandbox => {
  const fileSource = (s: { kind: string }) => (s.kind === "configured" ? "file" : undefined);
  return {
    outsideSandbox: configuredOf(projection.outsideSandbox),
    allowedProfiles: projection.allowedProfiles,
    projectReach: projection.projectReach,
    networkDefault: configuredOf(projection.network.default),
    networkCeiling: configuredOf(projection.network.ceiling),
    sources: {
      outsideSandbox: fileSource(projection.outsideSandbox),
      allowedProfiles: projection.allowedProfiles === undefined ? undefined : "file",
      projectReach: projection.projectReach === undefined ? undefined : "file",
      networkDefault: fileSource(projection.network.default),
      networkCeiling: fileSource(projection.network.ceiling),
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
    if (version !== 3) {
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
    return asPlatform("platform publication: the kill switch spans every org", async () => {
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
      const beforeReach = beforeView.projectReach.ceiling;
      const nextReach = nextView.projectReach.ceiling;
      const reachTightened =
        beforeReach !== nextReach && narrowerProjectReach(beforeReach, nextReach) === nextReach;
      const beforeMode = beforeView.outsideSandbox.permission,
        nextMode = nextView.outsideSandbox.permission;
      // a network opened anywhere is a widening: consent given under the narrower network resets
      const networkWidened =
        (beforeView.network.ceiling === "allowlist" && nextView.network.ceiling === "open") ||
        (beforeView.network.default === "allowlist" && nextView.network.default === "open");
      const orgs = await this.db.selectFrom("orgs").select(["id", "settings"]).execute();
      const settings = new Map(
        orgs.map((org) => [org.id, orgDeviceSandboxOf(org.settings).deviceNetwork] as const),
      );
      // the kill switch lifted is a widening for every device (closing it only narrows)
      // org-filter: platform publication: the kill switch is deployment-wide, every org's devices
      if (before.egress === "none" && next.egress !== "none")
        await this.ceilings.invalidateDeviceConsentUnderPlatform(
          (await this.db.selectFrom("devices").select("id").execute()).map((device) => device.id),
          nextView.allowedProfiles.value,
        );
      // a network ceiling narrowed to the allowlist, or closed by the kill switch, takes running
      // open-network work
      const networkNarrowed =
        (beforeView.network.ceiling === "open" && nextView.network.ceiling === "allowlist") ||
        (before.egress !== "none" && next.egress === "none");
      // a default narrowed to the allowlist takes it from the devices following it
      const following =
        !networkNarrowed &&
        beforeView.network.default === "open" &&
        nextView.network.default === "allowlist"
          ? new Set(
              [...(await devicesFollowingDefault(this.db.db))]
                .filter(([, org]) => settings.get(org)?.default === undefined)
                .map(([id]) => id),
            )
          : null;
      // the per-call host list widened: hosts the platform list did not cover, or orgs allowed
      // beyond it again (`within` to `extend`)
      const hostsWidened =
        (before.orgHosts === "within" && next.orgHosts === "extend") ||
        next.allowHosts.some(
          (h) => !before.allowHosts.some((p) => coversHost(p.toLowerCase(), h.toLowerCase())),
        );
      const grantable = (orgId: string, host: string) => {
        const org = settings.get(orgId);
        const ceiling =
          nextView.network.ceiling === "allowlist" || org?.ceiling === "allowlist"
            ? "allowlist"
            : "open";
        return hostGrantable(
          hostGrantCeiling(
            { boundary: "operation", networkMode: "allowlist", networkCeiling: ceiling },
            next,
            org === undefined ? {} : { deviceNetwork: org },
          ),
          host,
        );
      };
      await this.ceilings.publishLocked(
        {},
        "platform",
        (scope, row) => {
          if (reachTightened && reachNarrowed(scope, nextReach)) return true;
          if (
            needsOpenNetwork(scope) &&
            (networkNarrowed || following?.has(row.device_id) === true)
          )
            return true;
          // escalated work goes with the outside-sandbox switch, and with the kill switch closing
          if (needsFullCeiling(scope))
            return nextMode === "off" || (before.egress !== "none" && next.egress === "none");
          return hostsNarrowed(
            scope,
            row,
            orgEffectiveHosts(next, settings.get(row.org_id)),
            (host) => next.egress !== "none" && grantable(row.org_id, host),
          );
        },
        // only a widening resets Full consent: a narrowing keeps what the consent covered
        (beforeMode === "off" && nextMode === "allowed") || networkWidened || hostsWidened,
        reachTightened,
        nextView.allowedProfiles.value,
      );
      // running outside the sandbox switched off closes the host gate on every device
      if (beforeMode !== "off" && nextMode === "off")
        await this.ceilings.oweHostServiceStopsLocked({}, "platform");
      if (beforeReach !== nextReach && !reachTightened)
        await this.ceilings.invalidateProjectReachWideningLocked(
          beforeReach,
          nextReach,
          nextView.allowedProfiles.value,
        );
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
