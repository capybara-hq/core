import { posix } from "node:path";
import {
  type PermissionProfile,
  validateAllowHost,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { coversHost } from "../../sandbox/modes.js";
import { AllowedProfilesSchema } from "../permission-profiles.schemas.js";

/** Code-point ordering is independent of the host locale and UTF-16 surrogate ordering. */
export function permissionCodePointCompare(a: string, b: string): number {
  const left = Array.from(a, (c) => c.codePointAt(0) as number);
  const right = Array.from(b, (c) => c.codePointAt(0) as number);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const difference = (left[i] as number) - (right[i] as number);
    if (difference) return difference;
  }
  return left.length - right.length;
}

const PermissionProfileSchema = z.custom<PermissionProfile>(
  (value) => value === "request-approval" || value === "approve-for-me" || value === "full-access",
);

const PermissionPath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) => validateSandboxPathShape(value).length === 0,
    "Expected an absolute bounded device path",
  )
  // the authority's exact spelling: no "." segments and no trailing slash, never repaired here
  .refine(
    (value) => posix.normalize(value) === value && (value === "/" || !value.endsWith("/")),
    "Expected a normalized device path",
  );

const PermissionHosts = z
  .array(
    z
      .string()
      .max(253)
      .refine(
        (value) => validateAllowHost(value).length === 0,
        "Expected a normalized authority host",
      ),
  )
  .min(1)
  .max(100)
  .refine(
    (values) =>
      values.every(
        (value, i) => i === 0 || permissionCodePointCompare(values[i - 1] as string, value) < 0,
      ),
    "Hosts must be unique and sorted by Unicode code point",
  );

const PermissionDirectories = z
  .array(PermissionPath)
  .min(1)
  .max(64)
  .refine(
    (values) =>
      values.every(
        (value, i) => i === 0 || permissionCodePointCompare(values[i - 1] as string, value) < 0,
      ),
    "Directories must be unique and sorted by Unicode code point",
  );

/**
 * The fixed reasons of an `actor-device-access` context: the actor cannot use the selected device
 * at all, or the run's account is not the conversation's owner (a group-chat sender, a wake for
 * another member), whose device is never used by another account.
 */
export const ACTOR_DEVICE_ACCESS_REASON = "This run's actor cannot use the selected device";
export const ACTOR_NOT_DEVICE_OWNER_REASON =
  "The selected device belongs to the conversation's owner, and this run's account is not its owner, so this run continues without the device";
const ACTOR_DEVICE_ACCESS_REASONS: readonly string[] = [
  ACTOR_DEVICE_ACCESS_REASON,
  ACTOR_NOT_DEVICE_OWNER_REASON,
];
const PermissionRevision = z.string().min(1).max(256);
const PermissionReason = z
  .string()
  .min(1)
  .max(1000)
  .refine((value) => value.trim().length > 0);
const PermissionId = z.string().uuid();

/**
 * The scope a recorded context reports. `boundary` is the device provider's (device-provider spec
 * §6.7): `operation` runs every operation in its own restricted scope in the host environment,
 * `instance` is a provisioned instance that is itself the sandbox. A scoped filesystem names its
 * write roots only: what a sandboxed operation may read is the provider's rule.
 */
const PermissionScopeSchema = z
  .object({
    boundary: z.enum(["operation", "instance"]),
    workingRoot: PermissionPath,
    filesystem: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("device") }).strict(),
      z
        .object({
          kind: z.literal("scoped"),
          writeDirectories: PermissionDirectories,
        })
        .strict(),
    ]),
    network: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("none") }).strict(),
      z.object({ kind: z.literal("environment") }).strict(),
      z.object({ kind: z.literal("allowlist"), hosts: PermissionHosts }).strict(),
      z.object({ kind: z.literal("open-public") }).strict(),
    ]),
    outerNetwork: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("host-environment") }).strict(),
      z.object({ kind: z.literal("none") }).strict(),
      z.object({ kind: z.literal("open-public") }).strict(),
      z.object({ kind: z.literal("allowlist"), hosts: PermissionHosts }).strict(),
    ]),
  })
  .strict();

/**
 * The `sandbox` block of permission context version 2 (approval-only profiles design, "Replay and
 * permission context"): the device sandbox, the same under every profile.
 */
