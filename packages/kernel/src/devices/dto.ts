import {
  EXTENSION_NAME_RE,
  isDeviceProjectName,
  MAX_DEVICE_PROJECT_NAME_LENGTH,
  validateAllowHost,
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

/** One host of a device's network allowlist (`validateAllowHost`: lowercase, `*.` allowed). */
const PolicyHost = z
  .string()
  .max(253)
  .superRefine((h, ctx) => {
    for (const message of validateAllowHost(h)) ctx.addIssue({ code: "custom", message });
  });

/**
 * A device's sandbox network (approval-only profiles design, "Settings model"): `open` (the
 * public internet), `allowlist` (its org's hosts, narrowed to `hosts` when given: a device list
 * never adds a host, and an empty one follows the org's), `none` (closed), or `null` to follow its
 * org again. `hosts` only with `allowlist`.
 */
export const DeviceNetworkBody = z
  .object({
    mode: z.enum(["open", "allowlist", "none"]).nullable(),
    hosts: z.array(PolicyHost).max(100).optional(),
  })
  .strict()
  .refine((n) => n.hosts === undefined || n.hosts.length === 0 || n.mode === "allowlist", {
    message: "Give hosts only with the allowlist network",
  });

/**
 * `PATCH /devices/:id`: a new name, and the device's sandbox `network` ({@link DeviceNetworkBody}),
 * within its org's and the platform's ceilings (`device.network_not_allowed` above them), the
 * same for every provider. Through an API token or the Platform tool (`devices.set-network`) the
 * network may only narrow.
 */
export const DevicePatchBody = z
  .object({
    name: DeviceName.optional(),
    network: DeviceNetworkBody.optional(),
    /** When the machine of a device with an owner keeps itself awake (a device setting). */
    keepAwake: z.enum(["off", "while-busy", "connected"]).optional(),
  })
  .strict()
  .refine((b) => b.name !== undefined || b.network !== undefined || b.keepAwake !== undefined, {
    message: "Give at least one of name, network or keepAwake",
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
