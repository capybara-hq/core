import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import type { Finding } from "./source.js";

/** Name of the compose config that inlines the sandbox-proxy haproxy config. */
export const COMPOSE_HAPROXY_CONFIG = "sandbox-proxy-haproxy";

/** Lines that matter to haproxy: no comments, no blank lines, no trailing whitespace. */
function significant(lines: { text: string; line: number }[]): { text: string; line: number }[] {
  return lines
    .map((l) => ({ ...l, text: l.text.replace(/\s+$/, "") }))
    .filter((l) => l.text.trim() !== "" && !l.text.trim().startsWith("#"));
}

/**
 * Finds `configs.<name>.content: |` in a compose file and returns its lines (indentation of the
 * block removed) with their 1-based line numbers, or undefined when the block is missing. A small
 * text scan instead of a YAML parser: compose.yaml is ours and keeps this exact shape.
 */
function inlineBlock(
  text: string,
  name: string,
): { start: number; lines: { text: string; line: number }[] } | undefined {
  const all = text.split("\n");
  const keyAt = all.indexOf(`  ${name}:`);
  if (keyAt < 0) return undefined;
  const contentAt = keyAt + 1;
  if (!/^ {4}content: \|$/.test(all[contentAt] ?? "")) return undefined;
  const lines: { text: string; line: number }[] = [];
  let indent: number | undefined;
  for (let i = contentAt + 1; i < all.length; i++) {
    const l = all[i] as string;
    if (l.trim() === "") {
      lines.push({ text: "", line: i + 1 });
      continue;
    }
    const lead = l.length - l.trimStart().length;
    indent ??= lead;
    if (lead < indent || indent <= 4) break;
    lines.push({ text: l.slice(indent), line: i + 1 });
  }
  return { start: keyAt + 1, lines };
}

/**
 * The haproxy config of the compose sandbox profile is inlined in compose.yaml (a clean host has
 * only that file) and must stay identical, comments aside, to docker/sandbox-proxy/haproxy.cfg
 * (used by compose.dev.yaml). In compose content a literal "$" is written "$$"; a single "$"
 * would be interpolated by compose. (The device-docker plugin's test copy of the file, in
 * capybara-hq/plugins, is compared by `check:bootstrap --network`, rule `bootstrap-haproxy`.)
 */
export function checkComposeHaproxy(
  composeFile: string,
  cfgFile: string,
  config = COMPOSE_HAPROXY_CONFIG,
): Finding[] {
  const block = inlineBlock(readFileSync(composeFile, "utf8"), config);
  if (!block) {
    return [
      {
        file: composeFile,
        line: 1,
        rule: "compose-haproxy-missing",
        message: `configs.${config}.content (a "|" block) not found`,
      },
    ];
  }
  const findings: Finding[] = [];
  for (const l of block.lines) {
    if (l.text.replaceAll("$$", "").includes("$")) {
      findings.push({
        file: composeFile,
        line: l.line,
        rule: "compose-haproxy-dollar",
        message: 'unescaped "$": write "$$" in compose content (compose interpolates "$")',
      });
    }
  }
  const inline = significant(block.lines).map((l) => ({
    ...l,
    text: l.text.replaceAll("$$", "$"),
  }));
  const cfg = significant(
    readFileSync(cfgFile, "utf8")
      .split("\n")
      .map((text, i) => ({ text, line: i + 1 })),
  );
  const n = Math.max(inline.length, cfg.length);
  for (let i = 0; i < n; i++) {
    const a = inline[i];
    const b = cfg[i];
    if (a?.text === b?.text) continue;
    findings.push({
      file: composeFile,
      line: a?.line ?? block.start,
      rule: "compose-haproxy-drift",
      message: `differs from ${cfgFile.split("/").slice(-2).join("/")}:${b?.line ?? "end"}: expected ${JSON.stringify(b?.text ?? "<end of file>")}, got ${JSON.stringify(a?.text ?? "<end of block>")}; copy the file's non-comment lines (with "$" as "$$")`,
    });
    break;
  }
  return findings;
}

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

export function checkExtensionProxyConfig(file: string): Finding[] {
  const name = "extension-engine-proxy-haproxy";
  const path = "./extension-engine-proxy/haproxy.cfg";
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
    ...checkComposeHaproxy(compose, join(root, "docker/sandbox-proxy/haproxy.cfg")),
    ...checkHaproxyImagePin(compose, "sandbox-proxy"),
    ...checkExtensionProxyConfig(isolation),
    ...checkHaproxyImagePin(isolation, "extension-engine-proxy"),
    ...checkExtensionGuardImagePin(isolation),
  ];
}
