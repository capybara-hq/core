/** Compare the complete interface list for this dial. Include every IPv4 embedding the
 * SDK can classify as private. Node's BlockList also normalizes v4-mapped addresses.
 * Keep this self-contained. The sealed worker embeds its emitted source. */
export function isDeviceAddress(
  net: typeof import("node:net"),
  address: string,
  interfaces: readonly string[],
): boolean {
  // A missing loopback entry signals an incomplete OS interface enumeration.
  if (!interfaces.includes("127.0.0.1") && !interfaces.includes("::1"))
    throw Error("Cannot verify device network interfaces");
  const local = new net.BlockList();
  for (const value of interfaces) {
    const ip = value.replace(/%.+$/, "");
    if (net.isIP(ip) === 6) {
      local.addAddress(ip, "ipv6");
      continue;
    }
    local.addAddress(ip, "ipv4");
    local.addAddress(`::${ip}`, "ipv6");
    local.addAddress(`::ffff:0:${ip}`, "ipv6");
    const hex = ip
      .split(".")
      .map((o) => Number(o).toString(16).padStart(2, "0"))
      .join("");
    local.addSubnet(`2002:${hex.slice(0, 4)}:${hex.slice(4)}::`, 48, "ipv6");
  }
  return local.check(address, net.isIP(address) === 6 ? "ipv6" : "ipv4");
}
