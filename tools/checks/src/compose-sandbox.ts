import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseDocument } from "yaml";
import type { Finding } from "./source.js";

/**
 * The Compose models the check renders, each a base file and the overlays loaded after it, as an
 * operator runs them: the quickstart alone, and an isolation host (the isolated extension tier and
 * its host settings). `compose.dev.yaml` is local development only (it publishes the proxy on
 * 127.0.0.1 on purpose) and is not a deployment model.
 */
export const SANDBOX_MODELS: readonly (readonly string[])[] = [
  ["docker/compose.yaml"],
  [
    "docker/compose.yaml",
    "docker/compose.extension-isolation.yaml",
    "docker/isolation-host/compose.isolation-host.yaml",
    "docker/isolation-host/compose.isolation-postgres.yaml",
  ],
];

/** The only members of the internal `sandbox` network: the kernel roles and the proxy. */
export const SANDBOX_MEMBERS = ["api", "gateway", "sandbox-proxy", "worker"] as const;
export const PROXY = "sandbox-proxy";
export const GUARD = "device-engine-guard";
export const EXT_GUARD = "extension-engine-guard";
/** The dedicated Engine socket directory inside extension-engine-guard (read-only bind). */
const EXT_SOCKET_DIR = "/run/extension-engine";
const EXT_SOCKET_DIR_VAR = "CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR";
/** Required-variable expression with no fallback default and no path suffix/traversal. */
const EXT_SOCKET_SOURCE_EXACT = /^\$\{CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR:\?[^}]+\}$/;
/** Known host runtime paths for the dedicated isolation Engine (must never be mounted literally or by other services). */
const EXT_ENGINE_HOST_ROOT = "/run/capybara-isolation-engine";
/**
 * Read-only on every model that has them: the Engine route's proxy and both guards (their configs
 * and secrets are file bind mounts, so nothing at start writes into them).
 */
export const READ_ONLY = [PROXY, GUARD, EXT_GUARD] as const;
/** The host Docker daemon's socket, at either of its usual paths. */
const DOCKER_SOCKETS = ["/var/run/docker.sock", "/run/docker.sock"] as const;
/** The guard's socket volume: whoever mounts it reaches the guard without HAProxy's ACL. */
export const GUARD_SOCKET_VOLUME = "device-engine-guard-socket";
/** Its one-shot owner, which only creates the directory and exits. */
const GUARD_VOLUMES = "device-engine-guard-volumes";
/**
 * The one-shot's capabilities, exactly: root only to own the two directories (CHOWN, FOWNER,
 * DAC_OVERRIDE) and keep their setgid bit (FSETID).
 */
export const GUARD_VOLUMES_CAPS = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID"] as const;
/** The guard's test-only opt-out (the kernel refuses such a guard; Compose never sets it). */
const TEST_SOURCE_ENV = "DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS";
/** The guard socket's group (sandbox-proxy's) and K's group (the isolation guard's). */
const SOCKET_GROUP = "10005";
const KEY_GROUP = "10004";
/** The peer probe's group, which the isolation overlay adds to the device guard. */
const PROBE_GROUP = "10006";
/** The Docker socket's group: the .env value, never a literal. */
const isDockerGroup = (g: string) => g.includes("CAPYBARA_DOCKER_GID");
/** A replica count of at most one: 0 or 1, or a variable whose default is (0 turns it off). */
const AT_MOST_ONE = /^(?:[01]|\$\{[A-Z0-9_]+:-[01]\})$/;

/**
 * Normalizes a literal POSIX host path for security matching: collapses duplicate slashes,
 * resolves `.` segments, trims trailing slashes, and canonicalizes `/var/run` -> `/run` (symlink
 * on Linux). Returns variable expressions unchanged.
 */
function normalizeHostPath(source: string): string {
  if (!source.startsWith("/")) return source;
  const parts = source.split("/").filter((part) => part !== "" && part !== ".");
  const collapsed = parts.length === 0 ? "/" : `/${parts.join("/")}`;
  if (collapsed === "/var/run") return "/run";
  if (collapsed.startsWith("/var/run/")) return `/run/${collapsed.slice("/var/run/".length)}`;
  return collapsed;
}

