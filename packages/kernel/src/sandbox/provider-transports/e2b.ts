import { isDeepStrictEqual } from "node:util";
import { deviceExecTagTime } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import type { E2bMarkerSet } from "../e2b-markers.js";
import {
  assertE2bStopIdentity,
  type BoundDeviceCall,
  e2bAllocationMarker,
} from "../provider-dispatch.js";
import type {
  CloudStopIdentity,
  DeviceTransport,
  StopEvidence,
  StopTarget,
  StopTransport,
} from "./contracts.js";
import { type ExecCredentials, pinCredentials, resolveEnv } from "./credentials.js";
import { E2bEndpointError } from "./e2b-endpoint.js";
import { type E2bProfile, e2bTemplateReply } from "./e2b-profile.js";

type Binding = CloudStopIdentity & { cleanupCredentialRef: string };

export { e2bEndpointDigest } from "./e2b-endpoint.js";

/** Every /opt/cap dispatcher entry starts as root (§4.3), so envd's user is fixed: no secret. */
export const E2B_ENVD_USER_AUTH = `Basic ${Buffer.from("root:").toString("base64")}`;
type FailureStage =
  | "check"
  | "inspect"
  | "marker"
  | "send"
  | "supervisor"
  | "verifyStop"
  | "aborted"
  | "dispatch";
type Attempt = { stage: FailureStage };
function record(host: E2bHost, attempt: Attempt, signal: AbortSignal) {
  try {
    host.recordFailure(signal.aborted ? "aborted" : attempt.stage);
  } catch {
    /* Diagnostics must not replace a sanitized transport failure. */
  }
}

type Response = { body: unknown; nextToken?: string };

/** Private host adapter. The authenticated route owns the credentials, origin and
 * redirect-free sender together. No production registration until provider review. */
export interface E2bHost {
  recordFailure: (stage: FailureStage) => void;
  /** The verified markers ({@link E2bMarkers.markers}), resolved again for every E2B request:
   * a check value that stops matching refuses the next call of a long-lived host. */
  markers: () => Promise<E2bMarkerSet>;
  db: Pick<KernelDb, "selectFrom">;
  route: Pick<Binding, "engineId" | "deploymentId" | "cleanupCredentialRef"> & {
    apiOrigin: string;
    domain: string;
    apiKey: string;
    userAuth: string;
    send: (wire: string, signal: AbortSignal) => Promise<Response>;
  };
  /** The allocation's create profile ({@link E2bProfile}) and its `profile_digest`. */
  profile: E2bProfile & { digest: string };
  /** Independent host readback of the deny-all policy and pinned supervisor. */
  verifyNetwork: (binding: Binding, signal: AbortSignal) => Promise<boolean>;
  /** Match the live PID against both the exact tag and the original process start
   * identity recorded at launch. For escalation also require the pinned supervisor
   * start identity. A PID or tag alone never proves continuity. */
  verifyProcess: (
    binding: Binding,
    pid: number,
    tag: string,
    signal: AbortSignal,
    expectedStartId?: string,
  ) => Promise<boolean>;
  /** Verify the exact supervisor binding before dispatch and durable proof afterwards. */
  supervisor: (
    target: StopTarget,
    signal: AbortSignal,
  ) => Promise<
    | { target: StopTarget; pid?: undefined }
    | { target: StopTarget; pid: number; startId: string }
    | null
  >;
  verifyStop: (target: StopTarget, signal: AbortSignal) => Promise<StopEvidence | null>;
}

export type E2bAction =
  | {
      method: "create";
      /** The one-use dispatch claim: the send budget left in PG time (ms), or 0 when refused. */
      claim: () => Promise<number>;
      /** A definite reply: the intent is identified and the allocation bound, in one transaction. */
      record: (sandboxID: string) => Promise<void>;
      /** A definite refusal before any effect: the intent ends `no_effect`, the allocation retired. */
      refused: () => Promise<void>;
    }
  | { method: "report" | "resume" | "suspend" }
  | (ExecCredentials & {
      method: "exec";
      tag: string;
      timeoutMs: number;
      command: string;
    })
  | { method: "readFile"; path: string; maxBytes: number }
  | { method: "writeFile"; path: string; data: string }
  | { method: "serviceStatus"; service: string };

