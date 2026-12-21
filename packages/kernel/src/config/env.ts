import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { configFields, describeSchema } from "./fields.js";
import { KernelConfigSchema } from "./schema.js";
import { ConfigError } from "./types.js";

const secrets = new Map(
  configFields(KernelConfigSchema)
    .filter((f) => f.meta?.secret)
    .map((f) => [f.path, f.schema]),
);

const MAX_SECRET_BYTES = 64 * 1024;

function readSecret(key: string, file: string, schema: z.core.$ZodType): unknown {
  let raw: string;
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new ConfigError(`expected a regular file for ${key}`);
      const tooLarge = () => new ConfigError(`secret file for ${key} exceeds 64 KiB`);
      if (stat.size > MAX_SECRET_BYTES) throw tooLarge();
      // Keep the bound even if the file grows or reports a zero size.
      const bytes = Buffer.alloc(MAX_SECRET_BYTES + 1);
      let used = 0;
      while (used < bytes.length) {
        const n = readSync(fd, bytes, used, bytes.length - used, null);
        if (!n) break;
        used += n;
      }
      if (used > MAX_SECRET_BYTES) throw tooLarge();
      raw = new TextDecoder("utf-8", { fatal: true })
        .decode(bytes.subarray(0, used))
        .replace(/\r?\n$/, "");
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    throw new ConfigError(`cannot read secret file for ${key}${code ? ` (${code})` : ""}`);
  }
  if (!raw.trim()) throw new ConfigError(`empty secret file for ${key}`);
  const value = describeSchema(schema).type === "string" ? raw : parseValue(raw);
  // Structured secrets can include private record keys in validation issue paths.
  if (!z.safeParse(schema, value).success) throw new ConfigError(`invalid secret file for ${key}`);
  return value;
}

const PREFIX = "CAPYBARA_";

// Permission inputs also reject duplicate normalized paths.
const permissionInputs = new Set([
  "devices",
  "devices.allowedProfiles",
  "devices.network",
  "devices.network.mode",
  "devices.network.hosts",
]);

/**
 * `CAPYBARA_*` variables that are not kernel config paths (the config source, the init container,
 * the web app, tests and tooling). Every other `CAPYBARA_*` variable is a config path and must name
 * a known key: the schema is strict.
 */
const IGNORED = [
  "CAPYBARA_CONFIG_",
  "CAPYBARA_NACOS_",
  "CAPYBARA_INIT_ADMIN_",
  "CAPYBARA_WEB_",
  "CAPYBARA_TEST_",
  "CAPYBARA_E2E_",
  "CAPYBARA_VISUAL_",
  "CAPYBARA_DEV_UI",
  "CAPYBARA_KERNEL_URL",
  // Compose interpolation variables only: CAPYBARA_GATEWAY__* is the gateway config section.
  "CAPYBARA_GATEWAY_TRUST_PROXY",
  "CAPYBARA_GATEWAY_PORT",
  "CAPYBARA_VERSION",
  "CAPYBARA_IMAGE_PREFIX",
];

