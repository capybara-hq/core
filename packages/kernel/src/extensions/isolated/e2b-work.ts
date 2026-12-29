import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEVICE_SERVICE_ID_RE,
  FileSystemGoneError,
  OPEN_PUBLIC_DENIED_CIDRS,
  type OperationRules,
  SandboxGoneError,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { E2B_DEVICE_METHODS } from "../../ctx/device-provider-check.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import { type ExecCredentials, resolveEnv } from "../../sandbox/provider-transports/credentials.js";
import { e2bTransport } from "../../sandbox/provider-transports/e2b.js";
import { AGENT_DIGEST, decodeAgentBytes } from "../../sandbox/provider-transports/e2b-agent.js";
import { E2bEndpointError } from "../../sandbox/provider-transports/e2b-endpoint.js";
import { e2bResponseDomain } from "../../sandbox/provider-transports/e2b-profile.js";
import { sandboxNameOf } from "./codecs/device-arguments.js";
import type { DeviceCall } from "./codecs/device-provider.js";
import { type E2bRowDeps, e2bCreateEngine, e2bTimeoutSeconds } from "./device-e2b-host.js";
import { resolveCloudCredentials } from "./device-provider-credentials.js";
import type { ReviewedE2bConfig } from "./e2b-config.js";
import { E2bTemplatePinError, e2bInstance } from "./e2b-lifecycle.js";
import { checkViewer, serviceWork } from "./e2b-services.js";
import { IsolatedRpcError } from "./rpc-frame.js";

function refuse(): never {
  throw new IsolatedRpcError("refused");
}
type VM = NonNullable<Awaited<ReturnType<typeof e2bInstance>>>;
const ipv6 = ["fc00::/7", "fe80::/10", "::1/128"];
export function policy(rules: OperationRules, allowlist: boolean) {
  if (rules.outsideSandbox || rules.privateHosts.length) refuse();
  if (rules.publicNetwork === "open")
    return {
      allow_internet_access: true,
      denyOut: [
        ...OPEN_PUBLIC_DENIED_CIDRS.filter((s) => !s.includes(":") && s !== "0.0.0.0/8"),
        ...ipv6,
      ],
    };
  const hosts = [...rules.publicNetwork.allowlist].sort();
  if (!hosts.length) return { allow_internet_access: false };
  if (!allowlist) refuse();
  return {
    allow_internet_access: false,
    allowOut: hosts,
    denyOut: ["0.0.0.0/0", ...ipv6],
    dnsServers: ["8.8.8.8"],
  };
}

export async function verifiedKill(vm: Pick<VM, "agent">, tags: readonly string[]) {
  const receipt = z
    .object({ stopped: z.array(z.string()), killed: z.array(z.string()) })
    .parse(await vm.agent("kill", { tags }, [...tags]));
  const expected = new Set(tags);
  if (
    expected.size !== tags.length ||
    receipt.stopped.length !== expected.size ||
    new Set(receipt.stopped).size !== expected.size ||
    new Set(receipt.killed).size !== receipt.killed.length ||
    [...receipt.stopped, ...receipt.killed].some((t) => !expected.has(t))
  )
    refuse();
  return receipt;
}
const version = z.object({ contract: z.literal(2), treeSha256: z.literal(AGENT_DIGEST) });
async function killAll(vm: VM) {
  z.object({ matched: z.int().nonnegative(), remaining: z.literal(0) }).parse(
    await vm.agent("kill.all"),
  );
}
async function tail(vm: VM, tag: string, offset: number, maxBytes: number) {
  const reply = z
    .object({
      chunks: z.array(z.object({ stream: z.enum(["stdout", "stderr"]), text: z.string() })),
      next: z
        .int()
        .min(offset)
        .max(offset + maxBytes),
      truncated: z.boolean(),
      done: z.boolean(),
    })
    .parse(await vm.agent("tail", { offset, maxBytes }, [tag]));
  const text = { stdout: "", stderr: "" };
  for (const c of reply.chunks) text[c.stream] += c.text;
  return { ...text, nextByte: reply.next, truncated: reply.truncated, done: reply.done };
}
async function runExecWork(
  vm: VM,
  call: Extract<DeviceCall, { method: "exec" | "startBackground" }>,
  credentials: ExecCredentials,
  launched: () => Promise<void>,
  wait: (ms: number) => Promise<void>,
) {
  const { command, cwd, env, timeoutMs, maxOutputBytes, tag, background } = call.args.req;
  const stdin = credentials.secureInput?.();
  const started = z.object({ accepted: z.literal(true), startedAt: z.string() }).parse(
    await vm.agent(
      call.method === "exec" ? "exec" : "background.start",
      {
        command,
        cwd: cwd ?? "/workspace",
        env: { ...env, ...resolveEnv(credentials.secretEnv) },
        timeoutMs,
        maxOutputBytes,
        runAs: "sandbox",
        ...(stdin !== undefined && { stdin: Buffer.from(stdin).toString("base64") }),
        ...(background && { background }),
      },
      [tag],
    ),
  );
  if (call.method === "startBackground") return { startedAt: started.startedAt };
  await launched();
  let stdout = "",
    stderr = "",
    offset = 0,
    truncated = false;
  let backoff = 250;
  for (;;) {
    const next = await tail(vm, tag, offset, 65536);
    if (next.nextByte > maxOutputBytes) refuse();
    stdout += next.stdout;
    stderr += next.stderr;
    const progress = next.nextByte > offset;
    offset = next.nextByte;
    truncated ||= next.truncated;
    if (next.done) break;
    if (progress) backoff = 250;
    else {
      await wait(backoff);
      backoff = Math.min(backoff * 2, 5000);
    }
  }
  const status = z
    .object({
      state: z.literal("exited"),
      exitCode: z.int().nullable(),
      timedOut: z.boolean().optional(),
    })
    .parse(await vm.agent("status", {}, [tag]));
  return {
    stdout,
    stderr,
    truncated,
    exitCode: status.exitCode,
    timedOut: status.timedOut ?? false,
  };
}

