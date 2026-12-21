import { Inject, Injectable } from "@nestjs/common";
import { CAPACITY_HOT_PATHS, takeConfigFallbacks } from "../../config/capacity-presets.js";
import { envForProvenance, extensionFilePaths } from "../../config/env.js";
import { rememberExtensionFiles, resolvedExtensionFiles } from "../../config/extension-files.js";
import { changedPaths, configFields, getPath, secretValues, setPath } from "../../config/fields.js";
import { resolveConfig } from "../../config/load.js";
import { type KernelConfig, KernelConfigSchema } from "../../config/schema.js";
import { configSourceKind } from "../../config/sources.js";
import type { KernelLogger } from "../../log.js";
import { KERNEL_CONFIG_INPUT, KERNEL_LOGGER } from "../tokens.js";

const PERMISSION_CONFIG_PATHS = [
  "devices.allowedProfiles",
  "devices.network.mode",
  "devices.network.hosts",
];

/**
 * Appliers of the hot-reloadable fields: the key is a dotted path marked `hot` in the schema. A
 * hot field without an applier here makes the service refuse to start, so "marked hot but never
 * takes effect" cannot happen.
 */
const HOT_APPLIERS: Record<string, (k: { log: KernelLogger }, value: unknown) => void> = {
  // The platform name is read at every use (productName(): meta, IM phrases, git gateway, …).
  // read at every extension route request or stream start (plan task 3.2b)
  "extensionHost.routes.publicPerMinute": () => {},
  "extensionHost.routes.accountPerMinute": () => {},
  "extensionHost.routes.publicConcurrent": () => {},
  "extensionHost.routes.accountConcurrent": () => {},
  "extensionHost.routes.publicStreamSeconds": () => {},
  "extensionHost.routes.accountStreamSeconds": () => {},
  "extensionHost.routes.messageBytes": () => {},
  "extensionHost.routes.messagesPerSecond": () => {},
  "platform.name": () => {},
  // The credential issuer reads the session age limit for each request.
  "auth.stepUpMaxAgeSeconds": () => {},
  "log.level": (k, v) => k.log.setLevel(String(v)),
  // The runtime reads the concurrency cap through the config service on every quota request.
  "runtime.orgConcurrency": () => {},
  // SSE stream families read their per-account cap when admitting a new connection.
  "runtime.meStreamMaxPerAccount": () => {},
  "runtime.orgUiStreamMaxPerAccount": () => {},
  "runtime.platformUiStreamMaxPerAccount": () => {},
  "runtime.conversationStreamMaxPerAccount": () => {},
  // Eval org concurrency is read the same way at every quota request.
  "evals.orgConcurrency": () => {},
  // The git gateway reads tools.git.enabled through the config service on every request.
  "tools.git.enabled": () => {},
  // The hook registry reads the time limit on every run.
  "hooks.timeoutMs": () => {},
  // The provider registry reads the list time limit at every listModels call.
  "models.listTimeoutMs": () => {},
  "models.embedTimeoutMs": () => {},
  // ModelImages reads the image limits at every prepare and run.
  "models.imageTimeoutMs": () => {},
  "models.imageMaxPerCall": () => {},
  "models.imagePromptMaxChars": () => {},
  // Read and the image pipeline read the standard size and the vision call limits on every use.
  "models.imageStandardPixels": () => {},
  "models.visionTimeoutMs": () => {},
  "models.visionMaxOutputTokens": () => {},
  // Read reads its per-request and per-conversation image limits and the purge age on every use.
  "attachments.readImagesPerRequest": () => {},
  "attachments.readMaxBytesPerConversation": () => {},
  "attachments.readPurgeAfterHours": () => {},
  // SandboxService reads the shared-lease cap at every acquisition.
  "sandbox.maxConcurrentCommands": () => {},
  // The command-review service reads the classifier's bounds at every classifier call.
  "sandbox.review.timeoutMs": () => {},
  "sandbox.review.messageTokens": () => {},
  // The device sandbox settings reader reads these at every device use and settings read; a
  // change is published first (`PERMISSION_CONFIG_PATHS`).
  ...Object.fromEntries(PERMISSION_CONFIG_PATHS.map((path) => [path, () => {}])),
  // The default device provider is read live at every default device creation and settings read.
  "devices.defaultProvider": () => {},
  // The devices service reads the personal limit at every create.
  "devices.maxPersonal": () => {},
  // The dial-in gateway and relay read the reconnect grace at every disconnect and token response.
  "devices.dialIn.reconnectGraceSeconds": () => {},
  // Sub-agent limits are read at every dispatch, child step and tool resolution.
  "subagents.maxDepth": () => {},
  "subagents.maxConcurrentPerConversation": () => {},
  "subagents.maxDispatchesPerRun": () => {},
  "runtime.memberRunConcurrency": () => {},
  "subagents.maxTokensPerRun": () => {},
  // The web tools read these limits through the config service on every call.
  "web.search.maxResults": () => {},
  "web.fetch.maxPageChars": () => {},
  "web.fetch.maxAnswerTokens": () => {},
  "web.fetch.cacheSeconds": () => {},
  "web.fetch.timeoutMs": () => {},
  // The push fanout reads the preview setting at every fanout.
  "push.previews": () => {},
  // Automation settings are clamped to these bounds on every read.
  "automations.minIntervalFloorMinutes": () => {},
  "automations.maxTasksPerMemberCap": () => {},
  "automations.maxTasksPerOrgCap": () => {},
  "automations.maxRunsPerHourCap": () => {},
  "automations.maxEventDepthCap": () => {},
  "automations.coalesceSecondsCap": () => {},
  "automations.maxEventRunsPerSubjectPerHourCap": () => {},
  // The trigger event sweep reads the retention at every tick.
  "automations.eventRetentionDays": () => {},
  // ... and the inbox item retention.
  "inbox.retentionDays": () => {},
  // Run start reads the skills catalog budget when it records a snapshot.
  "skills.catalogBudgetChars": () => {},
  // The attribution defaults are read live at every run start, admin settings view and org settings.
  "attribution.commit": () => {},
  "attribution.pr": () => {},
  "attribution.sessionUrl": () => {},
  // The sharing switches are read live at every share create, open and settings read.
  "sharing.external": () => {},
  "sharing.maxExpiryDays": () => {},
  // The isolated extension host resolves its capacity on every admission and lane start.
  ...Object.fromEntries(CAPACITY_HOT_PATHS.map((path) => [path, () => {}])),
  // The isolation metrics read the org label bounds at every label refresh.
  "metrics.orgLabelMinMembers": () => {},
  "metrics.orgLabelMaxOrgs": () => {},
};