function snakeToCamel(segment: string): string {
  return segment.toLowerCase().replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

function parseValue(raw: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (typeof parsed === "number") return String(parsed) === raw ? parsed : raw;
  if (typeof parsed === "string") return raw;
  return parsed;
}

/** Extension name segment: `EXAMPLE_COUNTER` -> `example-counter` (extension names contain no `_`, so the mapping is unambiguous). */
function snakeToKebab(segment: string): string {
  return segment.toLowerCase().replaceAll("_", "-");
}

function toPath(key: string): string[] {
  const segs = key.slice(PREFIX.length).split("__");
  const path = segs.map(snakeToCamel);
  if (path[0] === "extensionConfig" && segs.length > 1) path[1] = snakeToKebab(segs[1] as string);
  // a net.privateEndpoints alias is lower-case kebab like an extension name: OBJECT_STORE -> object-store
  if (path[0] === "net" && path[1] === "privateEndpoints" && segs.length > 2) {
    path[2] = snakeToKebab(segs[2] as string);
  }
  return path;
}

/**
 * Map `CAPYBARA_A__B_C=x` to the nested object `{ a: { bC: x } }`.
 * Under `extensionConfig` the second segment is the extension name, converted snake -> kebab;
 * under `net.privateEndpoints` the third segment is the alias, converted the same way.
 * Setting both `CAPYBARA_X` and `CAPYBARA_X__Y` raises ConfigError.
 */
export function envOverrides(env: NodeJS.ProcessEnv): Record<string, unknown> {
  return collectOverrides(env, readSecret);
}

// Provenance needs only presence. Never reopen a file after validation.
export function envForProvenance(env: NodeJS.ProcessEnv): Record<string, unknown> {
  return collectOverrides(env, () => true);
}

function collectOverrides(
  env: NodeJS.ProcessEnv,
  secretValue: typeof readSecret,
): Record<string, unknown> {
  const entries: { key: string; path: string[]; value: unknown }[] = [];
  for (const [key, raw] of Object.entries(env)) {
    if (raw === undefined || !key.startsWith(PREFIX)) continue;
    if (IGNORED.some((p) => key.startsWith(p))) continue;
    const base = key.endsWith("_FILE") ? toPath(key.slice(0, -5)) : undefined;
    const secret =
      base && !base.some((segment) => segment.includes(".")) && secrets.get(base.join("."));
    const path = secret && base ? base : toPath(key);
    if (path.some((s) => s === "")) continue;
    const value = secret ? secretValue(key, raw, secret) : parseValue(raw);
    rejectRetiredPaths(value, path);
    entries.push({ key, path, value });
  }
  for (const a of entries) {
    for (const b of entries) {
      if (
        a !== b &&
        a.path.length === b.path.length &&
        a.path.every((s, i) => s === b.path[i]) &&
        (permissionInputs.has(a.path.join(".")) || secrets.has(a.path.join(".")))
      )
        throw new ConfigError(`conflicting environment variables: ${a.key} and ${b.key}`);
      if (a.path.length < b.path.length && a.path.every((s, i) => s === b.path[i])) {
        throw new ConfigError(
          `conflicting environment variables: ${a.key} sets a scalar but ${b.key} sets a nested value under it`,
        );
      }
    }
  }
  const out: Record<string, unknown> = {};
  for (const { path, value } of entries) {
    let node = out;
    for (const seg of path.slice(0, -1)) {
      const next = node[seg];
      if (typeof next === "object" && next !== null && !Array.isArray(next)) {
        node = next as Record<string, unknown>;
      } else {
        const created: Record<string, unknown> = {};
        node[seg] = created;
        node = created;
      }
    }
    node[path[path.length - 1] as string] = value;
  }
  return out;
}

// Check each variable before building the tree, including JSON-valued ancestors.
const retiredPaths = [
  "net.deviceEngines",
  "net.deviceEnginesFile",
  "devices.network.default",
  "devices.network.ceiling",
  "devices.outsideSandbox",
  "devices.projectReach.ceiling",
  "devices.projectReach",
  "sandbox.limits.egress",
  "sandbox.limits.allowHosts",
  "sandbox.limits.orgHosts",
];
export function rejectRetiredPaths(value: unknown, prefix: string[] = []): void {
  for (const path of retiredPaths) {
    const parts = path.split(".");
    if (!parts.slice(0, prefix.length).every((part, i) => prefix[i] === part)) continue;
    let node = value;
    for (const part of parts.slice(prefix.length)) {
      if (!node || typeof node !== "object" || !Object.hasOwn(node, part)) {
        node = undefined;
        break;
      }
      node = (node as Record<string, unknown>)[part];
    }
    if (node !== undefined) {
      if (path.startsWith("net.deviceEngines")) {
        throw new ConfigError(
          "retired config key net.deviceEngines. Remove it and CAPYBARA_NET__DEVICE_ENGINES overrides. Upgrade device-docker to a revision using the kernel broker.",
        );
      }
      const hint =
        path.startsWith("sandbox.limits.") || path.startsWith("devices.network.")
          ? ". Review devices.network and org deviceNetwork before enabling public access."
          : "";
      throw new ConfigError(`retired config key ${path}${hint}`);
    }
  }
}
