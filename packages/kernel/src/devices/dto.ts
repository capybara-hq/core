import {
  EXTENSION_NAME_RE,
  isDeviceProjectName,
  MAX_DEVICE_PROJECT_NAME_LENGTH,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { createZodDto } from "../infra/validation/create-zod-dto.js";

/** A device's name: trimmed, 1-64 characters (unique per person, case-insensitive). */
export const DeviceName = z.string().trim().min(1).max(64);

export const DeviceNameBody = z.object({ name: DeviceName }).strict();

/**
 * `POST /devices`: a name and the device provider (a plugin name) it is bound to for life, one on
 * in the org (`GET /devices` lists them); absent, the org's default provider.
 */
export const DeviceCreateBody = z
  .object({
    name: DeviceName,
    provider: z
      .string()
      .regex(EXTENSION_NAME_RE, "must be a device provider's plugin name")
      .optional(),
  })
  .strict();
export const DeviceParams = z.object({ id: z.string().min(1).max(100) });

/** The public network policy is read-only on individual devices. */
export const DevicePatchBody = z
  .object({
    name: DeviceName.optional(),
    /** When the machine of a device with an owner keeps itself awake (a device setting). */
    keepAwake: z.enum(["off", "while-busy", "connected"]).optional(),
  })
  .strict()
  .refine((b) => b.name !== undefined || b.keepAwake !== undefined, {
    message: "Give at least one of name or keepAwake",
  });

/**
 * A project's name (project root §4.1, `isDeviceProjectName`): 1-64 UTF-16 code units, not `.` or
 * `..`, no `/`, no control characters, no leading or trailing whitespace; unique on its device.
 */
export const DeviceProjectName = z
  .string()
  .max(MAX_DEVICE_PROJECT_NAME_LENGTH)
  .refine(isDeviceProjectName, {
    message:
      "A project name is 1-64 characters, not . or .., without / or control characters, and without leading or trailing spaces",
  });

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * `POST /devices/:id/projects`: `path` is relative to the device's base in its current mode (the
 * workspace in sandbox mode and on a cloud device, the owner's home in auto mode; empty or `.`:
 * the base itself), never absolute; `name` defaults to the directory's basename.
 */
export const DeviceProjectAddBody = z
  .object({
    path: z
      .string()
      .max(4096)
      .refine((p) => !p.startsWith("/"), {
        message: "Give the path relative to the device's base, not an absolute path",
      })
      .refine((p) => !CONTROL.test(p) && !p.includes("\\"), {
        message: "The path must not contain control characters or backslashes",
      }),
    name: DeviceProjectName.optional(),
    confirmedPath: z.string().max(4096).optional(),
  })
  .strict();

/** `DELETE /devices/:id/projects/:name`. */
export const DeviceProjectParams = DeviceParams.extend({ name: DeviceProjectName });

/** `DELETE /devices/:id/private-hosts/:hostId`: one remembered private host of the device. */
export const DevicePrivateHostParams = DeviceParams.extend({
  hostId: z.string().min(1).max(100),
});

/**
 * `GET /devices/:id/projects/:name/files` (composer menus §5): `path` is the directory to list,
 * relative to the project root (absent or empty: the root; the service normalizes it and refuses
 * one that leaves the project, `device.path_outside_project`); `q` filters the names in it.
 */
export const DeviceProjectFilesQuery = z.object({
  projectBinding: z
    .string()
    .length(64)
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  path: z.string().max(4096).optional(),
  q: z.string().max(200).optional(),
});

export class DeviceCreateBodyDto extends createZodDto(DeviceCreateBody, "DeviceCreateBody") {}
export class DevicePatchBodyDto extends createZodDto(DevicePatchBody, "DevicePatchBody") {}
export const MachineParams = DeviceParams.extend({ machineId: z.uuid() });
export class MachineParamsDto extends createZodDto(MachineParams, "MachineParams") {}
export class DeviceParamsDto extends createZodDto(DeviceParams, "DeviceParams") {}
export class DeviceProjectAddBodyDto extends createZodDto(
  DeviceProjectAddBody,
  "DeviceProjectAddBody",
) {}
export class DeviceProjectParamsDto extends createZodDto(
  DeviceProjectParams,
  "DeviceProjectParams",
) {}
export class DevicePrivateHostParamsDto extends createZodDto(
  DevicePrivateHostParams,
  "DevicePrivateHostParams",
) {}
export class DeviceProjectFilesQueryDto extends createZodDto(
  DeviceProjectFilesQuery,
  "DeviceProjectFilesQuery",
) {}
