import { publicSuffixWildcard, validateAllowHost } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

export const ORG_SANDBOX_ALLOW_HOSTS_MAX = 200;
export const NetworkModeSchema = z.enum(["open", "allowlist"]);
const storedHost = z
  .string()
  .max(253)
  .refine((h) => validateAllowHost(h).length === 0, {
    message: "Invalid public host",
    abort: true,
  });

// Retain legacy entries for editing. Only well-formed host patterns may reach diagnostics.
const newHost = storedHost.superRefine((host, ctx) => {
  const message = publicSuffixWildcard(host);
  if (message) ctx.addIssue({ code: "custom", message, params: { publicSuffixWildcard: host } });
});

// Bound the raw input before canonicalizing it for storage and publication.
const platformHosts = (host: z.ZodString) =>
  z
    .array(host)
    .max(4096)
    .overwrite((hosts) => [...new Set(hosts)].sort());

export const PlatformNetworkHostsSchema = platformHosts(newHost);
export const StoredPlatformNetworkHostsSchema = platformHosts(storedHost);

const deviceNetwork = (host: z.ZodString) =>
  z.strictObject({
    hosts: z
      .array(host)
      .max(ORG_SANDBOX_ALLOW_HOSTS_MAX)
      .refine((hosts) => new Set(hosts).size === hosts.length, "Duplicate public hosts")
      .overwrite((hosts) => [...hosts].sort()),
  });
export const DeviceNetworkSettingSchema = deviceNetwork(newHost);
export const StoredDeviceNetworkSettingSchema = deviceNetwork(storedHost);
export type DeviceNetworkSetting = z.infer<typeof DeviceNetworkSettingSchema>;

export const invalidDeviceNetwork = (): DeviceNetworkSetting => ({ hosts: [] });