const fields = configFields(KernelConfigSchema);
// Keep provenance with the applied values, without retaining an extra copy of environment secrets.
function fieldSources(env: NodeJS.ProcessEnv) {
  const overrides = envForProvenance(env);
  return {
    kind: configSourceKind(env),
    envPaths: new Set(
      fields.filter((f) => getPath(overrides, f.path) !== undefined).map((f) => f.path),
    ),
  };
}
const HOT_PATHS = fields.filter((f) => f.meta?.hot).map((f) => f.path);

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface KernelConfigInput {
  /** The validated startup config. */
  config: KernelConfig;
  /** The environment overrides re-applied on every reload (default `process.env`). */
  env?: NodeJS.ProcessEnv;
}

export type ConfigChangeListener = (next: KernelConfig, changed: string[]) => void;

/** The current kernel config: `get()` always returns the latest hot-applied value. */
@Injectable()
export class KernelConfigService {
  private current: KernelConfig;
  private reload: Promise<void> | undefined;
  private sources: ReturnType<typeof fieldSources>;
  private readonly env: NodeJS.ProcessEnv;
  readonly extensionFiles: readonly string[];
  private readonly listeners = new Set<ConfigChangeListener>();
  /** The fallbacks of the config in use: see {@link configFallbacks}. */
  private fallbacks: readonly string[];

