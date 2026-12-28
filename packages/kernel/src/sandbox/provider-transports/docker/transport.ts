import {
  DEVICE_BACKGROUND_TAIL_MAX_BYTES,
  type ExecStatus,
  SandboxGoneError,
  StaleFenceError,
} from "@capybara-hq/plugin-sdk";
import type { BoundDeviceCall } from "../../provider-dispatch.js";
import type { DeviceTransport } from "../contracts.js";
import type { ExecCredentials } from "../credentials.js";
import {
  checkContainer,
  dockerContainerBody,
  stopProfile,
  validate,
  volumeLabels,
} from "./container-profile.js";
import {
  ensureNetwork,
  prepareCommand,
  publishedProxy,
  publishNetwork,
  removeNetwork,
} from "./egress.js";
import { empty, exactKeys, isGone, pause, record, requireProof } from "./protocol.js";
import { type DockerSession, session } from "./session.js";
import {
  DOCKER_ID,
  type DockerNames,
  type DockerNetwork,
  type DockerProfile,
  type DockerRoute,
  type DockerValue,
  type DockerWork,
  dockerNames,
  EXEC_SETTLE_MS,
  FENCE,
  FILE_SYSTEM_METHODS,
  type Method,
  POLL_FIRST_MS,
  POLL_MAX_MS,
  type Step,
  VOLUME_ROLES,
} from "./types.js";
import {
  acceptedValue,
  checkWork,
  exactStep,
  fileFrame,
  fileValue,
  killValue,
  networkOf,
  pulled,
  statusValue,
  tailValue,
} from "./work.js";

interface DispatchContext {
  route: DockerRoute;
  p: DockerProfile;
  call: BoundDeviceCall<Method>;
  s: DockerSession;
  names: DockerNames;
  signal: AbortSignal;
  credentials: ExecCredentials;
  skillsSync: true | undefined;
  bind: (allocation: string, id: string) => Promise<void>;
}

function expectedInstanceId(op: DockerWork, p: DockerProfile, names: DockerNames, fs: boolean) {
  if (fs) return names.fileSystem;
  if (op.method === "create" || op.method === "destroyByName") return names.container;
  return p.identity.resourceId;
}

/** The running instance for work: a paused one is started first (SDK auto-start). */
async function ensureRunning({ s, p, names }: DispatchContext): Promise<void> {
  const info = await s.inspect();
  if (!info) throw new SandboxGoneError("The device's instance is gone.");
  const state = checkContainer(info, p);
  if (state === "running") return;
  // The route starts only a container it created; a stopped one is replaced by the kernel.
  if (state !== "paused") throw new SandboxGoneError("The device's instance is not running.");
  requireProof((await s.request("POST", `containers/${names.container}/unpause`)) === null);
  const after = await s.inspect();
  requireProof(after && checkContainer(after, p) === "running");
}

/** The instance's labels before a removal: ours, and not fenced past this call. */
function checkRemovable(
  { p, names }: DispatchContext,
  info: Record<string, unknown>,
  fence: string | null,
  id?: string,
) {
  const i = p.identity;
  const labels = record(record(info.Config).Labels);
  requireProof(
    info.Name === `/${names.container}` &&
      labels.owner === "kernel" &&
      labels.device === `cap-device-${i.deviceId}` &&
      labels.role === "instance" &&
      labels.binding === i.allocationId &&
      labels.generation === i.generation &&
      typeof labels.fence === "string" &&
      FENCE.test(labels.fence) &&
      (id === undefined || info.Id === id),
  );
  if (fence !== null && Number(labels.fence) > Number(fence))
    throw new StaleFenceError("A newer holder owns this instance.", {
      current: Number(labels.fence),
    });
}

/**
 * After a started instance's prepare refused: remove it in the same dispatch, so no method
 * ever works against an agent that was not settled, hardened and proven (#2312 C4a review).
 * The prepare's refusal is what the caller sees; a removal that cannot be sent leaves the
 * name to the kernel's owed destroy, and the agent refuses hardened verbs meanwhile.
 */
async function prepareOrRemove({ s, route, names }: DispatchContext, live: readonly string[]) {
  let incarnation: string;
  try {
    incarnation = await s.prepare(live);
  } catch (error) {
    try {
      const path = `containers/${names.container}`;
      requireProof((await s.request("DELETE", path, { force: "true", v: "false" })) === null);
      requireProof(isGone(await s.request("GET", `${path}/json`)));
    } catch {
      // The refusal above stands either way.
    }
    throw error;
  }
  // Losing the kernel fence or database after a proven prepare is not an
  // agent failure. Preserve the instance and its outstanding service stops.
  await route.verifiedIncarnation?.(incarnation);
}

