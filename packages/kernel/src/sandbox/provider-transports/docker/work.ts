import {
  DEVICE_BACKGROUND_TAIL_MAX_BYTES,
  DEVICE_BACKGROUND_TAIL_MIN_BYTES,
  type ExecStatus,
  MAX_DEVICE_LIST_ENTRIES,
  MAX_DEVICE_SCAN_RESULTS,
  SANDBOX_TAG_RE,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import type { ExecCredentials } from "../credentials.js";
import { resolveEnv } from "../credentials.js";
import { dockerEgressBody, egressRules } from "./egress-profile.js";
import {
  agentPath,
  base64,
  DockerTransportRefusal,
  encodeInput,
  exactKeys,
  isPlain,
  record,
  requireProof,
  same,
  under,
} from "./protocol.js";
import {
  CONTROL,
  CONTROLS,
  DEFAULT_CWD,
  type DockerNetwork,
  type DockerProfile,
  type DockerValue,
  type DockerWork,
  dockerNames,
  ENV_KEY,
  FENCE,
  ISO_TIME,
  MAX_CREATE_BODY,
  MAX_KILL_TAGS,
  MAX_READ,
  type Method,
  NAME_MAX,
  type Step,
  TAG_V7,
  TASK_ID,
} from "./types.js";

// Inspect own data descriptors before any await or JSON serialization can hide an override.
export function exactStep(value: Step, method: Method, localId: string) {
  requireProof(
    value &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).length === 2,
  );
  const step = Object.getOwnPropertyDescriptor(value, "step");
  const ids = Object.getOwnPropertyDescriptor(value, "localIds");
  requireProof(
    step?.enumerable && step.value === method && ids?.enumerable && Array.isArray(ids.value),
  );
  const refs: unknown[] = ids.value;
  const count = method === "create" || method === "createFileSystem" ? 0 : 1;
  requireProof(
    Object.getPrototypeOf(refs) === Array.prototype &&
      refs.length === count &&
      Reflect.ownKeys(refs).length === count + 1,
  );
  if (count) {
    const only = Object.getOwnPropertyDescriptor(refs, "0");
    requireProof(localId && only?.enumerable && only.value === localId);
  }
}

/**
 * A command's own fields (spec §2.4 `exec`): the transport enforces the rules it can, refuses the
 * rest before anything is sent. Write roots other than the whole instance cannot be held inside
 * the container, so they refuse (the kernel sends `"instance"` to a provider without an owner);
 * private hosts and outside-sandbox runs are never declared.
 */
function checkCommand(
  op: Extract<DockerWork, { method: "exec" | "startBackground" }>,
  credentials: ExecCredentials,
) {
  const r = op.req;
  requireProof(
    isPlain(r) &&
      typeof r.command === "string" &&
      r.command !== "" &&
      typeof r.tag === "string" &&
      TAG_V7.test(r.tag) &&
      Number.isSafeInteger(r.timeoutMs) &&
      r.timeoutMs > 0 &&
      Number.isSafeInteger(r.maxOutputBytes) &&
      r.maxOutputBytes > 0,
  );
  agentPath(r.cwd ?? DEFAULT_CWD);
  const env = r.env ?? {};
  requireProof(isPlain(env));
  for (const [key, value] of Object.entries(env))
    requireProof(ENV_KEY.test(key) && typeof value === "string" && !value.includes("\0"));
  for (const key of Object.keys(credentials.secretEnv ?? {}))
    requireProof(ENV_KEY.test(key) && !Object.hasOwn(env, key));
  const rules = r.rules;
  requireProof(isPlain(rules) && rules.outsideSandbox !== true);
  requireProof(Array.isArray(rules.privateHosts) && rules.privateHosts.length === 0);
  if (rules.writeRoots !== "instance")
    throw new SandboxScopeDeniedError(
      "This Docker device enforces writes for the whole instance only; the call's write roots cannot be held.",
    );
  if (op.method === "exec") return requireProof(r.background === undefined);
  const b = r.background;
  requireProof(
    isPlain(b) &&
      Object.keys(b).every((key) => ["outputPath", "retainUntilMs", "taskId"].includes(key)) &&
      Number.isSafeInteger(b.retainUntilMs) &&
      typeof b.taskId === "string" &&
      TASK_ID.test(b.taskId),
  );
  agentPath(b.outputPath);
}

