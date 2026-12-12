import { webhookBaseUrlProblem } from "../channels/webhook-url.js";
import { collidesWithIsolation } from "../net/device-engine-policy.js";
import { privateEndpointEngineProblem } from "../net/private-endpoints.js";
import { autoApproveRefusal, isOfficialImage } from "./auto-approve.js";
import { takeConfigFallbacks } from "./capacity-presets.js";
import { envOverrides } from "./env.js";
import { fileSource } from "./file-source.js";
import { insecureLoopbackRefusal } from "./insecure-loopback.js";
import { createNacosSource, type NacosSourceOptions } from "./nacos-source.js";
import { type KernelConfig, KernelConfigSchema } from "./schema.js";
import { type ConfigSourceKind, configSourceKind, extensionConfigSources } from "./sources.js";
import { ConfigError, type ConfigSource } from "./types.js";

export { ConfigError, type ConfigSource };

/**
 * Nacos 鉴权凭据：`CAPYBARA_NACOS_ACCESS_TOKEN`（静态令牌），或 `CAPYBARA_NACOS_USERNAME` +
 * `CAPYBARA_NACOS_PASSWORD`（登录换取令牌）；都不设则不鉴权。令牌与用户名不能同时设置，用户名与密码必须成对。
 */
function nacosAuth(env: NodeJS.ProcessEnv): Pick<NacosSourceOptions, "auth"> {
  const token = env.CAPYBARA_NACOS_ACCESS_TOKEN;
  const username = env.CAPYBARA_NACOS_USERNAME;
  const password = env.CAPYBARA_NACOS_PASSWORD;
  if (token) {
    if (username || password) {
      throw new ConfigError(
        "set either CAPYBARA_NACOS_ACCESS_TOKEN or CAPYBARA_NACOS_USERNAME / CAPYBARA_NACOS_PASSWORD, not both",
      );
    }
    return { auth: { accessToken: token } };
  }
  if (!username && !password) return {};
  if (!username)
    throw new ConfigError(
      "CAPYBARA_NACOS_USERNAME is required when CAPYBARA_NACOS_PASSWORD is set",
    );
  if (!password)
    throw new ConfigError(
      "CAPYBARA_NACOS_PASSWORD is required when CAPYBARA_NACOS_USERNAME is set",
    );
  return { auth: { username, password } };
}

