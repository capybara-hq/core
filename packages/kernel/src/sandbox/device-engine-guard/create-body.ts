import { refuse } from "./reasons.js";
import { CAP_NAME } from "./routes.js";
import { isStrictObject, type StrictObject } from "./strict-json.js";

/**
 * The guard's rules for a container create body (core#2312). The guard is their authority:
 * HAProxy's body regexes deny only on a match, and a regex that hits PCRE's match or JIT limit
 * counts as unmatched, so they stay a second layer. The rules are an allowlist of the keys the
 * transport's profile sends (spec 2026-12-19-docker-production-transport-design.md §2.6), each
 * with the values the profile allows; any other key refuses. Keys are matched case-insensitively,
 * as dockerd's Go decoder matches them; the strict parse already refused case conflicts.
 *
 * The network names and the image are returned for the network and image rules in the guard.
 */
export interface CreatePolicy {
  /** Paired (isolated) placement: runsc only. Device-only: runc or runsc. */
  paired: boolean;
  /** The pinned image references; the create's Image must be exactly one of them. */
  images: readonly string[];
}

type Rule = (value: unknown) => boolean;

const isString: Rule = (v) => typeof v === "string";
const stringArray: Rule = (v) => Array.isArray(v) && v.every(isString);
const stringMap: Rule = (v) => isStrictObject(v) && Object.values(v).every(isString);
const oneOf =
  (...allowed: unknown[]): Rule =>
  (v) =>
    allowed.includes(v);
const positiveInteger: Rule = (v) => Number.isSafeInteger(v) && (v as number) > 0;
const ABSOLUTE = /^\/[A-Za-z0-9_./-]*$/;

/** A volume mount of a kernel volume; binds, tmpfs, npipe and every option key are refused. */
const MOUNT_KEYS: Readonly<Record<string, Rule>> = {
  type: oneOf("volume"),
  source: (v) => typeof v === "string" && CAP_NAME.test(v),
  target: (v) => typeof v === "string" && ABSOLUTE.test(v),
  readonly: oneOf(true, false),
};

/**
 * HostConfig keys the profile sends. Absent from this table, and so refused even when empty:
 * Binds, Devices, DeviceRequests, DeviceCgroupRules, VolumesFrom, CapAdd, Capabilities,
 * PortBindings, PublishAllPorts, Sysctls, CgroupParent, Links, ExtraHosts, MaskedPaths,
 * ReadonlyPaths, Annotations, Ulimits and the rest.
 */
const HOST_CONFIG_KEYS: Readonly<Record<string, Rule>> = {
  privileged: oneOf(false),
  capdrop: stringArray,
  // Checked by the guard's network rule (`none` or a kernel network).
  networkmode: isString,
  // The empty string is the private default for each namespace; host and container:* share one.
  pidmode: oneOf(""),
  ipcmode: oneOf("", "private", "none"),
  cgroupnsmode: oneOf("", "private"),
  utsmode: oneOf(""),
  usernsmode: oneOf(""),
  // Exactly no-new-privileges (C4 adds exactly the kernel's seccomp profile, spec §2.6).
  securityopt: (v) => Array.isArray(v) && v.length === 1 && v[0] === "no-new-privileges",
  mounts: (v) =>
    Array.isArray(v) && v.every((m) => fieldsAllowed(m, MOUNT_KEYS, ["type", "source", "target"])),
  readonlyrootfs: oneOf(true, false),
  tmpfs: (v) => stringMap(v) && Object.keys(v as StrictObject).every((path) => ABSOLUTE.test(path)),
  // Checked by the runtime rule below.
  runtime: isString,
  init: oneOf(true),
  oomkilldisable: oneOf(false),
  nanocpus: positiveInteger,
  memory: positiveInteger,
  memoryswap: positiveInteger,
  pidslimit: positiveInteger,
  shmsize: positiveInteger,
};

/** Endpoints are named only; an endpoint's own settings (addresses, aliases) are refused. */
const NETWORKING_KEYS: Readonly<Record<string, Rule>> = {
  endpointsconfig: (v) =>
    isStrictObject(v) &&
    Object.values(v).every(
      (endpoint) => isStrictObject(endpoint) && Object.keys(endpoint).length === 0,
    ),
};

const TOP_KEYS: Readonly<Record<string, Rule>> = {
  // Checked by the image rule below.
  image: () => true,
  workingdir: isString,
  user: isString,
  env: stringArray,
  cmd: stringArray,
  labels: stringMap,
  hostconfig: (v) => fieldsAllowed(v, HOST_CONFIG_KEYS, ["networkmode", "securityopt", "runtime"]),
  networkingconfig: (v) => fieldsAllowed(v, NETWORKING_KEYS, []),
};

/** Every key of `value` is in `rules` (case-insensitively) and passes it; `required` are present. */
function fieldsAllowed(
  value: unknown,
  rules: Readonly<Record<string, Rule>>,
  required: readonly string[],
): boolean {
  if (!isStrictObject(value)) return false;
  const seen = new Set<string>();
  for (const [key, field] of Object.entries(value)) {
    const fold = key.toLowerCase();
    // Own keys only: the rule tables are plain objects with a prototype.
    if (!Object.hasOwn(rules, fold)) return false;
    const rule = rules[fold];
    if (!rule?.(field)) return false;
    seen.add(fold);
  }
  return required.every((key) => seen.has(key));
}

/**
 * Applies the field allowlist, then the runtime and image rules. Refuses `create_refused`,
 * `runtime_refused` or `image_refused`; the network names are checked by the caller.
 */
export function checkCreateFields(create: unknown, policy: CreatePolicy): void {
  if (!isStrictObject(create)) refuse("body_invalid");
  const field = (object: StrictObject, name: string) =>
    Object.entries(object).find(([key]) => key.toLowerCase() === name)?.[1];
  const host = field(create, "hostconfig");
  if (!isStrictObject(host)) refuse("create_refused");
  const runtime = field(host, "runtime");
  if (policy.paired ? runtime !== "runsc" : runtime !== "runc" && runtime !== "runsc")
    refuse("runtime_refused");
  const image = field(create, "image");
  if (typeof image !== "string" || !policy.images.includes(image)) refuse("image_refused");
  if (!fieldsAllowed(create, TOP_KEYS, ["image", "hostconfig"])) refuse("create_refused");
}