/**
 * Whether a mount source exposes the host Docker socket: the socket itself (`socket`), or a
 * directory above it (`parent`: `/`, `/var`, `/var/run`, `/run`), which exposes it too.
 */
function dockerSocketMount(source: string): "socket" | "parent" | undefined {
  const path = normalizeHostPath(source);
  if ((DOCKER_SOCKETS as readonly string[]).includes(path)) return "socket";
  if (path === "/" || DOCKER_SOCKETS.some((socket) => socket.startsWith(`${path}/`)))
    return "parent";
  return undefined;
}
/** Names the guard's and the ACL's network rule admits (`cap-…`): no Compose network takes one. */
const CAP_NAME = /^cap-/i;

interface Mount {
  source: string;
  target: string;
  type: string | undefined;
  readOnly: boolean;
  createHostPath: boolean | undefined;
}

interface Service {
  networks: Set<string>;
  networkMode: string | undefined;
  ports: unknown[];
  /** `read_only`, the last value. */
  readOnly: unknown;
  /** `deploy.replicas` or `scale`, the last value. */
  replicas: unknown;
  /** `group_add`, appended. */
  groups: string[];
  /** `cap_drop`, `cap_add` and `security_opt`, appended. */
  capDrop: string[];
  capAdd: string[];
  securityOpt: string[];
  /** Environment variable names, merged. */
  env: Set<string>;
  /** By target, as Compose merges them. */
  mounts: Map<string, Mount>;
}

interface Model {
  files: readonly string[];
  name: string | undefined;
  services: Map<string, Service>;
  networks: Map<string, Record<string, unknown>>;
}

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

function mountOf(entry: unknown): Mount | undefined {
  if (typeof entry === "string") {
    const [source = "", target = "", mode = ""] = entry.split(":");
    const flags = mode.split(",");
    return {
      source,
      target: target || source,
      type: undefined,
      readOnly: flags.includes("ro"),
      createHostPath: undefined,
    };
  }
  if (isObject(entry)) {
    const bind = isObject(entry.bind) ? entry.bind : undefined;
    return {
      source: String(entry.source ?? ""),
      target: String(entry.target ?? ""),
      type: typeof entry.type === "string" ? entry.type : undefined,
      readOnly: entry.read_only === true,
      createHostPath:
        typeof bind?.create_host_path === "boolean" ? bind.create_host_path : undefined,
    };
  }
  return undefined;
}

function networkNames(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (isObject(value)) return Object.keys(value);
  return [];
}

function createEmptyService(): Service {
  return {
    networks: new Set(),
    networkMode: undefined,
    ports: [],
    readOnly: undefined,
    replicas: undefined,
    groups: [],
    capDrop: [],
    capAdd: [],
    securityOpt: [],
    env: new Set(),
    mounts: new Map(),
  };
}

function appendStrings(target: string[], value: unknown): void {
  if (Array.isArray(value)) target.push(...value.map(String));
}

function mergeServiceEnv(env: Set<string>, value: unknown): void {
  if (Array.isArray(value)) {
    for (const entry of value) env.add(String(entry).split("=")[0] ?? "");
  } else if (isObject(value)) {
    for (const key of Object.keys(value)) env.add(key);
  }
}

function mergeServiceDef(service: Service, svc: Raw): void {
  for (const net of networkNames(svc.networks)) service.networks.add(net);
  if (typeof svc.network_mode === "string") service.networkMode = svc.network_mode;
  if (Array.isArray(svc.ports)) service.ports.push(...svc.ports);
  if ("read_only" in svc) service.readOnly = svc.read_only;
  if ("scale" in svc) service.replicas = svc.scale;
  if (isObject(svc.deploy) && "replicas" in svc.deploy) service.replicas = svc.deploy.replicas;
  appendStrings(service.groups, svc.group_add);
  appendStrings(service.capDrop, svc.cap_drop);
  appendStrings(service.capAdd, svc.cap_add);
  appendStrings(service.securityOpt, svc.security_opt);
  mergeServiceEnv(service.env, svc.environment);
  for (const entry of Array.isArray(svc.volumes) ? svc.volumes : []) {
    const mount = mountOf(entry);
    if (mount) service.mounts.set(mount.target, mount);
  }
}

