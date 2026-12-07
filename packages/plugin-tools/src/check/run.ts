import { checkConfigClassification } from "./config-classification.js";
import { checkConfigForms } from "./config-forms.js";
import { checkDeps } from "./deps.js";
import { checkPluginEgress } from "./egress.js";
import { checkMigrations, checkPluginMigrations } from "./migrations.js";
import { checkPluginPack } from "./plugin-pack.js";
import { checkPluginPermissions } from "./plugin-permissions.js";
import { checkPluginState } from "./plugin-state.js";
import { checkPluginToolKeys } from "./plugin-tool-keys.js";
import { checkPluginReleaseMetadata } from "./release-metadata.js";
import { printCheck } from "./report.js";
import type { Finding } from "./source.js";
import { checkPluginTestImports } from "./test-imports.js";
import { checkThemes } from "./themes.js";
import { checkToolDesign } from "./tool-design.js";

/** What the plugin-scoped checks scan. */
export interface PluginCheckScope {
  /**
   * The repository root: its package.json's `repository.url` is the one every published plugin
   * must name (release metadata).
   */
  root: string;
  /**
   * Plugin directories: every check runs on each (dependency boundary, extension state,
   * permissions, pack, config forms, config classification, tool design, test imports, release
   * metadata, and the migrations in `<plugin>/migrations`).
   */
  plugins: string[];
  /** Defaults to plugins. Core checks its shipped plugin sources for server egress. */
  egressDirs?: string[];
  /** Package directories held to the SDK's boundary (core: `packages/plugin-sdk`). */
  sdkDirs?: string[];
  /** Package directories that may depend on `@capybara-hq/plugin-sdk` only (core: `packages/device`). */
  deviceDirs?: string[];
  /** More directories the tool design rules scan (core: the kernel's builtin tools). */
  toolDesignDirs?: string[];
  /** More migration directories (core: the kernel's migrations). */
  migrationDirs?: string[];
}

/** A named check: `run` returns its findings. */
export interface NamedCheck {
  name: string;
  run: () => Finding[] | Promise<Finding[]>;
}

/**
 * Every plugin-scoped check over `scope`, in the order `capybara-plugin check` and core's `pnpm
 * check` run them. `checkAppliedMigrations` is not here: it needs a diff base (PR only).
 */
export function pluginChecks(scope: PluginCheckScope): NamedCheck[] {
  const { plugins } = scope;
  return [
    {
      name: "Migrations",
      run: async () => [
        ...checkMigrations(scope.migrationDirs ?? []),
        ...(await checkPluginMigrations(plugins)),
      ],
    },
    {
      name: "Dependency boundary",
      run: () => checkDeps(plugins, scope.sdkDirs ?? [], scope.deviceDirs ?? []),
    },
    { name: "Extension state", run: () => checkPluginState(plugins) },
    { name: "Extension permissions", run: () => checkPluginPermissions(plugins) },
    {
      name: "Extension egress",
      run: () => checkPluginEgress(scope.egressDirs ?? plugins),
    },
    { name: "Plugin pack", run: () => checkPluginPack(plugins) },
    { name: "Config forms", run: () => checkConfigForms(plugins) },
    { name: "Config classification", run: () => checkConfigClassification(plugins) },
    { name: "Themes", run: () => checkThemes(plugins) },
    {
      name: "Tool design",
      run: () => [
        ...checkToolDesign(scope.toolDesignDirs ?? []),
        ...checkToolDesign(plugins, { pluginPermissions: true }),
      ],
    },
    { name: "Tool key length", run: () => checkPluginToolKeys(plugins) },
    { name: "Plugin test imports", run: () => checkPluginTestImports(plugins) },
    {
      name: "Plugin release metadata",
      run: () => checkPluginReleaseMetadata(plugins, scope.root),
    },
  ];
}

/**
 * Runs `checks` in order and prints each result ({@link printCheck}, paths relative to `root`); a
 * check that throws counts as failed. Returns the number of failed checks.
 */
export async function runChecks(checks: NamedCheck[], root: string): Promise<number> {
  let failed = 0;
  for (const c of checks) {
    let findings: Finding[];
    try {
      findings = await c.run();
    } catch (e) {
      console.error(
        `[${c.name}] check crashed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
      );
      failed++;
      continue;
    }
    if (!printCheck(c.name, findings, root)) failed++;
  }
  return failed;
}
