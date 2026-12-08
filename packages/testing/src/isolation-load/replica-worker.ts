import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import {
  closeKernelApp,
  createLogger,
  ExtensionHost,
  ExtensionRegistry,
  ISOLATED_PG_ACQUIRE_DIAGNOSTICS,
  ISOLATED_SERVING_DIAGNOSTICS,
  type IsolatedPgAcquireDiagnostic,
  type IsolatedServingDiagnostic,
  KERNEL_FIXTURE_TRUST,
  kernelAppHttp,
  startKernelApp,
  withOrgScope,
} from "@capybara-hq/kernel";
import type { ToolCallContext, ToolResult } from "@capybara-hq/plugin-sdk";
import { createOrg, enableOrgExtension, login, waitFor } from "../kernel-helpers.js";
import { now } from "./clock.js";
import { installHostMetrics } from "./host-metrics.js";
import { FIXTURE_NAMES, WORKLOADS, type Workload } from "./infra.js";
import type { Phase } from "./process-metrics.js";
import {
  type Argument,
  type CallResult,
  type FixtureObservation,
  remoteError,
  type WorkerStart,
} from "./process-protocol.js";
import { serviceProbes } from "./service-probes.js";

const CALL_SHAPE = { agentId: "isolation-load-agent", conversationId: "isolation-load" };

export async function startReplica(config: Extract<WorkerStart, { role: "replica" }>) {
  const metrics = installHostMetrics();
  const { official, ...marketplaces } = config.config.marketplaces;
  const app = await startKernelApp(
    {
      ...config.config,
      marketplaces: {
        ...marketplaces,
        official: { enabled: false, url: official.url, mirrors: official.mirrors },
      },
    },
    {
      env: {},
      logger: createLogger("warn"),
      ...(config.kind === "control" && { [KERNEL_FIXTURE_TRUST]: true }),
    },
    { signals: new EventEmitter() },
  );
  const host = app.get(ExtensionHost);
  const registry = app.get(ExtensionRegistry);
  function handler(workload: Workload) {
    const { plugin, tool } = WORKLOADS[workload];
    return registry.current(plugin)?.tools.find((entry) => entry.spec.name === tool)?.handler;
  }
  try {
    await waitFor(
      async () => (Object.keys(WORKLOADS) as Workload[]).every((workload) => handler(workload)),
      110_000,
      "the replica fixture tools",
      100,
    );
  } catch (error) {
    await closeKernelApp(app);
    throw error;
  }

  const serving = new Map<string, IsolatedServingDiagnostic | undefined>();
  const pgAcquires: IsolatedPgAcquireDiagnostic[] = [];
  const servingChannel = channel(ISOLATED_SERVING_DIAGNOSTICS);
  const pgChannel = channel(ISOLATED_PG_ACQUIRE_DIAGNOSTICS);
  const observeServing = (event: unknown) => {
    const sample = event as IsolatedServingDiagnostic;
    if (serving.has(sample.callId)) serving.set(sample.callId, sample);
  };
  const observePg = (event: unknown) => pgAcquires.push(event as IsolatedPgAcquireDiagnostic);
  if (config.kind === "isolated") {
    servingChannel.subscribe(observeServing);
    pgChannel.subscribe(observePg);
  }

  const probes = config.diagnostics ? serviceProbes(config.config) : undefined;
  const loginOwner = (owner: string) => login({ http: kernelAppHttp(app) }, owner);
  return {
    async stop() {
      await probes?.stop();
      if (config.kind === "isolated") {
        servingChannel.unsubscribe(observeServing);
        pgChannel.unsubscribe(observePg);
      }
      await closeKernelApp(app);
    },
    pgAcquires: () => pgAcquires,
    phase: (phase: Phase | null) => probes?.setPhase(phase),
    async serviceProbes() {
      return (await probes?.samples()) ?? [];
    },
    metrics: () => metrics.collect(),
    async createOrg({ login: owner }: Argument<"createOrg">) {
      const req = await loginOwner(owner);
      const orgId = await createOrg(req, "Isolation load");
      for (const name of FIXTURE_NAMES) await enableOrgExtension(req, orgId, name);
      return orgId;
    },
    async call({ orgId, workload, input, accountId }: Argument<"call">): Promise<CallResult> {
      const acceptedAt = now();
      const begun = performance.now();
      const timing = () => ({
        acceptedAt,
        completedAt: now(),
        latencyMs: performance.now() - begun,
      });
      const run = handler(workload);
      if (!run) {
        return {
          ok: false,
          error: { name: "Error", code: "unloaded", message: "The fixture tool is not loaded" },
          ...timing(),
        };
      }
      const callId = randomUUID();
      const meta: ToolCallContext = {
        orgId,
        accountId,
        ...CALL_SHAPE,
        rootConversationId: CALL_SHAPE.conversationId,
        callId,
        idempotencyKey: createHash("sha256").update(callId).digest("hex"),
        signal: AbortSignal.timeout(60_000),
        config: undefined,
        role: "member",
      };
      if (config.kind === "isolated" && workload === "connector") serving.set(callId, undefined);
      try {
        const result = await withOrgScope(orgId, () => run(input, meta));
        const measured = timing();
        const content = (result as ToolResult | undefined)?.content?.[0];
        if (content?.type !== "text") throw new Error("The fixture returned no text content");
        const answer = JSON.parse(content.text) as FixtureObservation;
        const diagnostic = serving.get(callId);
        if (diagnostic) {
          const { callId: _callId, ...stages } = diagnostic;
          answer.serving = stages;
        }
        return { ok: true, answer, ...measured };
      } catch (error) {
        return { ok: false, error: remoteError(error), ...timing() };
      } finally {
        serving.delete(callId);
      }
    },
    fence({ orgId }: Argument<"fence">) {
      void host.refreshIsolatedOrgIntent(orgId).catch(() => {});
      return null;
    },
    dropHints() {
      Object.assign(host, {
        revokeIsolatedInvocations: () => {},
        refreshIsolatedOrgIntent: async () => {},
        revalidateIsolatedInvocations: async () => {},
      });
      return null;
    },
    async disable({ login: owner, orgId, workload }: Argument<"disable">) {
      const req = await loginOwner(owner);
      const response = await req({
        method: "PUT",
        url: `/api/v1/orgs/${encodeURIComponent(orgId)}/extensions/${WORKLOADS[workload].plugin}`,
        payload: { enabled: false },
      });
      if (response.statusCode !== 200) {
        throw new Error(
          `Disabling ${workload} answered HTTP ${response.statusCode}: ${response.body}`,
        );
      }
      return null;
    },
  };
}
