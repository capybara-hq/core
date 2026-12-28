import {
  type Channel,
  type SetupCheckArgs,
  type SetupCheckResult,
  type SetupCheckTarget,
  type SetupCheckText,
  validateSetupCheckResult,
} from "@capybara-hq/plugin-sdk";
import type { ChannelConnections } from "../channels/connections.service.js";
import { secretValues } from "../config/fields.js";
import { ApiError } from "../errors.js";
import { deepFreeze } from "../extensions/hooks.js";
import { ExtensionUnloadedError, RegistrationWithdrawnError } from "../extensions/inflight.js";
import type { ExtensionRegistry } from "../extensions/registry.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import type { KernelLogger } from "../log.js";
import { readOrgSettings } from "../orgs/settings.service.js";
import type { ConnectorAuth, Credentials } from "../tools/credentials.js";
import { checkRedactor, describeCheckError, redactCheckResult } from "./redact-check.js";
import type { KernelCheckArgs, ResolvedSetupCheck } from "./setup-check-registry.js";
import {
  isValid,
  kernelTarget,
  type Material,
  type Prepared,
  REASONS,
  raceSignal,
} from "./setup-checks-helpers.js";

export interface CheckRunnerDeps {
  readonly db: KernelDb;
  readonly extensions: Pick<ExtensionRegistry, "current">;
  readonly channels: Pick<ChannelConnections, "checkRevision" | "checkSecrets" | "runtime">;
  readonly credentials: Pick<Credentials, "checkRevision" | "checkMaterial">;
  readonly log: Pick<KernelLogger, "warn">;
  readonly timeoutMs: number;
}

type LoadedMaterial = Material & { connectionConfig?: unknown };

type CheckAnswer = { value: unknown } | { error: unknown } | "timeout" | "unloaded";

/** The secret values of the extension's platform and effective deployment config. */
export function collectConfigSecrets(
  extensions: Pick<ExtensionRegistry, "current">,
  plugin: string,
  effective: unknown,
): string[] {
  const inst = extensions.current(plugin);
  const schema = inst?.manifest.config?.deployment;
  if (!inst || !schema) return [];
  return [
    ...secretValues(schema, inst.config),
    ...(effective === undefined ? [] : secretValues(schema, effective)),
  ];
}

/** The frozen arguments of a plugin check (the target built field by field). */
export function buildPluginCheckArgs(
  p: Prepared,
  m: LoadedMaterial,
  config: unknown,
  locale: "en" | "zh",
  signal: AbortSignal,
): SetupCheckArgs {
  if (p.orgId === null) {
    // the extension's own deployment config, as its ctx.config holds it, in a frozen copy: what
    // the check gets cannot change the kernel's object or another call's
    const own = deepFreeze(structuredClone(config));
    return Object.freeze({
      orgId: null,
      config: own,
      locale,
      mode: null,
      target: Object.freeze({
        kind: "extension-deployment" as const,
        plugin: p.plugin,
        config: own,
      }),
      signal,
    });
  }
  const target: SetupCheckTarget =
    p.target.kind === "channel-connection"
      ? Object.freeze({
          kind: "channel-connection" as const,
          connectionId: p.target.id,
          config: m.connectionConfig,
        })
      : Object.freeze({
          kind: "connector" as const,
          connectorId: p.target.id,
          templateId: m.templateId ?? "",
          clientId: m.clientId ?? null,
          accountId: p.perAccount ? p.accountId : null,
        });
  return Object.freeze({
    orgId: p.orgId,
    config,
    locale,
    mode: p.mode,
    target,
    signal,
  });
}