/**
 * Renders one model the way `docker compose config` merges overlays, for the fields this check
 * reads: a service's networks are the union, `network_mode`, `read_only` and the project `name`
 * the last value,
 * `ports` are appended, volumes are replaced by target, and top-level networks merge by key.
 * Values stay uninterpolated: every rule reads names and literal paths.
 */
async function render(root: string, files: readonly string[]): Promise<Model> {
  const model: Model = { files, name: undefined, services: new Map(), networks: new Map() };
  for (const file of files) {
    const doc = parseDocument(await readFile(join(root, file), "utf8"), { merge: true });
    const raw = doc.toJS({ maxAliasCount: -1 }) as Raw | null;
    if (!isObject(raw)) continue;
    if (typeof raw.name === "string") model.name = raw.name;
    for (const [name, value] of Object.entries(isObject(raw.services) ? raw.services : {})) {
      let service = model.services.get(name);
      if (!service) {
        service = createEmptyService();
        model.services.set(name, service);
      }
      mergeServiceDef(service, isObject(value) ? value : {});
    }
    for (const [name, value] of Object.entries(isObject(raw.networks) ? raw.networks : {})) {
      model.networks.set(name, {
        ...(model.networks.get(name) ?? {}),
        ...(isObject(value) ? value : {}),
      });
    }
  }
  return model;
}

/** What a service in another namespace (host, an unknown container) is taken to reach. */
const EVERY_NETWORK = "*";

/**
 * The networks a service is attached to: its list, or `default` when it names none. `none` is
 * none; `service:X` is X's (it shares X's namespace); `host` and `container:…` reach every
 * network (the host reaches every bridge, and another container's is not in the model).
 */
function attached(model: Model, service: Service, seen = new Set<Service>()): string[] {
  const mode = service.networkMode;
  if (mode === undefined) return service.networks.size > 0 ? [...service.networks] : ["default"];
  if (mode === "none") return [];
  if (mode.startsWith("service:")) {
    const target = model.services.get(mode.slice("service:".length));
    if (!target || seen.has(service)) return [EVERY_NETWORK];
    return attached(model, target, seen.add(service));
  }
  return [EVERY_NETWORK];
}
const reaches = (networks: string[], name: string) =>
  networks.includes(name) || networks.includes(EVERY_NETWORK);

/**
 * Rule family `compose-sandbox` (offline; spec 2026-12-19 docker-production-transport §2.2, §7 and
 * S3): on every rendered Compose model,
 * - `compose-sandbox-ports`: neither sandbox-proxy nor device-engine-guard publishes a port;
 * - `compose-sandbox-internal`: the `sandbox` network keeps `internal: true`;
 * - `compose-sandbox-members`: its members are exactly api, worker, gateway and sandbox-proxy;
 * - `compose-sandbox-guard-network`: the guard is on no network (`network_mode: none`);
 * - `compose-sandbox-socket`: only the guard mounts the host Docker socket, and it does, the socket
 *   itself: a parent directory (`/`, `/var`, `/var/run`, `/run`) counts as the socket;
 * - `compose-sandbox-read-only`: sandbox-proxy and both Engine guards keep `read_only: true`;
 * - `compose-sandbox-guard-socket`: only sandbox-proxy, the guard and its one-shot mount the
 *   guard's socket volume;
 * - `compose-sandbox-replicas`: the guard runs at most one replica (0 or 1, or a variable whose
 *   default is: the variable only turns the route off);
 * - `compose-sandbox-groups`: sandbox-proxy joins exactly the socket group 10005, the guard the
 *   Docker socket's group (CAPYBARA_DOCKER_GID) and at most the probe group 10006; nobody else
 *   joins 10005 or the Docker group, and only extension-engine-guard joins K's group 10004;
 * - `compose-sandbox-test-source`: no service sets DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS;
 * - `compose-sandbox-one-shot-caps`: device-engine-guard-volumes drops ALL, adds exactly CHOWN,
 *   FOWNER, DAC_OVERRIDE and FSETID, and sets no-new-privileges;
 * - `compose-sandbox-reach`: sandbox-proxy shares no network with anything but those members, so
 *   extension lanes and sandbox containers cannot reach it: its only network is `sandbox`, and no
 *   Compose network (nor the project, which prefixes them) takes a `cap-` name, which the guard's
 *   and the ACL's network rule would admit for a sandbox container.
 */
