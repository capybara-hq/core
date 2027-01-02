import { isDeviceProjectName } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { DeviceGrant } from "../devices/owner-decisions.dto.js";
export const PermissionProfileSchema = z.enum([
  "request-approval",
  "approve-for-me",
  "full-access",
]);
export const AllowedProfilesSchema = z
  .array(PermissionProfileSchema)
  .min(1)
  .max(PermissionProfileSchema.options.length)
  .refine(
    (profiles) =>
      profiles.includes("request-approval") && new Set(profiles).size === profiles.length,
    {
      message: "Include Request approval and list each profile once",
    },
  )
  .transform((profiles) =>
    PermissionProfileSchema.options.filter((profile) => profiles.includes(profile)),
  );
export const PermissionSelectionSchema = z
  .object({
    profile: PermissionProfileSchema,
    deviceGrant: DeviceGrant.optional(),
    consentScopeRevision: z.string().min(1).max(128).optional(),
  })
  .strict();
export const PermissionPatchBody = PermissionSelectionSchema.extend({
  expectedGrantRevision: z.number().int().nonnegative().max(2147483646).optional(),
  expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict();
export const PermissionGetParams = z.object({ id: z.string().min(1).max(100) });
export const PermissionPreviewQuery = z
  .object({
    devicePolicy: z.enum(["none", "selected"]).optional(),
    deviceId: z.string().min(1).max(100).optional(),
    project: z.string().refine(isDeviceProjectName).optional(),
  })
  .strict()
  .refine((q) => (q.devicePolicy === "none" ? !q.deviceId && !q.project : !!q.deviceId));
export type PermissionSelection = z.infer<typeof PermissionSelectionSchema>;
