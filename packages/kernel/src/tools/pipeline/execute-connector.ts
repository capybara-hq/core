import { type ConnectorSession, type InputForm, ToolError } from "@capybara-hq/plugin-sdk";
import { UNATTENDED_ELICITATION_NOTE, unattendedFails } from "../../automations/unattended.js";
import { RunExecution } from "../../runtime/run-execution.js";
import { breakerOpenMessage } from "../breaker.js";
import { ConnectorDisabled } from "../connector-disabled.js";
import {
  CONNECTOR_REFERENCE_MAX_TTL_MS,
  type ConnectorReferenceAuth,
  connectorAuth,
} from "../connector-references.js";
import { type AuthInjection, type ConnectorAuth, CredentialMissing } from "../credentials.js";
import { ElicitationSession } from "../elicitation.js";
import { redactDeep, redactorFor } from "../redact.js";
import type { ResolvedTool } from "../registry.js";
import { runResourceTool } from "../resources.js";
import { runBounded } from "./bounded.js";
import { formatThrownError } from "./execute-local.js";
import {
  CLOSE_WAIT_MS,
  ORG_MISSING_TEXT,
  personalMissingText,
  RUN_STOPPED_DURING_TEXT,
  timeoutText,
} from "./messages.js";
import { withNotes } from "./presentation.js";
import type { ExecOutcome, PipelineRuntime, ToolResume, ToolStepContext } from "./types.js";

/**
 * `ConnectorOpenArgs.auth` of one connector call: references bound to the connector's plugin,
 * the org and the call (`signal`), claimable until the call's deadline (at most a minute).
 */
function buildConnectorAuth(
  runtime: Pick<PipelineRuntime, "deps" | "config">,
  plugin: string,
  orgId: string,
  connector: Parameters<typeof connectorAuth>[0]["connector"],
  endpoint: unknown,
  injection: () => Promise<AuthInjection>,
  refresh: () => Promise<void>,
  signal: AbortSignal,
) {
  const references = runtime.deps.connectorReferences;
  return connectorAuth({
    references: references ?? {
      issue: () => {
        throw new ToolError("Connector credentials are unavailable on this server.");
      },
      revoke: () => {},
    },
    plugin,
    orgId,
    connector,
    endpoint,
    injection,
    refresh,
    log: runtime.deps.log,
    signal,
    ttlMs: Math.min(runtime.config.get().tools.timeoutMs, CONNECTOR_REFERENCE_MAX_TTL_MS),
  });
}

/** Closes a connector session (waiting for open if still in flight), bounded by {@link CLOSE_WAIT_MS}. */
async function closeConnectorSession(
  runtime: Pick<PipelineRuntime, "deps">,
  opened: Promise<ConnectorSession>,
  key: string,
): Promise<void> {
  const closing = opened
    .then((s) => s.close())
    .catch((err: unknown) =>
      runtime.deps.log.warn("connector session close failed", { toolKey: key, err }),
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    closing,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_WAIT_MS);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
}

function cleanConnectorOutcome(
  outcome: ExecOutcome,
  injected: readonly AuthInjection[],
  elicitNotes: readonly string[],
): ExecOutcome {
  // The remote may echo injected credentials in results, errors, or elicitation forms; redact
  // them using the values injected for this call before anything reaches the event log.
  const redact = redactorFor(injected);
  if (outcome.kind === "result") {
    return {
      kind: "result",
      result: redactDeep(withNotes(outcome.result, elicitNotes), redact),
    };
  }
  if (outcome.kind === "error") {
    return { kind: "error", message: redact([outcome.message, ...elicitNotes].join(" ")) };
  }
  if (outcome.kind === "input_required") {
    return {
      kind: "input_required",
      form: redactDeep(outcome.form, redact) as InputForm,
      state: redactDeep(outcome.state, redact),
    };
  }
  return outcome;
}

function missingCredentialOutcome(
  e: CredentialMissing,
  connectorId: string,
  app: { name: string; slug: string },
): ExecOutcome {
  if (e.ownership !== "personal") return { kind: "error", message: ORG_MISSING_TEXT };
  return {
    kind: "connection_required",
    connectorId,
    connectorName: app.name,
    connectorSlug: app.slug,
    ...(e.reconnect && { reconnect: true as const }),
    message: e.reconnect
      ? `The user needs to reconnect ${app.name}. A connect card was shown; ask the user to reconnect, then retry.`
      : personalMissingText(app.name),
  };
}

