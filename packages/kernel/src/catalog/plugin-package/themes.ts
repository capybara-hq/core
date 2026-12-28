import {
  type PluginManifest,
  parseThemeFile,
  THEME_LIMITS,
  themeIdOf,
  validateThemeAssets,
} from "@capybara-hq/plugin-sdk";
import { packagePath } from "../../packages/tgz.js";
import { decodeUtf8, type PluginPackageTheme, type PluginThemeProblem } from "./types.js";

type RecordProblem = (theme: string, problems: string[]) => void;

function collectThemePaths(
  files: Map<string, Uint8Array>,
  manifest: PluginManifest,
  problem: RecordProblem,
): string[] {
  const themePaths: string[] = [];
  if (manifest.themes !== undefined) {
    for (const t of manifest.themes) {
      const path = packagePath(t.path);
      if (!files.has(path)) problem(themeIdOf(path), [`${t.path} not found in the package`]);
      else if (!themePaths.includes(path)) themePaths.push(path);
    }
    return themePaths;
  }
  for (const p of [...files.keys()].sort()) {
    if (/^themes\/[^/]+\.json$/.test(p)) themePaths.push(p);
  }
  if (themePaths.length > THEME_LIMITS.perPlugin) {
    problem(themeIdOf(themePaths[THEME_LIMITS.perPlugin] as string), [
      `themes/ holds ${themePaths.length} themes; a plugin may have at most ${THEME_LIMITS.perPlugin}`,
    ]);
  }
  return themePaths;
}

function readSingleTheme(
  path: string,
  files: Map<string, Uint8Array>,
  themes: PluginPackageTheme[],
  sizes: Map<string, number>,
  problem: RecordProblem,
): PluginPackageTheme | undefined {
  const id = themeIdOf(path);
  if (themes.some((t) => t.id === id)) {
    problem(id, [`${path}: another theme of the plugin has the id "${id}"`]);
    return undefined;
  }
  const bytes = files.get(path) as Uint8Array;
  if (bytes.byteLength > THEME_LIMITS.fileBytes) {
    problem(id, [`${path}: the theme file is larger than ${THEME_LIMITS.fileBytes} bytes`]);
    return undefined;
  }
  const json = decodeUtf8(bytes);
  if (json === undefined) {
    problem(id, [`${path}: not valid UTF-8 text`]);
    return undefined;
  }
  const parsed = parseThemeFile(id, json);
  if ("errors" in parsed) {
    problem(id, parsed.errors);
    return undefined;
  }
  const { assets, errors } = validateThemeAssets(parsed, files);
  if (errors.length > 0) {
    problem(id, errors);
    return undefined;
  }
  let total = 0;
  for (const p of assets.keys()) sizes.set(p, (files.get(p) as Uint8Array).byteLength);
  for (const n of sizes.values()) total += n;
  if (total > THEME_LIMITS.assetsBytes) {
    problem(id, [
      `the plugin's theme assets are larger than ${THEME_LIMITS.assetsBytes} bytes in total (${total}); the limit covers all of the plugin's themes`,
    ]);
    return undefined;
  }
  return { id, path, theme: parsed, assets };
}

/**
 * The plugin's themes (themes spec §4-§5): listed in `manifest.themes`, else scanned from
 * `themes/*.json` (at most {@link THEME_LIMITS}`.perPlugin`); each parsed by `parseThemeFile`
 * (shape, token grammar, readability) and its assets checked by `validateThemeAssets`. The asset
 * limit is per plugin, so the sizes of the distinct asset paths are also summed over all themes.
 * Problems are returned per theme, never thrown.
 */
export function readThemes(
  files: Map<string, Uint8Array>,
  manifest: PluginManifest,
): { themes: PluginPackageTheme[]; themePaths: string[]; themeProblems: PluginThemeProblem[] } {
  const themeProblems: PluginThemeProblem[] = [];
  const problem: RecordProblem = (theme, problems) => {
    const existing = themeProblems.find((x) => x.theme === theme);
    if (existing) existing.problems.push(...problems);
    else themeProblems.push({ theme, problems: [...problems] });
  };
  const themePaths = collectThemePaths(files, manifest, problem);
  const themes: PluginPackageTheme[] = [];
  const sizes = new Map<string, number>();
  for (const path of themePaths) {
    const theme = readSingleTheme(path, files, themes, sizes, problem);
    if (theme !== undefined) themes.push(theme);
  }
  return { themes, themePaths, themeProblems };
}