  constructor(
    @Inject(KERNEL_CONFIG_INPUT) input: KernelConfigInput,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {
    for (const p of HOT_PATHS) {
      if (!HOT_APPLIERS[p]) throw new Error(`config field ${p} is marked hot but has no applier`);
    }
    this.current = input.config;
    this.env = input.env ?? process.env;
    this.sources = fieldSources(this.env);
    this.extensionFiles =
      resolvedExtensionFiles(input.config.extensionConfig) ?? extensionFilePaths(this.env);
    log.setLevel(input.config.log.level);
    log.addSecrets([
      ...secretValues(KernelConfigSchema, input.config),
      ...this.extensionFiles.map((path) => getPath(input.config.extensionConfig, path)),
    ]);
    this.fallbacks = this.takeFallbacks();
  }

  /**
   * Fields whose invalid value fell back (capacity to its preset, `metrics.*` to its default) and
   * unknown capacity keys that were dropped while the config was parsed: never fatal, never
   * silent. Logged at startup and after each reload that produced any; returned sorted.
   */
  private takeFallbacks(): string[] {
    const keys = takeConfigFallbacks().sort();
    if (keys.length > 0) {
      this.log.warn("invalid config values fell back to their preset or default", { keys });
    }
    return keys;
  }

  /**
   * The dotted paths of this replica's config in use whose invalid value fell back to the preset
   * or the default, and unknown capacity keys that were dropped, sorted (#1466): the startup
   * config's, replaced by each reload that is applied (a rejected reload keeps the config and
   * these). The admin health page and `capybara config check` show them.
   */
  configFallbacks(): readonly string[] {
    return this.fallbacks;
  }

  get(): KernelConfig {
    return this.current;
  }

  /**
   * Where the current value of a field without a schema default comes from: `env` when an
   * environment variable sets it, else the config source (`file` / `nacos`) when it is set at all;
   * undefined when nothing sets it (a layer below the startup config decides, e.g. the deployment
   * settings for `devices.network.mode`). Such fields are read-only in the admin console.
   */
  fieldSource(path: string): "env" | "file" | "nacos" | undefined {
    if (getPath(this.current, path) === undefined) return undefined;
    return this.sources.envPaths.has(path) ? "env" : this.sources.kind;
  }

  /** Subscribes to applied changes (hot fields only); returns the unsubscribe function. */
  onChange(listener: ConfigChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Hot reload: re-validates the raw config; only hot fields are applied, other changes warn and
   * list the keys needing a restart; a validation failure keeps the current config.
   */
  async apply(
    raw: unknown,
    publish?: (before: KernelConfig, next: KernelConfig) => Promise<void>,
  ): Promise<void> {
    const log = this.log;
    let next: KernelConfig;
    const env = { ...this.env };
    try {
      next = resolveConfig(raw, env, this.current);
    } catch (e) {
      this.takeFallbacks();
      log.error("config reload rejected; keeping current config", { error: errMsg(e) });
      return;
    }
    const sources = fieldSources(env);
    const fallbacks = this.takeFallbacks();
    log.addSecrets(secretValues(KernelConfigSchema, next));
    // Parse each source event immediately. Compare and publish against the last committed event.
    const previous = this.reload;
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.reload = turn;
    try {
      if (previous) await previous;
      const changed = changedPaths(KernelConfigSchema, this.current, next);
      if (changed.length === 0) {
        this.sources = sources;
        this.fallbacks = fallbacks;
        return;
      }
      const hot = changed.filter((p) => HOT_PATHS.includes(p));
      const restart = changed.filter((p) => !HOT_PATHS.includes(p));
      const updated = structuredClone(this.current);
      rememberExtensionFiles(updated, this.extensionFiles);
      const applied: string[] = [];
      for (const p of hot) {
        setPath(updated as unknown as Record<string, unknown>, p, getPath(next, p));
        applied.push(p);
      }
      if (applied.some((p) => PERMISSION_CONFIG_PATHS.includes(p))) {
        if (!publish) {
          log.error("permission config reload rejected: durable publication is required");
          return;
        }
        try {
          await publish(this.current, updated);
        } catch (error) {
          log.error("permission config publication failed; keeping current config", {
            error: errMsg(error),
          });
          return;
        }
      }
      for (const p of [...applied]) {
        try {
          (HOT_APPLIERS[p] as (typeof HOT_APPLIERS)[string])({ log }, getPath(updated, p));
        } catch (error) {
          setPath(updated as unknown as Record<string, unknown>, p, getPath(this.current, p));
          applied.splice(applied.indexOf(p), 1);
          log.error("config reload: cannot apply field; keeping current value", {
            key: p,
            error: errMsg(error),
          });
        }
      }
      this.current = updated;
      this.sources = sources;
      this.fallbacks = fallbacks;
      if (applied.length > 0) {
        log.info("config reloaded", { applied });
        for (const l of [...this.listeners]) {
          try {
            l(updated, applied);
          } catch (e) {
            log.error("config change listener threw", { error: errMsg(e) });
          }
        }
      }
      if (restart.length > 0) {
        log.warn("config changed but requires restart to take effect", { keys: restart });
      }
    } finally {
      if (this.reload === turn) this.reload = undefined;
      release();
    }
  }
}