async function resolveActiveConnector(
  runtime: Pick<PipelineRuntime, "deps">,
  orgId: string,
  connectorId: string,
  toolKey: string,
) {
  const { db, registry, breaker } = runtime.deps;
  const app = await db
    .selectFrom("connectors")
    .select(["name", "slug", "connector", "endpoint", "auth", "status"])
    .where("id", "=", connectorId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (app?.status !== "active") {
    return {
      ok: false as const,
      outcome: {
        kind: "error" as const,
        message: `The app providing ${toolKey} is no longer available.`,
      },
    };
  }
  const found = await registry.findEnabledConnector(orgId, app.connector);
  if (!found) {
    return {
      ok: false as const,
      outcome: {
        kind: "error" as const,
        message: `The connector for ${toolKey} is unavailable in this organization.`,
      },
    };
  }
  const state = await breaker.check(orgId, connectorId);
  if (state.open) {
    return {
      ok: false as const,
      outcome: {
        kind: "error" as const,
        message: breakerOpenMessage(app.name, state.failures, state.retryAfterSeconds),
      },
    };
  }
  return { ok: true as const, app, found };
}

async function settleConnectorError(
  runtime: Pick<PipelineRuntime, "deps">,
  orgId: string,
  connectorId: string,
  toolKey: string,
  app: { name: string; slug: string },
  e: unknown,
  disabled: ConnectorDisabled | undefined,
  asked: () => Promise<ExecOutcome | undefined>,
  clean: (o: ExecOutcome) => ExecOutcome,
): Promise<ExecOutcome> {
  // Aborted to elicit user input: the resulting abort error is not a failure.
  const ask = await asked();
  if (ask) return ask;
  if (e instanceof CredentialMissing) return missingCredentialOutcome(e, connectorId, app);
  // Disabled during a refresh after a 401: the service did not fail; leave the breaker intact.
  if (disabled) return clean({ kind: "error", message: disabled.message });
  // The breaker counts only remote unavailability (connection/transport errors, HTTP 5xx,
  // `ToolError` with `kind: "unavailable"`). Other `ToolError`s prove reachability.
  if (e instanceof ToolError && e.kind !== "unavailable") {
    await runtime.deps.breaker.success(orgId, connectorId);
  } else {
    await runtime.deps.breaker.failure(orgId, connectorId);
  }
  return clean(formatThrownError(runtime, toolKey, e));
}

/**
 * Executes a connector tool: checks connector availability and circuit breaker, injects
 * credentials via one-use references, opens and closes a per-call session, handles MCP
 * elicitation and redaction, and updates circuit breaker state.
 */
export async function executeConnectorTool(
  runtime: Pick<PipelineRuntime, "deps" | "config">,
  tool: ResolvedTool,
  source: Extract<ResolvedTool["source"], { kind: "connector" }>,
  input: unknown,
  ctx: ToolStepContext,
  resume?: ToolResume,
): Promise<ExecOutcome> {
  const { breaker, credentials } = runtime.deps;
  const { orgId } = ctx;
  const connectorId = source.connectorId;
  const target = await resolveActiveConnector(runtime, orgId, connectorId, tool.key);
  if (!target.ok) return target.outcome;
  const { app, found } = target;
  const { connector } = found;

  const auth = app.auth as ConnectorAuth;
  const personalUse = {
    operation: source.resources === true ? "resource" : "tool",
    connector,
    endpoint: app.endpoint,
  } as const;
  let injection: Promise<AuthInjection> | undefined;
  /** The credentials this call injected (including those read again after a 401), for redaction. */
  const injected: AuthInjection[] = [];
  // The kernel's credential layer saw the connector disabled during this call. Recorded here,
  // where the kernel reads credentials, so the outcome does not depend on the error a connector
  // lets through (it may wrap it, or an isolated connector's RPC may drop its class).
  let disabled: ConnectorDisabled | undefined;
  const noteDisabled = (e: unknown): never => {
    if (e instanceof ConnectorDisabled) disabled ??= e;
    throw e;
  };
  const getAuth = () => {
    injection ??= credentials
      .injection(orgId, connectorId, auth, ctx.accountId, personalUse)
      .then((inj) => {
        injected.push(inj);
        return inj;
      }, noteDisabled);
    return injection;
  };

  // Remote elicitation mid-call (MCP elicitation, see elicitation.ts): abort this call and
  // handle as `input_required`; on resume, answer with `ctx.resume`. Resource tools decline all.
  const suspend = new AbortController();
  // An unattended run in `fail` mode declines every elicitation: no one is there to answer.
  const unattended = unattendedFails(ctx.unattended);
  const elicit = new ElicitationSession({
    resume,
    onSuspend: () => suspend.abort(),
    declineAll: source.resources === true || unattended,
    ...(unattended && { declineNote: UNATTENDED_ELICITATION_NOTE }),
  });
  const clean = (o: ExecOutcome) => cleanConnectorOutcome(o, injected, elicit.notes);
  /** Elicitation requested user input: remote is reachable (breaker success); return redacted ask. */
  const asked = async (): Promise<ExecOutcome | undefined> => {
    if (!elicit.pending) return undefined;
    await breaker.success(orgId, connectorId);
    return clean({
      kind: "input_required",
      form: elicit.pending.form,
      state: elicit.pending.state,
    });
  };

  // Read the credential once first: a missing one (or a needs_config connector) is settled before
  // any session opens, without relying on the connector to rethrow CredentialMissing.
  try {
    await getAuth();
  } catch (e) {
    if (e instanceof CredentialMissing) return missingCredentialOutcome(e, connectorId, app);
    if (disabled) return { kind: "error", message: disabled.message };
    if (e instanceof ToolError) return { kind: "error", message: e.message };
    throw e;
  }

  let opened: Promise<ConnectorSession> | undefined;
  let references: ConnectorReferenceAuth | undefined;
  try {
    // Race `suspend` too: when aborting to elicit user input, return immediately without waiting
    // for the connector's own teardown.
    const r = await runBounded(
      ctx.signal,
      async (signal) => {
        references = buildConnectorAuth(
          runtime,
          found.plugin,
          orgId,
          connector,
          app.endpoint,
          getAuth,
          async () => {
            const stale = injected.at(-1);
            injection = undefined;
            await credentials
              .onUnauthorized(orgId, connectorId, auth, ctx.accountId, stale, personalUse)
              .catch(noteDisabled);
          },
          signal,
        );
        opened = connector.open({
          endpoint: app.endpoint,
          auth: references,
          onUnauthorized: references.onUnauthorized,
          signal,
          orgId,
          onElicit: elicit.handle,
          onToolsChanged: async () => {
            try {
              await runtime.deps.onToolsChanged(orgId, connectorId);
            } catch (err) {
              runtime.deps.log.warn("tools changed notification failed", {
                orgId,
                connectorId,
                err,
              });
            }
          },
        });
        const session = await opened;
        await RunExecution.assertClaim();
        signal.throwIfAborted();
        // abort-any(short): roots are this call's linked signal (bounded) and its suspend
        // controller, both created for the call
        return source.resources
          ? runResourceTool(session, source.name, input)
          : session.callTool(source.name, input, AbortSignal.any([signal, suspend.signal]), {
              spec: tool.spec,
            });
      },
      suspend.signal,
      runtime.config.get().tools.timeoutMs,
    );
    if (r === "aborted") return { kind: "error", message: RUN_STOPPED_DURING_TEXT };
    const ask = await asked();
    if (ask) return ask;
    if (r === "timeout") {
      await breaker.failure(orgId, connectorId);
      return {
        kind: "error",
        message: timeoutText(tool.key, runtime.config.get().tools.timeoutMs),
      };
    }
    // Tool-reported errors (`isError`) mean the remote is reachable and count as breaker success.
    await breaker.success(orgId, connectorId);
    return clean({ kind: "result", result: r.value });
  } catch (e) {
    return settleConnectorError(
      runtime,
      orgId,
      connectorId,
      tool.key,
      app,
      e,
      disabled,
      asked,
      clean,
    );
  } finally {
    if (opened) await closeConnectorSession(runtime, opened, tool.key);
    references?.end();
  }
}
