import { join } from "node:path";
import type { NamedCheck } from "@capybara-hq/plugin-tools";
import { checkAbortSignalAny } from "../abort-signal-any.js";
import { checkAgentDocs } from "../agent-docs.js";
import { checkAgentDocsBudget } from "../agent-docs-budget.js";
import { BOOTSTRAP_COMPOSE_FILES, checkBootstrap } from "../bootstrap.js";
import { checkBootstrapPreseed } from "../bootstrap-preseed.js";
import { checkCodeQuality } from "../code-quality.js";
import { checkComposeEnv } from "../compose-env.js";
import { checkComposeHaproxyRepo } from "../compose-haproxy.js";
import { checkComposeSandbox } from "../compose-sandbox.js";
import { checkConfigDocs } from "../config-docs.js";
import { checkConflictMarkers } from "../conflict-markers.js";
import { checkCycles } from "../cycles.js";
import { checkSdkComments } from "../english-comments.js";
import { checkDesignI18n, checkI18n, checkWebI18nKeys } from "../i18n.js";
import { checkKernelConventions } from "../kernel-conventions.js";
import { checkModelProviderCalls } from "../model-provider-calls.js";
import { checkOrgFilter } from "../org-filter.js";
import { checkOutboxRegistry } from "../outbox-registry.js";
import { checkPackageSchemas } from "../package-schemas.js";
import { checkPlatformOps } from "../platform-ops.js";
import { checkPluginClientApi, checkPluginClientApiReport } from "../plugin-client-api.js";
import { checkReleaseMetadata } from "../release-metadata.js";
import { checkSdkApi } from "../sdk-api.js";
import { checkSkillsFrontmatter } from "../skills-frontmatter.js";
import { checkSuppressions } from "../suppressions.js";
import { checkSyncedSkills } from "../synced-skills.js";
import { checkTerms } from "../terms.js";
import { checkTestingImports, checkTestPlugins } from "../test-plugins.js";
import { checkTestPortfolio } from "../test-portfolio.js";
import { checkTokens } from "../tokens.js";
import { checkUiParts } from "../ui-parts.js";
import { checkUiSlots } from "../ui-slots.js";
import { checkWebApiParityRepo } from "../web-api-parity.js";
import { checkWebUi } from "../web-ui.js";
import { checkWorkspaceDeps } from "../workspace-deps.js";
import { root } from "./report.js";

/**
 * The in-process half of `pnpm check`, keyed by registry name ({@link CHECKS} in `../registry.ts`):
 * every entry with `inAll` and no `plugin` has exactly one runner here (`registry.test.ts`).
 */
export const RUNNERS: Record<string, NamedCheck> = {
  "config-docs": { name: "Config docs", run: () => checkConfigDocs() },
  "package-schemas": { name: "Package JSON Schema", run: () => checkPackageSchemas() },
  bootstrap: {
    name: "Bootstrap manifest",
    run: async () => [
      ...(await checkBootstrap(join(root, "packages/kernel/bootstrap.json"), root, {
        fixedSet: true,
        composeFiles: BOOTSTRAP_COMPOSE_FILES.map((f) => join(root, f)),
      })),
      // the Compose quickstart's review preseed was computed for these pins (plan task 1.3f)
      ...(await checkBootstrapPreseed(root)),
    ],
  },
  "compose-env": { name: "Compose kernel environment", run: () => checkComposeEnv(root) },
  "compose-sandbox": { name: "Compose sandbox route", run: () => checkComposeSandbox(root) },
  i18n: {
    name: "UI copy",
    run: () => [
      ...checkI18n(join(root, "apps/web/messages")),
      ...checkWebI18nKeys(join(root, "apps/web/src"), join(root, "apps/web/messages")),
      ...checkDesignI18n(join(root, "packages/design/src/i18n.ts")),
    ],
  },
  "english-comments": { name: "English comments", run: () => checkSdkComments(root) },
  tokens: { name: "Design tokens", run: () => checkTokens(root) },
  "ui-slots": { name: "UI slots", run: () => checkUiSlots(root) },
  "ui-parts": { name: "UI parts", run: () => checkUiParts(root) },
  "web-ui": {
    name: "Web UI rules",
    run: () => checkWebUi(join(root, "apps/web/src"), join(root, "packages/design/src")),
  },
  "test-plugins": {
    name: "Test plugins",
    run: () => [...checkTestPlugins(root), ...checkTestingImports(root)],
  },
  "test-portfolio": { name: "Test portfolio", run: () => checkTestPortfolio({ root }) },
  "synced-skills": { name: "Synced skills", run: () => checkSyncedSkills(root) },
  "skills-frontmatter": {
    name: "Skills frontmatter",
    run: () => checkSkillsFrontmatter(join(root, ".agents/skills")),
  },
  "release-metadata": { name: "release metadata", run: () => checkReleaseMetadata(root) },
  "sdk-api": { name: "SDK API snapshot", run: () => checkSdkApi({ update: false }) },
  "plugin-client-api": {
    name: "plugin-client API",
    run: async () => [
      ...checkPluginClientApi(root),
      ...(await checkPluginClientApiReport({ update: false })),
    ],
  },
  "agent-docs": { name: "Agent docs", run: () => checkAgentDocs(root) },
  "agent-docs-budget": { name: "Agent docs budget", run: () => checkAgentDocsBudget(root) },
  "code-quality": { name: "Code quality", run: () => checkCodeQuality(root) },
  "workspace-deps": { name: "Workspace dependencies", run: () => checkWorkspaceDeps(root) },
  "conflict-markers": { name: "Conflict markers", run: () => checkConflictMarkers(root) },
  terms: { name: "Terms", run: () => checkTerms(root) },
  "kernel-conventions": { name: "Kernel conventions", run: () => checkKernelConventions(root) },
  "outbox-registry": { name: "Outbox registry", run: () => checkOutboxRegistry(root) },
  "org-filter": { name: "Org filter", run: () => checkOrgFilter(root) },
  "abort-signal-any": { name: "AbortSignal.any", run: () => checkAbortSignalAny(root) },
  "platform-ops": { name: "Platform operations", run: () => checkPlatformOps(root) },
  "web-api-parity": { name: "Web API parity", run: () => checkWebApiParityRepo(root) },
  "compose-haproxy": {
    name: "compose haproxy",
    run: () => checkComposeHaproxyRepo(root),
  },
  "model-provider-calls": {
    name: "Model provider calls",
    run: () => checkModelProviderCalls(root),
  },
  suppressions: { name: "Suppressions", run: () => checkSuppressions(root) },
  cycles: { name: "Circular imports", run: () => checkCycles(root) },
};
