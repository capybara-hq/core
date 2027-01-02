import { randomUUID } from "node:crypto";
import * as sdk from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { expect, it, vi } from "vitest";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import {
  CallbackBytes,
  CallbackQueue,
  CONNECTION_BYTES,
  OVERLOAD_MS,
  REPLICA_BYTES,
} from "../../src/dial-in/callback-limits.js";
import { localCallbacks, receiveDeviceCallback } from "../../src/dial-in/control-callback.js";
import { takeConnectionReport } from "../../src/dial-in/isolated-connections.js";
import { DialInStreams, isStreamFrame } from "../../src/dial-in/streams.js";
import { CallbackScheduler } from "../../src/extensions/isolated/callback-scheduler.js";
import {
  DeviceControls,
  readDeviceBody,
} from "../../src/extensions/isolated/codecs/device-controls.js";
import {
  deviceProviderCodec,
  parseDeviceCall,
  parseDeviceDescriptor,
} from "../../src/extensions/isolated/codecs/device-provider.js";
import { CodecInvocation, CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { connectDevice } from "../../src/extensions/isolated/connected-device.js";
import { IsolatedExtensionQuota } from "../../src/extensions/isolated/lanes.js";
import { deviceProviderRoles } from "../../src/extensions/isolated/revision.js";
import { IsolatedRpcError, RpcByteChunk } from "../../src/extensions/isolated/rpc-frame.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import type { DeviceMethod, StopTarget } from "../../src/sandbox/provider-transports/contracts.js";
import {
  type LocalGateway,
  localControl,
  localStopTransport,
  prepareLocal,
} from "../../src/sandbox/provider-transports/local.js";
import { capture } from "../fixtures/plugins/isolated-device-provider/capture.js";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

const protocol = DEVICE_DIAL_IN_PROTOCOL;
const descriptor = parseDeviceDescriptor(
  "device-local",
  {
    declarations: {
      owner: true,
      privateHosts: true,
      outsideSandbox: true,
      hostServices: true,
      egressAllowlist: false,
    },
    methods: Object.keys(deviceProviderCodec.methods).filter((m) => !m.endsWith(".leased")),
  },
  { protocol },
);
const machineId = "00000000-0000-4000-8000-000000000007";
const connectionId = "8b5ba645-21fa-4528-9456-f2377cbe0349";
const connection = { machineId, connectionId, leaseGeneration: "lease7" };
const identity = {
  orgId: "o7",
  accountId: "a7",
  deviceId: "d7",
  instanceId: "i7",
  generation: "7",
  ...connection,
  epoch: "e7",
  maxFrameBytes: 65536,
};
const h = { id: "i7" };
const device = { orgId: "o7", deviceId: "d7", handle: h };
const path = "/workspace/a.txt";
const bytes = Buffer.from("ok\n");
const rules = { writeRoots: ["/workspace"], privateHosts: [], publicNetwork: "open" };
const baseline = { ...rules, writeRoots: [] };
const tag = "01d1a949-e568-7000-8000-000000000008";
const actor = { accountId: "a7", conversationId: "conv7", runId: "run7" };
const deadline = { lineageId: "l7", revision: 1, expiresAt: 2000000000000, remainingMs: 15100 };
const req = {
  command: "printf ok",
  cwd: "/workspace",
  env: { LANG: "C.UTF-8" },
  timeoutMs: 5000,
  maxOutputBytes: 4096,
  tag: "01d1a949-e568-7000-8000-000000000007",
  actor,
  rules,
  authoritySource: "auto",
};
const tree = { service: "local-agents.agents", placementId: "p7", treeId: "t7" };
const stop = { service: tree.service, placementId: "p7", machineId };
const lower = { epoch: "e7", revision: 2, outsideSandbox: false, hostServices: false } as const;
const name = "demo.echo";
const spec = { name, runtime: "node", entry: "main.js", args: [], files: { "main.js": bytes } };
const limits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 30 };
const route = { conversationId: "conv7", scopeId: machineId };
const service = { h, name, body: bytes, timeoutMs: 5000 };
const networkArgs = {
  h,
  snapshot: { service: name, epoch: "e7", revision: 2, expiresAt: 2000000000000, scopes: [] },
} as const;
/** A renewal: it carries a scope, so only the owner may send it (a retirement has none). */
const renewalArgs = {
  h,
  snapshot: {
    ...networkArgs.snapshot,
    scopes: [
      {
        conversationId: "00000000-0000-4000-8000-0000000000c7",
        scopeId: "00000000-0000-4000-8000-0000000000a7",
        idleExpiresAt: 2000000000000,
        hosts: ["private.test:443"],
      },
    ],
  },
} as const;
const admission = {
  ...tree,
  orgId: "o7",
  accountId: "a7",
  deviceId: "d7",
  conversationId: "conv7",
  initiator: "agent",
  root: "/workspace",
  cwd: "/workspace",
  agent: "codex",
  mode: "read-only",
  modeDigest: "1f02e8ecd58f89c06ff6ebac4885947bbace17e3da81851df5bd9d9df23b097e",
  action: { kind: "launch", messageId: "m7" },
};

it("pins the local admission digest to the SDK mapping for Codex read-only mode", () => {
  expect(admission.modeDigest).toBe(sdk.localAgentModeDigest("codex", "read-only"));
});

const cases = [
  [
    "create",
    "create",
    1,
    {
      name: "cap-device-d7",
      limits,
      fileSystem: { id: "d7" },
      rules: baseline,
      fence: { token: 1 },
    },
  ],
  ["resume", "resume", 2, { h, rules: baseline }],
  ["suspend", "suspend", 3, { h }],
  ["destroy", "destroy", 4, { h, fence: null }],
  ["exec", "exec", 5, { h, req }],
  ["secretExec", "exec", 5, { h, req }],
  [
    "backgroundStart",
    "startBackground",
    6,
    {
      h,
      req: {
        ...req,
        tag,
        background: {
          outputPath: "/workspace/output",
          retainUntilMs: 2000000300000,
          taskId: "bt_abcdef",
        },
      },
    },
  ],
  ["backgroundStatus", "backgroundStatus", 7, { h, tag }],
  ["backgroundTail", "backgroundTail", 8, { h, tag, fromByte: 0, maxBytes: 4096 }],
  ["kill", "kill", 9, { h, tags: [tag] }],
  ["readFile", "readFile", 10, { h, path, maxBytes: 3, rules }],
  ["writeFile", "writeFile", 11, { h, path, bytes, rules }],
  ["stat", "stat", 12, { h, path, rules }],
  ["list", "list", 13, { h, path: "/workspace", limit: 8 }],
  ["scan", "scan", 14, { h, base: "/workspace" }],
  ["lowerCeiling", "lowerCeiling", 15, { device, lower }],
  ["stopTree", "stopTree", 16, { h, tree }],
  ["ensure", "ensureService", 18, { h, spec: { ...spec, env: req.env }, rules: baseline }],
  [
    "ensureHost",
    "ensureService",
    19,
    {
      h,
      spec: { ...spec, name: tree.service, host: true },
      placement: { placementId: "p7", generation: 7 },
      rules: baseline,
    },
  ],
  [
    "probe",
    "ensureService",
    20,
    { h, spec: { ...spec, entry: "", files: {} }, rules: baseline, ifRunning: true },
  ],
  ["stopService", "stopService", 21, { h, name }],
  ["status", "serviceStatus", 22, { h, name }],
  ["stopHost", "stopHostService", 23, { h, stop }],
  ["network", "syncServiceNetwork", 24, networkArgs],
  ["route", "serviceRequest", 25, { ...service, route }],
  ["admission", "serviceRequest", 26, { ...service, name: tree.service, admission }],
] as const;

