import { canonicalHost } from "./canonical-host.js";
import { classifyAddress } from "./network-classes.js";

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Validates an outbound allowlist host name: lowercase, no protocol or port, optional leading `*.`,
 * IDN accepted only as punycode.
 */
export function validateAllowHost(h: string): string[] {
  if (typeof h !== "string" || h.length === 0) return ["host must be a non-empty string"];
  if (h.length > 253) return ["host must be at most 253 characters"];
  const name = h.startsWith("*.") ? h.slice(2) : h;
  if (name.length === 0) return ["wildcard must be followed by a domain"];
  const labels = name.split(".");
  if (labels.every((l) => LABEL.test(l))) {
    const tld = labels[labels.length - 1] as string;
    if (labels.length < 2) return ["host must have at least two labels (no single-label names)"];
    // The last label must start with a letter: this blocks the decimal / octal / hexadecimal
    // spellings of IPv4
    if (!/^[a-z]/.test(tld)) return ["host must not be an IP address literal"];
    if (["local", "internal", "localhost"].includes(tld)) {
      return ["host must not be in an internal-only domain (.local, .internal, .localhost)"];
    }
    return [];
  }
  return [
    "host must be a lowercase hostname without scheme, port or path (optional leading '*.'; IDN as punycode)",
  ];
}

const PORT = /^[1-9][0-9]{0,4}$/;
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** A label some resolvers read as a hexadecimal part of an IPv4 address (`0xa9.0xfe.0xa9.0xfe`). */
const HEX_LABEL = /^0x[0-9a-f]*$/;
/** Cloud metadata host names: never a private host, like the metadata addresses they name. */
const METADATA_HOST_NAMES: readonly string[] = [
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
];

/** Whether `ip` is an IP literal the device rules never admit (metadata and link-local). */
function isMetadataLiteral(ip: string): boolean {
  try {
    const cls = classifyAddress(ip);
    return cls === "metadata" || cls === "link-local";
  } catch {
    return false;
  }
}

function isIpLiteral(ip: string): boolean {
  try {
    classifyAddress(ip);
    return true;
  } catch {
    return false;
  }
}

/**
 * The problems of a private host entry, empty when valid: a lowercase hostname (a single label
 * such as `nas` and internal domains such as `nas.local` are allowed), an IPv4 literal, an IPv6
 * literal (bracketed when it carries a port, never a zone), each optionally followed by `:port`
 * (1 to 65535). Metadata and link-local literals, known metadata host names and labels that spell
 * an IPv4 address in hexadecimal are refused.
 */
export function validatePrivateHost(h: string): string[] {
  if (typeof h !== "string" || h.length === 0) return ["host must be a non-empty string"];
  if (h.length > 261) return ["host must be at most 261 characters"];
  if (h !== canonicalHost(h)) return ["host must be lowercase"];
  let host = h;
  let port: string | undefined;
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    if (end < 0) return ["a bracketed IPv6 literal must end with ]"];
    host = h.slice(1, end);
    const rest = h.slice(end + 1);
    if (rest !== "") {
      if (!rest.startsWith(":")) return ["only :port may follow a bracketed IPv6 literal"];
      port = rest.slice(1);
    }
    if (!host.includes(":") || host.includes("%") || !isIpLiteral(host))
      return ["the bracketed host must be an IPv6 literal without a zone"];
  } else if ((h.match(/:/g) ?? []).length > 1) {
    if (h.includes("%") || !isIpLiteral(h)) return ["host must be an IPv6 literal without a zone"];
  } else {
    const colon = h.indexOf(":");
    if (colon >= 0) {
      host = h.slice(0, colon);
      port = h.slice(colon + 1);
    }
    if (host.length === 0 || host.length > 253) return ["host name must be 1 to 253 characters"];
    if (/^[0-9.]+$/.test(host)) {
      if (!isIpLiteral(host)) return ["host must be a dotted-quad IPv4 literal"];
    } else if (!host.split(".").every((label) => HOST_LABEL.test(label))) {
      return ["host must be a lowercase hostname, an IP literal or host:port (IDN as punycode)"];
    } else if (host.split(".").some((label) => HEX_LABEL.test(label))) {
      return ["host must not spell an IPv4 address in hexadecimal"];
    } else if (METADATA_HOST_NAMES.includes(host)) {
      return ["metadata host names are never admitted"];
    }
  }
  if (port !== undefined && (!PORT.test(port) || Number(port) > 65535))
    return ["port must be an integer from 1 to 65535"];
  if (isMetadataLiteral(host)) return ["metadata and link-local addresses are never admitted"];
  return [];
}