export const PermissionContextSandboxSchema = z
  .object({
    boundary: z.enum(["operation", "instance"]),
    workingRoot: z.string().min(1).max(4096),
    network: z
      .object({
        kind: z.enum(["none", "allowlist", "open-public"]),
        hostsCount: z.number().int().nonnegative().max(1000),
      })
      .strict(),
    outsideSandbox: z.boolean(),
    projectReach: z.enum(["workspace", "paths"]).optional(),
    outerNetwork: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("host-environment") }).strict(),
      z.object({ kind: z.literal("none") }).strict(),
      z.object({ kind: z.literal("open-public") }).strict(),
      z.object({ kind: z.literal("allowlist"), hosts: PermissionHosts }).strict(),
    ]),
    /**
     * Whether a host may be granted per call on this device (false on an instance boundary, whose
     * provider's network covers the whole instance). Absent in a block recorded before it existed:
     * such a block renders the text it rendered, so replay never drifts.
     */
    perCallHosts: z.boolean().optional(),
    /** Absent on historical events. Never default it when reading the log. */
    bashNetworkHintVersion: z.literal(1).optional(),
    /**
     * A device with an owner (device model simplification design, §5.2): the owner rules apply
     * (writes in the scope's directories, machine-wide reads, the internet and localhost open, a
     * private address asked for), never a platform or org setting. Absent for a device without
     * an owner and in a block recorded before it existed.
     */
    owner: z.literal(true).optional(),
  })
  .strict()
  .refine((b) => !(b.boundary === "instance" && b.perCallHosts === true), {
    message: "An instance-boundary sandbox grants no host per call",
  })
  .refine(
    (b) =>
      b.owner === undefined ||
      (b.boundary === "operation" &&
        b.network.kind === "open-public" &&
        b.projectReach === undefined &&
        b.perCallHosts === false),
    { message: "An owner device's sandbox is an operation boundary with the internet open" },
  );
export type PermissionContextSandbox = z.infer<typeof PermissionContextSandboxSchema>;

const PermissionContextV2ObjectSchema = z
  .object({
    version: z.literal(2),
    rootConversationId: PermissionId,
    profileRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    selectedProfile: PermissionProfileSchema.nullable(),
    allowedProfiles: AllowedProfilesSchema.optional(),
    effectiveProfile: PermissionProfileSchema.nullable(),
    execution: z.enum(["interactive", "scheduled"]),
    inherited: z.boolean(),
    deviceId: PermissionId.nullable(),
    scopeRevision: PermissionRevision.nullable(),
    authorityRevision: PermissionRevision.nullable(),
    availability: z.discriminatedUnion("state", [
      z.object({ state: z.literal("supported") }).strict(),
      z.object({ state: z.enum(["unsupported", "unprobed"]), reason: PermissionReason }).strict(),
      z
        .object({
          state: z.literal("unavailable"),
          cause: z.enum(["no-device", "actor-device-access"]),
          reason: PermissionReason,
        })
        .strict(),
    ]),
    scope: PermissionScopeSchema.nullable(),
    /** The device sandbox; only a supported context carries one. */
    sandbox: PermissionContextSandboxSchema.nullable(),
  })
  .strict();

type PermissionContextV2Raw = z.infer<typeof PermissionContextV2ObjectSchema>;
type PermissionScope = z.infer<typeof PermissionScopeSchema>;
type RejectFn = (message: string) => void;

/** Order-independent identity of an outer network value (host lists are already sorted). */
function canonicalOuter(value: { kind: string; hosts?: readonly string[] }): string {
  return JSON.stringify([value.kind, value.hosts ?? null]);
}

function validateAvailabilityAndIdentity(p: PermissionContextV2Raw, reject: RejectFn): void {
  if ((p.profileRevision === null) !== (p.selectedProfile === null))
    reject("Profile and revision nullability must agree");
  if (p.availability.state === "unavailable") {
    if (
      p.effectiveProfile !== null ||
      p.deviceId !== null ||
      p.scopeRevision !== null ||
      p.authorityRevision !== null ||
      p.scope !== null
    )
      reject("Unavailable context must not expose device authority");
    if (p.availability.cause === "actor-device-access") {
      if (p.selectedProfile !== null || p.profileRevision !== null)
        reject("Device access refusal must redact the owner's profile");
      if (!ACTOR_DEVICE_ACCESS_REASONS.includes(p.availability.reason))
        reject("Invalid device access reason");
    } else if (p.availability.reason !== "Choose a device to run device operations")
      reject("Invalid no-device reason");
  } else if (
    p.selectedProfile === null ||
    p.effectiveProfile === null ||
    p.profileRevision === null ||
    p.deviceId === null ||
    p.scopeRevision === null ||
    p.authorityRevision === null
  ) {
    reject("Accessible device context requires complete profile and authority identities");
  }
  if ((p.scope !== null) !== (p.availability.state === "supported"))
    reject("Only supported context carries scope");
}

function validateEffectiveProfileTransition(p: PermissionContextV2Raw, reject: RejectFn): void {
  if (p.effectiveProfile === null) return;
  if (p.execution === "scheduled" && p.effectiveProfile !== "request-approval")
    reject("Scheduled context requires Request approval");
  // Without a provider preview Full loses its consent. If the recorded ceiling excludes
  // Approve for me, the only remaining fallback is Request approval, without a scope.
  const restrictedFallback =
    p.availability.state === "unsupported" &&
    p.scope === null &&
    p.sandbox === null &&
    p.effectiveProfile === "request-approval" &&
    p.allowedProfiles?.includes("full-access") &&
    !p.allowedProfiles.includes("approve-for-me");
  if (p.execution === "interactive") {
    const invalidTransition =
      p.selectedProfile === "full-access"
        ? p.effectiveProfile !== "full-access" &&
          p.effectiveProfile !== "approve-for-me" &&
          !restrictedFallback
        : p.selectedProfile !== p.effectiveProfile;
    if (invalidTransition) reject("Invalid effective profile transition");
  }
}

