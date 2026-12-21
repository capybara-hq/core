import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { envForProvenance, KernelConfigSchema } from "@capybara-hq/kernel";
import { parseDocument } from "yaml";
import type { Finding } from "./source.js";

/**
 * The services of core's compose files that run the kernel CLI or the kernel itself: every
 * `CAPYBARA_*` variable they receive is read as kernel config (`config/env.ts`), and the strict
 * schema refuses an unknown key, so the process does not start.
 */
export const KERNEL_SERVICES = ["init", "api", "worker", "gateway"] as const;

/** The compose files and overlays under `docker/` (any `*.yaml` / `*.yml` with `services:`). */
export async function composeFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.ya?ml$/.test(entry.name)) {
        if (/^services:/m.test(await readFile(path, "utf8"))) out.push(path);
      }
    }
  };
  await walk(join(root, "docker"));
  return out.sort();
}

/** A service's environment (map or `KEY=value` list form), anchors and merge keys resolved. */
function environmentOf(service: unknown): Record<string, string> {
  const env = (service as { environment?: unknown } | null)?.environment;
  const out: Record<string, string> = {};
  if (Array.isArray(env)) {
    for (const item of env) {
      const [key, ...rest] = String(item).split("=");
      if (key) out[key] = rest.join("=");
    }
  } else if (env !== null && typeof env === "object") {
    for (const [key, value] of Object.entries(env)) out[key] = String(value ?? "");
  }
  return out;
}

/**
 * The kernel's verdict on one environment, keys only: what `resolveConfig` refuses whatever the
 * values are (an unknown config key, or a variable that conflicts with another one's path). Value
 * problems are ignored: compose values are interpolations resolved only at `up`.
 */
export function unknownKernelEnv(env: Record<string, string>): string[] {
  let overrides: Record<string, unknown>;
  try {
    overrides = envForProvenance(env);
  } catch (e) {
    return [(e as Error).message];
  }
  const parsed = KernelConfigSchema.safeParse(overrides);
  if (parsed.success) return [];
  return parsed.error.issues.flatMap((i) =>
    i.code === "unrecognized_keys"
      ? i.keys.map((k) => `unknown config key ${[...i.path, k].map(String).join(".")}`)
      : [],
  );
}

/**
 * Rule `compose-env` (offline): no compose file or overlay gives a kernel service (init, api,
 * worker, gateway) a `CAPYBARA_*` variable the kernel config does not know. Such a variable fails
 * the configuration at start (`unknown config key …`), and an init that fails keeps every role
 * from starting. Each file is checked alone (an overlay's environment is merged into the base by
 * compose, so a key it adds must be valid on its own). A switch meant for a compose script, not the
 * kernel, takes a name outside the `CAPYBARA_` prefix.
 */
export async function checkComposeEnv(root: string, files?: string[]): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const file of files ?? (await composeFiles(root))) {
    const text = await readFile(file, "utf8");
    const doc = parseDocument(text, { merge: true });
    const services = (doc.toJS({ maxAliasCount: -1 }) as { services?: Record<string, unknown> })
      ?.services;
    if (!services) continue;
    const lines = text.split("\n");
    const at = (key: string | undefined, name: string, problem: string): Finding => {
      const index = key ? lines.findIndex((l) => new RegExp(`\\b${key}\\b`).test(l)) : -1;
      return {
        file,
        line: index >= 0 ? index + 1 : 1,
        rule: "compose-env",
        message: `service ${name} (${relative(root, file)}): ${key ? `${key}: ` : ""}${problem}; the kernel would refuse its configuration at start. Use a kernel config key, or a name without the CAPYBARA_ prefix for a compose-only switch`,
      };
    };
    for (const name of KERNEL_SERVICES) {
      if (!(name in services)) continue;
      const env = environmentOf(services[name]);
      // each variable alone names the culprit; together they show path conflicts
      for (const [key, value] of Object.entries(env)) {
        for (const problem of unknownKernelEnv({ [key]: value }))
          findings.push(at(key, name, problem));
      }
      for (const problem of unknownKernelEnv(env)) {
        if (!problem.startsWith("unknown config key")) findings.push(at(undefined, name, problem));
      }
    }
  }
  return findings;
}
