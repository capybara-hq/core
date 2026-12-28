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

type ParsedPrivateHost = { host: string; port?: string | undefined } | { error: string };

function parseBracketedPrivateHost(h: string): ParsedPrivateHost {
  const end = h.indexOf("]");
  if (end < 0) return { error: "a bracketed IPv6 literal must end with ]" };
  const host = h.slice(1, end);
  const rest = h.slice(end + 1);
  let port: string | undefined;
  if (rest !== "") {
    if (!rest.startsWith(":")) return { error: "only :port may follow a bracketed IPv6 literal" };
    port = rest.slice(1);
  }
  if (!host.includes(":") || host.includes("%") || !isIpLiteral(host))
    return { error: "the bracketed host must be an IPv6 literal without a zone" };
  return { host, port };
}

function parsePlainPrivateHost(h: string): ParsedPrivateHost {
  const colon = h.indexOf(":");
  const host = colon >= 0 ? h.slice(0, colon) : h;
  const port = colon >= 0 ? h.slice(colon + 1) : undefined;
  if (host.length === 0 || host.length > 253)
    return { error: "host name must be 1 to 253 characters" };
  if (/^[0-9.]+$/.test(host)) {
    return isIpLiteral(host)
      ? { host, port }
      : { error: "host must be a dotted-quad IPv4 literal" };
  }
  const labels = host.split(".");
  if (!labels.every((label) => HOST_LABEL.test(label))) {
    return {
      error: "host must be a lowercase hostname, an IP literal or host:port (IDN as punycode)",
    };
  }
  if (labels.some((label) => HEX_LABEL.test(label))) {
    return { error: "host must not spell an IPv4 address in hexadecimal" };
  }
  if (METADATA_HOST_NAMES.includes(host)) {
    return { error: "metadata host names are never admitted" };
  }
  return { host, port };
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
  let parsed: ParsedPrivateHost;
  if (h.startsWith("[")) {
    parsed = parseBracketedPrivateHost(h);
  } else if ((h.match(/:/g) ?? []).length > 1) {
    parsed =
      h.includes("%") || !isIpLiteral(h)
        ? { error: "host must be an IPv6 literal without a zone" }
        : { host: h };
  } else {
    parsed = parsePlainPrivateHost(h);
  }
  if ("error" in parsed) return [parsed.error];
  if (parsed.port !== undefined && (!PORT.test(parsed.port) || Number(parsed.port) > 65535))
    return ["port must be an integer from 1 to 65535"];
  if (isMetadataLiteral(parsed.host))
    return ["metadata and link-local addresses are never admitted"];
  return [];
}