async function loadChannelMaterial(
  deps: CheckRunnerDeps,
  orgId: string,
  p: Prepared,
  check: ResolvedSetupCheck,
): Promise<LoadedMaterial | { result: SetupCheckResult }> {
  const stored = await deps.channels.checkSecrets(orgId, p.plugin, p.target.id);
  if (check.source === "kernel") return { secrets: stored };
  let rt: Awaited<ReturnType<ChannelConnections["runtime"]>>;
  try {
    rt = await deps.channels.runtime(p.target.id);
  } catch (err) {
    if (err instanceof ApiError && err.code === "channel.provider_paused") {
      return { result: { status: "unknown", reason: REASONS.channelPaused } };
    }
    if (err instanceof ApiError && err.code === "extension.config_invalid") {
      return { result: { status: "unknown", reason: REASONS.targetGone } };
    }
    if (err instanceof ApiError && err.code === "extension.not_enabled") {
      return { result: { status: "unknown", reason: REASONS.disabled(p.plugin) } };
    }
    if (err instanceof ApiError && err.code === "extension.not_found") {
      return { result: { status: "unknown", reason: REASONS.notRunning(p.plugin) } };
    }
    throw err;
  }
  // the connection of this org on the check's plugin only (render checked it; checked again)
  if (rt.row.orgId !== orgId || rt.row.plugin !== p.plugin) {
    throw new ApiError("channel.not_found", "Channel connection not found");
  }
  return {
    secrets: [...stored, ...secretValues((rt.channel as Channel).connectionSchema, rt.config)],
    // a frozen copy: what the check gets cannot change the kernel's object or another call's
    connectionConfig: deepFreeze(structuredClone(rt.config)),
  };
}

async function loadConnectorMaterial(
  deps: CheckRunnerDeps,
  orgId: string,
  p: Prepared,
): Promise<LoadedMaterial> {
  // a live connector of the org made from the guide's own template, a live platform component
  if (p.template === null) throw new ApiError("connector.not_found", "Connector not found");
  const row = await deps.db
    .selectFrom("connectors as c")
    .innerJoin("platform_connector_templates as t", "t.id", "c.platform_template_id")
    .select(["c.auth", "t.template_id"])
    .where("c.id", "=", p.target.id)
    .where("c.org_id", "=", orgId)
    .where("c.deleted_at", "is", null)
    .where("t.catalog_item_id", "=", p.itemId)
    .where("t.template_id", "=", p.template)
    .where("t.deleted_at", "is", null)
    .executeTakeFirst();
  if (!row) throw new ApiError("connector.not_found", "Connector not found");
  const auth = row.auth as unknown as ConnectorAuth;
  const m = await deps.credentials.checkMaterial(orgId, p.target.id);
  const manual = auth.type === "oauth_code" && auth.client === "manual";
  return {
    secrets: m.secrets,
    clientId: manual ? m.clientId : null,
    templateId: row.template_id,
  };
}

/**
 * The target material: for a channel connection its revision and stored secret values (and, for
 * a plugin check, the connection config decrypted exactly as `channel@1` verify gets it); for a
 * connector its credentials' values (redaction only), the manual OAuth client id and the
 * template id; for the deployment nothing (its config's secrets are added by the caller). A
 * `result` when the material cannot be read (the check is not called).
 */
export async function loadCheckMaterial(
  deps: CheckRunnerDeps,
  p: Prepared,
  check: ResolvedSetupCheck,
): Promise<LoadedMaterial | { result: SetupCheckResult }> {
  if (p.orgId === null) return { secrets: [] };
  if (p.target.kind === "channel-connection") {
    return loadChannelMaterial(deps, p.orgId, p, check);
  }
  return loadConnectorMaterial(deps, p.orgId, p);
}