function validateSandboxAlignment(
  p: PermissionContextV2Raw,
  s: PermissionScope,
  reject: RejectFn,
): void {
  // every profile records a scoped sandbox under a block (the producer always writes one); a
  // device filesystem or environment networking is never a sandboxed context's. Only a stored
  // Full access context without a sandbox block records device filesystem and environment
  // networking. Migration 0210 preserves that form as a v2 event with a null block.
  if (p.effectiveProfile === "full-access" && p.sandbox === null) {
    if (s.filesystem.kind !== "device" || s.network.kind !== "environment")
      reject("Full access without a sandbox requires device filesystem and environment networking");
  } else if (s.filesystem.kind !== "scoped" || s.network.kind === "environment")
    reject("A sandboxed context requires scoped filesystem and restricted networking");
  if (p.sandbox !== null) {
    const box = p.sandbox;
    if (box.boundary !== s.boundary || box.workingRoot !== s.workingRoot)
      reject("The sandbox must match the scope's boundary and working root");
    if (canonicalOuter(box.outerNetwork) !== canonicalOuter(s.outerNetwork))
      reject("The sandbox must match the scope's outer network");
    // one canonical form: a scope without hosts is `none` in the block too
    const hosts = s.network.kind === "allowlist" ? s.network.hosts.length : 0;
    if (box.network.kind !== s.network.kind || box.network.hostsCount !== hosts)
      reject("The sandbox network must match the scope's network");
    // an instance boundary has no outside: the provider's instance is the outermost boundary
    if (box.boundary === "instance" && box.outsideSandbox)
      reject("An instance boundary cannot run outside its sandbox");
  }
}

function validateScopeInvariants(
  p: PermissionContextV2Raw,
  s: PermissionScope,
  reject: RejectFn,
): void {
  if (s.filesystem.kind === "scoped") {
    const { writeDirectories } = s.filesystem;
    // An owner device can use an unconfirmed project as its working directory with workspace-only writes.
    if (p.sandbox?.owner !== true && !writeDirectories.includes(s.workingRoot))
      reject("Writable roots must include the working root");
    if (new Set(writeDirectories).size > 64) reject("At most 64 roots are allowed");
  }
  if ((s.boundary === "operation") !== (s.outerNetwork.kind === "host-environment"))
    reject("Outer boundary must match the provider's boundary");
  if (
    s.network.kind === "open-public" &&
    (s.outerNetwork.kind === "none" || s.outerNetwork.kind === "allowlist")
  )
    reject("An open network exceeds a disabled or allowlisted outer boundary");
  if (s.boundary === "instance" && s.network.kind === "allowlist") {
    if (s.outerNetwork.kind === "none") reject("Network hosts exceed the disabled outer boundary");
    if (s.outerNetwork.kind === "allowlist") {
      const outer = s.outerNetwork.hosts;
      if (s.network.hosts.some((host) => !outer.some((pattern) => coversHost(pattern, host))))
        reject("Network hosts exceed the applied outer allowlist");
    }
  }
}

/**
 * Complete recorded facts, never a grant or a requested-but-unverified scope. Version 2
 * (approval-only profiles design) adds the device `sandbox` block, the same under every profile:
 * a profile only chooses who approves a crossing, so Full access records a scoped sandbox too.
 */
export const PermissionContextV2Schema = PermissionContextV2ObjectSchema.superRefine((p, ctx) => {
  const reject = (message: string) => ctx.addIssue({ code: "custom", message });
  validateAvailabilityAndIdentity(p, reject);
  validateEffectiveProfileTransition(p, reject);
  if (p.sandbox !== null && p.availability.state !== "supported")
    reject("Only supported context carries a sandbox");
  const s = p.scope;
  if (!s) return;
  validateSandboxAlignment(p, s, reject);
  validateScopeInvariants(p, s, reject);
});
export type PermissionContextV2 = z.infer<typeof PermissionContextV2Schema>;

export const ManagedDevicePathsV1Schema = z
  .object({
    permissionContextVersion: z.literal(1),
    deviceId: PermissionId,
    roots: z
      .object({ workspace: PermissionPath, skills: PermissionPath, tmp: PermissionPath })
      .strict(),
    workingRoot: PermissionPath,
  })
  .strict();
export type ManagedDevicePathsV1 = z.infer<typeof ManagedDevicePathsV1Schema>;

export const PermissionContextMetaV1Schema = z
  .object({
    version: z.literal(1),
    contextSeq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    /**
     * The canonical hash of the located context's device `sandbox` block, present only when that
     * context records one (permission context v2): a replay that rebuilds another block than the
     * recording reports `device_sandbox_changed`.
     */
    sandbox: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    /**
     * The canonical hash of the located context's owner rules (its sandbox block's `owner` marker
     * with the scope's writable directories), present only for a device with an owner: a replay
     * that rebuilds other rules than the recording reports `device_rules_changed`.
     */
    rules: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
export type PermissionContextMetaV1 = z.infer<typeof PermissionContextMetaV1Schema>;