async function removeContainer(ctx: DispatchContext, fence: string | null, id?: string) {
  const info = await ctx.s.inspect();
  if (!info) return;
  checkRemovable(ctx, info, fence, id);
  const path = `containers/${ctx.names.container}`;
  requireProof((await ctx.s.request("DELETE", path, { force: "true", v: "false" })) === null);
  requireProof(isGone(await ctx.s.request("GET", `${path}/json`)));
}

/** Whether the instance runs now, without starting it (status, tail and kill never do). */
async function isInstanceLive({ s, p }: DispatchContext, method: Method): Promise<boolean> {
  const info = await s.inspect();
  if (!info) throw new SandboxGoneError("The device's instance is gone.");
  return checkContainer(info, method === "kill" ? stopProfile(info, p) : p) === "running";
}

/** The whole retained output of a command that ended, window by window. */
async function collectCommandOutput(s: DockerSession, tag: string, maxOutputBytes: number) {
  const out = { stdout: "", stderr: "", truncated: false };
  let offset = 0;
  for (;;) {
    const w = tailValue(
      await s.agent("tail", { offset, maxBytes: DEVICE_BACKGROUND_TAIL_MAX_BYTES }, [tag]),
      offset,
      DEVICE_BACKGROUND_TAIL_MAX_BYTES,
    );
    out.stdout += w.stdout;
    out.stderr += w.stderr;
    out.truncated ||= w.truncated;
    if (w.next === offset) {
      requireProof(w.done, "The command's output is still being written.");
      return out;
    }
    offset = w.next;
    // The agent holds the output to maxOutputBytes; more is never read.
    if (offset >= maxOutputBytes) return { ...out, truncated: out.truncated || !w.done };
  }
}

async function pullMissingImages(
  { s, p, route }: DispatchContext,
  method: Method,
  isReady: () => boolean,
) {
  // The route sends only the pinned images' pulls while either is missing (C3): they come
  // first, whatever the method, except a kill: an owed stop never waits on a registry.
  await s.guard();
  if (!isReady() && method !== "kill") {
    for (const image of [p.image, p.egressImage])
      pulled(
        await s.request("POST", "images/create", { fromImage: image }, undefined, () =>
          route.secret("registryAuth"),
        ),
        image,
      );
    requireProof(isReady(), "The pinned images are still missing after their pull.");
  }
}

async function createFileSystem({ s, p, names, bind }: DispatchContext): Promise<DockerValue> {
  for (const role of VOLUME_ROLES) {
    const created = await s.request("POST", "volumes/create", {}, () => ({
      Name: names.volumes[role],
      Labels: volumeLabels(p, role),
      Driver: p.volumeDriver ?? "local",
      ...(p.volumeDriver !== undefined && {
        DriverOpts: { size: `${p.fileSystem.diskMb ?? p.diskMb}M` },
      }),
    }));
    // Docker answers an existing volume of the name as it is: only ours passes.
    s.verifyVolume(role, created);
  }
  await s.volumes();
  await bind(p.fileSystem.allocationId, names.fileSystem);
  return { name: names.fileSystem };
}

async function destroyFileSystem({ s, names }: DispatchContext): Promise<DockerValue> {
  for (const role of VOLUME_ROLES) {
    const path = `volumes/${names.volumes[role]}`;
    const value = await s.request("GET", path);
    if (isGone(value)) continue;
    s.verifyVolume(role, value);
    requireProof((await s.request("DELETE", path)) === null);
    requireProof(isGone(await s.request("GET", path)));
  }
  return null;
}

async function createInstance(
  ctx: DispatchContext,
  op: Extract<DockerWork, { method: "create" }>,
): Promise<DockerValue> {
  const { s, p, call, names, bind } = ctx;
  const image = record(await s.request("GET", `images/${p.image}/json`));
  const config = record(image.Config);
  requireProof(
    Array.isArray(image.RepoDigests) &&
      image.RepoDigests.includes(p.image) &&
      empty(config.Entrypoint) &&
      empty(config.Volumes),
  );
  await s.volumes();
  requireProof(!(await s.inspect()), "An instance already exists under this name.");
  // The network first: the instance's first process finds only the call's rules.
  await publishNetwork(s, p, call, networkOf(op, p) as DockerNetwork);
  await ensureNetwork(s, p, names.network, true);
  const created = exactKeys(
    await s.request("POST", "containers/create", { name: names.container }, () =>
      dockerContainerBody(p),
    ),
    ["Id", "Warnings"],
  );
  const resourceId = created.Id;
  requireProof(typeof resourceId === "string" && DOCKER_ID.test(resourceId));
  requireProof(created.Warnings === null || Array.isArray(created.Warnings));
  await bind(p.identity.allocationId, resourceId);
  p.identity = { ...p.identity, resourceId };
  const info = await s.inspect();
  requireProof(info && checkContainer(info, p) === "created");
  // A volume removed between the check and the create comes back empty and unlabelled.
  await s.volumes();
  requireProof((await s.request("POST", `containers/${names.container}/start`)) === null);
  const started = await s.inspect();
  requireProof(started && checkContainer(started, p) === "running");
  await prepareOrRemove(ctx, []);
  return { resourceId };
}