function setup(
  method: DeviceMethod = "exec",
  args: unknown = { h, req },
  id = 5,
  receive: (wire: string) => unknown = () => null,
  role: "api" | "gateway" | "worker" = "gateway",
) {
  const ac = new AbortController();
  const call: BoundDeviceCall = {
    ...identity,
    connection,
    method,
    provider: "device-local",
    point: sdk.DEVICE_PROVIDER_EXTENSION_POINT,
    holder: "holder",
    revision: "rev",
    principal: { kind: "account", accountId: "a7", conversationId: "conv7" },
    signal: ac.signal,
    parentDeadline: performance.now() + 60000,
    dispose: () => ac.abort(),
    check: vi.fn(async () => {}),
  };
  const scope = {
    mode: "org",
    role,
    lane: "A",
    revision: "rev",
    orgId: "o7",
    invocation: "test",
  } as const;
  const invocation = new CodecInvocation<unknown, unknown>(scope, {
    parentDeadline: call.parentDeadline,
    maxTimeoutMs: 60000,
    maxReferences: 16,
    signal: ac.signal,
  });
  const controls = new DeviceControls(invocation, {
    ...identity,
    provider: call.provider,
    connection,
    check: async () => true,
    budget: new CodecSinkBudget(),
  });
  const send = vi.fn(async (wire: string) => receive(wire));
  const current = vi.fn(async () => ({ ...identity }));
  const gateway: LocalGateway = {
    ...identity,
    send,
    current,
    requestId: () => `r${id}`,
    answerMarginMs: 1000,
    queuedAt: 1999999984900,
    now: () => 1999999985000,
  };
  const options = {
    controls,
    descriptor,
    protocol,
    args,
    gateway,
    maxWriteBytes: 3,
    // A service start must fit the machine's start bound and the answer margin.
    timeoutMs:
      method === "ensureService" && !(args as { ifRunning?: boolean }).ifRunning ? 40000 : 10000,
    ceiling: lower,
  };
  return { call, options, send, current, controls, invocation };
}
const digest = "sha256:0ab7c8622b2f97623f605e4312bed49b95f756606f07466f71dc53e181704b79";
const running = {
  name: "demo.echo",
  state: "running",
  startedAt: "2033-05-18T03:33:05.000Z",
  stateDir: "/state",
  codeDir: "/code",
  filesDigest: digest,
};
it.each(cases)("sends only the admitted %s exchange", async (key, method, id, args) => {
  const secretEnv = "synthetic-only";
  const endpoint = capture("local", [key], { secretEnv });
  const { call, options, controls, send } = setup(method, args, id, (w) => endpoint.receiveJson(w));
  try {
    const t = prepareLocal(call, {
      ...options,
      ...(key === "ensureHost" && { storedDigest: digest }),
      ...(key === "secretExec" && { secretEnv: () => ({ DEMO_KEY: secretEnv }) }),
    });
    const result = await t.dispatch(call, t.step);
    endpoint.done();
    expect(send).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ method, ok: true });
    expect(JSON.stringify(result)).not.toContain(secretEnv);
    expect(controls.invocation.referenceCount).toBe(0);
  } finally {
    call.dispose();
  }
});

it.each(
  cases.filter(([key]) => key === "exec" || key === "secretExec" || key === "backgroundStart"),
)("refuses an aborted %s before sending or resolving secrets", async (key, method, id, args) => {
  const { call, options, send } = setup(method, args, id);
  const secretEnv = vi.fn(() => ({ DEMO_KEY: "synthetic-only" }));
  const transport = prepareLocal(call, { ...options, ...(key === "secretExec" && { secretEnv }) });
  call.dispose();
  await expect(transport.dispatch(call, transport.step)).rejects.toBeDefined();
  expect(send).not.toHaveBeenCalled();
  expect(secretEnv).not.toHaveBeenCalled();
});