/** The network a rules-bearing work publishes, checked before anything is sent; else undefined. */
export function networkOf(op: DockerWork, p: DockerProfile): DockerNetwork | undefined {
  switch (op.method) {
    case "create":
      return { publicNetwork: op.publicNetwork, networkFence: p.identity.fence };
    case "exec":
    case "startBackground":
      return { publicNetwork: op.req.rules?.publicNetwork, networkFence: op.networkFence };
    case "resume":
    case "readFile":
    case "writeFile":
    case "stat":
      return { publicNetwork: op.publicNetwork, networkFence: op.networkFence };
    default:
      return undefined;
  }
}

function checkWorkNetwork(op: DockerWork, p: DockerProfile) {
  const network = networkOf(op, p);
  if (!network) return;
  requireProof(
    typeof network.networkFence === "string" &&
      FENCE.test(network.networkFence) &&
      Number.isSafeInteger(Number(network.networkFence)),
  );
  const body = dockerEgressBody(p, egressRules(p, network.publicNetwork), network.networkFence);
  // The guard's and HAProxy's body limit: a list that cannot be sent refuses here, actionably.
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_CREATE_BODY)
    throw new SandboxScopeDeniedError(
      "The network allowlist is too long for this Docker device's egress proxy; shorten it.",
    );
}

function checkWriteFileWork(
  op: Extract<DockerWork, { method: "writeFile" }>,
  created: boolean,
  skillsSync?: true,
) {
  agentPath(op.path);
  requireProof(created && op.bytes instanceof Uint8Array);
  if (skillsSync !== undefined)
    requireProof(
      skillsSync === true && op.path.startsWith("/skills/"),
      "Skills preparation requires a file below /skills/.",
    );
  if (op.writeRoots !== "instance") {
    requireProof(Array.isArray(op.writeRoots));
    for (const root of op.writeRoots) agentPath(root);
    if (!op.writeRoots.some((root) => under(op.path, root)))
      throw new SandboxScopeDeniedError(`${op.path} is outside the call's write roots.`);
  }
}

/** The work's own fields, checked before anything is sent. */
export function checkWork(
  op: DockerWork,
  p: DockerProfile,
  credentials: ExecCredentials = {},
  skillsSync?: true,
) {
  requireProof(
    !("skillsSync" in op) &&
      (skillsSync === undefined || (skillsSync === true && op.method === "writeFile")),
  );
  checkWorkNetwork(op, p);
  const n = dockerNames(p.identity.deviceId, p.identity.generation);
  const created = p.identity.resourceId !== "";
  switch (op.method) {
    case "createFileSystem":
    case "destroyFileSystem":
      return;
    case "create":
      return requireProof(!created);
    case "destroyByName":
    case "destroyFileSystemByName":
      // Both name the device: its file system name (`cap-device-<id>`). The container's name
      // follows from the device and this instance's generation (dockerNames).
      requireProof(op.name === n.fileSystem);
      if (op.method === "destroyFileSystemByName") return;
      return requireProof(op.fence === null || FENCE.test(op.fence));
    case "destroy":
      return requireProof(created && (op.fence === null || FENCE.test(op.fence)));
    case "resume":
      return requireProof(
        created &&
          Array.isArray(op.live) &&
          op.live.length <= 4096 &&
          op.live.every((tag) => typeof tag === "string" && SANDBOX_TAG_RE.test(tag)),
      );
    case "suspend":
      return requireProof(created);
    case "readFile":
      agentPath(op.path);
      return requireProof(
        created && Number.isSafeInteger(op.maxBytes) && op.maxBytes >= 0 && op.maxBytes <= MAX_READ,
      );
    case "writeFile":
      return checkWriteFileWork(op, created, skillsSync);
    case "stat":
    case "scan":
      agentPath(op.path);
      return requireProof(created);
    case "list":
      agentPath(op.path);
      return requireProof(
        created &&
          Number.isSafeInteger(op.limit) &&
          op.limit >= 0 &&
          op.limit <= MAX_DEVICE_LIST_ENTRIES,
      );
    case "exec":
    case "startBackground":
      requireProof(created);
      return checkCommand(op, credentials);
    case "backgroundStatus":
      return requireProof(created && typeof op.tag === "string" && TAG_V7.test(op.tag));
    case "backgroundTail":
      return requireProof(
        created &&
          typeof op.tag === "string" &&
          TAG_V7.test(op.tag) &&
          Number.isSafeInteger(op.fromByte) &&
          op.fromByte >= 0 &&
          Number.isSafeInteger(op.maxBytes) &&
          op.maxBytes >= DEVICE_BACKGROUND_TAIL_MIN_BYTES &&
          op.maxBytes <= DEVICE_BACKGROUND_TAIL_MAX_BYTES,
      );
    case "kill":
      return requireProof(
        created &&
          Array.isArray(op.tags) &&
          op.tags.length >= 1 &&
          op.tags.length <= MAX_KILL_TAGS &&
          op.tags.every((tag) => typeof tag === "string" && TAG_V7.test(tag)) &&
          new Set(op.tags).size === op.tags.length,
      );
    default:
      throw new DockerTransportRefusal("Unsupported Docker operation");
  }
}