type AddSandboxFinding = (rule: string, message: string) => void;

function isExtensionSocketSource(source: string): boolean {
  const normalized = normalizeHostPath(source);
  return (
    normalized === EXT_ENGINE_HOST_ROOT ||
    normalized.startsWith(`${EXT_ENGINE_HOST_ROOT}/`) ||
    source.includes(EXT_SOCKET_DIR_VAR) ||
    /\$\{CAPYBARA_EXTENSION_ENGINE_SOCKET(?:[:?}-]|$)/.test(source)
  );
}

function isExtensionSocketRef(m: Mount): boolean {
  const target = m.target.replace(/\/+$/, "");
  return (
    target === EXT_SOCKET_DIR ||
    target.startsWith(`${EXT_SOCKET_DIR}/`) ||
    isExtensionSocketSource(m.source)
  );
}

function checkExtensionSocketMounts(
  name: string,
  mounts: readonly Mount[],
  add: AddSandboxFinding,
): void {
  const refs = mounts.filter(isExtensionSocketRef);
  if (name !== EXT_GUARD) {
    for (const m of refs) {
      add(
        "compose-sandbox-extension-socket",
        `${name} mounts ${m.source} at ${m.target}; only ${EXT_GUARD} may mount the dedicated Engine socket directory`,
      );
    }
    return;
  }
  for (const m of refs) {
    const target = m.target.replace(/\/+$/, "");
    if (target !== EXT_SOCKET_DIR) {
      add(
        "compose-sandbox-extension-socket",
        `${EXT_GUARD} mounts ${m.target}: bind-mount the dedicated socket directory at ${EXT_SOCKET_DIR} read-only, never a single socket file`,
      );
      continue;
    }
    if (!EXT_SOCKET_SOURCE_EXACT.test(m.source)) {
      add(
        "compose-sandbox-extension-socket",
        `${EXT_GUARD} mounts ${m.source} at ${EXT_SOCKET_DIR}: use the exact required variable \${${EXT_SOCKET_DIR_VAR}:?...} with no default value, suffix, literal path or parent traversal`,
      );
    }
    if (m.type !== "bind") {
      add(
        "compose-sandbox-extension-socket",
        `${EXT_GUARD} mounts ${EXT_SOCKET_DIR} without type: bind`,
      );
    }
    if (!m.readOnly) {
      add(
        "compose-sandbox-extension-socket",
        `${EXT_GUARD} mounts ${EXT_SOCKET_DIR} without read_only: true`,
      );
    }
    if (m.createHostPath !== false) {
      add(
        "compose-sandbox-extension-socket",
        `${EXT_GUARD} mounts ${EXT_SOCKET_DIR} without bind.create_host_path: false`,
      );
    }
  }
  if (!refs.some((m) => m.target.replace(/\/+$/, "") === EXT_SOCKET_DIR)) {
    add(
      "compose-sandbox-extension-socket",
      `${EXT_GUARD} must bind-mount \${${EXT_SOCKET_DIR_VAR}:?...} at ${EXT_SOCKET_DIR} with read_only: true and create_host_path: false`,
    );
  }
}