type Method = E2bAction["method"];
type Step = { step: Method; localIds: readonly string[] };
type Projection = { state: "running" | "paused" | "accepted" };
const sandbox = z.string().regex(/^[a-z0-9]{1,56}$/);
const metadata = z.record(z.string(), z.unknown());
const listed = z.object({ sandboxID: sandbox, metadata });
const inspected = listed.extend({
  templateID: z.string(),
  domain: z.string(),
  state: z.enum(["running", "paused"]),
  envdAccessToken: z.string().min(1).optional(),
});
const stopStarted = z.strictObject({
  event: z.strictObject({ start: z.strictObject({ pid: z.number().int().positive() }) }),
});
const started = z.object({
  event: z.object({ start: z.object({ pid: z.number().int().positive() }) }),
});
const workStarted = z.strictObject({
  event: z.strictObject({ start: z.strictObject(started.shape.event.shape.start.shape) }),
});
const name = "capybara-sandbox-name";
const deployment = "capybara-deployment";
const policy = () => ({ allowOut: [], denyOut: ["0.0.0.0/0"] });
function requireMatch(value: unknown): asserts value {
  if (!value) throw new Error("E2B operation unavailable");
}
function positive(n: number) {
  return Number.isSafeInteger(n) && n > 0;
}

function session(
  host: E2bHost,
  binding: Binding,
  authority: StopTarget | BoundDeviceCall<Method>,
  signal: AbortSignal,
  attempt: Attempt,
) {
  const { db, route, profile } = host;
  const { apiOrigin, apiKey, domain, userAuth, send, engineId, deploymentId } = route;
  const { orgId, deviceId, allocationId, generation, provider, resourceId } = binding;
  /** The allocation's marker under the markers verified for this request. */
  const marker = async () => e2bAllocationMarker(await host.markers(), allocationId);
  const cleanup = "obligation" in authority;
  const snapshot = cleanup
    ? {
        ...authority,
        transport: { ...authority.transport },
        obligation: { ...authority.obligation },
      }
    : null;
  const creating = !cleanup && authority.method === "create";
  requireMatch(
    provider === "device-e2b" &&
      apiKey &&
      userAuth &&
      engineId &&
      deploymentId &&
      route.cleanupCredentialRef &&
      route.cleanupCredentialRef === binding.cleanupCredentialRef &&
      binding.engineId === engineId &&
      binding.deploymentId === deploymentId &&
      /^https:\/\/[a-z0-9.-]+$/.test(apiOrigin) &&
      new URL(apiOrigin).origin === apiOrigin &&
      /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain) &&
      (creating || sandbox.safeParse(resourceId).success) &&
      /^[a-zA-Z0-9_-]+$/.test(profile.alias) &&
      profile.templateID &&
      positive(profile.timeout) &&
      profile.timeout <= 86400,
  );
  function active() {
    const scope = currentScope();
    requireMatch(
      scope?.kind === "org" &&
        scope.orgId === orgId &&
        !signal.aborted &&
        (cleanup
          ? isDeepStrictEqual(authority, snapshot)
          : performance.now() < authority.parentDeadline),
    );
  }
  async function check(id = resourceId) {
    const stage = attempt.stage;
    attempt.stage = "check";
    active();
    await authority.check();
    active();
    const row = await db
      .selectFrom("device_provider_allocations")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("allocation_id", "=", allocationId)
      .executeTakeFirst();
    active();
    requireMatch(
      row &&
        row.device_id === deviceId &&
        row.provider === provider &&
        row.resource_role === "instance" &&
        row.instance_generation === generation &&
        row.engine_id === engineId &&
        row.deployment_id === deploymentId &&
        row.profile_digest === profile.digest &&
        row.cleanup_credential_ref === binding.cleanupCredentialRef &&
        (id
          ? (row.state === "bound" || (cleanup && row.state === "retiring")) &&
            row.engine_resource_id === id
          : creating && row.state === "reserved" && row.engine_resource_id === null),
    );
    // Allocation lookup may have waited past a grant withdrawal.
    if (!cleanup) {
      await authority.check();
      active();
    }
    attempt.stage = stage;
    return row;
  }
  async function exchange(
    method: "GET" | "POST" | "PUT",
    path: string,
    payload?: unknown,
    query: Record<string, string> = {},
    token?: string,
    sendSignal = signal,
  ) {
    await check();
    // Every request refuses without verified markers, whatever it carries.
    await host.markers();
    active();
    attempt.stage = method === "GET" ? "inspect" : "send";
    const body = typeof payload === "function" ? payload() : payload;
    const upload = path === "/files";
    const headers: Record<string, string> = token
      ? { "X-Access-Token": token, ...(!upload && { Authorization: userAuth }) }
      : { "X-API-Key": apiKey };
    if (body !== undefined)
      headers["Content-Type"] = upload
        ? "multipart/form-data"
        : path === "/process.Process/Start"
          ? "application/connect+json"
          : "application/json";
    const origin = token ? `https://49983-${resourceId}.${domain}` : apiOrigin;
    const wire = JSON.stringify({ origin, method, path, headers, query, body });
    active();
    const response = await send(wire, sendSignal);
    await check();
    return response;
  }
  const path = `/sandboxes/${resourceId}`;
  async function inspect() {
    const result = inspected.parse((await exchange("GET", path)).body);
    const row = await check();
    attempt.stage = "marker";
    assertE2bStopIdentity(
      await host.markers(),
      {
        orgId: row.org_id,
        provider: row.provider,
        deviceId: row.device_id,
        generation: row.instance_generation,
        allocationId: row.allocation_id,
        resourceId: row.engine_resource_id,
        engineId: row.engine_id,
        deploymentId: row.deployment_id,
      },
      binding,
      { engineId, deploymentId, sandboxID: result.sandboxID, metadata: result.metadata },
    );
    attempt.stage = "inspect";
    requireMatch(result.templateID === profile.templateID && result.domain === domain);
    return result;
  }
  async function running(previous?: string) {
    const state = await inspect();
    requireMatch(
      state.state === "running" &&
        state.envdAccessToken &&
        (!previous || previous === state.envdAccessToken),
    );
    return state.envdAccessToken;
  }
  async function pause() {
    requireMatch((await exchange("POST", `${path}/pause`, { memory: false })).body === null);
    requireMatch((await inspect()).state === "paused");
  }
  async function start(
    token: string,
    args: string[],
    stdin = false,
    secret?: ExecCredentials["secretEnv"],
  ) {
    const response = await exchange(
      "POST",
      "/process.Process/Start",
      () => ({
        process: {
          cmd: "/opt/cap/supervisor",
          args,
          envs: { LANG: "C.UTF-8", ...resolveEnv(secret) },
          cwd: "/workspace",
        },
        stdin,
      }),
      {},
      token,
    );
    return (cleanup ? stopStarted : workStarted).parse(response.body).event.start.pid;
  }
  async function create(action: Extract<E2bAction, { method: "create" }>) {
    const template = e2bTemplateReply.extend({ templateID: z.literal(profile.templateID) });
    template.parse((await exchange("GET", `/templates/aliases/${profile.alias}`)).body);
    // A one-use host claim comes only from the committed reservation winner. Its budget is PG
    // time: the send is aborted after it, never by this replica's clock (spec §5.1 step 3).
    const budget = await action.claim();
    requireMatch(Number.isFinite(budget) && budget > 0);
    const markers = await host.markers();
    const fence = linkSignals([signal]);
    fence.deadline(budget);
    let response: Response;
    try {
      response = await exchange(
        "POST",
        "/v2/sandboxes",
        {
          templateID: profile.templateID,
          metadata: {
            [name]: e2bAllocationMarker(markers, allocationId),
            [deployment]: markers.deployment(deploymentId),
          },
          timeout: profile.timeout,
          autoPause: true,
          autoPauseMemory: false,
          secure: true,
          allow_internet_access: false,
          network: policy(),
        },
        {},
        undefined,
        fence.signal,
      );
    } catch (error) {
      // Only a definite answer settles here; anything else stays pending for the reconcile.
      if (definitelyRefused(error)) await action.refused();
      throw error;
    } finally {
      fence.dispose();
    }
    const result = z
      .object({
        sandboxID: sandbox,
        templateID: z.literal(profile.templateID),
        domain: z.literal(domain),
        envdAccessToken: z.string().min(1),
      })
      .parse(response.body);
    await action.record(result.sandboxID);
    await check(result.sandboxID);
  }
  async function lookup() {
    const own = await marker();
    let found = false;
    const seen = new Set<string>();
    let nextToken: string | undefined;
    do {
      const page: Response = await exchange("GET", "/v2/sandboxes", undefined, {
        metadata: `${name}=${own}`,
        state: "running,paused",
        limit: "2",
        ...(nextToken && { nextToken }),
      });
      for (const item of z.array(listed).max(2).parse(page.body)) {
        requireMatch(!found && item.sandboxID === resourceId && item.metadata[name] === own);
        found = true;
      }
      nextToken = page.nextToken;
      if (nextToken !== undefined) {
        requireMatch(
          typeof nextToken === "string" &&
            /^[a-zA-Z0-9_=-]{1,512}$/.test(nextToken) &&
            !seen.has(nextToken) &&
            seen.size < 64,
        );
        seen.add(nextToken);
      }
    } while (nextToken);
    requireMatch(found);
  }
  async function network() {
    requireMatch((await host.verifyNetwork(binding, signal)) === true);
    await check();
  }
  async function work(action: E2bAction): Promise<Projection> {
    if (action.method === "readFile" || action.method === "writeFile") {
      requireMatch(/^\/workspace\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(action.path));
      if (action.method === "readFile") requireMatch(positive(action.maxBytes));
    }
    if (action.method === "exec")
      requireMatch(
        deviceExecTagTime(action.tag) !== null && positive(action.timeoutMs) && action.command,
      );

    if (action.method === "create") {
      await create(action);
      return { state: "accepted" };
    }
    if (action.method === "report") await lookup();
    const state = await inspect();
    if (action.method === "report") return { state: state.state };
    if (action.method === "suspend") {
      if (state.state === "running") await pause();
      return { state: "paused" };
    }
    if (action.method === "resume") {
      const reply = await exchange("POST", `/v2${path}/connect`, {
        timeout: profile.timeout,
        ...(state.state === "paused" && { memory: false }),
      });
      z.object({ sandboxID: z.literal(resourceId), state: z.literal("running") }).parse(reply.body);
      await running();
      requireMatch(
        (await exchange("PUT", `${path}/network`, { allow_internet_access: false, ...policy() }))
          .body === null,
      );
      await network();
      return { state: "running" };
    }
    requireMatch(state.state === "running" && state.envdAccessToken);
    await network();
    const token = await running(state.envdAccessToken);
    if (action.method === "readFile" || action.method === "writeFile") {
      if (action.method === "readFile") {
        await start(token, ["readFile", action.path, String(action.maxBytes)]);
      } else {
        const file = {
          name: "file",
          filename: action.path.slice("/workspace/".length),
          bytes: Buffer.byteLength(action.data),
          data: action.data,
        };
        const result = await exchange(
          "POST",
          "/files",
          [file],
          { path: action.path, username: "user" },
          token,
        );
        z.tuple([z.object({ path: z.literal(action.path) })]).parse(result.body);
      }
    } else if (action.method === "serviceStatus") {
      await start(token, ["service.status", action.service]);
    } else if (action.method === "exec") {
      const pid = await start(
        token,
        ["exec", action.tag, String(action.timeoutMs), action.command],
        true,
        action.secretEnv,
      );
      const input = async (method: "SendInput" | "CloseStdin") => {
        requireMatch((await host.verifyProcess(binding, pid, action.tag, signal)) === true);
        await running(token);
        const result = await exchange(
          "POST",
          `/process.Process/${method}`,
          () => ({
            process: { pid },
            ...(method === "SendInput" && { input: { stdin: action.secureInput?.() } }),
          }),
          {},
          token,
        );
        z.strictObject({}).parse(result.body);
      };
      if (action.secureInput !== undefined) await input("SendInput");
      await input("CloseStdin");
    } else requireMatch(false);
    return { state: "accepted" };
  }
  async function proven(target: StopTarget) {
    attempt.stage = "verifyStop";
    const proof = await host.verifyStop(target, signal);
    await check();
    if (proof === null) return false;
    requireMatch(
      proof.target === target && proof.admissionFenced === true && proof.descendantsExited === true,
    );
    return true;
  }
  async function stop(target: StopTarget): Promise<StopEvidence> {
    const { obligation } = target;
    if (obligation.kind === "shutdown") {
      if ((await inspect()).state === "running") await pause();
      requireMatch(await proven(target));
    } else {
      requireMatch(
        obligation.kind === "kill" &&
          deviceExecTagTime(obligation.tag) !== null &&
          obligation.executionId &&
          obligation.operationId,
      );
      const token = await running();
      attempt.stage = "supervisor";
      const supervisor = await host.supervisor(target, signal);
      requireMatch(supervisor?.target === target);
      const pid = supervisor.pid;
      const startId = supervisor.pid === undefined ? undefined : supervisor.startId;
      await running(token);
      await start(token, ["kill", obligation.tag]);
      // Preserve the supervisor's tree tracking. Escalate only for the original
      // process still confirmed alive after the supervisor stop was requested.
      if (!(await proven(target))) {
        requireMatch(
          pid !== undefined && positive(pid) && typeof startId === "string" && startId.length > 0,
        );
        attempt.stage = "supervisor";
        const current = await host.supervisor(target, signal);
        await check();
        requireMatch(
          current?.target === target &&
            current.pid === pid &&
            current.startId === startId &&
            (await host.verifyProcess(binding, pid, obligation.tag, signal, startId)) === true,
        );
        await running(token);
        const reply = await exchange(
          "POST",
          "/process.Process/SendSignal",
          { process: { pid }, signal: "SIGNAL_SIGKILL" },
          {},
          token,
        );
        z.strictObject({}).parse(reply.body);
        requireMatch(await proven(target));
      }
    }
    return { target, admissionFenced: true, descendantsExited: true };
  }
  return { work, stop };
}