async function work(
  vm: VM,
  call: DeviceCall,
  credentials: ExecCredentials,
  launched: () => Promise<void>,
  wait: (ms: number) => Promise<void>,
) {
  switch (call.method) {
    case "create":
      return { id: vm.id };
    case "resume":
      return "resumed";
    case "stat":
      return vm.agent("file.stat", { path: call.args.path });
    case "list":
      return vm.agent("list", { path: call.args.path, limit: call.args.limit });
    case "scan":
      return vm.agent("scan", { path: call.args.base });
    case "readFile": {
      const { path, maxBytes } = call.args;
      const r = z
        .object({ bytes: z.string().nullable(), truncated: z.boolean().optional() })
        .parse(await vm.agent("file.read", { path, maxBytes }));
      return r.bytes === null
        ? null
        : { data: Uint8Array.from(decodeAgentBytes(r.bytes)), truncated: r.truncated };
    }
    case "writeFile": {
      const { path, bytes, rules } = call.args;
      if (
        rules.writeRoots !== "instance" &&
        !rules.writeRoots.some((root) => path.startsWith(`${root}/`))
      )
        refuse();
      const staging = randomUUID();
      await vm.upload(staging, bytes);
      await vm.agent("file.commit", { target: path }, [staging]);
      return null;
    }
    case "backgroundStatus":
      return vm.agent("status", {}, [call.args.tag]);
    case "backgroundTail": {
      const { tag, fromByte, maxBytes } = call.args;
      const { done, ...result } = await tail(vm, tag, fromByte, maxBytes);
      return result;
    }
    case "exec":
    case "startBackground":
      return runExecWork(vm, call, credentials, launched, wait);
    default:
      refuse();
  }
}

function serviceNameOf(call: DeviceCall): string | undefined {
  if (call.method === "ensureService") return call.args.spec.name;
  if (call.method === "openStream") return call.args.target.service;
  if (
    call.method === "serviceRequest" ||
    call.method === "stopService" ||
    call.method === "serviceStatus"
  )
    return call.args.name;
  return undefined;
}

function rulesOf(call: DeviceCall) {
  if (call.method === "exec" || call.method === "startBackground") return call.args.req.rules;
  if ("rules" in call.args) return call.args.rules;
  return undefined;
}

function fenceTokenOf(call: DeviceCall): number | undefined {
  if (call.method === "create") return call.args.fence.token;
  if ("h" in call.args) return call.args.h.networkFence?.token;
  return undefined;
}

