/** Whether the allowlist entry `pattern` admits `host` (`*.x.com`: subdomains, never the apex). */
export const coversHost = (pattern: string, host: string): boolean =>
  pattern === host || (pattern.startsWith("*.") && host.endsWith(pattern.slice(1)));

/**
 * The hosts of `a` the list `b` covers and the hosts of `b` that `a` covers (wildcards included),
 * lowercased, deduplicated and sorted: never wider than either list.
 */
export function intersectHosts(a: readonly string[], b: readonly string[]): string[] {
  const x = a.map((h) => h.toLowerCase());
  const y = b.map((h) => h.toLowerCase());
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
      : [...new Set(org?.hosts ?? platform.hosts)].sort();
  return { mode: "allowlist", hosts };
}

/** Every public destination allowed by a is also allowed by b. */
export function within(a: PublicNetwork, b: PublicNetwork): boolean {
  if (b.mode === "open") return true;
  if (a.mode === "open") return false;
  return a.hosts.every((host) => b.hosts.some((pattern) => coversHost(pattern, host)));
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