/** 按 `CAPYBARA_CONFIG_SOURCE` 选择配置来源，默认 `file`。 */
export function selectConfigSource(env: NodeJS.ProcessEnv): ConfigSource {
  const kind = env.CAPYBARA_CONFIG_SOURCE || "file";
  switch (kind) {
    case "file":
      return fileSource(env.CAPYBARA_CONFIG_FILE);
    case "nacos": {
      const need = (name: string): string => {
        const v = env[name];
        if (!v) throw new ConfigError(`${name} is required when CAPYBARA_CONFIG_SOURCE=nacos`);
        return v;
      };
      const server = need("CAPYBARA_NACOS_SERVER");
      const namespace = need("CAPYBARA_NACOS_NAMESPACE");
      const dataId = need("CAPYBARA_NACOS_DATA_ID");
      return createNacosSource({ server, namespace, dataId, ...nacosAuth(env) });
    }
    default:
      throw new ConfigError(`unknown config source '${kind}' (expected 'file' or 'nacos')`);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 深合并：对象递归合并，其余（含数组）由 override 整体替换。 */
export function deepMerge(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out;
}

type NetworkMode = "open" | "allowlist";
const modeAt = (source: Record<string, unknown>, field: "default" | "ceiling") => {
  const devices = source.devices;
  const network = isPlainObject(devices) ? devices.network : undefined;
  const v = isPlainObject(network) ? network[field] : undefined;
  return v === "open" || v === "allowlist" ? (v as NetworkMode) : undefined;
};
/** Whether the mode opens from `was` to `now` (absent reads as open, the default). */
const opens = (was: NetworkMode | undefined, now: NetworkMode | undefined) =>
  (was ?? "open") === "allowlist" && (now ?? "open") === "open";

/**
 * Refuses a `devices.network.default` of `open` under a `ceiling` of `allowlist` set in the SAME
 * source (the file / Nacos document, or the environment); across sources the reader clamps the
 * default to the ceiling. A hot reload that only narrows the network (`previous`: the applied
 * config) is never refused, even when it leaves such a pair: the reader clamps it.
 */
function refuseDefaultAboveCeiling(
  raw: Record<string, unknown>,
  env: Record<string, unknown>,
  previous: KernelConfig | undefined,
  merged: KernelConfig,
): void {
  if (previous !== undefined) {
    const was = previous.devices.network;
    const now = merged.devices.network;
    if (!opens(was.default, now.default) && !opens(was.ceiling, now.ceiling)) return;
  }
  const problems = (
    [
      ["file", raw],
      ["env", env],
    ] as const
  )
    .filter(
      ([, source]) =>
        modeAt(source, "default") === "open" && modeAt(source, "ceiling") === "allowlist",
    )
    .map(
      ([label]) =>
        `  - devices.network.default: open is above devices.network.ceiling allowlist in the same ${label === "env" ? "environment" : "config source"}; choose a default no wider than the ceiling`,
    );
  if (problems.length > 0) throw new ConfigError(`invalid configuration:\n${problems.join("\n")}`);
}

/**
 * Deep-merges the environment overrides (highest precedence) into the raw configuration, then
 * validates it; hot reload and startup share it. Errors name only paths, never values.
 * `previous` (a hot reload: the applied config) lets a change that only narrows the device network
 * through ({@link refuseDefaultAboveCeiling}).
 */
export function resolveConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv,
  previous?: KernelConfig,
): KernelConfig {
  if (!isPlainObject(raw)) throw new ConfigError("config file root must be a mapping");
  const overrides = envOverrides(env);
  const merged = deepMerge(raw, overrides);
  const result = KernelConfigSchema.safeParse(merged);
  if (!result.success) {
    // The schema is strict: an unknown key (a typo, or a removed setting) is an error that names
    // its full path, never silently dropped.
    const lines = result.error.issues.flatMap((i) => {
      if (i.code === "unrecognized_keys") {
        return i.keys.map((k) => `  - unknown config key ${[...i.path, k].map(String).join(".")}`);
      }
      return [`  - ${i.path.map(String).join(".") || "(root)"}: ${i.message}`];
    });
    throw new ConfigError(`invalid configuration:\n${lines.join("\n")}`);
  }
  refuseDefaultAboveCeiling(raw, overrides, previous, result.data);
  // Cross-section rule (the loopback exception lives under `tools`)
  const webhookProblem = webhookBaseUrlProblem(result.data);
  if (webhookProblem !== null) {
    throw new ConfigError(`invalid configuration:\n  - channels.webhookBaseUrl: ${webhookProblem}`);
  }
  for (const [name, engine] of Object.entries(result.data.net.deviceEngines)) {
    if (collidesWithIsolation(engine.endpoint, result.data.extensionHost.isolation?.engineUrl))
      throw new ConfigError(`net.deviceEngines.${name} must not use the isolation Engine address`);
  }
  const engineProblem = privateEndpointEngineProblem(result.data);
  if (engineProblem !== null) throw new ConfigError(`invalid configuration:\n  - ${engineProblem}`);
  // Outside production only: an official image or NODE_ENV=production refuses the setting
  if (result.data.extensionPermissions.autoApprove) {
    const refused = autoApproveRefusal({
      nodeEnv: env.NODE_ENV ?? process.env.NODE_ENV,
      officialImage: isOfficialImage(),
    });
    if (refused !== undefined) {
      throw new ConfigError(
        `invalid configuration:\n  - extensionPermissions.autoApprove: ${refused}`,
      );
    }
  }
  // the same rule for the plain-http loopback switches: local development and tests only
  for (const [setting, on] of [
    ["net.allowInsecureLoopback", result.data.net.allowInsecureLoopback],
    ["marketplaces.allowInsecureLoopback", result.data.marketplaces.allowInsecureLoopback],
    ["tools.oauthAllowInsecureLoopback", result.data.tools.oauthAllowInsecureLoopback],
  ] as const) {
    if (!on) continue;
    const refused = insecureLoopbackRefusal(
      { nodeEnv: env.NODE_ENV ?? process.env.NODE_ENV, officialImage: isOfficialImage() },
      setting,
    );
    if (refused !== undefined) {
      throw new ConfigError(`invalid configuration:\n  - ${setting}: ${refused}`);
    }
  }
  return result.data;
}

/** 选来源 → 深合并环境变量覆盖（优先级最高）→ 校验。 */
export async function loadConfig(env: NodeJS.ProcessEnv): Promise<KernelConfig> {
  return resolveConfig(await selectConfigSource(env).load(), env);
}

/**
 * `capybara config check` (#1466): loads the config as {@link loadConfig} does (the config source
 * the environment selects, file or Nacos, with the environment overrides), read-only. Throws a
 * {@link ConfigError} for an invalid config (the kernel would not start); otherwise returns the
 * source and the sorted dotted paths whose invalid value fell back to the preset or the default
 * (and unknown capacity keys that were dropped): the kernel starts, but not with what was written.
 */
export async function checkConfig(
  env: NodeJS.ProcessEnv,
): Promise<{ source: "file" | "nacos"; fallbacks: string[] }> {
  takeConfigFallbacks();
  try {
    await loadConfig(env);
    return { source: configSourceKind(env), fallbacks: takeConfigFallbacks().sort() };
  } finally {
    takeConfigFallbacks();
  }
}

/**
 * Like {@link loadConfig}, and also where each extension deployment config field comes from (file
 * / Nacos / environment, see {@link extensionConfigSources}): the `extensionConfigSources` option of
 * `startKernelApp` / `createKernelApp`, by which the admin console marks these fields read-only (D8).
 */
export async function loadConfigWithSources(env: NodeJS.ProcessEnv): Promise<{
  config: KernelConfig;
  extensionConfigSources: Record<string, Record<string, ConfigSourceKind>>;
}> {
  const raw = await selectConfigSource(env).load();
  const config = resolveConfig(raw, env);
  return {
    config,
    extensionConfigSources: extensionConfigSources(raw, env, configSourceKind(env)),
  };
}