function checkServiceMounts(name: string, service: Service, add: AddSandboxFinding): void {
  const mounts = [...service.mounts.values()];
  for (const m of mounts) {
    const kind = dockerSocketMount(m.source);
    if (kind && name !== GUARD) {
      add(
        "compose-sandbox-socket",
        `${name} mounts ${m.source}, which exposes the host Docker socket; only ${GUARD} may mount the socket (sandbox-proxy reaches it through the guard)`,
      );
    }
    if (kind === "parent" && name === GUARD) {
      add(
        "compose-sandbox-socket",
        `${GUARD} mounts ${m.source}; mount the Docker socket itself, never a directory above it`,
      );
    }
    if (m.source === GUARD_SOCKET_VOLUME && ![PROXY, GUARD, GUARD_VOLUMES].includes(name)) {
      add(
        "compose-sandbox-guard-socket",
        `${name} mounts ${GUARD_SOCKET_VOLUME}: whoever reaches the guard's socket skips sandbox-proxy's ACL; only ${PROXY}, ${GUARD} and ${GUARD_VOLUMES} may`,
      );
    }
  }
  if (name === GUARD && !mounts.some((m) => dockerSocketMount(m.source) === "socket")) {
    add("compose-sandbox-socket", `${GUARD} does not mount the host Docker socket`);
  }
  checkExtensionSocketMounts(name, mounts, add);
  if (service.env.has(TEST_SOURCE_ENV)) {
    add(
      "compose-sandbox-test-source",
      `${name} sets ${TEST_SOURCE_ENV}: tests only; the kernel refuses such a guard`,
    );
  }
}

function checkServiceGroups(name: string, service: Service, add: AddSandboxFinding): void {
  const groups = service.groups;
  const joins = (g: string) => groups.includes(g);
  if (name === PROXY) {
    if (groups.length !== 1 || !joins(SOCKET_GROUP)) {
      add(
        "compose-sandbox-groups",
        `${PROXY} must join exactly ["${SOCKET_GROUP}"] (the guard socket's group), not ${JSON.stringify(groups)}`,
      );
    }
    return;
  }
  if (joins(SOCKET_GROUP)) {
    add(
      "compose-sandbox-groups",
      `${name} joins ${SOCKET_GROUP}, the guard socket's group: only ${PROXY} may`,
    );
  }
  if (name === GUARD) {
    if (!groups.some(isDockerGroup)) {
      add("compose-sandbox-groups", `${GUARD} does not join the Docker socket's group`);
    }
    const other = groups.filter(
      (g) => !isDockerGroup(g) && g !== PROBE_GROUP && g !== SOCKET_GROUP,
    );
    if (other.length > 0) {
      add(
        "compose-sandbox-groups",
        `${GUARD} joins ${other.join(", ")}: only the Docker socket's group and ${PROBE_GROUP}`,
      );
    }
  } else if (groups.some(isDockerGroup)) {
    add("compose-sandbox-groups", `${name} joins the Docker socket's group: only ${GUARD} may`);
  }
  if (joins(KEY_GROUP) && name !== "extension-engine-guard") {
    add(
      "compose-sandbox-groups",
      `${name} joins ${KEY_GROUP}, K's group: only extension-engine-guard may`,
    );
  }
}

function checkOneShotCaps(oneShot: Service, add: AddSandboxFinding): void {
  const caps = (list: string[]) =>
    [...new Set(list.map((c) => c.toUpperCase().replace(/^CAP_/, "")))].sort();
  const added = caps(oneShot.capAdd);
  const problems = [
    ...(caps(oneShot.capDrop).join() === "ALL" ? [] : ["cap_drop must be exactly [ALL]"]),
    ...(added.join() === GUARD_VOLUMES_CAPS.join()
      ? []
      : [
          `cap_add must be exactly ${GUARD_VOLUMES_CAPS.join(", ")}, not ${added.join(", ") || "none"}`,
        ]),
    ...(oneShot.securityOpt.some((o) => /^no-new-privileges(:true)?$/.test(o))
      ? []
      : ["security_opt must set no-new-privileges:true"]),
  ];
  if (problems.length > 0) {
    add("compose-sandbox-one-shot-caps", `${GUARD_VOLUMES} runs as root: ${problems.join("; ")}`);
  }
}

