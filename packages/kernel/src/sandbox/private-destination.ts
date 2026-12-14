import { isIP } from "node:net";
import {
  classifyAddress,
  type ServiceBlockedHost,
  validatePrivateHost,
} from "@capybara-hq/plugin-sdk";

/** Only a proposal. The network proxy rechecks the resolved address on every connection. */
export function browserDestination(report: ServiceBlockedHost) {
  const { layer, host, port } = report;
  if (
    layer !== "address" ||
    (report.class !== undefined && !["private", "cgnat", "ula"].includes(report.class)) ||
    typeof host !== "string" ||
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    return;
  const name = host.toLowerCase().replace(/\.$/, "");
  const address = name.replace(/^\[(.*)\]$/, "$1");
  if (address.includes("%")) return;
  const literal = isIP(address);
  if (literal && !["private", "cgnat", "ula"].includes(classifyAddress(address))) return;
  if (name === "localhost" || name.endsWith(".localhost")) return;
  const hostname = literal === 6 ? "[" + address + "]" : name;
  const destination = hostname + ":" + port;
  if (
    validatePrivateHost(destination).length ||
    !URL.canParse("http://" + destination) ||
    new URL("http://" + destination).hostname !== hostname
  )
    return;
  return { host: name, port, destination };
}

export function exactBrowserHost(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const split = value.lastIndexOf(":");
  if (split <= 0) return false;
  return (
    browserDestination({
      host: value.slice(0, split),
      layer: "address",
      port: Number(value.slice(split + 1)),
    })?.destination === value
  );
}
