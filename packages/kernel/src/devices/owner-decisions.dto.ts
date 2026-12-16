import {
  canonicalHost,
  validatePrivateHost,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { createZodDto } from "../infra/validation/create-zod-dto.js";

const revision = z.number().int().nonnegative().max(2147483646);
const enrollment = {
  machineId: z.uuid(),
  epoch: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  ceilingRevision: revision.positive(),
};
const deviceService = z
  .string()
  .max(256)
  .regex(/^[a-z0-9_-]+\.[a-z0-9_-]+$/);
const scopeFields = z.strictObject({
  kinds: z
    .array(z.enum(["directory", "private-host", "host-service", "outside-sandbox"]))
    .max(4)
    .default([]),
  directories: z
    .array(
      z
        .string()
        .max(4096)
        .refine(
          (p) =>
            p.startsWith("/") &&
            p !== "/" &&
            !p.endsWith("/") &&
            !p.split("/").includes(".") &&
            !validateSandboxPathShape(p).length,
        ),
    )
    .max(64)
    .default([]),
  hosts: z
    .array(
      z
        .string()
        .max(512)
        .transform((h) => canonicalHost(h))
        .refine((h) => !validatePrivateHost(h).length),
    )
    .max(256)
    .default([]),
  services: z.array(deviceService).max(64).default([]),
  serviceScopes: z.record(deviceService, z.json()).default({}),
  machineId: z.uuid(),
  epoch: enrollment.epoch,
  taskRevision: revision.positive().optional(),
});
export const GrantScope = scopeFields.refine(
  (s) =>
    (!s.directories.length || s.kinds.includes("directory")) &&
    (!s.hosts.length || s.kinds.includes("private-host")) &&
    (!s.services.length || s.kinds.includes("host-service")) &&
    Object.keys(s.serviceScopes).every((k) => s.services.includes(k)) &&
    s.services.every((k) => Object.hasOwn(s.serviceScopes, k)) &&
    JSON.stringify(s.serviceScopes).length <= 16384,
);
const outsideConsent = z
  .discriminatedUnion("enabled", [
    z.strictObject({ enabled: z.literal(false), revision, enable: z.literal(true) }),
    z.strictObject({ enabled: z.literal(true), revision }),
  ])
  .optional();
export const DeviceGrant = z
  .strictObject({
    outsideConsent,
    ...enrollment,
    expectedRevision: revision,
    scope: scopeFields.omit({ machineId: true, epoch: true, taskRevision: true }),
  })
  .refine((x) => !x.outsideConsent || x.scope.kinds.includes("outside-sandbox"));
export const DelegationInput = z
  .strictObject({
    ...enrollment,
    expectedRevision: revision,
    outsideConsent,
    conversationId: z.uuid().optional(),
    profile: z.enum(["approve-for-me", "full-access"]).optional(),
    expectedProfileRevision: revision.optional(),
    consentScopeRevision: z.string().min(1).max(128).optional(),
    taskId: z.uuid().optional(),
    taskUpdatedAt: z.iso.datetime().optional(),
    expectedTaskRevision: revision.positive().optional(),
    ...scopeFields.omit({ machineId: true, epoch: true, taskRevision: true }).shape,
  })
  .refine(
    (x) =>
      (!x.outsideConsent || x.kinds.includes("outside-sandbox")) &&
      Boolean(x.conversationId) !== Boolean(x.taskId) &&
      Boolean(x.taskUpdatedAt) === Boolean(x.taskId) &&
      Boolean(x.expectedTaskRevision) === Boolean(x.taskId) &&
      Boolean(x.conversationId) === Boolean(x.profile) &&
      Boolean(x.conversationId) === (x.expectedProfileRevision !== undefined) &&
      (!x.taskId || x.consentScopeRevision === undefined),
  );
export class DelegationInputDto extends createZodDto(DelegationInput, "DeviceDelegation") {}
export class DelegationParamsDto extends createZodDto(
  z.object({ id: z.uuid(), delegationId: z.uuid() }),
  "DelegationParams",
) {}
export class RevisionDto extends createZodDto(
  z.strictObject({
    expectedRevision: revision.positive(),
    expectedProfileRevision: revision.optional(),
  }),
  "ExpectedGrantRevision",
) {}
export class RetireDto extends createZodDto(
  z.strictObject({
    machineId: z.uuid().nullable(),
    fence: z.union([z.uuid(), z.string().regex(/^[a-f0-9]{64}$/)]),
  }),
  "RetireOldDeviceWork",
) {}
export class ConfirmPathDto extends createZodDto(
  z.strictObject({ name: z.string().min(1).max(256), path: z.string().min(1).max(4096) }),
  "ConfirmProjectPath",
) {}
export class ConsentDto extends createZodDto(
  z
    .strictObject({
      ...enrollment,
      expectedRevision: revision,
      kind: z.enum(["outsideSandbox", "hostServices", "service"]),
      service: deviceService.optional(),
    })
    .refine((s) => (s.kind === "service") === !!s.service),
  "DeviceConsent",
) {}
export class LowerDto extends createZodDto(
  z
    .strictObject({
      ...enrollment,
      outsideSandbox: z.literal(false).optional(),
      hostServices: z.literal(false).optional(),
    })
    .refine((s) => s.hostServices === false || s.outsideSandbox === false),
  "LowerLocalCeiling",
) {}
