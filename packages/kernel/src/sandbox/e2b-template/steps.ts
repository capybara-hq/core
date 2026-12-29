import { z } from "zod";
import { type E2bEndpoint, E2bEndpointError } from "../provider-transports/e2b-endpoint.js";
import { CPU, E2B_SANDBOX_IMAGE, E2B_STEP_COMMAND, MEMORY_MB } from "./recipe.js";
import type { BuildStep, E2bBuildFailure, E2bTemplateBuild } from "./types.js";

const templateID = z.string().regex(/^[a-z0-9]{1,56}$/);
const buildID = z.uuid();
const missing = z.object({ code: z.literal(404) });
const aliasInfo = z.object({ public: z.literal(false), templateID });
const submitted = aliasInfo.extend({ buildID });
const inventory = z.array(z.object({ templateID }));
const builds = z.array(z.object({ buildID }));
const poll = z.object({
  templateID,
  buildID,
  status: z.enum(["building", "waiting", "ready"]),
  logEntries: z.array(z.unknown()).nullish(),
});
export type Transition = Pick<E2bTemplateBuild, "step"> &
  Partial<
    Pick<
      E2bTemplateBuild,
      | "phase"
      | "inventory"
      | "cursor_token"
      | "logs_offset"
      | "template_id"
      | "build_id"
      | "failure"
    >
  >;
export function failed(failure: E2bBuildFailure): Transition {
  return { phase: "failed", failure, step: "done", inventory: [], cursor_token: null };
}

// A worker may disappear after sending. Replay create under its original key,
// and observe a possibly started build instead of sending start twice.
export function recovery(step: BuildStep): BuildStep {
  switch (step) {
    case "create":
      return "retry";
    case "retry":
      return "recover";
    case "start":
      return "poll";
    default:
      return step;
  }
}

type StepSend = (
  request: Omit<Parameters<E2bEndpoint["templateBuild"]>[1], "apiKey">,
) => ReturnType<E2bEndpoint["templateBuild"]>;

async function stepAlias(send: StepSend, aliasPath: string): Promise<Transition> {
  const r = await send({ method: "GET", path: aliasPath });
  if (r.status === 200) return failed("alias_taken");
  return r.status === 404 && missing.safeParse(r.body).success
    ? { step: "inventory" }
    : failed("provider_error");
}

async function stepInventory(send: StepSend, row: E2bTemplateBuild): Promise<Transition> {
  const r = await send({
    method: "GET",
    path: "/v2/templates",
    query: { limit: "100", ...(row.cursor_token && { nextToken: row.cursor_token }) },
  });
  const data = inventory.safeParse(r.body);
  if (
    r.status !== 200 ||
    !data.success ||
    data.data.length > 100 ||
    (r.nextToken !== undefined && (!r.nextToken || !data.data.length || r.nextToken.length > 4096))
  ) {
    return failed("provider_error");
  }
  const ids = [...row.inventory, ...data.data.map((x) => x.templateID)];
  if (ids.length > 100000 || new Set(ids).size !== ids.length) return failed("provider_error");
  return {
    step: r.nextToken ? "inventory" : "create",
    cursor_token: r.nextToken ?? null,
    inventory: ids,
  };
}

async function stepCreateOrRetry(send: StepSend, row: E2bTemplateBuild): Promise<Transition> {
  const r = await send({
    method: "POST",
    path: "/v3/templates",
    body: { name: row.alias, cpuCount: CPU, memoryMB: MEMORY_MB },
    idempotencyKey: row.id,
  });
  if (row.step === "retry" && r.status === 409) return { step: "recover" };
  if (r.status !== 202) return failed("provider_error");
  const data = submitted.safeParse(r.body);
  if (!data.success || row.inventory.includes(data.data.templateID)) {
    return failed("alias_mismatch");
  }
  return {
    step: "exact",
    phase: "submitted",
    template_id: data.data.templateID,
    build_id: data.data.buildID,
    inventory: [],
  };
}