async function resumeInstance(
  ctx: DispatchContext,
  op: Extract<DockerWork, { method: "resume" }>,
): Promise<DockerValue> {
  const { s, p, call, names } = ctx;
  const info = await s.inspect();
  if (!info) return "gone";
  const state = checkContainer(info, p);
  // A stopped container is only started by the route that created it (C3): replaced.
  if (state === "created" || state === "exited") return "gone";
  // Before an unpause: a resumed process finds only the call's rules.
  await publishNetwork(s, p, call, op);
  if (state === "paused") {
    requireProof((await s.request("POST", `containers/${names.container}/unpause`)) === null);
    const after = await s.inspect();
    requireProof(after && checkContainer(after, p) === "running");
  }
  await prepareOrRemove(ctx, op.live);
  return "resumed";
}

async function suspendInstance({ s, p, names }: DispatchContext): Promise<DockerValue> {
  const info = await s.inspect();
  if (!info) return null;
  const existing = stopProfile(info, p);
  if (checkContainer(info, existing) !== "running") return null;
  requireProof((await s.request("POST", `containers/${names.container}/pause`)) === null);
  const after = await s.inspect();
  requireProof(after && checkContainer(after, existing) === "paused");
  return null;
}

async function destroyInstance(
  ctx: DispatchContext,
  fence: string | null,
  id?: string,
): Promise<DockerValue> {
  // The network goes with the instance (its fence's high-water mark too: the kernel's
  // generation fences across a replacement).
  await publishedProxy(ctx.s, ctx.p, fence);
  await removeContainer(ctx, fence, id);
  await removeNetwork(ctx.s, ctx.p, fence);
  return null;
}

async function execForeground(
  ctx: DispatchContext,
  op: Extract<DockerWork, { method: "exec" }>,
): Promise<DockerValue> {
  const { s, p, call, signal, credentials } = ctx;
  const fields = await prepareCommand(s, p, call, op, credentials);
  await ensureRunning(ctx);
  const tag = op.req.tag;
  // A repeated tag (a retry after a lost reply) answers the first start: followed alike.
  acceptedValue(await s.agent("exec", fields, [tag]));
  const limit = performance.now() + op.req.timeoutMs + EXEC_SETTLE_MS;
  let status: ExecStatus;
  for (let wait = POLL_FIRST_MS; ; wait = Math.min(2 * wait, POLL_MAX_MS)) {
    status = statusValue(await s.agent("status", {}, [tag]));
    if (status.state === "exited") break;
    requireProof(status.state === "running", "The command's record is missing.");
    requireProof(performance.now() < limit, "The command did not end within its time limit.");
    await pause(wait, signal);
  }
  const out = await collectCommandOutput(s, tag, op.req.maxOutputBytes);
  return {
    exitCode: status.exitCode ?? null,
    timedOut: status.timedOut === true,
    stdout: out.stdout,
    stderr: out.stderr,
    truncated: out.truncated,
  };
}

async function startBackgroundCommand(
  ctx: DispatchContext,
  op: Extract<DockerWork, { method: "startBackground" }>,
): Promise<DockerValue> {
  const { s, p, call, credentials } = ctx;
  const fields = await prepareCommand(s, p, call, op, credentials);
  await ensureRunning(ctx);
  const tag = op.req.tag;
  const started = acceptedValue(await s.agent("background.start", fields, [tag]));
  return { startedAt: started.startedAt };
}

async function backgroundStatus(
  ctx: DispatchContext,
  op: Extract<DockerWork, { method: "backgroundStatus" }>,
): Promise<DockerValue> {
  // Not running: nothing runs in it; the outcome is unknown and never rerun (SDK).
  if (!(await isInstanceLive(ctx, op.method))) return { state: "exited", exitCode: null };
  return statusValue(await ctx.s.agent("status", {}, [op.tag]));
}

async function backgroundTail(
  ctx: DispatchContext,
  op: Extract<DockerWork, { method: "backgroundTail" }>,
): Promise<DockerValue> {
  if (!(await isInstanceLive(ctx, op.method)))
    return { stdout: "", stderr: "", nextByte: op.fromByte, truncated: false };
  const w = tailValue(
    await ctx.s.agent("tail", { offset: op.fromByte, maxBytes: op.maxBytes }, [op.tag]),
    op.fromByte,
    op.maxBytes,
  );
  return { stdout: w.stdout, stderr: w.stderr, nextByte: w.next, truncated: w.truncated };
}

