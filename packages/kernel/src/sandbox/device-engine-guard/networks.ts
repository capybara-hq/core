import { CAP_NAME } from "./routes.js";
import { isStrictObject, jsonField } from "./strict-json.js";

export const KERNEL_NETWORK_LABEL = "dev.capybara.owner";
export const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
export const INHIBIT_IPV4_OPTION = "com.docker.network.bridge.inhibit_ipv4";
export const ENABLE_ICC_OPTION = "com.docker.network.bridge.enable_icc";
/** The shared egress network's default name (spec §2.5). */
export const DEFAULT_EGRESS_NETWORK = "cap-sandbox";

/**
 * Whether a network has the kernel profile of spec §2.6, read from an inspect answer or from a
 * `POST /networks/create` body. The label alone is forgeable, so the properties count too:
 * - always: a `bridge`, the kernel label `dev.capybara.owner=kernel`, no Compose project label, no
 *   IPv6, and not a config-only, config-derived or ingress network;
 * - the per-instance network: `Internal: true` and `inhibit_ipv4` (no host-side gateway);
 * - the one configured egress network (`cap-sandbox`): `enable_icc=false`, so the containers on
 *   it cannot reach each other. It keeps its gateway: the egress proxies leave through it.
 */
/** A map entry by own key only (the strict parser's objects have no prototype; this holds anyway). */
function own(map: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

export function hasKernelProfile(
  network: unknown,
  name: string,
  egressNetwork: string,
  from: "inspect" | "create",
): boolean {
  if (!isStrictObject(network) || !CAP_NAME.test(name)) return false;
  const labels = jsonField(network, "Labels");
  if (
    !isStrictObject(labels) ||
    own(labels, KERNEL_NETWORK_LABEL) !== "kernel" ||
    Object.keys(labels).some((key) => key.toLowerCase() === COMPOSE_PROJECT_LABEL)
  )
    return false;
  const driver = jsonField(network, "Driver");
  if (driver !== "bridge" && !(from === "create" && driver === undefined)) return false;
  for (const flag of ["ConfigOnly", "Ingress", "Attachable", "EnableIPv6"])
    if (jsonField(network, flag) === true) return false;
  const configFrom = jsonField(network, "ConfigFrom");
  // An inspect always shows ConfigFrom, with an empty network name when there is none.
  if (
    configFrom !== undefined &&
    configFrom !== null &&
    !(from === "inspect" && jsonField(configFrom, "Network") === "")
  )
    return false;
  const options = jsonField(network, "Options") ?? {};
  if (!isStrictObject(options) || !hasOnlyProfileOptions(options, name === egressNetwork, from))
    return false;
  if (!hasDefaultIpam(jsonField(network, "IPAM"), from)) return false;
  if (name === egressNetwork) return own(options, ENABLE_ICC_OPTION) === "false";
  return jsonField(network, "Internal") === true && own(options, INHIBIT_IPV4_OPTION) === "true";
}

/** Options the Engine reports on every bridge since 28.0, with the only values allowed. */
const ENGINE_OPTIONS: Readonly<Record<string, string>> = {
  "com.docker.network.enable_ipv4": "true",
  "com.docker.network.enable_ipv6": "false",
};

/**
 * The driver options are the profile's one option and nothing else (C4b review): no
 * `gateway_mode_ipv4`, `enable_ip_masquerade`, host binding or MTU change can ride along. An
 * inspect may add the Engine's own address-family options, at their profile values only.
 */
function hasOnlyProfileOptions(
  options: Record<string, unknown>,
  egress: boolean,
  from: "inspect" | "create",
) {
  const profile = egress ? ENABLE_ICC_OPTION : INHIBIT_IPV4_OPTION;
  return Object.entries(options).every(
    ([key, value]) =>
      key === profile ||
      (from === "inspect" && Object.hasOwn(ENGINE_OPTIONS, key) && ENGINE_OPTIONS[key] === value),
  );
}

/**
 * The default IPAM with nothing chosen (C4b review): a create names none, an inspect shows the
 * default driver, no options and pools of only a subnet and its gateway. Docker 29.1.3
 * also reports IPRange as the empty string when no sub-range was configured.
 */
function hasDefaultIpam(ipam: unknown, from: "inspect" | "create") {
  if (from === "create") return ipam === undefined;
  if (!isStrictObject(ipam)) return false;
  const options = jsonField(ipam, "Options");
  const config = jsonField(ipam, "Config");
  return (
    Object.keys(ipam).every((key) => ["Driver", "Options", "Config"].includes(key)) &&
    jsonField(ipam, "Driver") === "default" &&
    (options === null ||
      options === undefined ||
      (isStrictObject(options) && Object.keys(options).length === 0)) &&
    (config === null ||
      config === undefined ||
      (Array.isArray(config) &&
        config.every(
          (pool) =>
            isStrictObject(pool) &&
            Object.entries(pool).every(
              ([key, value]) =>
                (key === "IPRange" && value === "") ||
                ((key === "Subnet" || key === "Gateway") && typeof value === "string"),
            ),
        )))
  );
}
