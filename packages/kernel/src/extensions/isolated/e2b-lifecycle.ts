import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { currentScope } from "../../infra/database/org-scope.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import { agentFrame } from "../../sandbox/provider-transports/e2b-agent.js";
import {
  confirmsE2bNetwork,
  type E2bNetworkPolicy,
} from "../../sandbox/provider-transports/e2b-egress.js";
import {
  E2bEndpointError,
  e2bEndpointDigest,
} from "../../sandbox/provider-transports/e2b-endpoint.js";
import {
  e2bProfileDigest,
  e2bResponseDomain,
  e2bTemplateAlias,
  e2bTemplateReply,
} from "../../sandbox/provider-transports/e2b-profile.js";
import { type E2bRowDeps, e2bHostRoute } from "./device-e2b-host.js";
import { IsolatedRpcError } from "./rpc-frame.js";

export class E2bTemplatePinError extends IsolatedRpcError {
  constructor() {
    super("e2b_template_pin");
    this.name = "E2bTemplatePinError";
  }
}

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

async function allocation(deps: E2bRowDeps, bound: BoundDeviceCall) {
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== bound.orgId || bound.provider !== "device-e2b")
    refuse();
  bound.signal.throwIfAborted();
  await bound.check();
  const rows = await deps.db
    .selectFrom("device_provider_allocations")
    .selectAll()
    .where("org_id", "=", scope.orgId)
    .where("provider", "=", "device-e2b")
    .where("state", "!=", "retired")
    .where((eb) =>
      eb.or([eb("device_id", "=", bound.deviceId), eb("allocation_id", "=", bound.generation)]),
    )
    .limit(2)
    .execute();
  await bound.check();
  bound.signal.throwIfAborted();
  if (!rows.length) return;
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    row.device_id !== bound.deviceId ||
    row.allocation_id !== bound.generation ||
    row.resource_role !== "instance" ||
    row.state !== "bound" ||
    row.deployment_id !== deps.deploymentId() ||
    !row.engine_resource_id ||
    !/^[a-z0-9]{1,56}$/.test(row.engine_resource_id)
  )
    refuse();
  return row;
}

