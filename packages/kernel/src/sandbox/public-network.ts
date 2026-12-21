import { coversHost, publicSuffixWildcard } from "@capybara-hq/plugin-sdk";

export { coversHost };

// Neither proxy grants public suffix wildcards. Drop them before an intersection
// can turn an inert stored pattern into an allowed concrete host.
export const effectiveHosts = (hosts: readonly string[]) =>
  hosts.filter((h) => !publicSuffixWildcard(h));

/**
 * The hosts of `a` the list `b` covers and the hosts of `b` that `a` covers (wildcards included),
 * lowercased, deduplicated and sorted: never wider than either list.
 */
export function intersectHosts(a: readonly string[], b: readonly string[]): string[] {
  const x = effectiveHosts(a).map((h) => h.toLowerCase());
  const y = effectiveHosts(b).map((h) => h.toLowerCase());
  return [
    ...new Set([
      ...x.filter((h) => y.some((p) => coversHost(p, h))),
      ...y.filter((h) => x.some((p) => coversHost(p, h))),
    ]),
  ].sort();
}

export type PublicNetwork = { mode: "open" | "allowlist"; hosts: readonly string[] };

/** Resolve validated public host patterns without changing the stored choices. */
export function resolvePublicNetwork(
  platform: PublicNetwork,
  org: { hosts: readonly string[] } | null | undefined,
): PublicNetwork {
  if (platform.mode === "open" && org == null) return { mode: "open", hosts: [] };
  const hosts =
    platform.mode === "allowlist" && org != null
      ? intersectHosts(platform.hosts, org.hosts)
      : [...new Set(effectiveHosts(org?.hosts ?? platform.hosts))].sort();
  return { mode: "allowlist", hosts };
}

/** Every public destination allowed by a is also allowed by b. */
export function within(a: PublicNetwork, b: PublicNetwork): boolean {
  if (b.mode === "open") return true;
  if (a.mode === "open") return false;
  const ceiling = effectiveHosts(b.hosts);
  // An unchanged legacy entry can match itself, never a tenant. Keep treating an
  // unexpected wildcard reported by a provider as wider than a clean target.
  return a.hosts.every((host) =>
    publicSuffixWildcard(host)
      ? b.hosts.includes(host)
      : ceiling.some((pattern) => coversHost(pattern, host)),
  );
}

export function sameCoverage(a: PublicNetwork, b: PublicNetwork): boolean {
  return within(a, b) && within(b, a);
}

/** A host replacement can narrow and widen access in the same edit. */
export function networkDelta(
  before: PublicNetwork,
  after: PublicNetwork,
): {
  narrowed: boolean;
  widened: boolean;
} {
  return { narrowed: !within(before, after), widened: !within(after, before) };
}
