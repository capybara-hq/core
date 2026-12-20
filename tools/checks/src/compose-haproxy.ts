import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import type { Finding } from "./source.js";

function checkImagePin(
  file: string,
  service: string,
  pattern: RegExp,
  rule: string,
  message: string,
): Finding[] {
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n");
  const start = lines.indexOf(`  ${service}:`);
  const following = start < 0 ? [] : lines.slice(start + 1);
  const end = following.findIndex((line) => /^(?: {2}\S|\S)/.test(line));
  const serviceLines = end < 0 ? following : following.slice(0, end);
  const image = serviceLines.findIndex((line) => /^ {4}image:/.test(line));
  if (pattern.test(serviceLines[image] ?? "")) return [];
  return [
    {
      file,
      line: image < 0 ? Math.max(1, start + 1) : start + image + 2,
      rule,
      message,
    },
  ];
}

export function checkHaproxyImagePin(file: string, service: string): Finding[] {
  return checkImagePin(
    file,
    service,
    /^ {4}image: haproxy:[\w.-]+@sha256:[a-f0-9]{64}$/,
    "compose-haproxy-image-pin",
    `${service} must pin its HAProxy image by sha256 digest`,
  );
}

export function checkExtensionGuardImagePin(file: string): Finding[] {
  return checkImagePin(
    file,
    "extension-engine-guard",
    /^ {4}image: \$\{CAPYBARA_IMAGE_PREFIX-ghcr\.io\/capybara-hq\/\}capybara-extension-runtime:\$\{CAPYBARA_VERSION:\?[^}]+\}@sha256:\$\{CAPYBARA_EXTENSION_GUARD_DIGEST:\?[^}]+\}$/,
    "compose-extension-guard-image-pin",
    "The extension Engine guard must require a sha256 image digest",
  );
}

/**
 * The Engine proxies are read-only services, so their HAProxy config is a file bind mount of the
 * shipped file beside the compose file, never inline `content:` (which Compose writes into the
 * container at start). A clean host copies the file with compose.yaml (docs/deploy/README.md).
 * The device-docker plugin's test copy of the sandbox file, in capybara-hq/plugins, is compared
 * by `check:bootstrap --network`, rule `bootstrap-haproxy`.
 */
export function checkProxyConfigFile(file: string, name: string, path: string): Finding[] {
  const compose = parse(readFileSync(file, "utf8")) as {
    configs?: Record<string, Record<string, unknown>>;
  };
  const config = compose.configs?.[name];
  if (
    config?.file === path &&
    Object.keys(config).length === 1 &&
    existsSync(join(dirname(file), path))
  ) {
    return [];
  }
  return [
    {
      file,
      line: 1,
      rule: "compose-haproxy-file",
      message: `configs.${name} must use the shipped file ${path} for the read-only service`,
    },
  ];
}

export function checkComposeHaproxyRepo(root: string): Finding[] {
  const compose = join(root, "docker/compose.yaml");
  const isolation = join(root, "docker/compose.extension-isolation.yaml");
  return [
    ...checkProxyConfigFile(compose, "sandbox-proxy-haproxy", "./sandbox-proxy/haproxy.cfg"),
    ...checkHaproxyImagePin(compose, "sandbox-proxy"),
    ...checkProxyConfigFile(
      isolation,
      "extension-engine-proxy-haproxy",
      "./extension-engine-proxy/haproxy.cfg",
    ),
    ...checkHaproxyImagePin(isolation, "extension-engine-proxy"),
    ...checkExtensionGuardImagePin(isolation),
  ];
}
