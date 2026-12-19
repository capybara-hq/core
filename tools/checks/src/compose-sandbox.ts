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
/**
 * Read-only on every model that has them: the Engine route's proxy and both guards (their configs
 * and secrets are file bind mounts, so nothing at start writes into them).
 */
export const READ_ONLY = [PROXY, GUARD, "extension-engine-guard"] as const;
/** The host Docker daemon's socket, at either of its usual paths. */
const DOCKER_SOCKET = /^\/(var\/)?run\/docker\.sock$/;
/** Names the guard's and the ACL's network rule admits (`cap-…`): no Compose network takes one. */
const CAP_NAME = /^cap-/i;

interface Mount {
  source: string;
  target: string;
}

interface Service {
  networks: Set<string>;
  networkMode: string | undefined;
  ports: unknown[];
  /** `read_only`, the last value. */
  readOnly: unknown;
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
    const [source = "", target = ""] = entry.split(":");
    return { source, target: target || source };
  }
  if (isObject(entry)) {
    return { source: String(entry.source ?? ""), target: String(entry.target ?? "") };
  }
  return undefined;
}

function networkNames(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (isObject(value)) return Object.keys(value);
  return [];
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
      const svc = isObject(value) ? value : {};
      let service = model.services.get(name);
      if (!service) {
        service = {
          networks: new Set(),
          networkMode: undefined,
          ports: [],
          readOnly: undefined,
          mounts: new Map(),
        };
        model.services.set(name, service);
      }
      for (const net of networkNames(svc.networks)) service.networks.add(net);
      if (typeof svc.network_mode === "string") service.networkMode = svc.network_mode;
      if (Array.isArray(svc.ports)) service.ports.push(...svc.ports);
      if ("read_only" in svc) service.readOnly = svc.read_only;
      for (const entry of Array.isArray(svc.volumes) ? svc.volumes : []) {
        const mount = mountOf(entry);
        if (mount) service.mounts.set(mount.target, mount);
      }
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

/** The networks a service is attached to: its list, or `default` when it names none. */
function attached(service: Service): string[] {
  if (service.networkMode !== undefined) return [];
  return service.networks.size > 0 ? [...service.networks] : ["default"];
}

/**
 * Rule family `compose-sandbox` (offline; spec 2026-12-19 docker-production-transport §2.2, §7 and
 * S3): on every rendered Compose model,
 * - `compose-sandbox-ports`: neither sandbox-proxy nor device-engine-guard publishes a port;
 * - `compose-sandbox-internal`: the `sandbox` network keeps `internal: true`;
 * - `compose-sandbox-members`: its members are exactly api, worker, gateway and sandbox-proxy;
 * - `compose-sandbox-guard-network`: the guard is on no network (`network_mode: none`);
 * - `compose-sandbox-socket`: only the guard mounts the host Docker socket, and it does;
 * - `compose-sandbox-read-only`: sandbox-proxy and both Engine guards keep `read_only: true`;
 * - `compose-sandbox-reach`: sandbox-proxy shares no network with anything but those members, so
 *   extension lanes and sandbox containers cannot reach it: its only network is `sandbox`, and no
 *   Compose network (nor the project, which prefixes them) takes a `cap-` name, which the guard's
 *   and the ACL's network rule would admit for a sandbox container.
 */
export async function checkComposeSandbox(root: string): Promise<Finding[]> {
  const findings: Finding[] = [];
  const seen = new Set<string>();
  for (const files of SANDBOX_MODELS) {
    const model = await render(root, files);
    const where = files.length === 1 ? files[0] : `${files[0]} + ${files.length - 1} overlays`;
    const add = (rule: string, message: string) => {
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
    for (const name of [PROXY, GUARD]) {
      const service = model.services.get(name);
      if (!service) {
        add("compose-sandbox-members", `service ${name} is missing`);
        continue;
      }
      if (service.ports.length > 0)
        add(
          "compose-sandbox-ports",
          `${name} publishes a port; whoever reaches it reaches the Docker socket's guard: never publish it, not even on 127.0.0.1`,
        );
    }
    for (const name of READ_ONLY) {
      const service = model.services.get(name);
      if (service && service.readOnly !== true)
        add(
          "compose-sandbox-read-only",
          `${name} must keep read_only: true: it holds the Engine route, and its config and secrets are file bind mounts`,
        );
    }
    const sandbox = model.networks.get("sandbox");
    if (sandbox?.internal !== true)
      add("compose-sandbox-internal", "the sandbox network must keep internal: true");
    const members = [...model.services]
      .filter(([, s]) => attached(s).includes("sandbox"))
      .map(([n]) => n)
      .sort();
    const extra = members.filter((m) => !(SANDBOX_MEMBERS as readonly string[]).includes(m));
    const missing = SANDBOX_MEMBERS.filter((m) => !members.includes(m));
    if (extra.length > 0 || missing.length > 0)
      add(
        "compose-sandbox-members",
        `the sandbox network's members must be exactly ${SANDBOX_MEMBERS.join(", ")}${extra.length ? `; extra: ${extra.join(", ")}` : ""}${missing.length ? `; missing: ${missing.join(", ")}` : ""}`,
      );
    const guard = model.services.get(GUARD);
    if (guard && (guard.networkMode !== "none" || guard.networks.size > 0))
      add("compose-sandbox-guard-network", `${GUARD} must be on no network (network_mode: none)`);
    for (const [name, service] of model.services) {
      const socket = [...service.mounts.values()].some((m) => DOCKER_SOCKET.test(m.source));
      if (socket && name !== GUARD)
        add(
          "compose-sandbox-socket",
          `${name} mounts the host Docker socket; only ${GUARD} may (sandbox-proxy reaches it through the guard)`,
        );
      if (!socket && name === GUARD)
        add("compose-sandbox-socket", `${GUARD} does not mount the host Docker socket`);
    }
    const proxy = model.services.get(PROXY);
    if (proxy) {
      const others = attached(proxy).filter((n) => n !== "sandbox");
      if (others.length > 0)
        add(
          "compose-sandbox-reach",
          `${PROXY} joins ${others.join(", ")}: extension lanes or sandbox containers could reach it there; its only network is sandbox`,
        );
    }
    for (const [name, net] of model.networks) {
      if (typeof net.name === "string" && CAP_NAME.test(net.name))
        add(
          "compose-sandbox-reach",
          `network ${name} is named ${net.name}: a cap- name passes the guard's network rule, so a sandbox container could join it`,
        );
    }
    if (model.name !== undefined && CAP_NAME.test(model.name))
      add(
        "compose-sandbox-reach",
        `the project name ${model.name} prefixes every network with cap-, which the guard's network rule admits`,
      );
  }
  return findings;
}