/** The sandbox name never goes to E2B. Resolve only the device's one live instance. */
export async function e2bInstance(deps: E2bRowDeps, bound: BoundDeviceCall, attempt: () => void) {
  const row = await allocation(deps, bound);
  if (!row) return;
  const alias = row.e2b_template_alias;
  const templateID = row.e2b_template_id;
  const createTimeout = row.e2b_timeout_seconds;
  const profileDigest = row.profile_digest;
  const backend = deps.create ?? refuse();
  const id = row.engine_resource_id ?? refuse();
  const route = await e2bHostRoute(deps, bound);
  const { orgId, deviceId, generation: allocationId } = bound;
  const version = route.cleanupCredentialRef;
  if (
    !isDeepStrictEqual(await backend.store.describe(orgId, allocationId), {
      orgId,
      deviceId,
      allocationId,
      provider: "device-e2b",
      engineId: route.engineId,
      deploymentId: route.deploymentId,
      version,
      namespace: "kernel",
      name: "device-e2b",
      endpointDigest: e2bEndpointDigest(route.apiOrigin, route.domain).toString("hex"),
    })
  )
    refuse();
  const { apiKey } = z
    .strictObject({ apiKey: z.string().min(1) })
    .parse(await backend.store.open(orgId, allocationId, "kernel", "device-e2b", version));
  let writer: string | undefined;
  let incarnation: string | undefined;
  let timeout: number;
  const check = async () => {
    const live = await allocation(deps, bound);
    if (writer) await backend.checkWriter(bound, writer);
    if (incarnation) {
      const current = await deps.db
        .selectFrom("device_e2b_network")
        .select("policy")
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .executeTakeFirst();
      if (!current?.policy?.startsWith(readyPrefix + incarnation + ":")) refuse();
    }
    if (
      !live ||
      live.instance_generation !== row.instance_generation ||
      live.engine_resource_id !== id ||
      live.cleanup_credential_ref !== version ||
      live.engine_id !== route.engineId ||
      live.e2b_template_alias !== alias ||
      live.e2b_template_id !== templateID ||
      live.e2b_timeout_seconds !== createTimeout ||
      live.profile_digest !== profileDigest
    )
      refuse();
  };
  const path = "/sandboxes/" + id;
  async function api(
    method: "GET" | "PUT" | "POST" | "DELETE",
    target: string,
    body?: unknown,
    signal = bound.signal,
  ) {
    await backend.markers();
    await check();
    attempt();
    try {
      const reply = route.send(
        JSON.stringify({
          origin: route.apiOrigin,
          path: target,
          method,
          query: {},
          headers: {
            "X-API-Key": apiKey,
            ...(body !== undefined && { "Content-Type": "application/json" }),
          },
          body,
        }),
        signal,
      );
      // Pin the host response before a revocation can end the RPC. A proxy's
      // bare 404 and a failed send provide no evidence of removal.
      if (
        bound.observeE2bRemoval &&
        target === path &&
        id === bound.instanceId &&
        (method === "GET" || method === "DELETE")
      ) {
        bound.observeE2bRemoval(
          reply.then(
            (result) => method === "DELETE" && result.body === null,
            (error) => error instanceof E2bEndpointError && error.status === 404 && error.e2bFormat,
          ),
        );
      }
      return (await reply).body;
    } finally {
      await check();
    }
  }
  const readyPrefix = "ready:" + bound.generation + ":";
  // Stops authenticate the sandbox by ID and markers even if its template is gone.
  let workTemplateID: string | undefined;
  async function verifyWorkTemplate() {
    // Validate the stored alias before using it as a path segment.
    if (
      !createTimeout ||
      !alias ||
      !templateID ||
      !e2bTemplateAlias.safeParse(alias).success ||
      e2bProfileDigest({ alias, templateID, timeout: createTimeout }) !== profileDigest
    )
      throw new E2bTemplatePinError();
    const reply = await api("GET", `/templates/aliases/${alias}`).catch((error) => {
      if (error instanceof E2bEndpointError) throw new E2bTemplatePinError();
      throw error;
    });
    const template = e2bTemplateReply.safeParse(reply);
    if (!template.success || template.data.templateID !== templateID)
      throw new E2bTemplatePinError();
    workTemplateID = templateID;
  }
  let pinnedToken: string | undefined;
  async function inspect(signal = bound.signal) {
    const value = await api("GET", path, undefined, signal);
    const markers = await backend.markers();
    const state = z
      .object({
        sandboxID: z.literal(id),
        templateID: z.string(),
        domain: e2bResponseDomain(route.domain),
        metadata: z.object({
          "capybara-sandbox-name": z.literal(markers.sandbox(allocationId)),
          "capybara-deployment": z.literal(markers.deployment(route.deploymentId)),
        }),
        state: z.enum(["paused", "running"]),
        network: z.unknown().optional(),
        allowInternetAccess: z.unknown().optional(),
        envdAccessToken: z.string().min(1).optional(),
      })
      .parse(value);
    if (workTemplateID && state.templateID !== workTemplateID) throw new E2bTemplatePinError();
    if (state.state === "running") {
      if (!state.envdAccessToken || (pinnedToken && pinnedToken !== state.envdAccessToken))
        refuse();
      pinnedToken = state.envdAccessToken;
    }
    return state;
  }
  async function network(policy: E2bNetworkPolicy) {
    try {
      if ((await api("PUT", path + "/network", policy)) !== null) refuse();
    } catch (error) {
      // Hosted E2B returns 404 for a paused sandbox. Other versions return 409.
      // Neither proves absence. Only an independent sandbox lookup can establish that.
      if (error instanceof E2bEndpointError && (error.status === 404 || error.status === 409))
        refuse();
      throw error;
    }
    if (!confirmsE2bNetwork(await inspect(), policy)) refuse();
  }
  async function pause() {
    if ((await inspect()).state === "paused") return false;
    await network({ allow_internet_access: false });
    if ((await api("POST", path + "/pause", { memory: false })) !== null) refuse();
    if ((await inspect()).state !== "paused") refuse();
    return true;
  }
  const pin = e2bEndpointDigest(route.apiOrigin, route.domain);
  const token = async (signal = bound.signal) => {
    const vm = await inspect(signal);
    if (vm.state !== "running" || !vm.envdAccessToken) refuse();
    return vm.envdAccessToken;
  };
  async function agent(
    verb: string,
    fields: Record<string, unknown> = {},
    ids: string[] = [],
    signal = bound.signal,
  ) {
    // Exec releases the launch writer before collecting output. A resume can have
    // invalidated this incarnation in the gap. Serialize only the individual poll.
    if (!writer && (verb === "tail" || verb === "status")) {
      const poll = await backend.reserveNetwork(bound, null);
      writer = poll.writer;
      try {
        if (!poll.previous?.startsWith(readyPrefix)) refuse();
        return await sendAgent(verb, fields, ids);
      } finally {
        writer = undefined;
        await backend.publishNetwork(bound, poll.writer, poll.previous);
      }
    }
    return sendAgent(verb, fields, ids, signal);
  }
  async function sendAgent(
    verb: string,
    fields: Record<string, unknown>,
    ids: string[],
    signal = bound.signal,
  ) {
    const input = agentFrame(
      verb.startsWith("service.") ? { ...fields, incarnation: incarnation ?? refuse() } : fields,
    );
    attempt();
    // Read-only polls inspect once. Still check the allocation, grant and writer
    // at both frame boundaries, and never reuse a token across polls.
    let access: string | undefined;
    const pollToken = async () => {
      if (!access) access = await token();
      else await check();
      return access;
    };
    return deps.endpoint.runAgent(
      pin,
      id,
      [verb, ...ids],
      input,
      verb === "tail" || verb === "status" ? pollToken : () => token(signal),
      signal,
    );
  }
  // Terminal cleanup can only close the exact original relay. Never resolve
  // another sandbox or reconnect after the stream authority has ended.
  async function closeRelay(relay: string) {
    const access = pinnedToken ?? refuse();
    return deps.endpoint.runAgent(
      pin,
      id,
      ["service.close", relay],
      agentFrame({ generation: bound.generation, incarnation: incarnation ?? refuse() }),
      async () => access,
      AbortSignal.timeout(2500),
    );
  }
  async function upload(staging: string, bytes: Uint8Array) {
    const access = await token();
    const target = "/var/lib/capybara/root/staging/" + staging;
    const response = await route.send(
      JSON.stringify({
        origin: "https://49983-" + id + "." + route.domain,
        method: "POST",
        path: "/files",
        headers: { "X-Access-Token": access, "Content-Type": "multipart/form-data" },
        query: { path: target, username: "root" },
        body: [
          {
            name: "file",
            filename: staging,
            bytes: bytes.length,
            data: Buffer.from(bytes).toString("base64"),
            encoding: "base64",
          },
        ],
      }),
      bound.signal,
    );
    if ((await token()) !== access) refuse();
    z.tuple([z.object({ path: z.literal(target) })]).parse(response.body);
  }
  return {
    id,
    path,
    api,
    inspect,
    verifyWorkTemplate,
    pause,
    network,
    check,
    agent,
    upload,
    closeRelay,
    get incarnation() {
      return incarnation ?? refuse();
    },
    pinService(value: string, seconds: number) {
      incarnation = value;
      timeout = seconds;
    },
    async renew(signal: AbortSignal) {
      if (!incarnation || (await api("POST", path + "/timeout", { timeout }, signal)) !== null)
        refuse();
    },
    readyPrefix,
    setWriter: (id?: string) => {
      writer = id;
    },
  };
}
