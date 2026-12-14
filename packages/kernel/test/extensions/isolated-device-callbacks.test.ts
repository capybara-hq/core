import { PassThrough } from "node:stream";
import { hostCallSubject } from "@capybara-hq/plugin-sdk";
import { createFakeAppKey } from "@capybara-hq/testing";
import { afterEach, expect, it, vi } from "vitest";
import {
  dispatchDeviceCallback,
  receiveDeviceCallback,
} from "../../src/dial-in/control-callback.js";
import { CallbackScheduler } from "../../src/extensions/isolated/callback-scheduler.js";
import {
  DeviceControls,
  readDeviceBody,
} from "../../src/extensions/isolated/codecs/device-controls.js";
import {
  CodecInvocation,
  type CodecScope,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import { IsolatedRpcPeer, type RpcHandler } from "../../src/extensions/isolated/rpc.js";
import { gate } from "../helpers/runs.js";

const peers: IsolatedRpcPeer[] = [];
afterEach(() => {
  for (const peer of peers.splice(0)) peer.close();
});
const connectionId = "8b5ba645-21fa-4528-9456-f2377cbe0349";
const canary = `cap_dev_${"x".repeat(43)}`;
function pair(override?: RpcHandler) {
  const scope: CodecScope = {
    mode: "org",
    role: "gateway",
    lane: "A",
    orgId: "org",
    revision: "rev",
    invocation: "test",
  };
  const invocation = new CodecInvocation<unknown, unknown>(scope, {
    parentDeadline: performance.now() + 10000,
    maxTimeoutMs: 10000,
    maxReferences: 8,
  });
  const budget = new CodecSinkBudget();
  const check = vi.fn(async () => true);
  const connection = {
    machineId: "machine",
    connectionId,
    leaseGeneration: "private-fence",
    credential: canary,
  };
  const controls = new DeviceControls(invocation, {
    deviceId: "device",
    provider: "local",
    generation: "gen",
    connection,
    maxFrameBytes: 160000,
    budget,
    check,
  });
  const scheduler = new CallbackScheduler({ hardLimit: 2, target: () => 1 });
  const toKernel = new PassThrough();
  const toChild = new PassThrough();
  const frames: Buffer[] = [];
  toChild.on("data", (chunk: Buffer) => frames.push(Buffer.from(chunk)));
  const kernel = new IsolatedRpcPeer(toKernel, toChild, {
    handle: controls.handler(scope),
    onClose: () => invocation.close(),
  });
  const handler = {
    onHello: vi.fn(async () => ({ ok: true as const })),
    onFrame: vi.fn(async () => {}),
    onClose: vi.fn(async () => {}),
  };
  const child = new IsolatedRpcPeer(toChild, toKernel, {
    handle:
      override ??
      ((_method, data, signal) =>
        receiveDeviceCallback(data, signal, handler, (ticket) =>
          child.call("device.control", ticket, { signal }),
        )),
  });
  peers.push(kernel, child);
  const run = (event: Parameters<typeof dispatchDeviceCallback>[1]) =>
    dispatchDeviceCallback(controls, event, scheduler, kernel);
  return { run, handler, frames, invocation, budget, child, kernel, controls };
}

it("sends the authenticated identity and a credit-framed hello without connection secrets", async () => {
  const { run, handler, frames, invocation, budget } = pair();
  const body = { hello: "a".repeat(140000) };
  await expect(run({ kind: "hello", body })).resolves.toEqual({ ok: true });
  expect(handler.onHello).toHaveBeenCalledWith("device", body, expect.any(AbortSignal), {
    orgId: "org",
    machineId: "machine",
    connectionId,
  });
  const wire = Buffer.concat(frames).toString();
  expect(wire).toContain("machine");
  expect(wire).not.toContain(canary);
  expect(wire).not.toContain("private-fence");
  expect(invocation.referenceCount).toBe(0);
  expect(budget.usedBytes).toBe(0);
});

it("awaits close of the original machine with a separate terminal invocation", async () => {
  const { run, handler } = pair();
  await run({ kind: "close", reason: "replaced" });
  expect(handler.onClose).toHaveBeenCalledWith("device", "replaced", {
    orgId: "org",
    machineId: "machine",
    connectionId,
  });
});

it.each([null, { ok: true }, { ok: true, approved: true }])(
  "refuses incomplete hello reply %#",
  async (reply) => {
    const { run, budget } = pair(() => reply);
    await expect(run({ kind: "hello", body: {} })).rejects.toBeDefined();
    expect(budget.usedBytes).toBe(0);
  },
);

it("rejects a forged terminal callback ID", async () => {
  const { run } = pair(() => ({ callback: "0".repeat(32), done: true }));
  await expect(run({ kind: "close", reason: "deleted" })).rejects.toBeDefined();
});

it("blocks a machine credential in an unsolicited payload before sending", async () => {
  const { run, frames } = pair();
  await expect(run({ kind: "frame", body: { bad: canary } })).rejects.toBeDefined();
  expect(Buffer.concat(frames).toString()).not.toContain(canary);
});

it("closes a live invocation on lane loss without accepting a late success", async () => {
  const { run, invocation, budget } = pair(() => {
    invocation.close();
    return { ok: true };
  });
  await expect(run({ kind: "hello", body: {} })).rejects.toBeDefined();
  expect(budget.usedBytes).toBe(0);
});

it("binds a signed operation across RPC and rejects the raw request method", async () => {
  const { controls, child, frames } = pair();
  const key = await createFakeAppKey();
  const scope = { mode: "ask", roots: ["~/project"] };
  const approval = await key.sign({
    v: 1,
    kind: "host-call",
    orgId: "org",
    deviceId: "device",
    keysEpoch: "epoch",
    origin: "https://example.org",
    service: "test.echo",
    lifetime: "call",
    scope,
    subject: await hostCallSubject(scope),
    issuedAt: 1800000000000,
    expiresAt: 1800000900000,
    nonce: "AAAAAAAAAAAAAAAAAAAAAA",
  });
  const frame = {
    op: "service.request",
    name: "test.echo",
    body: "AQ==",
    timeoutMs: 500,
    approvals: [approval],
  };
  const send = vi.fn(async (_id: string, _body: unknown) => ({ ok: true }));
  const ref = controls.request(frame, 500, send);
  const expected = JSON.stringify(frame);
  scope.mode = "changed";
  await expect(child.call("dialIn.request", ref)).rejects.toBeDefined();
  expect(send).not.toHaveBeenCalled();
  const reply = await child.call("device.control", ref);
  expect(JSON.stringify(send.mock.calls[0]?.[1])).toEqual(expected);
  expect(await readDeviceBody(reply, 160000, (t) => child.call("device.control", t))).toEqual({
    ok: true,
  });
  expect(Buffer.concat(frames).toString()).not.toContain(approval.keyId);
});

it("ignores late service event completion after loss of the controlling peer", async () => {
  const { controls, child, kernel, invocation } = pair();
  const started = gate();
  const commit = gate();
  const receipt = controls.serviceEvent(
    { service: "echo", seq: 1, body: Uint8Array.of(1) },
    async () => {
      started.open();
      await commit.promise;
    },
  );
  const outcome = child.call("device.control", receipt);
  await started.promise;
  kernel.close();
  child.close();
  commit.open();
  await expect(outcome).rejects.toBeDefined();
  expect(invocation.signal.aborted).toBe(true);
});

it("refuses a terminal notification with leftover live operation authority", async () => {
  const { run, controls, handler } = pair();
  controls.request({ op: "service.request" }, 900, vi.fn());
  await expect(run({ kind: "close", reason: "offline" })).rejects.toBeDefined();
  expect(handler.onClose).not.toHaveBeenCalled();
});

it("does not send a machine credential through binary stream data", async () => {
  const { controls, child, frames, invocation } = pair();
  const open = controls.openStream({ service: "svc" }, async () => ({
    close: vi.fn(),
    send: vi.fn(),
    closed: new Promise<{ reason: string }>(() => {}),
    messages: (async function* () {
      yield Buffer.from(canary);
    })(),
  }));
  const { read } = (await child.call("device.control", open)) as { read: unknown };
  await expect(child.call("device.control", read)).rejects.toBeDefined();
  expect(Buffer.concat(frames).toString()).not.toContain(Buffer.from(canary).toString("base64"));
  invocation.close();
});
