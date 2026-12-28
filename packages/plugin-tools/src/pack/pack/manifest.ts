import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ClientRealm,
  PLUGIN_MANIFEST_FILE,
  type PluginManifest,
  parsePluginManifest,
  parseSetupGuide,
  SETUP_GUIDE_PLACE_INFO,
  type StaticExtensionManifest,
  type SuggestedAppearance,
  setupGuideDocPath,
  staticPermissionDeclarations,
  validateSetupGuide,
} from "@capybara-hq/plugin-sdk";
import { PackRuleError } from "../client.js";

export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const stripDot = (p: string): string => p.replace(/^\.\//, "");

/** The error for a manifest that does not parse: `appearance-invalid` when it is about suggestedAppearance. */
export function manifestError(where: string, errors: string[]): Error {
  const message = `${where}: ${errors.join("; ")}`;
  return errors.some((e) => e.startsWith("suggestedAppearance"))
    ? new PackRuleError("appearance-invalid", message)
    : new Error(message);
}

/**
 * Reads and validates the source `.capybara-plugin/plugin.json` (without `extension`, which the
 * packer writes).
 */
export type SourcePluginManifest = PluginManifest & { clientRealm?: ClientRealm };

export async function readSourceManifest(
  dir: string,
  label: string,
): Promise<SourcePluginManifest> {
  const file = join(dir, PLUGIN_MANIFEST_FILE);
  if (!existsSync(file)) {
    throw new Error(`${label}: missing ${PLUGIN_MANIFEST_FILE} (the plugin manifest)`);
  }
  const raw = await readFile(file, "utf8");
  let data: unknown = raw;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    // parsePluginManifest reports the JSON error.
  }
  if (isObj(data) && "extension" in data) {
    throw new Error(
      `${label}: ${PLUGIN_MANIFEST_FILE}: extension is written by the packer; remove it from the source`,
    );
  }
  // suggestedAppearance names the plugin's own components and themes, which only the packed
  // manifest knows: it is validated with the final parse ({@link manifestError})
  const { suggestedAppearance, client, ...rest } = isObj(data) ? data : {};
  let clientRealm: ClientRealm | undefined;
  if (client !== undefined) {
    if (
      !isObj(client) ||
      Object.keys(client).length !== 1 ||
      (client.realm !== "inPage" && client.realm !== "isolated")
    ) {
      throw new PackRuleError(
        "client-realm",
        `${label}: source client must declare only realm: isolated or inPage`,
      );
    }
    clientRealm = client.realm;
  }
  const m = parsePluginManifest(isObj(data) ? rest : data);
  if ("errors" in m) throw manifestError(`${label}: ${PLUGIN_MANIFEST_FILE}`, m.errors);
  return {
    ...m,
    ...(suggestedAppearance !== undefined && {
      suggestedAppearance: suggestedAppearance as SuggestedAppearance,
    }),
    ...(clientRealm !== undefined && { clientRealm }),
  };
}

/**
 * Runs the SDK's guide validator ({@link validateSetupGuide}) over the shipped documents of every
 * declared guide: throws on the first guide with errors (all its errors in the message), returns
 * the warnings (decided 2026-11-09: warnings are printed, never fail pack or check). Plugin check
 * ids must be declared in the extension's `permissions.setupChecks`; a plugin without an extension
 * may only use `capybara:` checks.
 */
export function checkSetupGuides(
  label: string,
  m: PluginManifest,
  files: ReadonlyMap<string, Buffer>,
  extension: StaticExtensionManifest | undefined,
): string[] {
  const warnings: string[] = [];
  const pluginChecks = extension
    ? (staticPermissionDeclarations(extension).permissions.setupChecks ?? [])
    : [];
  for (const g of m.setupGuides ?? []) {
    const at = `${label}: setupGuides ${g.id}`;
    const enPath = setupGuideDocPath(g.id, "en");
    const en = (files.get(enPath) as Buffer).toString("utf8");
    const zh = files.get(setupGuideDocPath(g.id, "zh"))?.toString("utf8");
    const issues = validateSetupGuide({
      id: g.id,
      place: g.place,
      en,
      ...(zh !== undefined && { zh }),
      ...(extension !== undefined && { pluginChecks }),
    });
    if (extension === undefined && SETUP_GUIDE_PLACE_INFO[g.place].checks) {
      for (const c of parseSetupGuide(en).checks) {
        if (c.source !== "plugin") continue;
        issues.push({
          level: "error",
          message: `${enPath}:${c.line}: check ${c.id} needs the plugin's extension (src/index.ts) to register it and declare it in permissions.setupChecks; a plugin without an extension may only use capybara: checks`,
        });
      }
    }
    const errors = issues.filter((i) => i.level === "error").map((i) => i.message);
    if (errors.length > 0) throw new Error(`${at}: ${errors.join("; ")}`);
    for (const i of issues) warnings.push(`${at}: ${i.message}`);
  }
  return warnings;
}