async function invokeCheck(
  deps: CheckRunnerDeps,
  p: Prepared,
  check: ResolvedSetupCheck,
  material: LoadedMaterial,
  config: unknown,
  secrets: string[],
  timeout: AbortSignal,
): Promise<CheckAnswer> {
  if (check.source === "plugin") {
    // abort-any(rare): once per setup check run (results are cached for 5 minutes)
    const signal = AbortSignal.any([timeout, check.signal]);
    // the org's language: a result is cached for every viewer of the org (the deployment's for
    // every super admin, in English; a result carries both languages when the plugin wrote them)
    const locale = p.orgId === null ? "en" : (await readOrgSettings(deps.db.db, p.orgId)).locale;
    return raceSignal(
      signal,
      // the in-flight tracker merges the instance's abort into the signal the check gets
      () =>
        check.inflight.run(signal, (s) =>
          check.run(buildPluginCheckArgs(p, material, config, locale, s)),
        ),
      () => (check.signal.aborted ? "unloaded" : "timeout"),
    );
  }
  if (check.scope === "deployment") {
    return raceSignal(timeout, check.run, () => "timeout");
  }
  if (p.orgId === null) throw new Error("an org kernel check requires an org target");
  const args: KernelCheckArgs = Object.freeze({
    orgId: p.orgId,
    accountId: p.accountId,
    mode: p.mode,
    target: kernelTarget(p, material),
    signal: timeout,
    // every value the result is redacted by: a check that cuts a text (connection-active's
    // last_error) redacts first, so no partial secret survives the later whole-value redaction
    secrets: Object.freeze([...secrets]) as string[],
  });
  return raceSignal(
    timeout,
    () => check.run(args),
    () => "timeout",
  );
}

function finalizeCheckAnswer(
  deps: CheckRunnerDeps,
  p: Prepared,
  check: ResolvedSetupCheck,
  answer: CheckAnswer,
  redact: (text: string) => string,
): SetupCheckResult | { interrupted: SetupCheckText } {
  const fields = { plugin: p.plugin, checkId: check.id, orgId: p.orgId };
  if (answer === "timeout") {
    deps.log.warn("setup check timed out", { ...fields, timeoutMs: deps.timeoutMs });
    return { status: "unknown", reason: REASONS.timedOut };
  }
  if (answer === "unloaded") return { interrupted: REASONS.notRunning(p.plugin) };
  if ("error" in answer) {
    if (answer.error instanceof RegistrationWithdrawnError) {
      return { interrupted: REASONS.withdrawn };
    }
    if (answer.error instanceof ExtensionUnloadedError) {
      return { interrupted: REASONS.notRunning(p.plugin) };
    }
    deps.log.warn("setup check failed", {
      ...fields,
      error: describeCheckError(answer.error, redact),
    });
    return { status: "unknown", reason: REASONS.failed };
  }
  const first = validateSetupCheckResult(answer.value);
  if (!isValid(first)) {
    deps.log.warn("setup check result invalid", { ...fields, problem: redact(first.problem) });
    return { status: "unknown", reason: REASONS.invalid };
  }
  const second = validateSetupCheckResult(redactCheckResult(first, redact));
  if (!isValid(second)) {
    deps.log.warn("setup check result invalid after redaction", {
      ...fields,
      problem: redact(second.problem),
    });
    return { status: "unknown", reason: REASONS.invalid };
  }
  return second;
}

/**
 * Loads the target (built field by field), runs the check against the time limit and turns what
 * it answers into a validated, redacted, re-validated result. Never throws for anything the
 * check does: a throw, a timeout or an invalid result is an `unknown` result.
 */
export async function executeSetupCheck(
  deps: CheckRunnerDeps,
  p: Prepared,
  check: ResolvedSetupCheck,
  config: unknown,
): Promise<SetupCheckResult | { interrupted: SetupCheckText }> {
  const material = await loadCheckMaterial(deps, p, check);
  if ("result" in material) return material.result;
  const secrets = [...material.secrets, ...collectConfigSecrets(deps.extensions, p.plugin, config)];
  const redact = checkRedactor(secrets);
  const timeout = AbortSignal.timeout(deps.timeoutMs);
  const answer = await invokeCheck(deps, p, check, material, config, secrets, timeout);
  return finalizeCheckAnswer(deps, p, check, answer, redact);
}
