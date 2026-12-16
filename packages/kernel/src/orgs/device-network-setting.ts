import { validateAllowHost } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

export const ORG_SANDBOX_ALLOW_HOSTS_MAX = 200;
export const NetworkModeSchema = z.enum(["open", "allowlist"]);
const host = z
  .string()
  .max(253)
  .refine((h) => validateAllowHost(h).length === 0, "Invalid public host");

// Bound the raw input before canonicalizing it for storage and publication.
export const PlatformNetworkHostsSchema = z
  .array(host)
  .max(4096)
  .overwrite((hosts) => [...new Set(hosts)].sort());

export const DeviceNetworkSettingSchema = z.strictObject({
  hosts: z
    .array(host)
    .max(ORG_SANDBOX_ALLOW_HOSTS_MAX)
    .refine((hosts) => new Set(hosts).size === hosts.length, "Duplicate public hosts")
    .overwrite((hosts) => [...hosts].sort()),
});
export type DeviceNetworkSetting = z.infer<typeof DeviceNetworkSettingSchema>;

export const invalidDeviceNetwork = (): DeviceNetworkSetting => ({ hosts: [] });