export function fileValue(op: DockerWork, value: unknown): DockerValue {
  switch (op.method) {
    case "readFile": {
      const v = record(value);
      if (v.bytes === null && Object.keys(v).length === 1) return null;
      const r = exactKeys(v, ["bytes", "truncated"]);
      requireProof(typeof r.truncated === "boolean");
      return { data: base64(r.bytes, op.maxBytes), truncated: r.truncated };
    }
    case "writeFile":
      requireProof(same(value, { written: op.bytes.length }));
      return null;
    case "stat": {
      if (value === null) return null;
      const r = exactKeys(value, ["size", "isDir"]);
      requireProof(Number.isSafeInteger(r.size) && (r.size as number) >= 0);
      requireProof(typeof r.isDir === "boolean");
      return { size: r.size as number, isDir: r.isDir };
    }
    case "list": {
      if (value === null) return null;
      const r = exactKeys(value, ["entries", "truncated"]);
      requireProof(
        typeof r.truncated === "boolean" &&
          Array.isArray(r.entries) &&
          r.entries.length <= op.limit,
      );
      const entries = (r.entries as unknown[]).map((entry) => {
        const e = exactKeys(entry, ["name", "isDir"]);
        requireProof(
          typeof e.name === "string" &&
            e.name !== "" &&
            e.name !== "." &&
            e.name !== ".." &&
            !e.name.includes("/") &&
            !CONTROL.test(e.name) &&
            Buffer.byteLength(e.name) <= NAME_MAX &&
            typeof e.isDir === "boolean",
        );
        return { name: e.name, isDir: e.isDir };
      });
      return { entries, truncated: r.truncated };
    }
    case "scan": {
      requireProof(Array.isArray(value) && value.length <= MAX_DEVICE_SCAN_RESULTS);
      return (value as unknown[]).map((entry) => {
        const e = exactKeys(entry, ["path", "suggestedName"]);
        requireProof(typeof e.path === "string" && typeof e.suggestedName === "string");
        agentPath(e.path);
        // A display name the agent suggests: control characters dropped, one plain segment.
        const name = e.suggestedName.replace(CONTROLS, "");
        requireProof(
          under(e.path, op.path) &&
            name !== "" &&
            !name.includes("/") &&
            !name.includes("..") &&
            Buffer.byteLength(name) <= NAME_MAX,
        );
        return { path: e.path, suggestedName: name };
      });
    }
    default:
      throw new DockerTransportRefusal();
  }
}

/** The verb and frame fields of a file method (image contract v2). */
export function fileFrame(op: DockerWork, skillsSync?: true): [string, Record<string, unknown>] {
  switch (op.method) {
    case "readFile":
      return ["file.read", { path: op.path, maxBytes: op.maxBytes }];
    case "writeFile":
      return [
        skillsSync === true ? "skills.sync" : "file.write",
        { path: op.path, bytes: Buffer.from(op.bytes).toString("base64") },
      ];
    case "stat":
      return ["file.stat", { path: op.path }];
    case "list":
      return ["list", { path: op.path, limit: op.limit }];
    case "scan":
      return ["scan", { path: op.path }];
    default:
      throw new DockerTransportRefusal();
  }
}

/** Resolve the command inputs once for both the preflight and the actual frame. */
export function commandFrame(
  op: Extract<DockerWork, { method: "exec" | "startBackground" }>,
  credentials: ExecCredentials,
  network: Record<string, string>,
) {
  const r = op.req;
  return {
    runAs: "sandbox",
    command: r.command,
    cwd: r.cwd ?? DEFAULT_CWD,
    env: { ...(r.env ?? {}), ...resolveEnv(credentials.secretEnv) },
    timeoutMs: r.timeoutMs,
    maxOutputBytes: r.maxOutputBytes,
    network: { env: network },
    ...(credentials.secureInput !== undefined && { stdin: encodeInput(credentials.secureInput()) }),
    ...(r.background && {
      background: {
        outputPath: r.background.outputPath,
        retainUntilMs: r.background.retainUntilMs,
        taskId: r.background.taskId,
      },
    }),
  };
}

