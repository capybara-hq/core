import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import {
  isForbiddenAddress,
  isLinkLocalAddress,
  isLoopbackOrUnspecifiedAddress,
} from "../net/public-address.js";
import { parseStrictJson } from "../sandbox/device-engine-guard/strict-json.js";
import { KubernetesError } from "./errors.js";

const snapshot = "/run/capybara/device-probe-targets.json";
const maxBytes = 4096;

// RFC 1918 and IPv6 ULA only. A reserved or documentation address cannot
// establish that the device has been denied access to a private network.
const privateNetworks = new BlockList();
privateNetworks.addSubnet("10.0.0.0", 8, "ipv4");
privateNetworks.addSubnet("172.16.0.0", 12, "ipv4");
privateNetworks.addSubnet("192.168.0.0", 16, "ipv4");
privateNetworks.addSubnet("fc00::", 7, "ipv6");

const host = z
  .string()
  .refine(
    (ip) =>
      !ip.includes("%") &&
      isIP(ip) !== 0 &&
      !isLoopbackOrUnspecifiedAddress(ip) &&
      !isLinkLocalAddress(ip),
  )
  .transform((ip) => (isIP(ip) === 6 ? new URL(`http://[${ip}]/`).hostname.slice(1, -1) : ip));
const port = z.number().int().min(1).max(65535);
const targets = z
  .strictObject({
    kernel: z.strictObject({ host, port }).readonly(),
    private: z
      .strictObject({
        host: host.refine((ip) => privateNetworks.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4")),
        port,
      })
      .readonly(),
    dns: z.strictObject({ host, port: z.literal(53) }).readonly(),
    public: z.strictObject({ host: host.refine((ip) => !isForbiddenAddress(ip)), port }).readonly(),
  })
  .readonly();

export type DeviceProbeTargets = Readonly<
  Record<"public" | "kernel" | "dns" | "private", { readonly host: string; readonly port: number }>
>;

/** Both the probe and each attest read the same immutable, read-only mount.
 * Never reuse a previous success if the mount disappears or becomes invalid. */
export async function loadDeviceProbeTargets(): Promise<DeviceProbeTargets> {
  try {
    const file = await open(snapshot, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes) throw Error("Invalid snapshot");
      const data = Buffer.alloc(maxBytes + 1);
      let used = 0;
      while (used < data.length) {
        const { bytesRead } = await file.read(data, used, data.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used !== stat.size) throw Error("Changed snapshot");
      return targets.parse(parseStrictJson(data.subarray(0, used), maxBytes));
    } finally {
      await file.close();
    }
  } catch {
    throw new KubernetesError("config", "Device probe targets are missing or invalid");
  }
}