async function killCommands(
  ctx: DispatchContext,
  op: Extract<DockerWork, { method: "kill" }>,
): Promise<DockerValue> {
  // A paused or stopped instance runs nothing now: no tag is acknowledged, the kill stays
  // owed (a resume's settle keeps only the live tags).
  if (!(await isInstanceLive(ctx, op.method))) return { killed: [], stopped: [] };
  return killValue(await ctx.s.agent("kill", { tags: [...op.tags] }, op.tags), op.tags);
}

async function runFileOperation(ctx: DispatchContext, op: DockerWork): Promise<DockerValue> {
  const { s, p, call, skillsSync } = ctx;
  const network = networkOf(op, p);
  if (network) await publishNetwork(s, p, call, network);
  await ensureRunning(ctx);
  const [sub, fields] = fileFrame(op, skillsSync);
  return fileValue(op, await s.agent(sub, fields));
}

function dispatchWork(ctx: DispatchContext, op: DockerWork): Promise<DockerValue> {
  switch (op.method) {
    case "createFileSystem":
      return createFileSystem(ctx);
    case "destroyFileSystem":
    case "destroyFileSystemByName":
      return destroyFileSystem(ctx);
    case "create":
      return createInstance(ctx, op);
    case "resume":
      return resumeInstance(ctx, op);
    case "suspend":
      return suspendInstance(ctx);
    case "destroy":
      return destroyInstance(ctx, op.fence, ctx.p.identity.resourceId);
    case "destroyByName":
      return destroyInstance(ctx, op.fence);
    case "exec":
      return execForeground(ctx, op);
    case "startBackground":
      return startBackgroundCommand(ctx, op);
    case "backgroundStatus":
      return backgroundStatus(ctx, op);
    case "backgroundTail":
      return backgroundTail(ctx, op);
    case "kill":
      return killCommands(ctx, op);
    default:
      return runFileOperation(ctx, op);
  }
}

/** A single host-authorized transition consumes its reference synchronously.
 * All intermediate engine steps are private to the transition. */
export function dockerTransport(
  host: DockerRoute,
  profile: DockerProfile,
  bound: BoundDeviceCall<Method>,
  work: DockerWork,
  localId: string,
  skillsSync?: true,
): DeviceTransport<Method, Step, { value: DockerValue }> {
  const route = { ...host };
  const p = structuredClone(profile);
  // Keep the host's pinned command input functions apart from cloned work.
  // Only command preflight reads them.
  const { secretEnv, secureInput, ...fields } = work as DockerWork & ExecCredentials;
  const credentials: ExecCredentials = {
    ...(secretEnv !== undefined && { secretEnv }),
    ...(secureInput !== undefined && { secureInput }),
  };
  const op = structuredClone(fields) as DockerWork;
  const i = p.identity;
  let used = false;
  return {
    async dispatch(call, step) {
      requireProof(!used && bound === call && op.method === call.method);
      exactStep(step, op.method, localId);
      used = true;
      const fs = FILE_SYSTEM_METHODS.has(op.method);
      validate(route, p, fs);
      checkWork(op, p, credentials, skillsSync);
      const names = dockerNames(i.deviceId, i.generation);
      requireProof(
        call.orgId === i.orgId &&
          call.deviceId === i.deviceId &&
          call.provider === i.provider &&
          call.generation === (fs ? p.fileSystem.allocationId : i.allocationId) &&
          // The ledger binds the file system to its name and the instance to its Docker ID; a
          // create has no ID yet and names its container.
          call.instanceId === expectedInstanceId(op, p, names, fs),
      );
      const { signal } = call;
      let ready = false;
      async function attested() {
        const proof = await route.attest(signal);
        requireProof(
          proof &&
            proof.engineId === route.engineId &&
            proof.deploymentId === route.deploymentId &&
            proof.origin === route.origin &&
            proof.image === p.image &&
            proof.runtime === p.runtime &&
            typeof proof.imagesReady === "boolean",
        );
        ready = proof.imagesReady;
      }
      async function check() {
        await attested();
        await call.check();
        requireProof(performance.now() < call.parentDeadline);
      }
      const s = session(route, p, check, signal, attested);
      async function bind(allocation: string, id: string) {
        await s.guard();
        requireProof((await route.bind(allocation, id, signal)) === true);
        await s.guard();
      }
      const ctx: DispatchContext = {
        route,
        p,
        call,
        s,
        names,
        signal,
        credentials,
        skillsSync,
        bind,
      };
      await pullMissingImages(ctx, op.method, () => ready);
      return { value: await dispatchWork(ctx, op) };
    },
  };
}
