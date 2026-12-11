import { type NetworkBlockedHost, validatePrivateHost } from "@capybara-hq/plugin-sdk";

/**
 * A private address a device with an owner refused (its report's `network.asks`, device model
 * simplification design §5.2): asked as class `private`. `host` is the address as the command
 * requested it (a name, an IP literal or `host:port`), the key a remembered host is matched by;
 * `port` is its port, 0 when the request named none.
 */
export interface PrivateAskHost {
  host: string;
  port: number;
  layer: "private";
}

/** A refused host of a command's report: a device without an owner's, or a private address. */
export type ReportedHost = NetworkBlockedHost | PrivateAskHost;

/**
 * The private address asks of an owner report (`ExecNetworkReport.asks`): lower-cased, each a
 * private host the rules could carry (metadata and anything else is never asked), deduplicated.
 */
export function privateAskHosts(asks: readonly string[]): PrivateAskHost[] {
  const out: PrivateAskHost[] = [];
  for (const entry of asks) {
    const host = entry.toLowerCase();
    if (validatePrivateHost(host).length > 0 || out.some((h) => h.host === host)) continue;
    const m = /^(?:\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(host);
    out.push({ host, port: m ? Number(m[1]) : 0, layer: "private" });
  }
  return out;
}