/** `exec` / `background.start`: the command's identity under its root supervisor. */
export function acceptedValue(value: unknown) {
  const r = exactKeys(value, [
    "accepted",
    "pid",
    "startTime",
    "bootId",
    "incarnation",
    "startedAt",
  ]);
  requireProof(
    typeof r.accepted === "boolean" &&
      Number.isSafeInteger(r.pid) &&
      (r.pid as number) > 0 &&
      Number.isSafeInteger(r.startTime) &&
      (r.startTime as number) >= 0 &&
      typeof r.bootId === "string" &&
      r.bootId.length > 0 &&
      r.bootId.length <= 64 &&
      typeof r.incarnation === "string" &&
      r.incarnation.length > 0 &&
      typeof r.startedAt === "string" &&
      ISO_TIME.test(r.startedAt),
  );
  return { accepted: r.accepted as boolean, startedAt: r.startedAt as string };
}

/** `status` (a sandbox verb: untrusted data, for the model and the device page only). */
export function statusValue(value: unknown): ExecStatus {
  const r = record(value);
  const keys = Object.keys(r);
  const allowed = (extra: readonly string[]) =>
    keys.every((key) => key === "state" || extra.includes(key));
  const started =
    r.startedAt === undefined || (typeof r.startedAt === "string" && ISO_TIME.test(r.startedAt));
  switch (r.state) {
    case "running":
      requireProof(allowed(["startedAt"]) && started);
      return { state: "running" };
    case "exited": {
      requireProof(allowed(["exitCode", "startedAt", "timedOut", "finishedAt"]) && started);
      const code = r.exitCode;
      requireProof(
        Object.hasOwn(r, "exitCode") &&
          (code === null ||
            (Number.isSafeInteger(code) && (code as number) >= 0 && (code as number) <= 255)),
      );
      requireProof(r.timedOut === undefined || (r.timedOut === true && code === null));
      requireProof(
        r.finishedAt === undefined ||
          (typeof r.finishedAt === "string" && ISO_TIME.test(r.finishedAt)),
      );
      return {
        state: "exited",
        exitCode: code as number | null,
        ...(r.timedOut === true && { timedOut: true as const }),
      };
    }
    case "too_old":
    case "unknown":
      requireProof(keys.length === 1);
      return { state: r.state };
    default:
      throw new DockerTransportRefusal();
  }
}

/** `tail`: one window of the combined output, from `offset`, at most `maxBytes` of it. */
export function tailValue(value: unknown, offset: number, maxBytes: number) {
  const r = exactKeys(value, ["chunks", "next", "done", "truncated"]);
  requireProof(
    Array.isArray(r.chunks) &&
      r.chunks.length <= maxBytes &&
      Number.isSafeInteger(r.next) &&
      (r.next as number) >= offset &&
      (r.next as number) - offset <= maxBytes &&
      typeof r.done === "boolean" &&
      typeof r.truncated === "boolean",
  );
  const out = { stdout: "", stderr: "" };
  let bytes = 0;
  for (const chunk of r.chunks as unknown[]) {
    const c = exactKeys(chunk, ["stream", "text"]);
    requireProof((c.stream === "stdout" || c.stream === "stderr") && typeof c.text === "string");
    out[c.stream] += c.text;
    bytes += Buffer.byteLength(c.text as string);
  }
  // Decoding replaces an invalid byte with U+FFFD (3 bytes): never more than 3 per byte read.
  requireProof(bytes <= 3 * ((r.next as number) - offset));
  if (r.next === offset) requireProof(bytes === 0);
  return {
    ...out,
    next: r.next as number,
    done: r.done as boolean,
    truncated: r.truncated as boolean,
  };
}

/** `kill`: `stopped` and `killed` (a subset of it) name only the requested tags. */
export function killValue(value: unknown, tags: readonly string[]) {
  const r = exactKeys(value, ["killed", "stopped"]);
  const subset = (list: unknown, of: readonly string[]) =>
    Array.isArray(list) &&
    list.every((tag) => typeof tag === "string" && of.includes(tag)) &&
    new Set(list).size === list.length;
  requireProof(subset(r.stopped, tags));
  requireProof(subset(r.killed, r.stopped as string[]));
  return { killed: [...(r.killed as string[])], stopped: [...(r.stopped as string[])] };
}

/** A pull's last progress line names the exact pinned reference. */
export function pulled(value: unknown, image: string) {
  const status = record(value).status;
  requireProof(
    status === `Status: Downloaded newer image for ${image}` ||
      status === `Status: Image is up to date for ${image}`,
  );
}