function checkSandboxNetwork(model: Model, add: AddSandboxFinding): void {
  const sandbox = model.networks.get("sandbox");
  if (sandbox?.internal !== true) {
    add("compose-sandbox-internal", "the sandbox network must keep internal: true");
  }
  const members = [...model.services]
    .filter(([, s]) => reaches(attached(model, s), "sandbox"))
    .map(([n]) => n)
    .sort();
  const extra = members.filter((m) => !(SANDBOX_MEMBERS as readonly string[]).includes(m));
  const missing = SANDBOX_MEMBERS.filter((m) => !members.includes(m));
  if (extra.length > 0 || missing.length > 0) {
    add(
      "compose-sandbox-members",
      `the sandbox network's members must be exactly ${SANDBOX_MEMBERS.join(", ")}${extra.length ? `; extra: ${extra.join(", ")}` : ""}${missing.length ? `; missing: ${missing.join(", ")}` : ""}`,
    );
  }
}

function checkComposeModel(model: Model, add: AddSandboxFinding): void {
  for (const name of [PROXY, GUARD]) {
    const service = model.services.get(name);
    if (!service) {
      add("compose-sandbox-members", `service ${name} is missing`);
      continue;
    }
    if (service.ports.length > 0) {
      add(
        "compose-sandbox-ports",
        `${name} publishes a port; whoever reaches it reaches the Docker socket's guard: never publish it, not even on 127.0.0.1`,
      );
    }
  }
  for (const name of READ_ONLY) {
    const service = model.services.get(name);
    if (service && service.readOnly !== true) {
      add(
        "compose-sandbox-read-only",
        `${name} must keep read_only: true: it holds the Engine route, and its config and secrets are file bind mounts`,
      );
    }
  }
  checkSandboxNetwork(model, add);
  const guard = model.services.get(GUARD);
  if (guard && (guard.networkMode !== "none" || guard.networks.size > 0)) {
    add("compose-sandbox-guard-network", `${GUARD} must be on no network (network_mode: none)`);
  }
  for (const [name, service] of model.services) {
    checkServiceMounts(name, service, add);
    checkServiceGroups(name, service, add);
  }
  const oneShot = model.services.get(GUARD_VOLUMES);
  if (oneShot) checkOneShotCaps(oneShot, add);
  if (guard && guard.replicas !== undefined && !AT_MOST_ONE.test(String(guard.replicas))) {
    add(
      "compose-sandbox-replicas",
      `${GUARD} replicas ${String(guard.replicas)}: at most one (0 or 1, or a variable defaulting to one of them), since a second guard would hold its own attest state`,
    );
  }
  const proxy = model.services.get(PROXY);
  if (proxy) {
    const others = attached(model, proxy).filter((n) => n !== "sandbox");
    if (others.length > 0) {
      add(
        "compose-sandbox-reach",
        `${PROXY} joins ${others.join(", ")}: extension lanes or sandbox containers could reach it there; its only network is sandbox`,
      );
    }
  }
  for (const [name, net] of model.networks) {
    if (typeof net.name === "string" && CAP_NAME.test(net.name)) {
      add(
        "compose-sandbox-reach",
        `network ${name} is named ${net.name}: a cap- name passes the guard's network rule, so a sandbox container could join it`,
      );
    }
  }
  if (model.name !== undefined && CAP_NAME.test(model.name)) {
    add(
      "compose-sandbox-reach",
      `the project name ${model.name} prefixes every network with cap-, which the guard's network rule admits`,
    );
  }
}

export async function checkComposeSandbox(root: string): Promise<Finding[]> {
  const findings: Finding[] = [];
  const seen = new Set<string>();
  for (const files of SANDBOX_MODELS) {
    const model = await render(root, files);
    const where = files.length === 1 ? files[0] : `${files[0]} + ${files.length - 1} overlays`;
    const add: AddSandboxFinding = (rule, message) => {
      const key = `${rule}\u0000${message}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({
        file: join(root, files[0] as string),
        line: 1,
        rule,
        message: `${message} (${where})`,
      });
    };
    checkComposeModel(model, add);
  }
  return findings;
}
