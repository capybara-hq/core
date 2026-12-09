import type { OrgNetworkPolicy } from "../../orgs/network-allowances.service.js";

/**
 * Whether an isolated revision's broker may send a request to `url`. Outside an organization only a
 * reviewed `permissions.network` host or origin the revision declares qualifies (each one a
 * sensitive `permissions.network:<host>` review key); for an organization, also the org's trusted
 * origins and allowed private hosts. Matches are exact: a declared host admits no subdomain and no
 * other host, and a declared origin admits only that scheme, host and port.
 */
export async function isolatedDestinationAllowed(
  declared: readonly string[],
  url: URL,
  orgId: string | undefined,
  policyFor: (
    orgId: string,
  ) => Promise<Pick<OrgNetworkPolicy, "trustedOrigins" | "allowPrivateHosts">>,
): Promise<boolean> {
  const approved = (value: string) => value === url.hostname || value === url.origin;
  if (declared.some(approved)) return true;
  if (orgId === undefined) return false;
  const policy = await policyFor(orgId);
  return policy.trustedOrigins.some(approved) || policy.allowPrivateHosts.some(approved);
}
