import { MULTI_LABEL_SUFFIXES } from "@capybara-hq/plugin-sdk";

/** The longest host name (RFC 1035), the cap of {@link loggedHost}. */
const HOST_MAX = 253;

/**
 * A host as a log line may carry it when its labels are someone else's choice (an isolated
 * child's refused request): an IP literal as it is; a name cut to its registrable domain (the
 * public suffix, one label of {@link MULTI_LABEL_SUFFIXES} or the last label, plus one label) and
 * one subdomain label, the dropped labels shown as `*.`; at most 253 characters. A child can then
 * not write data into the log through any number of subdomain labels. Not the public suffix
 * list: an unknown multi-label suffix keeps one label fewer, never more.
 */
export function loggedHost(host: string): string {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name.startsWith("[") || /^[0-9.]+$/.test(name)) return name.slice(0, HOST_MAX);
  const labels = name.split(".");
  const suffix =
    labels.length >= 2 && MULTI_LABEL_SUFFIXES.includes(labels.slice(-2).join(".")) ? 2 : 1;
  const keep = suffix + 2;
  const kept = labels.slice(-keep).join(".");
  const shown = labels.length > keep ? `*.${kept}` : kept;
  return shown.slice(0, HOST_MAX);
}