/**
 * A create that E2B definitely refused before any effect (spec §5.1 step 6): an E2B-format 4xx
 * (`{ code, message }` with the same code; never 408 or 429, whose effect is unknown), or a
 * request the endpoint refused before sending it (a changed endpoint, a malformed wire). A reply
 * that cannot be read after the send proves nothing.
 */
function definitelyRefused(error: unknown): boolean {
  if (!(error instanceof E2bEndpointError)) return false;
  if (!error.sent) return true;
  const status = error.status;
  return (
    error.reason === "status" &&
    status !== undefined &&
    status >= 400 &&
    status <= 499 &&
    status !== 408 &&
    status !== 429 &&
    error.e2bFormat === true
  );
}

function pin(host: E2bHost) {
  return {
    ...host,
    route: Object.freeze({ ...host.route }),
    profile: Object.freeze({ ...host.profile }),
  };
}

/** One host invocation authorizes one transition. Prerequisites and follow-up
 * exchanges are mandatory and cannot be selected separately by the child. */
export function e2bTransport(
  source: E2bHost,
  owner: BoundDeviceCall<Method>,
  admitted: E2bAction,
  generation: string,
  localId: string,
): DeviceTransport<Method, Step, Projection> {
  const host = pin(source);
  const action = Object.freeze({
    ...admitted,
    ...(admitted.method === "exec" && pinCredentials(admitted)),
  });
  const { orgId, deviceId, provider, instanceId, generation: allocationId } = owner;
  const { deploymentId, engineId, cleanupCredentialRef } = host.route;
  const binding = Object.freeze({
    orgId,
    deviceId,
    provider,
    allocationId,
    generation,
    deploymentId,
    engineId,
    cleanupCredentialRef,
    resourceId: action.method === "create" ? "" : instanceId,
  });
  let consumed = false;
  return {
    async dispatch(call, step) {
      const attempt: Attempt = { stage: "dispatch" };
      try {
        requireMatch(
          !consumed &&
            call === owner &&
            call.method === action.method &&
            step &&
            Object.getPrototypeOf(step) === Object.prototype &&
            Reflect.ownKeys(step).length === 2 &&
            Object.getOwnPropertyDescriptor(step, "step")?.value === action.method,
        );
        const ids = Object.getOwnPropertyDescriptor(step, "localIds")?.value;
        requireMatch(
          Array.isArray(ids) &&
            Object.getPrototypeOf(ids) === Array.prototype &&
            Reflect.ownKeys(ids).length === ids.length + 1 &&
            (action.method === "create"
              ? ids.length === 0
              : localId &&
                ids.length === 1 &&
                Object.getOwnPropertyDescriptor(ids, "0")?.value === localId),
        );
        consumed = true;
        return await session(host, binding, call, call.signal, attempt).work(action);
      } catch {
        record(host, attempt, owner.signal);
        throw new Error("E2B dispatch failed");
      }
    },
  };
}

export function e2bCleanup(source: E2bHost): StopTransport {
  const host = pin(source);
  return {
    async stop(target, signal, track) {
      const attempt: Attempt = { stage: "check" };
      const linked = linkSignals([signal]);
      const { signal: bounded } = linked;
      let onAbort!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("E2B stop aborted"));
      });

      try {
        const { transport, provider, deviceId, generation, orgId, instanceId } = target;
        requireMatch(transport.kind === "e2b" && instanceId === transport.resourceId);
        const binding = Object.freeze({ ...transport, provider, deviceId, generation, orgId });
        bounded.throwIfAborted();
        linked.deadline(10_000);
        bounded.addEventListener("abort", onAbort);
        const transportSession = session(host, binding, target, bounded, attempt);
        const pending = transportSession.stop(target);
        track?.(pending);
        return await Promise.race([aborted, pending]);
      } catch {
        record(host, attempt, bounded);
        throw new Error("E2B stop unverified");
      } finally {
        bounded.removeEventListener("abort", onAbort);
        linked.dispose();
      }
    },
  };
}