function nextNetworkPolicy(
  desired: ReturnType<typeof policy> | undefined,
  boot: boolean,
  prefix: string,
  previous: string | null,
): string | null {
  if (desired) return prefix + JSON.stringify(desired);
  if (boot) return `${prefix}closed`;
  return previous;
}

async function dispatchKill(
  vm: VM,
  bound: BoundDeviceCall,
  backend: NonNullable<E2bRowDeps["create"]>,
  tags: readonly string[],
) {
  await backend.stopTags(bound, tags);
  if ((await vm.inspect()).state === "paused") return { stopped: [], killed: [] };
  const reservation = await backend.reserveNetwork(bound, null);
  vm.setWriter(reservation.writer);
  let currentPolicy = reservation.previous;
  try {
    if (!currentPolicy?.startsWith(vm.readyPrefix)) refuse();
    if (!version.safeParse(await vm.agent("version")).success) {
      currentPolicy = null;
      await backend.guardVerification(bound, reservation.writer);
      refuse();
    }
    return await verifiedKill(vm, tags);
  } finally {
    await backend.publishNetwork(bound, reservation.writer, currentPolicy);
  }
}

async function dispatchPause(
  vm: VM,
  bound: BoundDeviceCall,
  backend: NonNullable<E2bRowDeps["create"]>,
  call: Extract<DeviceCall, { method: "destroyByName" | "destroy" | "suspend" }>,
) {
  const fence = call.method === "suspend" ? null : (call.args.fence?.token ?? null);
  const reservation = await backend.reserveNetwork(bound, fence);
  vm.setWriter(reservation.writer);
  try {
    const closed = `closed:${bound.generation}`;
    const proven = (await vm.pause()) || reservation.previous === closed;
    await backend.publishNetwork(bound, reservation.writer, proven ? closed : null);
  } catch (error) {
    await backend.publishNetwork(bound, reservation.writer, null);
    throw error;
  }
  return null;
}

const INCARNATION_SCHEMA = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

async function bootE2bSandbox(
  vm: VM,
  bound: BoundDeviceCall,
  backend: NonNullable<E2bRowDeps["create"]>,
  writer: string,
  state: Awaited<ReturnType<VM["inspect"]>>,
  timeout: number,
  previous: string | null,
  ready: string,
): Promise<{ incarnation: string; settledAt: number }> {
  await backend.guardVerification(bound, writer);
  const result = await vm.api("POST", `/v2${vm.path}/connect`, {
    timeout,
    ...(state.state === "paused" && { memory: false }),
  });
  // Paused policy updates are unverified. Close before inspecting or running
  // anything, even if the connect reply cannot be decoded as a sandbox.
  await vm.network({ allow_internet_access: false });
  const connected = z
    .object({
      sandboxID: z.literal(vm.id),
      domain: e2bResponseDomain(state.domain),
      envdAccessToken: z.string().min(1),
    })
    .parse(result);
  if ((await vm.inspect()).envdAccessToken !== connected.envdAccessToken) refuse();
  const settledAt = Date.now();
  const settled = z
    .object({ incarnation: INCARNATION_SCHEMA, swept: z.int().nonnegative() })
    .parse(await vm.agent("settle", { now: settledAt, live: [] }));
  if (settled.swept && (state.state === "paused" || !previous?.startsWith(ready))) refuse();
  z.object({ hardened: z.literal(true), incarnation: z.literal(settled.incarnation) }).parse(
    await vm.agent("harden"),
  );
  return { incarnation: settled.incarnation, settledAt };
}

function validateE2bCall(bound: BoundDeviceCall, call: DeviceCall): string | undefined {
  if (bound.method !== call.method || bound.provider !== "device-e2b") refuse();
  if (call.method === "report" || !E2B_DEVICE_METHODS.some((method) => method === call.method))
    refuse();
  const name = sandboxNameOf(call);
  if (name !== undefined && name !== `cap-device-${bound.deviceId}`) refuse();
  const service = serviceNameOf(call);
  if (service !== undefined && !DEVICE_SERVICE_ID_RE.test(service)) refuse();
  if (
    call.method === "ensureService" &&
    (call.args.spec.host || call.args.placement || call.args.rules.writeRoots !== "instance")
  )
    refuse();
  if (call.method === "serviceRequest" && (call.args.route || call.args.admission)) refuse();
  if (call.method === "openStream") checkViewer(bound, call.args.target.service);
  return service;
}

