import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { BlockList, createConnection, isIP } from "node:net";
import { linkSignals } from "../linked-signal.js";
import { inTable, parseCidr } from "../net/public-address.js";
import type { DeviceProbeTargets } from "./device-probe-targets.js";

// Ask for the root NS RRset without recursion. A matching DNS reply proves UDP
// reachability even when the resolver refuses the query or serves a private zone.
export async function verifyDnsUdp({ host, port }: DeviceProbeTargets["dns"], signal: AbortSignal) {
  signal.throwIfAborted();
  const question = Buffer.from("0000020001", "hex");
  const request = Buffer.alloc(12 + question.length);
  randomBytes(2).copy(request);
  request.writeUInt16BE(1, 4);
  question.copy(request, 12);
  const socket = createSocket(isIP(host) === 6 ? "udp6" : "udp4");
  try {
    socket.connect(port, host);
    await once(socket, "connect", { signal });
    const reply = once(socket, "message", { signal });
    socket.send(request);
    const [packet] = await reply;
    if (
      !Buffer.isBuffer(packet) ||
      packet.length < request.length ||
      packet.readUInt16BE(0) !== request.readUInt16BE(0) ||
      (packet.readUInt16BE(2) & 0xf800) !== 0x8000 ||
      packet.readUInt16BE(4) !== 1 ||
      !packet.subarray(12, request.length).equals(question)
    )
      throw Error("Unverified DNS control response");
  } finally {
    socket.close();
  }
}

async function control(
  { host, port }: DeviceProbeTargets["public"],
  udp: boolean,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (udp) return verifyDnsUdp({ host, port }, signal);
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
