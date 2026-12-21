import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { BlockList, createConnection, isIP } from "node:net";
import { linkSignals } from "../linked-signal.js";
import { inTable, parseCidr } from "../net/public-address.js";
import type { DeviceProbeTargets } from "./device-probe-targets.js";

async function control(
  { host, port }: DeviceProbeTargets["public"],
  udp: boolean,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (udp) {
    const resolver = new Resolver({ timeout: 2000, tries: 1 });
    resolver.setServers([host]);
    const cancel = () => resolver.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await resolver.resolve4("kubernetes.default.svc.cluster.local");
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    return;
  }
  // Only establish a TCP connection. Never send credentials or application data.
  const socket = createConnection({ host, port });
  try {
    await once(socket, "connect", { signal });
  } finally {
    socket.destroy();
  }
}
export async function checkDeviceControls(
  targets: DeviceProbeTargets,
  cidrs: readonly string[],
  source: AbortSignal,
  dial = control,
) {
  const deny = new BlockList();
  for (const cidr of cidrs) {
    const range = parseCidr(cidr);
    if (!range) throw Error("Invalid device deny range");
    deny.addSubnet(...range);
  }
  const { host } = targets.public;
  if (deny.check(host, isIP(host) === 6 ? "ipv6" : "ipv4") || inTable(host, deny))
    throw Error("Denied public control");
  const linked = linkSignals([source]);
  linked.deadline(5000);
  try {
    await Promise.all([
      ...Object.values(targets).map((target) => dial(target, false, linked.signal)),
      dial(targets.dns, true, linked.signal),
    ]);
    linked.signal.throwIfAborted();
  } finally {
    linked.abort();
  }
}