async function dispatchCreateFileSystem(
  deps: E2bRowDeps,
  bound: BoundDeviceCall,
  config: ReviewedE2bConfig,
  backend: NonNullable<E2bRowDeps["create"]>,
  attempt: () => void,
) {
  // The internal create ticket names the E2B API operation, not an SDK instance attach.
  const owner = { ...bound, method: "create" as const };
  const engine = await e2bCreateEngine(deps, owner, config);
  const auth = await resolveCloudCredentials(bound, engine, backend.store);
  if (auth.kind !== "device-e2b") refuse();
  const host = { ...engine.host, db: backend.store.db, route: { ...engine.host.route, ...auth } };
  attempt();
  await e2bTransport(host, owner, engine.work, engine.generation, "").dispatch(owner, {
    step: "create",
    localIds: [],
  });
  const vm = (await e2bInstance(deps, bound, attempt)) ?? refuse();
  return { id: vm.id };
}

function handleE2bNotFound(
  error: unknown,
  call: DeviceCall,
  pause: boolean,
  remove: boolean,
): unknown {
  if (!(error instanceof E2bEndpointError && error.status === 404 && error.e2bFormat)) throw error;
  if (pause || remove) return null;
  if (call.method === "resume") return "gone";
  if (call.method === "create") throw new FileSystemGoneError("E2B file system is gone");
  throw new SandboxGoneError("E2B sandbox is gone");
}

async function settleAndApplyNetwork(
  vm: VM,
  bound: BoundDeviceCall,
  backend: NonNullable<E2bRowDeps["create"]>,
  writer: string,
  settledAt: number | undefined,
  desired: ReturnType<typeof policy> | undefined,
  boot: boolean,
  ready: string,
  incarnation: string | undefined,
  previous: string | null,
  uncertain: boolean,
): Promise<{ next: string | null; parsedIncarnation: string }> {
  if (settledAt !== undefined) {
    const stops = await backend.settleTags(bound, writer, settledAt);
    for (let i = 0; i < stops.length; i += 1000) await verifiedKill(vm, stops.slice(i, i + 1000));
  }
  const parsedIncarnation = INCARNATION_SCHEMA.parse(incarnation);
  const prefix = `${ready + parsedIncarnation}:`;
  const next = nextNetworkPolicy(desired, boot, prefix, previous);
  if (desired && (boot || previous !== next)) {
    const changing = uncertain || (previous?.startsWith(ready) && previous !== next);
    if (changing) await killAll(vm);
    await vm.network(desired);
    if (changing) await killAll(vm);
  }
  return { next, parsedIncarnation };
}

async function runReservedE2bWork(
  vm: VM,
  deps: E2bRowDeps,
  bound: BoundDeviceCall,
  call: DeviceCall,
  config: ReviewedE2bConfig,
  backend: NonNullable<E2bRowDeps["create"]>,
  credentials: ExecCredentials,
  service: string | undefined,
  desired: ReturnType<typeof policy> | undefined,
  timeout: number,
  reservation: Awaited<ReturnType<NonNullable<E2bRowDeps["create"]>["reserveNetwork"]>>,
): Promise<unknown> {
  const { writer, previous, uncertain, blocked } = reservation;
  vm.setWriter(writer);
  let released = false;
  let confirmed: string | null = null;
  try {
    const state = await vm.inspect().catch((error) => {
      // A rejected initial inspection made no network change. Preserve the
      // verified incarnation so a subsequent kill can still stop its tags.
      if (error instanceof E2bTemplatePinError) confirmed = previous;
      throw error;
    });
    const boot = call.method === "create" || call.method === "resume";
    const ready = vm.readyPrefix;
    if (state.state === "running" && blocked === bound.generation) refuse();
    if (!boot && (state.state !== "running" || !previous?.startsWith(ready))) refuse();
    let incarnation = previous?.slice(ready.length).split(":")[0];
    let settledAt: number | undefined;
    if (boot) {
      ({ incarnation, settledAt } = await bootE2bSandbox(
        vm,
        bound,
        backend,
        writer,
        state,
        timeout,
        previous,
        ready,
      ));
    } else {
      // No change to the verified policy or fence on transient wire errors.
      confirmed = previous;
      const isCommand = call.method === "exec" || call.method === "startBackground";
      const refresh = e2bTimeoutSeconds(deps, config, isCommand ? call.args.req.timeoutMs : 0);
      if ((await vm.api("POST", `${vm.path}/timeout`, { timeout: refresh })) !== null) refuse();
    }
    if (!version.safeParse(await vm.agent("version")).success) {
      confirmed = null;
      if (!boot) await backend.guardVerification(bound, writer);
      refuse();
    }
    confirmed = null;
    const { next, parsedIncarnation } = await settleAndApplyNetwork(
      vm,
      bound,
      backend,
      writer,
      settledAt,
      desired,
      boot,
      ready,
      incarnation,
      previous,
      uncertain,
    );
    // A work error after verification does not invalidate the confirmed network.
    confirmed = next;
    // Keep ownership through launch. Tailing an accepted command must not block narrowing.
    const release = async () => {
      await backend.publishNetwork(bound, writer, next);
      released = true;
      vm.setWriter();
    };
    if (call.method === "exec" || call.method === "startBackground") {
      await backend.admitTag(bound, call.args.req.tag);
    }
    if (service !== undefined) vm.pinService(parsedIncarnation, timeout);
    // Let narrowing proceed while a request waits on its service.
    if (call.method === "serviceRequest") await release();
    const result =
      service !== undefined
        ? await serviceWork(vm, bound, backend, writer, call)
        : await work(
            vm,
            call,
            credentials,
            release,
            (ms) =>
              deps.waitForOutput?.(ms, bound.signal) ??
              delay(ms, undefined, { signal: bound.signal }),
          );
    if (!released) await release();
    return result;
  } catch (error) {
    if (!released) await backend.publishNetwork(bound, writer, confirmed, confirmed !== previous);
    throw error;
  }
}

