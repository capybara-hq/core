import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export type E2bNetworkPolicy = {
  allow_internet_access: boolean;
  allowOut?: string[];
  denyOut?: string[];
  dnsServers?: string[];
};

// SandboxDetail separates the internet switch from the network object.
// Accept known ingress settings, but no unrequested egress controls (including
// DNS servers, transforms or proxies). Never normalize missing rules to [].
const detail = z.object({
  state: z.literal("running"),
  allowInternetAccess: z.boolean(),
  network: z.strictObject({
    allowOut: z.array(z.string()).optional(),
    denyOut: z.array(z.string()).optional(),
    dnsServers: z.array(z.string()).optional(),
    allowPublicTraffic: z.boolean().nullish(),
    exposeLocalhostPorts: z.boolean().nullish(),
    maskRequestHost: z.string().optional(),
    httpsPorts: z.array(z.int().min(1).max(65535)).max(128).optional(),
  }),
});

/** Check only a fresh, independently identity-checked GET /sandboxes/{id}. */
export function confirmsE2bNetwork(response: unknown, expected: E2bNetworkPolicy): boolean {
  const parsed = detail.safeParse(response);
  if (!parsed.success) return false;
  const { allowInternetAccess, network } = parsed.data;
  return (
    allowInternetAccess === expected.allow_internet_access &&
    isDeepStrictEqual(network.allowOut, expected.allowOut) &&
    isDeepStrictEqual(network.denyOut, expected.denyOut) &&
    isDeepStrictEqual(network.dnsServers, expected.dnsServers)
  );
}