const worker = { kind: "worker" } as const;
/** The transport's own refusal, not some earlier parse or setup failure. */
function refused(run: () => unknown) {
  let error: unknown;
  try {
    run();
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(IsolatedRpcError);
  expect(error).toMatchObject({ code: "refused" });
}
const create = {
  name: "cap-device-d7",
  limits,
  fileSystem: { id: "d7" },
  rules: baseline,
  fence: { token: 1 },
};
const other = { kind: "account", accountId: "b7", conversationId: "conv7" } as const;
it.each([
  // Self-consistent: actor and principal agree, and only the owner check refuses it.
  [
    "another account running",
    "exec",
    { h, req: { ...req, actor: { ...actor, accountId: "b7" } } },
    other,
  ],
  ["another account reading", "stat", { h, path, rules }, other],
  ["a worker reading", "stat", { h, path, rules }, worker],
  ["a worker reading a file", "readFile", { h, path, maxBytes: 16, rules }, worker],
  ["a worker writing", "writeFile", { h, path, bytes, rules }, worker],
  ["a worker creating", "create", create, worker],
  ["a worker resuming", "resume", { h, rules: baseline }, worker],
  [
    "a worker ensuring a service",
    "ensureService",
    { h, spec: { ...spec, env: req.env }, rules: baseline },
    worker,
  ],
  ["a worker requesting a service", "serviceRequest", { ...service, route }, worker],
  [
    "another account ensuring a service",
    "ensureService",
    { h, spec: { ...spec, env: req.env }, rules: baseline },
    other,
  ],
  ["another account requesting a service", "serviceRequest", { ...service, route }, other],
  ["another account syncing a service network", "syncServiceNetwork", networkArgs, other],
  ["a worker renewing a service network", "syncServiceNetwork", renewalArgs, worker],
  ["another account opening a stream", "openStream", { h, target: { service: name } }, other],
  ["a worker opening a stream", "openStream", { h, target: { service: name } }, worker],
] as const)("refuses %s on the owner's device before any frame", (_, method, args, principal) => {
  const { call, options, send } = setup(method, args);
  try {
    // The owner may make the same call (an exec carries its own actor, the owner's case is
    // "sends only the admitted exec exchange").
    if (method !== "exec") expect(prepareLocal(call, options).step.step).toBe(method);
    refused(() => prepareLocal({ ...call, principal }, options));
    expect(send).not.toHaveBeenCalled();
  } finally {
    call.dispose();
  }
});
it("lets the worker send a pure network retirement (no scopes), and nothing broader", () => {
  const retire = setup("syncServiceNetwork", networkArgs);
  const renew = setup("syncServiceNetwork", renewalArgs);
  try {
    expect(prepareLocal({ ...retire.call, principal: worker }, retire.options).step.step).toBe(
      "syncServiceNetwork",
    );
    refused(() => prepareLocal({ ...renew.call, principal: worker }, renew.options));
    expect(renew.send).not.toHaveBeenCalled();
  } finally {
    retire.call.dispose();
    renew.call.dispose();
  }
});

it.each([
  ["kill", { h, tags: [tag] }],
  ["suspend", { h }],
  ["destroy", { h, fence: { token: 1 } }],
  ["destroyByName", { name: "cap-device-d7", fence: { token: 1 } }],
  ["destroyFileSystem", { fileSystem: { id: "d7" } }],
  ["destroyFileSystemByName", { name: "cap-device-d7" }],
  ["lowerCeiling", { device, lower }],
  ["serviceStatus", { h, name }],
  ["stopService", { h, name }],
  ["stopHostService", { h, stop }],
  ["stopTree", { h, tree }],
] as const)("lets a worker stop or narrow with %s", (method, args) => {
  const { call, options, send } = setup(method, args);
  try {
    expect(prepareLocal({ ...call, principal: worker }, options).step.step).toBe(method);
    expect(send).not.toHaveBeenCalled();
  } finally {
    call.dispose();
  }
});

it.each([
  [9000, true],
  [9001, false],
])("admits an exec of %i ms only when its answer fits the budget", (timeoutMs, fits) => {
  // The budget is 10000 ms and the answer margin 1000 ms.
  const { call, options, send } = setup("exec", { h, req: { ...req, timeoutMs } });
  try {
    const prepare = () => prepareLocal(call, options);
    if (fits) expect(prepare().step.step).toBe("exec");
    else refused(prepare);
    expect(send).not.toHaveBeenCalled();
  } finally {
    call.dispose();
  }
});

const serviceBudgetRefusal = {
  code: "invalid_request",
  message:
    "The device service request cannot fit the remaining time. Retry with a shorter timeout.",
};
it.each([
  [9000, true],
  [9001, false],
])("admits a service request of %i ms only when its answer fits the budget", (timeoutMs, fits) => {
  // The budget is 10000 ms and the answer margin 1000 ms: a longer request is never sent under
  // a call that ends first (it would keep running after the host reports outcome unknown).
  const { call, options, send } = setup("serviceRequest", { ...service, route, timeoutMs });
  try {
    const prepare = () => prepareLocal(call, options);
    if (fits) expect(prepare().step.step).toBe("serviceRequest");
    else expect(prepare).toThrow(expect.objectContaining(serviceBudgetRefusal));
    expect(send).not.toHaveBeenCalled();
  } finally {
    call.dispose();
  }
});

it.each([
  ["a service start", { h, spec, rules: baseline }, 15999, false],
  ["a service start", { h, spec, rules: baseline }, 16000, true],
  [
    "a host service start",
    {
      h,
      spec: { ...spec, name: tree.service, host: true },
      placement: { placementId: "p7", generation: 7 },
      rules: baseline,
    },
    31000,
    true,
  ],
  [
    "a host service start",
    {
      h,
      spec: { ...spec, name: tree.service, host: true },
      placement: { placementId: "p7", generation: 7 },
      rules: baseline,
    },
    30999,
    false,
  ],
  [
    "a running service refresh",
    { h, spec: { ...spec, entry: "", files: {} }, rules: baseline, ifRunning: true },
    1000,
    true,
  ],
] as const)("budgets %s by the machine's start bound (call %#)", (_, args, timeoutMs, fits) => {
  // The machine bounds a sandbox start by 15 s and a host start by 30 s; the margin is 1000 ms.
  const { call, options, send } = setup("ensureService", args);
  try {
    const prepare = () => prepareLocal(call, { ...options, timeoutMs });
    if (fits) expect(prepare().step.step).toBe("ensureService");
    else refused(prepare);
    expect(send).not.toHaveBeenCalled();
  } finally {
    call.dispose();
  }
});

it("refuses a service request at send when the parent deadline leaves too little budget", async () => {
  // Statically 9000 + 1000 fits the 10000 ms budget, but only about 9500 ms are left.
  const {
    call: base,
    options,
    send,
  } = setup("serviceRequest", {
    ...service,
    route,
    timeoutMs: 9000,
  });
  const call = { ...base, parentDeadline: performance.now() + 9500 };
  try {
    const t = prepareLocal(call, options);
    await expect(t.dispatch(call, t.step)).rejects.toMatchObject(serviceBudgetRefusal);
    expect(send).not.toHaveBeenCalled();
  } finally {
    base.dispose();
  }
});

it("refuses an exec at send when the parent deadline leaves too little budget", async () => {
  // Statically 9000 + 1000 fits the 10000 ms budget, but only about 9500 ms are left.
  const { call: base, options, send } = setup("exec", { h, req: { ...req, timeoutMs: 9000 } });
  const call = { ...base, parentDeadline: performance.now() + 9500 };
  try {
    const t = prepareLocal(call, options);
    await expect(t.dispatch(call, t.step)).rejects.toMatchObject({ code: "refused" });
    expect(send).not.toHaveBeenCalled();
  } finally {
    base.dispose();
  }
});

it("rejects every extra child field and substituted reference before sending", async () => {
  const { call, options, send } = setup();
  try {
    for (const key of [
      "deviceId",
      "machineId",
      "expectedConnectionId",
      "deadlineMs",
      "timeoutMs",
      "frame",
      "body",
      "route",
      "admission",
      "epoch",
      "rules",
      "actor",
      "tag",
      "env",
      "command",
      "cwd",
      "background",
      "placement",
      "deadline",
      "authoritySource",
      "maxOutputBytes",
      "reason",
      "connection",
      "maxFrameBytes",
      "args",
      "op",
      "id",
      "spec",
      "tags",
      "path",
      "treeId",
      "service",
      "filesDigest",
      "host",
      "stdin",
    ]) {
      const t = prepareLocal(call, options);
      await expect(
        t.dispatch(call, { ...t.step, [key]: { args: { actor, deadline } } }),
      ).rejects.toBeDefined();
    }
    const t = prepareLocal(call, options);
    for (const step of [
      { step: "kill", localIds: [] },
      { ...t.step, localIds: ["other"] },
      { ...t.step, localIds: [...t.step.localIds, ...t.step.localIds] },
      { ...t.step, localIds: [{ ...route }] },
    ]) {
      await expect(t.dispatch(call, step as typeof t.step)).rejects.toBeDefined();
    }
    expect(send).not.toHaveBeenCalled();
  } finally {
    call.dispose();
  }
});
it.each([
  ["exec", { h, req: { ...req, actor: { ...actor, accountId: "other" } } }],
  ["exec", { h, req: { ...req, deadline: { ...deadline, extra: true } } }],
  ["exec", { h, req: { ...req, rules: { ...rules, host: true } } }],
  ["exec", { h: { id: "other" }, req }],
  ["lowerCeiling", { device, lower: { ...lower, epoch: "other" } }],
  ["lowerCeiling", { device, lower: { ...lower, hostServices: true } }],
  ["serviceRequest", { ...service, route: { ...route, conversationId: "other" } }],
  ["serviceRequest", { ...service, admission, route }],
  ["serviceRequest", { ...service, body: { route } }],
  ["ensureService", { h, spec, rules }],
  ["ensureService", { h, spec, rules: { ...baseline, privateHosts: ["x"] } }],
  ["stopHostService", { h, stop: { ...stop, machineId: connectionId } }],
] as const)("rejects invalid %s authority before send %#", async (method, args) => {
  const { call, options, send } = setup(method, args);
  try {
    await expect(
      (async () => {
        const t = prepareLocal(call, options);
        await t.dispatch(call, t.step);
      })(),
    ).rejects.toBeDefined();
    expect(send).not.toHaveBeenCalled();
  } finally {
    call.dispose();
  }
});
it.each([
  ["kill", { h, tags: [tag] }, { killed: [], stopped: [tag, tag] }],
  ["kill", { h, tags: [tag] }, { killed: [], stopped: [req.tag] }],
  ["stopTree", { h, tree }, { ...tree, treeId: "other" }],
  ["lowerCeiling", { device, lower }, { ...lower, outsideSandbox: true }],
  ["stopHostService", { h, stop }, { ...stop, placementId: "other" }],
] as const)("refuses a mismatched %s receipt %#", async (method, args, result) => {
  const { call, options, send } = setup(method, args, 1, () => ({
    type: "res",
    id: "r1",
    body: { ok: true, result },
  }));
  try {
    const t = prepareLocal(call, options);
    await expect(t.dispatch(call, t.step)).rejects.toBeDefined();
    expect(send).toHaveBeenCalledOnce();
  } finally {
    call.dispose();
  }
});
it("rejects a replaced connection during dispatch and prevents concurrent replay", async () => {
  const entered = gate(),
    release = gate();
  const { call, options, current, send } = setup("suspend", { h }, 3, async () => {
    entered.open();
    await release.promise;
    return { type: "res", id: "r3", body: { ok: true, result: null } };
  });
  try {
    const t = prepareLocal(call, options);
    const pending = t.dispatch(call, t.step);
    await entered.promise;
    await expect(t.dispatch(call, t.step)).rejects.toBeDefined();
    current.mockResolvedValue({ ...identity, leaseGeneration: "other" });
    release.open();
    await expect(pending).rejects.toBeDefined();
    expect(send).toHaveBeenCalledOnce();
  } finally {
    release.open();
    call.dispose();
  }
});

const processIdentity = { kind: "pid", pid: 77, startTime: "789" } as const;
function emergency(obligation: StopTarget["obligation"], receive: (wire: string) => unknown) {
  const { call, options, send } = setup("kill", {}, 9, receive);
  const target: StopTarget = {
    ...identity,
    provider: "device-local",
    obligation,
    owedAtMs: 1,
    transport: { kind: "local", ...connection, epoch: "e7", processIdentity },
    check: vi.fn(async () => {}),
  };
  const current = vi.fn<LocalGateway["current"]>(async () => ({ ...identity, processIdentity }));
  const direct = localStopTransport({ ...options.gateway, processIdentity, current });
  return { target, call, send, current, run: () => direct.stop(target, call.signal) };
}
const kill = { kind: "kill", tag, operationId: "op", executionId: "ex" } as const;
it("rejects an exact direct stop receipt when the PID start time changes in flight", async () => {
  const sent = gate();
  const reply = gate();
  const { call, current, run, send } = emergency(kill, async () => {
    sent.open();
    await reply.promise;
    return { type: "res", id: "r9", body: { ok: true, result: { killed: [], stopped: [tag] } } };
  });
  try {
    const pending = run();
    await Promise.race([sent.promise, pending]);
    expect(send).toHaveBeenCalledOnce();
    current.mockResolvedValue({
      ...identity,
      processIdentity: { ...processIdentity, startTime: "790" },
    });
    reply.open();
    await expect(pending).rejects.toBeDefined();
    expect(current).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  } finally {
    reply.open();
    call.dispose();
  }
});

it.each([
  ["kill", kill, { killed: [], stopped: [tag] }, { op: "kill", args: { tags: [tag] } }],
  ["tree", { kind: "stopTree", ...tree }, tree, { op: "stopTree", args: tree }],
  ["host", { kind: "stopHostService", ...stop }, stop, { op: "service.stopHost", ...stop }],
  ["service", { kind: "stopService", service: name }, null, { op: "service.stop", name }],
] as const)(
  "uses only the original direct %s stop and checks after receipt",
  async (_, debt, result, body) => {
    const { call, target, send, run } = emergency(debt, () => ({
      type: "res",
      id: "r9",
      body: { ok: true, result },
    }));
    try {
      await expect(run()).resolves.toEqual({
        target,
        descendantsExited: true,
        admissionFenced: true,
      });
      expect(send).toHaveBeenCalledOnce();
      expect(JSON.parse(send.mock.calls[0]?.[0] ?? "").frame.body).toStrictEqual(body);
      expect(target.check).toHaveBeenCalledTimes(2);
    } finally {
      call.dispose();
    }
  },
);
it.each([
  [kill, { killed: [tag], stopped: [] }],
  [kill, { killed: [], stopped: [req.tag] }],
  [kill, { killed: [], stopped: [tag, tag] }],
  [
    { kind: "stopTree", ...tree },
    { type: "tree_ended", ...tree },
  ],
  [
    { kind: "stopTree", ...tree },
    { ...tree, placementId: "other" },
  ],
  [
    { kind: "stopHostService", ...stop },
    { ...stop, machineId: connectionId },
  ],
] as const)("never proves a stop from an unrelated receipt %#", async (debt, result) => {
  const { call, run, send } = emergency(debt, () => ({
    type: "res",
    id: "r9",
    body: { ok: true, result },
  }));
  try {
    await expect(run()).rejects.toBeDefined();
    expect(send).toHaveBeenCalledOnce();
  } finally {
    call.dispose();
  }
});
it.each([
  { epoch: "other" },
  { connectionId: "other" },
  { generation: "8" },
  { machineId: "other" },
  { leaseGeneration: "other" },
  { processIdentity: { ...processIdentity, startTime: "790" } },
])("refuses stale direct authority %#", async (change) => {
  const { call, run, send, current } = emergency(kill, () => null);
  try {
    current.mockResolvedValue({ ...identity, processIdentity, ...change });
    await expect(run()).rejects.toBeDefined();
    expect(send).not.toHaveBeenCalled();
  } finally {
    call.dispose();
  }
});
it.each(["device-local-lookalike", "device-local", "device-docker", "device-e2b"])(
  "denies API and worker unary dispatch for %s even with relay inputs",
  (provider) => {
    const { call, options } = setup("suspend", { h });
    try {
      const roles = deviceProviderRoles({ ...call, provider }, options, false);
      expect(roles).toEqual(["gateway"]);
      expect(roles.filter((role) => role === "api" || role === "worker")).toEqual([]);
    } finally {
      call.dispose();
    }
  },
);
it("requires a relay connection and IO for reviewed dial-in regardless of name", () => {
  const { call, options } = setup("suspend", { h });
  try {
    const { connection: _, ...withoutConnection } = call;
    expect(deviceProviderRoles(withoutConnection, options, true)).toEqual(["gateway"]);
    expect(deviceProviderRoles(call, undefined, true)).toEqual(["gateway"]);
    expect(deviceProviderRoles({ ...call, provider: "other-provider" }, options, true)).toEqual([
      "worker",
      "api",
      "gateway",
    ]);
  } finally {
    call.dispose();
  }
});

it.each(["api", "worker"] as const)(
  "allows %s relay work but no stream or local connection control",
  async (role) => {
    const unary = setup("suspend", { h }, 1, undefined, role);
    const stream = setup("openStream", { h, target: { service: name } }, 1, undefined, role);
    try {
      expect(() => prepareLocal(unary.call, unary.options)).not.toThrow();
      expect(() => prepareLocal(stream.call, stream.options)).toThrow();
      await expect(
        localControl(unary.call, unary.controls, unary.options.gateway, "stop"),
      ).rejects.toThrow();
      expect(unary.send).not.toHaveBeenCalled();
      expect(stream.send).not.toHaveBeenCalled();
    } finally {
      unary.call.dispose();
      stream.call.dispose();
    }
  },
);
it.each(["online", "capacity", "drain", "stop"] as const)("pins the %s control", async (kind) => {
  const endpoint = capture("local", [kind]);
  const { call, options } = setup("suspend", { h }, 1, (w) => endpoint.receiveJson(w));
  try {
    await localControl(call, options.controls, options.gateway, kind);
    endpoint.done();
  } finally {
    call.dispose();
  }
});

const info = { orgId: "o7", machineId, connectionId };
const hello = {
  roots: { workspace: "/workspace", skills: "/skills", tmp: "/tmp" },
  consent: lower,
  sessionIsolation: false,
};
const event = { op: "service.event", name, seq: 1, body: "b2sK" };
function callbacks() {
  let released = false;
  const calls: string[] = [];
  const started = gate(),
    commit = gate();
  const controller = new AbortController();
  const scheduler = new CallbackScheduler({ hardLimit: 2, target: () => 1 });
  const handler = {
    onHello: vi.fn(async () => ({ ok: true as const })),
    onFrame: vi.fn(async () => {
      calls.push("frame");
    }),
    onClose: vi.fn(async () => {
      calls.push("close");
    }),
  };
  const acks = vi.fn(async () => {
    calls.push("ack");
    return { ok: true, result: null };
  });
  const options = {
    protocol,
    scope: { mode: "org", role: "gateway", orgId: "o7", revision: "rev", lane: "lane" } as const,
    binding: {
      deviceId: "d7",
      provider: "device-local",
      generation: "7",
      maxFrameBytes: 65536,
      connection,
      check: async () => !released,
      budget: new CodecSinkBudget(),
    },
    signal: controller.signal,
    released: async () => released,
    scheduler,
    devices: {
      serviceEvent: vi.fn(async () => {
        calls.push("store");
        started.open();
        await commit.promise;
      }),
      reportChanged: vi.fn(async () => {
        calls.push("report");
      }),
    },
    acknowledge: acks,
    peer: (c: DeviceControls) => ({
      call: async (_method: string, v: unknown, opts?: { signal?: AbortSignal }) =>
        receiveDeviceCallback(v, opts?.signal ?? controller.signal, handler, (t) =>
          c.dispatch(c.invocation.laneScope(), t),
        ),
    }),
  };
  const cb = localCallbacks(options);
  return {
    cb,
    calls,
    started,
    commit,
    controller,
    handler,
    acks,
    options,
    release() {
      released = true;
      controller.abort();
    },
  };
}
it("awaits event recording and handler in order before ack and closes only the released generation", async () => {
  const { cb, controller, started, commit, calls, handler, acks, release } = callbacks();
  await expect(cb.onHello("d7", hello, controller.signal, info)).resolves.toEqual({ ok: true });
  const first = cb.onFrame("d7", event, info);
  const next = cb.onFrame("d7", { type: "consent", consent: lower }, info);
  await started.promise;
  expect(calls).toEqual(["report", "store"]);
  commit.open();
  await Promise.all([first, next]);
  expect(calls).toEqual(["report", "store", "frame", "ack", "frame", "report"]);
  expect(acks).toHaveBeenCalledWith(
    "d7",
    { op: "service.event.ack", name, seq: 1 },
    expect.objectContaining({ expectedConnectionId: connectionId }),
  );
  await expect(cb.onClose("d7", "replaced", info)).rejects.toBeDefined();
  release();
  await expect(
    cb.onClose("d7", "replaced", { ...info, connectionId: machineId }),
  ).rejects.toBeDefined();
  await cb.onClose("d7", "replaced", info);
  await expect(cb.onClose("d7", "replaced", info)).rejects.toBeDefined();
  expect(handler.onClose).toHaveBeenCalledExactlyOnceWith("d7", "replaced", info);
});
it("refuses missing protocol, forged identity, proof material and an uncommitted event", async () => {
  const { cb, options, controller, handler, acks } = callbacks();
  expect(() => localCallbacks({ ...options, protocol: undefined })).toThrow();
  await expect(cb.onHello("other", hello, controller.signal, info)).rejects.toBeDefined();
  await expect(
    cb.onHello("d7", { ...hello, debtProof: "private" }, controller.signal, info),
  ).rejects.toBeDefined();
  await cb.onHello("d7", hello, controller.signal, info);
  await expect(cb.onFrame("d7", { type: "debt.settled" }, info)).rejects.toBeDefined();
  options.devices.serviceEvent.mockRejectedValue(new Error("failed"));
  await expect(cb.onFrame("d7", event, info)).rejects.toBeDefined();
  expect(handler.onFrame).not.toHaveBeenCalled();
  expect(acks).not.toHaveBeenCalled();
});
it("bounds the complete hello including authorization to ten seconds", async () => {
  vi.useFakeTimers();
  try {
    const { options, controller, handler } = callbacks();
    options.binding.check = async () => new Promise<boolean>(() => {});
    const cb = localCallbacks(options);
    const pending = cb.onHello("d7", hello, controller.signal, info);
    const check = expect(pending).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(10000);
    await check;
    expect(handler.onHello).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});
it("uses gateway stream framing, credits and connection-pinned tickets", async () => {
  const endpoint = capture("local", ["streamOpen", "streamData", "streamCredit", "streamClose"]);
  const { call, options, controls, invocation } = setup("openStream", {
    h,
    target: { service: name },
  });
  let opened: sdk.DeviceStream | undefined;
  const streams = new DialInStreams("d7", {
    maxFrameBytes: () => 65536,
    binaryStreamData: () => false,
    send(text) {
      if (typeof text !== "string") throw new Error("Expected JSON");
      const answer = endpoint.receiveJson(
        JSON.stringify({
          deviceId: "d7",
          expectedConnectionId: connectionId,
          maxFrameBytes: 65536,
          frame: JSON.parse(text),
        }),
      );
      if (answer) {
        const parsed = sdk.parseDialInMachineFrame(JSON.stringify(answer), 65536);
        if (!isStreamFrame(parsed)) throw new Error("Expected stream answer");
        streams.onFrame(parsed);
      }
      return true;
    },
  });
  options.gateway.openStream = async (id, target, opts) => {
    expect([id, opts.expectedConnectionId]).toEqual(["d7", connectionId]);
    vi.mocked(randomUUID).mockReturnValueOnce("s7" as ReturnType<typeof randomUUID>);
    opened = await streams.openStream(target, opts.signal, async () => true);
    return opened;
  };
  try {
    const t = prepareLocal(call, options);
    await t.dispatch(call, t.step);
    const tickets = t.takeStream();
    expect(() => t.takeStream()).toThrow();
    const run = (ticket: unknown) => controls.dispatch(invocation.laneScope(), ticket);
    await run(new RpcByteChunk({ ...tickets.send, final: true }, bytes));
    const pending = run(tickets.read);
    streams.onData("s7", bytes);
    const incoming = (await pending) as { body: unknown };
    expect(await readDeviceBody(incoming.body, 65536, run)).toEqual("b2sK");
    opened?.close("done");
    await run(tickets.close);
    endpoint.done();
  } finally {
    call.dispose();
  }
});

it("keeps the baseline empty and rejects an opaque digest or stale stored code", async () => {
  const { call, options, send } = setup("ensureService", { h, spec, rules: baseline }, 1, () => ({
    type: "res",
    id: "r1",
    body: { ok: true, result: { ...running, filesDigest: "files7" } },
  }));
  try {
    expect(() => prepareLocal(call, { ...options, storedDigest: "files8" })).toThrow();
    expect(() => prepareLocal(call, { ...options, args: { h, spec, rules } })).toThrow();
    expect(send).not.toHaveBeenCalled();
    const t = prepareLocal(call, options);
    await expect(t.dispatch(call, t.step)).rejects.toBeDefined();
  } finally {
    call.dispose();
  }
});

it.each([
  "deviceId",
  "instanceId",
  "generation",
  "orgId",
  "machineId",
  "connectionId",
  "leaseGeneration",
  "epoch",
  "maxFrameBytes",
] as const)("refuses a changed authenticated %s before writing", async (key) => {
  const { call, options, current, send } = setup();
  try {
    const t = prepareLocal(call, options);
    current.mockResolvedValue({ ...identity, [key]: key === "maxFrameBytes" ? 1024 : "other" });
    await expect(t.dispatch(call, t.step)).rejects.toBeDefined();
    expect(send).not.toHaveBeenCalled();
  } finally {
    call.dispose();
  }
});
it.each([
  null,
  { type: "res", id: "r2", body: { ok: true, result: null } },
  { type: "event", body: { type: "tree_ended" } },
  { type: "res", id: "r1", body: { ok: true, result: null }, notSent: true },
])("requires a correlated response %#", async (reply) => {
  const { call, options, send } = setup("suspend", { h }, 1, () => reply);
  try {
    const t = prepareLocal(call, options);
    await expect(t.dispatch(call, t.step)).rejects.toBeDefined();
    expect(send).toHaveBeenCalledOnce();
  } finally {
    call.dispose();
  }
});
it("checks the final envelope including secret environment and refuses undeclared dial-in", async () => {
  const { call, options, send } = setup();
  try {
    expect(() => prepareLocal(call, { ...options, protocol: "" })).toThrow();
    expect(() => prepareLocal(call, { ...options, protocol: "capybara-device/9" })).toThrow();
    const t = prepareLocal(call, {
      ...options,
      secretEnv: () => ({ DEMO_KEY: "x".repeat(65536) }),
    });
    await expect(t.dispatch(call, t.step)).rejects.toBeDefined();
    expect(send).not.toHaveBeenCalled();
  } finally {
    call.dispose();
  }
});

it.each([
  [new sdk.DeviceOfflineError("d7"), "offline"],
  [new sdk.DialInAnswerTimeoutError(10000), "answerTimeout"],
  [new sdk.DeviceRequestNotSentError("gateway refusal"), "notSent"],
] as const)("preserves trusted transport failures %#", async (error, kind) => {
  const { call, options } = setup("exec", { h, req }, 5, () => {
    throw error;
  });
  try {
    const t = prepareLocal(call, options);
    await expect(t.dispatch(call, t.step)).resolves.toMatchObject({
      method: "exec",
      ok: false,
      error: { kind },
    });
  } finally {
    call.dispose();
  }
});
const cancelledAnswer = {
  kind: "answer_not_sent",
  message: "The answer was cancelled before dispatch.",
};
const answerAdmission = {
  ...admission,
  initiator: "person",
  action: {
    kind: "answer",
    turnId: "m7",
    requestId: "q7",
    optionId: "yes",
    decision: "allow",
    route: "web",
  },
};

it.each(["answer", "launch", "absent", "wrong message", "extra field"])(
  "only accepts an exact cancellation for an admitted answer (%s)",
  async (kind) => {
    const args = {
      ...service,
      name: tree.service,
      ...(kind !== "absent" && { admission: kind === "launch" ? admission : answerAdmission }),
    };
    const error = {
      ...cancelledAnswer,
      ...(kind === "wrong message" && { message: "cancelled" }),
      ...(kind === "extra field" && { extra: true }),
    };
    const { call, options } = setup("serviceRequest", args, 26, () => ({
      type: "res",
      id: "r26",
      body: { ok: false, error },
    }));
    try {
      const t = prepareLocal(call, options);
      const sent = t.dispatch(call, t.step);
      if (kind === "answer")
        await expect(sent).resolves.toMatchObject({ ok: false, error: { kind: "notSent" } });
      else await expect(sent).rejects.toBeDefined();
    } finally {
      call.dispose();
    }
  },
);

it.each(["return transit", "host expired", "replaced"])(
  "keeps the answer dispatch claim unless cancellation reaches the current host in time (%s)",
  async (scenario) => {
    vi.useFakeTimers();
    const entered = gate(),
      release = gate();
    const { call, options, current, send } = setup(
      "serviceRequest",
      { ...service, name: tree.service, admission: answerAdmission },
      26,
      async () => {
        entered.open();
        await release.promise;
        return { type: "res", id: "r26", body: { ok: false, error: cancelledAnswer } };
      },
    );
    try {
      const t = prepareLocal(call, options);
      const pending = t.dispatch(call, t.step).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await entered.promise;
      // The relay allows return transit after the device's 10 s deadline.
      // Only a live host invocation on the original connection may accept the reply.
      if (scenario === "replaced")
        current.mockResolvedValue({ ...identity, connectionId: randomUUID() });
      await vi.advanceTimersByTimeAsync(scenario === "host expired" ? 60001 : 10001);
      release.open();
      const result = await pending;
      if (scenario === "return transit") {
        expect(result).toMatchObject({ value: { ok: false, error: { kind: "notSent" } } });
      } else {
        expect(result).toHaveProperty("error");
        if ("error" in result) expect(sdk.isDeviceRequestNotSent(result.error)).toBe(false);
        await expect(t.dispatch(call, t.step)).rejects.toBeDefined();
        expect(send).toHaveBeenCalledOnce();
      }
    } finally {
      release.open();
      call.dispose();
      vi.useRealTimers();
    }
  },
);

it("correlates host consent refusal to the exact reviewed service and digest", async () => {
  const error = {
    kind: "consent_needed",
    message: "private",
    key: tree.service,
    digest,
    reason: "disabled",
  };
  const args = {
    h,
    spec: { ...spec, name: tree.service, host: true },
    placement: { placementId: "p7", generation: 7 },
    rules: baseline,
  };
  const { call, options } = setup("ensureService", args, 19, () => ({
    type: "res",
    id: "r19",
    body: { ok: false, error },
  }));
  try {
    const t = prepareLocal(call, options);
    const reply = await t.dispatch(call, t.step);
    expect(reply).toMatchObject({
      ok: false,
      error: { kind: "access", code: "host_consent_missing", details: { reason: "disabled" } },
    });
    expect(JSON.stringify(reply)).not.toContain("private");
    error.key = "other.service";
    const next = prepareLocal(call, options);
    await expect(next.dispatch(call, next.step)).rejects.toBeDefined();
  } finally {
    call.dispose();
  }
});
it("does not acknowledge a failed recorder even for a typed offline failure", async () => {
  const { cb, options, controller, acks } = callbacks();
  await cb.onHello("d7", hello, controller.signal, info);
  options.devices.serviceEvent.mockRejectedValue(new sdk.DeviceOfflineError("d7"));
  await expect(cb.onFrame("d7", event, info)).rejects.toBeDefined();
  expect(acks).not.toHaveBeenCalled();
});

it("bounds direct delivery including a stalled authority check and fences its late completion", async () => {
  vi.useFakeTimers();
  const release = gate();
  const { call, run, current, send } = emergency(kill, () => null);
  try {
    current.mockImplementationOnce(async () => {
      await release.promise;
      return { ...identity, processIdentity };
    });
    let outcome = "pending";
    const pending = run().then(
      () => {
        outcome = "accepted";
      },
      () => {
        outcome = "refused";
      },
    );
    await vi.advanceTimersByTimeAsync(10000);
    expect(outcome).toBe("refused");
    release.open();
    await pending;
    expect(send).not.toHaveBeenCalled();
  } finally {
    call.dispose();
    release.open();
    vi.useRealTimers();
  }
});
it("retains the original service admission across a suspended authorization", async () => {
  const original = structuredClone({ ...service, name: tree.service, admission });
  const endpoint = capture("local", ["admission"]);
  const { call, options, current } = setup("serviceRequest", original, 26, (w) =>
    endpoint.receiveJson(w),
  );
  const entered = gate(),
    release = gate();
  try {
    current.mockImplementationOnce(async () => {
      entered.open();
      await release.promise;
      return identity;
    });
    const t = prepareLocal(call, options);
    const result = t.dispatch(call, t.step);
    await entered.promise;
    original.admission.action.messageId = "changed";
    original.admission.treeId = "other";
    original.admission.initiator = "person";
    original.body.fill(0);
    release.open();
    await result;
    endpoint.done();
  } finally {
    release.open();
    call.dispose();
  }
});
it.each(cases)(
  "rejects nested overrides throughout %s before authorization",
  async (_, method, id, args) => {
    const { call, options, send } = setup(method, args, id);
    try {
      const t = prepareLocal(call, options);
      const visit = async (value: unknown, path: string[]): Promise<void> => {
        if (
          value &&
          typeof value === "object" &&
          !(value instanceof Uint8Array) &&
          Object.keys(value).length
        ) {
          for (const [field, v] of Object.entries(value)) await visit(v, [...path, field]);
          return;
        }
        let injected: unknown = "override";
        for (const key of path.toReversed()) injected = { [key]: injected };
        await expect(
          t.dispatch(call, { ...t.step, args: injected } as typeof t.step),
        ).rejects.toBeDefined();
      };
      await visit(args, []);
      expect(call.check).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    } finally {
      call.dispose();
    }
  },
);

it("holds one place for consent and limits a sustained callback backlog", async () => {
  vi.useFakeTimers();
  const blocked = gate();
  const close = vi.fn();
  const seen: string[] = [];
  const bytes = new CallbackBytes();
  const queue = new CallbackQueue(
    bytes,
    async (text) => {
      await blocked.promise;
      seen.push(text);
    },
    close,
  );
  try {
    for (let n = 0; n < 90; n++) queue.push("event", true);
    queue.push("consent", false);
    expect(queue.frames).toBe(32);
    expect(bytes.used).toBe(31 * 5 + 7);
    await vi.advanceTimersByTimeAsync(OVERLOAD_MS - 1);
    expect(close).not.toHaveBeenCalled();
    blocked.open();
    await queue.drained();
    expect(seen).toEqual([...Array(31).fill("event"), "consent"]);
    expect(bytes.used).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(close).not.toHaveBeenCalled();
  } finally {
    blocked.open();
    queue.dispose();
    vi.useRealTimers();
  }
});
it("bounds bytes on one connection and across a gateway and closes only sustained pressure", async () => {
  vi.useFakeTimers();
  const blocked = gate();
  const close = vi.fn();
  const bytes = new CallbackBytes();
  const queues = Array.from(
    { length: 8 },
    () => new CallbackQueue(bytes, () => blocked.promise, close),
  );
  try {
    const chunk = "x".repeat(1024 * 1024);
    const first = queues[0] as CallbackQueue;
    for (let n = 0; n < 20; n++) first.push(chunk, true);
    expect(first.bytes).toBeLessThanOrEqual(CONNECTION_BYTES);
    expect(first.frames).toBeLessThan(20);
    for (const q of queues.slice(1)) for (let n = 0; n < 10; n++) q.push(chunk, true);
    expect(bytes.used).toBeLessThanOrEqual(REPLICA_BYTES);
    expect(queues.at(-1)?.frames).toBeLessThan(10);
    await vi.advanceTimersByTimeAsync(OVERLOAD_MS - 1);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledWith(1013);
    const full = vi.fn();
    const consent = new CallbackQueue(bytes, async () => {}, full);
    consent.push("update", false, true);
    await consent.drained();
    expect(full).not.toHaveBeenCalled();
    consent.dispose();
  } finally {
    blocked.open();
    for (const q of queues) q.dispose();
    await Promise.all(queues.map((q) => q.drained()));
    expect(bytes.used).toBe(0);
    vi.useRealTimers();
  }
});

it("paces the 33rd callback without closing the socket or blocking its replies", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const close = vi.fn();
  const deliver = vi.fn(async () => {});
  const q = new CallbackQueue(new CallbackBytes(), deliver, close);
  try {
    for (let n = 0; n < 32; n++) q.push("event", false);
    await q.drained();
    q.push("event", false);
    await vi.advanceTimersByTimeAsync(7);
    expect(deliver).toHaveBeenCalledTimes(32);
    await vi.advanceTimersByTimeAsync(1);
    await q.drained();
    expect(deliver).toHaveBeenCalledTimes(33);
    expect(close).not.toHaveBeenCalled();
  } finally {
    q.dispose();
    vi.useRealTimers();
  }
});

it("replaces only queued consent and releases bytes after disconnect during delivery", async () => {
  const bytes = new CallbackBytes();
  const started = gate(),
    finish = gate();
  const seen: string[] = [];
  const close = vi.fn(),
    warn = vi.fn();
  const q = new CallbackQueue(
    bytes,
    async (text) => {
      seen.push(text);
      started.open();
      await finish.promise;
    },
    close,
    warn,
  );
  try {
    q.push("first", false, true);
    await started.promise;
    q.push("second", false, true);
    q.push("third", false, true);
    expect(q.frames).toBe(2);
    expect(bytes.used).toBe(10);
    finish.open();
    await q.drained();
    expect(seen).toEqual(["first", "third"]);
    for (let n = 0; n < 60; n++) q.push("service", true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  } finally {
    finish.open();
    q.dispose();
    await q.drained();
  }
  expect(bytes.used).toBe(0);
  const running = gate(),
    end = gate();
  const active = new CallbackQueue(
    bytes,
    async () => {
      running.open();
      await end.promise;
    },
    close,
  );
  active.push("event", true);
  await running.promise;
  active.dispose();
  end.open();
  await active.drained();
  expect(bytes.used).toBe(0);
  expect(bytes.reserved).toBe(0);
});

it("accounts for consent outside the shared pool without limiting sockets", async () => {
  const bytes = new CallbackBytes();
  const queues = Array.from(
    { length: 8200 },
    () => new CallbackQueue(bytes, async () => {}, vi.fn()),
  );
  expect(bytes.reserved).toBe(8200 * 256);
  expect(bytes.shared).toBe(0);
  for (const q of queues) q.dispose();
  await Promise.all(queues.map((q) => q.drained()));
  expect(bytes.reserved).toBe(0);
});

it("prefers new consent over redelivery of the interrupted snapshot", async () => {
  const bytes = new CallbackBytes();
  const close = vi.fn();
  const seen: string[] = [];
  const entered = gate(),
    release = gate();
  const queue = new CallbackQueue(
    bytes,
    async (text): Promise<undefined | "redeliver"> => {
      seen.push(text);
      if (text === "first") {
        entered.open();
        await release.promise;
        return "redeliver";
      }
    },
    close,
  );
  try {
    queue.push("first", false, true);
    await entered.promise;
    queue.push("second", false, true);
    queue.push("last", false, true);
    release.open();
    await queue.drained();
    expect(seen).toEqual(["first", "last"]);
    expect(bytes.used).toBe(0);
    expect(close).not.toHaveBeenCalled();
  } finally {
    release.open();
    queue.dispose();
  }
});

it("charges a new snapshot when it replaces an already recorded consent retry", async () => {
  const seen: Array<[string, boolean]> = [];
  const waiting = gate(),
    resume = gate();
  const q = new CallbackQueue(
    new CallbackBytes(),
    async (text, recorded): Promise<undefined | "redeliver"> => {
      seen.push([text, recorded]);
      if (text === "first") return "redeliver";
    },
    vi.fn(),
    () => {},
    async () => {
      if (seen.length) {
        waiting.open();
        await resume.promise;
      }
    },
  );
  try {
    q.push("first", false, true);
    await waiting.promise;
    q.push("new", false, true);
    resume.open();
    await q.drained();
    expect(seen).toEqual([
      ["first", false],
      ["new", false],
    ]);
  } finally {
    resume.open();
    q.dispose();
  }
});

// StagedDevice.report on Darwin arm64, with synthetic paths and consent epoch.
const home = "/Users/owner";
const directory = `${home}/.capybara/devices/${machineId}`;
const macHello = {
  roots: {
    workspace: `${home}/.capybara/workspace/${machineId}`,
    skills: `${directory}/skills`,
    tmp: `${directory}/tmp`,
  },
  sessionIsolation: false,
  features: ["networkReport", "projects", "hostServices"],
  home,
  consent: {
    epoch: "0123456789abcdefghijkl",
    revision: 1,
    outsideSandbox: true,
    hostServices: false,
  },
};
// A full-access device-local create persists its binding generation alongside the roots.
// The same instance can be suspended when the provider moves to isolation.
const storedHandle = { ...h, roots: macHello.roots, generation: "1797860000000" };

it("refreshes the isolated report on a macOS hello with a stored local instance", async () => {
  const { signal } = new AbortController();
  const controller = new AbortController();
  const body = macHello;
  const handle = storedHandle;
  const report = vi.fn();
  const ctx = {
    signal,
    devices: { serviceEvent: vi.fn() },
    dialIn: { request: vi.fn() },
    async refreshConnectionReport(ticket: object) {
      await takeConnectionReport(ticket).read({ ...device, handle }, signal);
    },
  } as unknown as KernelExtensionContext;
  const { handler } = await connectDevice(
    {
      protocol,
      orgId: "o7",
      deviceId: "d7",
      connection,
      maxFrameBytes: 69632,
      signal: controller.signal,
      ready: () => false,
      pendingConsent: () => false,
      deferReport: vi.fn(),
      ownsLease: async () => true,
      current: async () => true,
      released: async () => false,
      fence: vi.fn(),
    },
    {
      ctx,
      provider: "device-local",
      revision: "rev",
      snapshot: descriptor,
      quota: new IsolatedExtensionQuota(),
      codecSinkBudget: new CodecSinkBudget(),
      authorize: async () => ({ signal, confirm: async () => true, release: vi.fn() }),
      async invoke(method, payload, lifetime, _confirm, _deadline, pull) {
        if (method === "report") {
          report(payload);
          return {
            method,
            ok: true,
            value: {
              revision: "1",
              home: body.home,
              description: { en: "Mac", zh: "电脑" },
              limits: [],
              reset: false,
            },
          };
        }
        return receiveDeviceCallback(
          payload,
          lifetime ?? signal,
          {
            async onHello() {
              return { ok: true };
            },
          },
          (t) => pull?.(t.handle) ?? Promise.reject(new Error("Missing pull")),
          method,
        );
      },
    },
  );
  try {
    await expect(handler.onHello("d7", body, signal, info)).resolves.toEqual({ ok: true });
    expect(report).toHaveBeenCalledWith({
      method: "report",
      args: { device: { ...device, handle: { id: storedHandle.id, roots: body.roots } } },
    });
  } finally {
    controller.abort();
  }
});

it("resumes the same stored instance under the broker's generation after a placement change", async () => {
  const endpoint = capture("local", ["resume"]);
  const { call, options, send } = setup("resume", { h: storedHandle, rules: baseline }, 2, (w) =>
    endpoint.receiveJson(w),
  );
  try {
    const transport = prepareLocal(call, options);
    await expect(transport.dispatch(call, transport.step)).resolves.toMatchObject({
      ok: true,
      method: "resume",
    });
    endpoint.done();
    expect(send).toHaveBeenCalledOnce();
    refused(() => prepareLocal({ ...call, generation: storedHandle.generation }, options));
  } finally {
    call.dispose();
  }
});

it.each(["", "-1", "12345678901234567", 7])(
  "rejects a malformed stored generation %j before resume",
  (generation) => {
    const { call, options, send } = setup("resume", {
      h: { ...storedHandle, generation },
      rules: baseline,
    });
    try {
      expect(() => prepareLocal(call, options)).toThrow("Invalid isolated RPC frame");
      expect(send).not.toHaveBeenCalled();
    } finally {
      call.dispose();
    }
  },
);

it("keeps stored binding generations specific to device-local inputs", () => {
  const other = parseDeviceDescriptor("other", descriptor, { protocol });
  const request = { method: "resume", args: { h: storedHandle, rules: baseline } };
  expect(() => parseDeviceCall(request, { descriptor: other })).toThrow(
    "Invalid isolated RPC frame",
  );
  const networkFence = { token: 17 };
  const result = parseDeviceCall(
    { method: "resume", args: { h: { ...storedHandle, networkFence }, rules: baseline } },
    { descriptor },
  );
  expect(result.args).toEqual({
    h: { ...h, roots: macHello.roots, networkFence },
    rules: baseline,
  });
  expect(storedHandle.generation).toBe("1797860000000");
});

it("refuses oversized service metadata before the first upload with the frame limit", () => {
  const args = { h, spec: { ...spec, args: ["例".repeat(24000)] }, rules: baseline };
  const { call, options, send } = setup("ensureService", args);
  try {
    expect(() => prepareLocal(call, options)).toThrow(/65536-byte frame limit.*Reduce file paths/);
    expect(send).not.toHaveBeenCalled();
  } finally {
    call.dispose();
  }
});

it.each(["receipt", "connection", "abort"] as const)(
  "never starts after a failed service upload %s",
  async (failure) => {
    const files = { "main.js": new Uint8Array(70000) };
    const { call, options, send } = setup("ensureService", {
      h,
      spec: { ...spec, files },
      rules: baseline,
    });
    const dispose = vi.fn();
    const stage = vi.fn(async (wire: string) => {
      const { frame } = JSON.parse(wire);
      const next = frame.body.offset + Buffer.byteLength(frame.body.data, "base64");
      if (failure === "abort" && next === frame.body.total) call.dispose();
      return {
        type: "res",
        id: frame.id,
        body: { ok: true, result: { id: frame.body.id, next: failure === "receipt" ? 0 : next } },
      };
    });
    options.gateway.captureUpload = async () => ({
      gateway: {
        ...options.gateway,
        send: stage,
        ...(failure === "connection" && { connectionId: "00000000-0000-4000-a000-000000000002" }),
      },
      dispose,
    });
    try {
      const t = prepareLocal(call, options);
      await expect(t.dispatch(call, t.step)).rejects.toBeDefined();
      expect(send).not.toHaveBeenCalled();
      expect(stage).toHaveBeenCalledTimes({ connection: 0, receipt: 1, abort: 2 }[failure]);
      expect(dispose).toHaveBeenCalledTimes(failure === "abort" ? 2 : 1);
    } finally {
      call.dispose();
    }
  },
);

it.each([
  [0, 44000, true],
  [0, 44001, false],
  [5000, 34000, true],
  [5000, 39000, false],
] as const)(
  "charges preparation (%i ms) and staging (%i ms) against the capture before launch",
  async (preparationMs, stagingMs, fits) => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const files = { "main.js": new Uint8Array(70000) };
    const { call, options, send } = setup(
      "ensureService",
      { h, spec: { ...spec, files }, rules: baseline },
      1,
      () => ({
        type: "res",
        id: "r1",
        body: {
          ok: true,
          result: { ...running, filesDigest: sdk.deviceServiceFilesDigest(files) },
        },
      }),
    );
    options.timeoutMs = 60000;
    options.gateway.now = () => options.gateway.queuedAt + performance.now();
    options.gateway.captureUpload = async () => ({
      gateway: {
        ...options.gateway,
        send: async (wire) => {
          const { frame } = JSON.parse(wire);
          const next = frame.body.offset + Buffer.byteLength(frame.body.data, "base64");
          if (next === frame.body.total) vi.advanceTimersByTime(stagingMs);
          return {
            type: "res",
            id: frame.id,
            body: { ok: true, result: { id: frame.body.id, next } },
          };
        },
      },
      dispose: vi.fn(),
    });
    try {
      const t = prepareLocal(call, options);
      vi.advanceTimersByTime(preparationMs);
      // Sandbox readiness takes 15 s and its answer margin takes another second.
      // Preparation shortens the original admitted duration, which starts at queuedAt.
      if (fits) {
        await expect(t.dispatch(call, t.step)).resolves.toMatchObject({ ok: true });
        expect(send).toHaveBeenCalledOnce();
        expect(JSON.parse(send.mock.calls[0]?.[0] ?? "").frame.deadlineMs).toBe(
          60000 - preparationMs,
        );
      } else {
        await expect(t.dispatch(call, t.step)).rejects.toBeDefined();
        expect(send).not.toHaveBeenCalled();
      }
    } finally {
      call.dispose();
      vi.useRealTimers();
    }
  },
);

it.each([true, false])(
  "treats a correlated device denial as unsent only for an answer (%s)",
  async (answer) => {
    const { call, options } = setup(
      "serviceRequest",
      { ...service, name: tree.service, admission: answer ? answerAdmission : admission },
      26,
      () => ({
        type: "res",
        id: "r26",
        body: { ok: false, error: { kind: "denied", message: "Host permission denied" } },
      }),
    );
    try {
      const t = prepareLocal(call, options);
      await expect(t.dispatch(call, t.step)).resolves.toMatchObject({
        ok: false,
        error: { kind: answer ? "notSent" : "scope" },
      });
    } finally {
      call.dispose();
    }
  },
);
