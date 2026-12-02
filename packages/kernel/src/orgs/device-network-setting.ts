import { validateAllowHost } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { DeviceNetworkMode } from "../sandbox/device-sandbox.js";

/** The org device network allowlist's host limit. */
export const ORG_SANDBOX_ALLOW_HOSTS_MAX = 200;

/** One host list of the org's device network: at most {@link ORG_SANDBOX_ALLOW_HOSTS_MAX} valid, unique hosts. */
const orgHostList = (name: string) =>
  z
    .array(z.string())
    .max(ORG_SANDBOX_ALLOW_HOSTS_MAX)
    .superRefine((hosts, ctx) => {
      hosts.forEach((h, i) => {
        for (const message of validateAllowHost(h)) {
          ctx.addIssue({ code: "custom", path: [i], message: `${h}: ${message}` });
        }
      });
      if (new Set(hosts).size !== hosts.length) {
        ctx.addIssue({ code: "custom", message: `${name} must not contain duplicates` });
      }
    })
    .optional();

const Mode = z.enum(["open", "allowlist"]) satisfies z.ZodType<DeviceNetworkMode>;

/**
 * The org's device sandbox network (approval-only profiles design, "Settings model"), for local and
 * cloud devices alike, with its hosts stored as a delta over the platform's
 * `sandbox.limits.allowHosts`, never a copy of it, so platform changes keep reaching the org:
 * - `default`: the network a device of the org gets when its owner chooses none (`open` or
 *   `allowlist`); absent follows the platform's `devices.network.default`.
 * - `ceiling`: the widest network a device of the org may choose; absent follows the platform's
 *   `devices.network.ceiling`. Never above the platform's ceiling (`org.network_not_allowed`); a
 *   default above the ceiling is refused.
 * - `base`: `platform` (the default: start from the platform's list) or `none` (only the org's own
 *   hosts).
 * - `extraHosts`: hosts the org adds (ignored outside the platform list under `orgHosts: within`).
 * - `excludedHosts`: platform entries the org drops (exact entries; any host is accepted, since the
 *   platform may drop an entry later).
 * The effective hosts are `orgEffectiveHosts` in `sandbox/modes.ts`.
 */
export const DeviceNetworkSettingSchema = z
  .object({
    default: Mode.optional(),
    ceiling: Mode.optional(),
    base: z.enum(["platform", "none"]).optional(),
    extraHosts: orgHostList("extraHosts"),
    excludedHosts: orgHostList("excludedHosts"),
  })
  .strict()
  .superRefine((n, ctx) => {
    if (n.default === "open" && n.ceiling === "allowlist")
      ctx.addIssue({
        code: "custom",
        path: ["default"],
        message:
          "default open is above ceiling allowlist; choose a default no wider than the ceiling",
      });
  });

export type DeviceNetworkSetting = z.infer<typeof DeviceNetworkSettingSchema>;

/** What an invalid stored `deviceNetwork` reads as: the allowlist with no host (never wider). */
export const invalidDeviceNetwork = (): DeviceNetworkSetting => ({
  default: "allowlist",
  ceiling: "allowlist",
  base: "none",
});