async function stepResolveAlias(
  send: StepSend,
  row: E2bTemplateBuild,
  aliasPath: string,
): Promise<Transition> {
  const r = await send({ method: "GET", path: aliasPath });
  if (row.step === "recover" && r.status === 404 && missing.safeParse(r.body).success) {
    return { step: "create" };
  }
  if (r.status !== 200) {
    return r.status === 404 ? failed("alias_mismatch") : failed("provider_error");
  }
  const data = aliasInfo.safeParse(r.body);
  if (!data.success || row.inventory.includes(data.data.templateID)) {
    return failed("alias_mismatch");
  }
  if (row.step === "recover") {
    return { step: "exact", template_id: data.data.templateID, inventory: [] };
  }
  if (row.template_id !== data.data.templateID) return failed("alias_mismatch");
  return row.step === "final" ? { phase: "ready", step: "apply" } : { step: "start" };
}

async function stepExact(
  send: StepSend,
  row: E2bTemplateBuild,
  listPath: string,
): Promise<Transition> {
  const r = await send({ method: "GET", path: listPath, query: { limit: "100" } });
  if (r.status !== 200) return failed("provider_error");
  const data = builds.safeParse(r.body);
  const only = data.data?.[0];
  if (
    !only ||
    r.nextToken !== undefined ||
    data.data?.length !== 1 ||
    (row.build_id !== null && row.build_id !== only.buildID)
  ) {
    return failed(row.build_id ? "concurrent_build" : "alias_mismatch");
  }
  return { phase: "submitted", step: "verify", build_id: only.buildID };
}

async function stepStart(send: StepSend, path: string): Promise<Transition> {
  const r = await send({
    method: "POST",
    path: `/v2${path}`,
    body: {
      fromImage: E2B_SANDBOX_IMAGE,
      steps: [{ type: "RUN", args: [E2B_STEP_COMMAND, "root"], force: true }],
    },
  });
  return r.status === 202 ? { phase: "building", step: "poll" } : failed("provider_error");
}

async function stepPoll(send: StepSend, row: E2bTemplateBuild, path: string): Promise<Transition> {
  const r = await send({
    method: "GET",
    path: `${path}/status`,
    query: { logsOffset: String(row.logs_offset) },
  });
  if (r.status !== 200) return failed("provider_error");
  const data = poll.safeParse(r.body);
  if (
    !data.success ||
    data.data.templateID !== row.template_id ||
    data.data.buildID !== row.build_id
  ) {
    return failed("build_failed");
  }
  return data.data.status === "ready"
    ? { step: "final" }
    : {
        phase: "building",
        step: "poll",
        logs_offset: row.logs_offset + (data.data.logEntries?.length ?? 0),
      };
}

export async function advance(
  row: E2bTemplateBuild,
  endpoint: E2bEndpoint,
  apiKey: string,
): Promise<Transition> {
  const aliasPath = `/templates/aliases/${row.alias}`;
  const listPath = `/templates/${row.template_id}/builds`;
  const path = `${listPath}/${row.build_id}`;
  const pin = Buffer.from(row.endpoint_digest, "hex");
  const signal = new AbortController().signal;
  const send: StepSend = (request) => endpoint.templateBuild(pin, { ...request, apiKey }, signal);
  try {
    switch (row.step) {
      case "alias":
        return await stepAlias(send, aliasPath);
      case "inventory":
        return await stepInventory(send, row);
      case "create":
      case "retry":
        return await stepCreateOrRetry(send, row);
      case "recover":
      case "verify":
      case "final":
        return await stepResolveAlias(send, row, aliasPath);
      case "exact":
        return await stepExact(send, row, listPath);
      case "start":
        return await stepStart(send, path);
      case "poll":
        return await stepPoll(send, row, path);
      default:
        return failed("build_failed");
    }
  } catch (e) {
    if (
      e instanceof E2bEndpointError &&
      e.reason === "wire" &&
      e.sent &&
      (row.step === "create" || row.step === "retry")
    ) {
      return { step: recovery(row.step) };
    }
    return failed("endpoint_refused");
  }
}
