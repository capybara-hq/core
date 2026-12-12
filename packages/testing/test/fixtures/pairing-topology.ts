import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

// Resolve the existing check:compose-haproxy parser from the workspace that owns it.
const { parse } = createRequire(new URL("../../../../tools/checks/package.json", import.meta.url))(
  "yaml",
);
const docker = new URL("../../../../docker/", import.meta.url);
type Mount = string | { source: string; target: string };
interface Service {
  environment?: Record<string, string>;
  networks?: string[];
  volumes?: Mount[];
  ports?: string[];
  profiles?: string[];
  deploy?: { replicas: number | string };
  scale?: number;
  configs?: { source: string; target: string }[];
}
interface Layout {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean }>;
  configs: Record<string, { content?: string; file?: string }>;
}

export function dockerFile(file: string): string {
  return readFileSync(new URL(file, docker), "utf8");
}

const read = (name: string): Layout => parse(dockerFile(name), { merge: true });
const base = read("compose.yaml");
const isolation = read("compose.extension-isolation.yaml");

// Only the route-bearing fields and forms used by these two files. The overlay
// models the active extension-isolation profile. Never consult .env or the host.
export function composeTopology(
  overlay: boolean,
  overrides: Record<string, Service> = {},
  env: Record<string, string> = {},
) {
  const expand = (value: string) =>
    value.replace(/\$\{(CAPYBARA_[A-Z_]+)(:?[-?])?([^}]*)\}/g, (raw, key, op, fallback) =>
      op === ":-" && !env[key] ? fallback : (env[key] ?? (op === "-" ? fallback : raw)),
    );
  const target = (mount: Mount) => {
    const path = typeof mount === "string" ? mount.split(":")[1] : mount.target;
    if (!path) throw new Error("Unsupported Compose mount");
    return expand(path);
  };
  const result = structuredClone(base);
  if (overlay) {
    Object.assign(result.networks, isolation.networks);
    Object.assign(result.configs, isolation.configs);
  }
  for (const layer of [overlay ? isolation.services : {}, overrides]) {
    for (const [name, patch] of Object.entries(layer)) {
      const old = result.services[name] ?? {};
      const mounts = new Map((old.volumes ?? []).map((m) => [target(m), m]));
      for (const m of patch.volumes ?? []) mounts.set(target(m), m);
      result.services[name] = {
        ...old,
        ...patch,
        environment: { ...old.environment, ...patch.environment },
        networks: [...new Set([...(old.networks ?? []), ...(patch.networks ?? [])])],
        volumes: [...mounts.values()],
      };
    }
  }
  for (const s of Object.values(result.services)) {
    const key = "CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__ENDPOINT";
    if (s.environment?.[key]) s.environment[key] = expand(s.environment[key]);
    if (s.deploy) s.deploy.replicas = Number(expand(String(s.deploy.replicas)));
    if (s.volumes)
      s.volumes = s.volumes.map((m) =>
        typeof m === "string"
          ? expand(m)
          : { ...m, source: expand(m.source), target: expand(m.target) },
      );
  }
  return structuredClone(result);
}
