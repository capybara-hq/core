import { z } from "zod";
import { webhookBaseUrlProblem } from "../channels/webhook-url.js";
import { AllowedProfilesSchema } from "../conversations/permission-profiles.schemas.js";
import { privateEndpointEngineProblem } from "../net/private-endpoints.js";
import { NetworkModeSchema, PlatformNetworkHostsSchema } from "../orgs/device-network-setting.js";
import { autoApproveRefusal, isOfficialImage } from "./auto-approve.js";
import { takeConfigFallbacks } from "./capacity-presets.js";
import { envOverrides, extensionFilePaths, rejectRetiredPaths } from "./env.js";
import { rememberExtensionFiles } from "./extension-files.js";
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

// Validate permission inputs separately so an environment winner cannot hide an invalid file or Nacos value.
const permissionInputs = z.object({
  devices: z
    .object({
      network: z
        .strictObject({
          mode: NetworkModeSchema.optional(),
          hosts: PlatformNetworkHostsSchema.optional(),
        })
        .optional(),
      allowedProfiles: AllowedProfilesSchema.optional(),
    })
    .optional(),
});
export function resolveConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv,
  startup?: KernelConfig,
): KernelConfig {
  if (!isPlainObject(raw)) throw new ConfigError("config file root must be a mapping");
  rejectRetiredPaths(raw);
  const overrides = envOverrides(env, startup);
  for (const source of [raw, overrides]) {
    const parsed = permissionInputs.safeParse(source);
    if (!parsed.success) {
      const paths = parsed.error.issues.flatMap((issue) =>
        issue.code === "unrecognized_keys"
          ? issue.keys.map((key) => [...issue.path, key].join("."))
          : [
              issue.code === "custom" && issue.params?.publicSuffixWildcard
                ? `${issue.path.join(".")}: ${issue.message}`
                : issue.path.join("."),
            ],
      );
      throw new ConfigError(`invalid configuration: ${paths.join(", ")}`);
    }
  }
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
  // Cross-section rule (the loopback exception lives under `tools`)
  const webhookProblem = webhookBaseUrlProblem(result.data);
  if (webhookProblem !== null) {
    throw new ConfigError(`invalid configuration:\n  - channels.webhookBaseUrl: ${webhookProblem}`);
  }
  if (
    result.data.extensionHost.personalStorage &&
    (result.data.extensionHost.isolation || result.data.extensionPermissions.autoApprove)
  ) {
    throw new ConfigError(
      "Personal storage requires general isolation and automatic approval to be disabled",
    );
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
  rememberExtensionFiles(result.data, extensionFilePaths(env));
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