async function dispatchVmOperation(
  vm: VM,
  deps: E2bRowDeps,
  bound: BoundDeviceCall,
  call: DeviceCall,
  config: ReviewedE2bConfig,
  backend: NonNullable<E2bRowDeps["create"]>,
  credentials: ExecCredentials,
  service: string | undefined,
  remove: boolean,
): Promise<unknown> {
  if (call.method === "kill") return await dispatchKill(vm, bound, backend, call.args.tags);
  if (remove) {
    await vm.inspect();
    if ((await vm.api("DELETE", vm.path)) !== null) refuse();
    return null;
  }
  if (call.method === "destroyByName" || call.method === "destroy" || call.method === "suspend") {
    return await dispatchPause(vm, bound, backend, call);
  }
  if (call.method !== "stopService") await vm.verifyWorkTemplate();
  const timeout = e2bTimeoutSeconds(deps, config);
  const command = call.method === "exec" || call.method === "startBackground";
  const rules = rulesOf(call);
  if (command && rules?.writeRoots !== "instance") refuse();
  const desired = rules ? policy(rules, config.domainAllowlist) : undefined;
  const token = fenceTokenOf(call);
  if (desired && token === undefined) refuse();
  const reservation = await backend.reserveNetwork(bound, desired ? (token as number) : null);
  return await runReservedE2bWork(
    vm,
    deps,
    bound,
    call,
    config,
    backend,
    credentials,
    service,
    desired,
    timeout,
    reservation,
  );
}

export async function e2bDispatch(
  deps: E2bRowDeps,
  bound: BoundDeviceCall,
  call: DeviceCall,
  config: ReviewedE2bConfig,
  attempt: () => void,
  credentials: ExecCredentials,
): Promise<unknown> {
  const backend = deps.create ?? refuse();
  const service = validateE2bCall(bound, call);
  if (call.method === "createFileSystem") {
    return dispatchCreateFileSystem(deps, bound, config, backend, attempt);
  }
  const vm = await e2bInstance(deps, bound, attempt);
  const pause =
    call.method === "destroyByName" || call.method === "destroy" || call.method === "suspend";
  const remove = call.method === "destroyFileSystem" || call.method === "destroyFileSystemByName";
  if (!vm) {
    if (pause || remove) return null;
    refuse();
  }
  const args = call.args;
  if (
    ("h" in args && args.h.id !== vm.id) ||
    ("fileSystem" in args && args.fileSystem.id !== vm.id)
  )
    refuse();
  try {
    return await dispatchVmOperation(
      vm,
      deps,
      bound,
      call,
      config,
      backend,
      credentials,
      service,
      remove,
    );
  } catch (error) {
    return handleE2bNotFound(error, call, pause, remove);
  }
}
