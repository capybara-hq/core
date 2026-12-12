import { ConfigError } from "./types.js";

const PREFIX = "CAPYBARA_";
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
  "CAPYBARA_GATEWAY_",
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
  if (
    path[0] === "net" &&
    (path[1] === "privateEndpoints" || path[1] === "deviceEngines") &&
    segs.length > 2
  ) {
    path[2] = snakeToKebab(segs[2] as string);
  }
  return path;
}

/**
 * 把 `CAPYBARA_A__B_C=x` 形式的环境变量转成嵌套对象 `{ a: { bC: x } }`。
 * Under `extensionConfig` the second segment is the extension name, converted snake -> kebab;
 * under `net.privateEndpoints` and `net.deviceEngines` the third segment is the alias, converted the same way.
 * 同时存在 `CAPYBARA_X`（标量）与 `CAPYBARA_X__Y`（嵌套）时抛 ConfigError。
 */
export function envOverrides(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const entries: { key: string; path: string[]; raw: string }[] = [];
  for (const [key, raw] of Object.entries(env)) {
    if (raw === undefined || !key.startsWith(PREFIX)) continue;
    if (IGNORED.some((p) => key.startsWith(p))) continue;
    const path = toPath(key);
    if (path.some((s) => s === "")) continue;
    entries.push({ key, path, raw });
  }
  for (const a of entries) {
    for (const b of entries) {
      if (a.path.length < b.path.length && a.path.every((s, i) => s === b.path[i])) {
        throw new ConfigError(
          `conflicting environment variables: ${a.key} sets a scalar but ${b.key} sets a nested value under it`,
        );
      }
    }
  }
  const out: Record<string, unknown> = {};
  for (const { path, raw } of entries) {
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
    node[path[path.length - 1] as string] = parseValue(raw);
  }
  return out;
}
