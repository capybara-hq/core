import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import * as sdk from "@capybara-hq/plugin-sdk";
import { DEVICE_PROVIDER_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BrokerOptions, createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import {
  deviceProviderCodec,
  parseDeviceDescriptor,
} from "../../src/extensions/isolated/codecs/device-provider.js";
import * as failures from "../../src/extensions/isolated/codecs/device-provider-errors.js";
import { encodeCodecFrame } from "../../src/extensions/isolated/codecs/framing.js";
import { CodecInvocation, CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { inProcessDocker } from "../../src/extensions/isolated/device-docker-host.js";
import { runDeviceBroker } from "../../src/extensions/isolated/device-provider-broker.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { CANCELLATION_GRACE_MS } from "../../src/extensions/isolated/lanes.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import { decodeFrame, readFrameHeader, VERSION } from "../../src/extensions/isolated/rpc-frame.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { linkSignals } from "../../src/linked-signal.js";
import { SANDBOX_SECCOMP_OPT } from "../../src/sandbox/device-engine-guard/seccomp-profile.js";
import { NetworkRepublishRequiredError } from "../../src/sandbox/network-republish.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import {
  mapSandboxError,
  OUTCOME_UNKNOWN_TOOL_TEXT,
} from "../../src/tools/builtins/sandbox/common.js";
import { capture } from "../fixtures/plugins/isolated-device-provider/capture.js";

const lane = {
  mode: "org",
  orgId: "org",
  role: "worker",
  revision: "rev",
  invocation: "test",
  lane: "A",
} as const;
const id = (n: number) => `01941f29-7c00-4000-8000-00000000000${n}`;
const tag = "01d1a949-e568-7000-8000-000000000007";
const identity = {
  orgId: "org",
  deviceId: "0b7e9a52-3c41-4d8e-9f10-7a2b3c4d5e6f",
  generation: id(1),
  provider: "device-docker",
  deploymentId: "deployment",
  engineId: "engine",
  resourceId: "c7".repeat(32),
  allocationId: id(4),
  role: "instance",
  fence: "9",
};
const image = `registry.invalid/sandbox@sha256:${"a".repeat(64)}`;
const profile = {
  identity,
  fileSystem: { allocationId: id(2) },
  image,
  egressImage: `registry.invalid/egress@sha256:${"b".repeat(64)}`,
  agentDigest: "d".repeat(64),
  memory: 536870912,
  nanoCpus: 1_000_000_000,
  diskMb: 1024,
  runtime: "runc" as const,
  egress: { network: "cap-sandbox", deniedCidrs: [], refuseOpenNetwork: false },
};
/** The device's published network rules and their fence (the fixture's serving proxy). */
const net = { publicNetwork: { allowlist: ["example.com"] }, networkFence: "9" };
/** The Docker cloud call these tests drive: a file stat through one attached agent exec. */
const stat = { method: "stat", path: "/workspace/a.txt", ...net } as const;
const exec = {
  method: "exec",
  tag,
  command: "printf ok",
  cwd: "/workspace",
  timeoutMs: 5000,
} as const;
const secrets = {
  registryAuth: "registry-host-value",
  secretEnv: "env-host-sentinel",
  secureInput: "stdin-7!",
};
const proof = {
  engineId: "engine",
  deploymentId: "deployment",
  origin: "http://engine.invalid",
  image,
  runtime: "runc" as const,
  imagesReady: true,
};
function sortKeys(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
}
const fault = new Error("private-message", { cause: new Error("private-cause") });
fault.stack = "private-stack";
afterEach(() => vi.restoreAllMocks());

/** The agent steps of one short attached exec in the Docker fixture. */
type Steps = Parameters<typeof capture<"docker">>[1];
const agent = (name: string) =>
  [`${name}Exec`, `${name}ExecInspect`, `${name}Attach`] as unknown as Steps;
const statSteps: Steps = ["egressServing", "running", ...agent("stat")];
function fixture(
  local = false,
  now = () => performance.now(),
  steps: Steps = statSteps,
  keys: Record<string, string> = {},
  plugin = identity.provider,
  laneStartBudgetMs?: number,
) {
  const parent = new AbortController(),
    holder = new AbortController();
  const link = linkSignals([parent.signal, holder.signal]);
  const call: BoundDeviceCall<"stat"> = {
    ...identity,
    generation: id(4),
    instanceId: identity.resourceId,
    revision: "rev",
    holder: "held",
    point: DEVICE_PROVIDER_EXTENSION_POINT,
    method: "stat",
    principal: { kind: "worker" },
    signal: link.signal,
    parentDeadline: performance.now() + 30000,
    check: vi.fn(async () => {}),
    dispose: vi.fn(link.dispose),
  };
  const codec = new CodecInvocation<unknown, unknown>(local ? gatewayLane : lane, {
    parentDeadline: call.parentDeadline,
    maxTimeoutMs: 30000,
    ...(laneStartBudgetMs && { laneStartBudgetMs }),
    maxReferences: 16,
    now,
    signal: link.signal,
  });
  const log = vi.fn(),
    metric = vi.fn(),
    network = vi.fn(async () => true);
  const current = vi.fn(() => true);
  const broker = createIsolatedBroker({
    plugin: local ? "device-local" : plugin,
    revision: "rev",
    ctx: { log: { warn: log, info: log, error: log } } as unknown as BrokerOptions["ctx"],
    current,
    network,
    observer: { streamFrame: metric } as unknown as BrokerOptions["observer"],
    keys: vi.fn(),
    effects: vi.fn(),
  });
  const endpoint = capture("docker", steps, { seccompOpt: SANDBOX_SECCOMP_OPT, ...keys });
  const received: unknown[] = [];
  const route = {
    ...proof,
    attest: vi.fn(async () => proof),
    bind: async () => true,
    secret: (k: "registryAuth") => secrets[k],
    send: vi.fn(async (wire: string, _signal?: AbortSignal): Promise<unknown> => {
      received.push(JSON.parse(wire));
      return endpoint.receiveJson(wire);
    }),
    attach: vi.fn(async (wire: string, stdin: Buffer, _signal?: AbortSignal) => {
      received.push(JSON.parse(wire));
      const frame = JSON.parse(stdin.subarray(4).toString("utf8"));
      const reply = endpoint.receive({ attach: JSON.parse(wire), frame }) as { frame: unknown };
      // The agent's canonical JSON: keys sorted at every level.
      const body = Buffer.from(JSON.stringify(reply.frame, (_, v) => sortKeys(v)));
      const head = Buffer.alloc(4);
      head.writeUInt32BE(body.length);
      return Buffer.concat([head, body]);
    }),
  };
  return {
    parent,
    holder,
    call,
    codec,
    broker,
    network,
    current,
    log,
    metric,
    route,
    endpoint,
    received,
  };
}
const unknown = "Device operation outcome is unknown";
const denied = { ok: false, error: { kind: "ordinary", message: "Device provider failed" } };
type Fixture = ReturnType<typeof fixture>;
type Child = (scope: Invocation, args: unknown[]) => Promise<unknown>;
function closed(f: Fixture) {
  expect(f.call.dispose).toHaveBeenCalledOnce();
  expect(f.codec.referenceCount).toBe(0);
  for (const source of [f.parent, f.holder])
    expect(getEventListeners(source.signal, "abort")).toHaveLength(0);
}
function clean(f: Fixture, frames: unknown[]) {
  const decoded = frames.map((payload, index) => {
    const bytes = encodeCodecFrame({ v: VERSION, t: "reply", id: index + 1, payload });
    const reassembled = Buffer.concat(
      Array.from({ length: Math.ceil(bytes.length / 3) }, (_, n) =>
        bytes.subarray(n * 3, n * 3 + 3),
      ),
    );
    const header = readFrameHeader(reassembled);
    expect(header.length).toBe(reassembled.length - 4);
    return decodeFrame(reassembled.subarray(4), header.binary, 30000);
  });
  const wire = JSON.stringify([...decoded, f.log.mock.calls, f.metric.mock.calls]);
  for (const value of [
    ...Object.values(secrets),
    "c3RkaW4tNyE=",
    "private-message",
    "private-stack",
    "private-cause",
  ])
    expect(wire).not.toContain(value);
  expect(f.network).not.toHaveBeenCalled();
}

function cloud(f: Fixture, child: Child) {
  const readEnv = vi.fn(() => secrets.secretEnv),
    readStdin = vi.fn(() => secrets.secureInput);
  const query = {
    selectAll: () => query,
    where: () => query,
    executeTakeFirst: async () => ({
      org_id: identity.orgId,
      allocation_id: identity.allocationId,
      provider: identity.provider,
      device_id: identity.deviceId,
      instance_generation: identity.generation,
      resource_role: "instance",
      engine_id: identity.engineId,
      deployment_id: identity.deploymentId,
      engine_resource_id: identity.resourceId,
      state: "bound",
      fence: identity.fence,
      cleanup_credential_ref: null,
    }),
  };
  const options: Parameters<typeof runDeviceBroker>[1] = {
    store: {
      db: { selectFrom: vi.fn(() => query) } as unknown as NonNullable<
        Parameters<typeof runDeviceBroker>[1]["store"]
      >["db"],
      describe: async () => ({
        orgId: identity.orgId,
        deviceId: identity.deviceId,
        allocationId: identity.allocationId,
        provider: identity.provider,
        engineId: identity.engineId,
        deploymentId: identity.deploymentId,
        version: null,
        namespace: "kernel",
        name: identity.provider,
        origin: proof.origin,
      }),
      open: async () => {
        throw new Error("Keyless deployment");
      },
    },
    // A stat carries no command inputs; the Docker exec credentials return with C4b's exec.
    execInputs: () => ({}),
    codec: f.codec,
    lanes: {
      invoke: async (_method, issue, scope) => {
        expect(scope.deviceWork).toBeUndefined();
        const args = typeof issue === "function" ? issue() : issue;
        scope.onExecBound?.({ invocation: lane.invocation });
        return child(scope, [...args]);
      },
    },
    effective: async () => ({
      engine: { kind: "device-docker", route: f.route, profile, work: stat },
    }),
  };
  return {
    options,
    readEnv,
    readStdin,
    run: () => withOrgScope(lane.orgId, () => runDeviceBroker(f.call, options)),
  };
}

it.each([
  "missing binding",
  "wrong org",
  "wrong lane",
  "wrong role",
  "wrong revision",
  "wrong grant",
  "missing requester",
  "swapped token",
  "bad type",
  "extra arg",
  "stale reference",
  "control",
  "unknown method",
  "raw network",
  "secret reference",
  "secret name",
  "hidden key",
  "hidden ref",
  "raised timeout",
  "substitute step",
  "substitute id",
  "aborted callback",
  "authority revoked",
  "before dispatch",
  "during attestation",
  "after reply",
  "send failure",
])("projects %s through the broker encoder for a live operation", async (branch) => {
  const f = fixture();
  const spy = vi.spyOn(failures, "encodeDeviceBrokerError");
  let callback: unknown;
  const t = cloud(f, async (scope, args) => {
    const requester = { ...lane } as Parameters<typeof f.broker>[4];
    const ac = new AbortController();
    let method = "broker.device.step";
    const step = args[1] as { step: string; localIds: string[] };
    expect(f.codec.referenceCount).toBe(1);
    switch (branch) {
      case "missing binding":
        delete scope.codec;
        break;
      case "wrong org":
        scope.orgId = "bad";
        break;
      case "wrong lane":
        Object.assign(requester ?? {}, { lane: "bad" });
        break;
      case "wrong role":
        scope.role = "gateway";
        break;
      case "wrong revision":
        Object.assign(requester ?? {}, { revision: "bad" });
        break;
      case "wrong grant":
        f.current.mockReturnValue(false);
        break;
      case "swapped token":
        args[0] = f.codec.issueHandle({});
        break;
      case "bad type":
        args[0] = 42;
        break;
      case "extra arg":
        args.push({});
        break;
      case "stale reference":
        expect(f.codec.releaseHandle(String(args[0]), lane)).toBe(true);
        break;
      case "control":
        method = "broker.device.control";
        break;
      case "unknown method":
        method = "broker.device.fetch";
        break;
      case "raw network":
        method = "broker.net.fetch";
        break;
      case "secret reference":
        method = "broker.secrets.configReference";
        break;
      case "hidden key":
        Object.defineProperty(step, "unknown", { value: "bad" });
        break;
      case "hidden ref":
        Object.defineProperty(step.localIds, "unknown", { value: "bad" });
        break;
      case "secret name":
        Object.assign(step, { secretEnv: { OTHER: "injected" } });
        break;
      // the exec's bound is the kernel's own call: a child cannot raise it (PR2b)
      case "raised timeout":
        Object.assign(step, { timeoutMs: 24 * 60 * 60 * 1000, req: { timeoutMs: 86_400_000 } });
        break;
      case "substitute step":
        step.step = "kill";
        break;
      case "substitute id":
        step.localIds[0] = "c7";
        break;
      case "aborted callback":
        ac.abort(fault);
        break;
      case "authority revoked":
        scope.authoritySignal = AbortSignal.abort(fault);
        break;
      case "before dispatch":
        vi.mocked(f.call.check).mockRejectedValueOnce(fault);
        break;
      case "during attestation":
        f.route.attest.mockImplementationOnce(async () => {
          f.current.mockReturnValue(false);
          return proof;
        });
        break;
      case "send failure":
        f.route.send.mockRejectedValueOnce(fault);
        break;
      case "after reply": {
        const send = f.route.send.getMockImplementation();
        if (!send) throw new Error("Missing receiver");
        f.route.send.mockImplementation(async (wire) => {
          const reply = await send(wire);
          f.current.mockReturnValue(false);
          return reply;
        });
      }
    }
    callback = await f.broker(
      method,
      args,
      scope,
      ac.signal,
      branch === "missing requester" ? undefined : requester,
    );
    return { method: "stat", ok: true, value: null };
  });
  const sent = ["send failure", "after reply"].includes(branch);
  // A request that may have reached the engine leaves its effect unknown.
  await expect(t.run()).rejects.toThrow(sent ? unknown : "Device provider failed");
  expect(callback).toStrictEqual(denied);
  expect(spy).toHaveBeenCalledTimes(2);
  expect(f.route.send).toHaveBeenCalledTimes(sent ? 1 : 0);
  if (branch === "during attestation") expect(f.route.attest).toHaveBeenCalledOnce();
  clean(f, [callback]);
  closed(f);
});

it("answers the child only an acceptance and consumes the handle before awaiting", async () => {
  const f = fixture();
  const spy = vi.spyOn(failures, "encodeDeviceBrokerError");
  const frames: unknown[] = [];
  let replay: unknown, accepted: unknown;
  const t = cloud(f, async (scope, args) => {
    frames.push(scope.config, args);
    const send = () => f.broker("broker.device.step", args, scope, f.call.signal, lane);
    const pending = send();
    replay = await send();
    accepted = await pending;
    frames.push(replay, accepted);
    return { method: "stat", ok: true, value: accepted };
  });
  await expect(t.run()).rejects.toThrow(unknown);
  expect(replay).toStrictEqual(denied);
  // The stat's answer (the file's size) stays host-side: the child learns only the acceptance.
  expect(accepted).toStrictEqual({ ok: true, value: { accepted: true } });
  expect(spy).toHaveBeenCalledTimes(2);
  expect(f.route.attach).toHaveBeenCalledOnce();
  f.endpoint.done();
  clean(f, frames);
  closed(f);
});

const gatewayLane = { ...lane, orgId: "o7", role: "gateway" } as const;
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
const connection = {
  machineId: "00000000-0000-4000-8000-000000000007",
  connectionId: "8b5ba645-21fa-4528-9456-f2377cbe0349",
  leaseGeneration: "lease7",
};
const localId = {
  orgId: "o7",
  accountId: "a7",
  deviceId: "d7",
  instanceId: "i7",
  generation: "7",
  ...connection,
  epoch: "e7",
  maxFrameBytes: 65536,
};
const req = {
  command: exec.command,
  cwd: exec.cwd,
  env: { LANG: "C.UTF-8" },
  timeoutMs: 5000,
  maxOutputBytes: 4096,
  tag,
  actor: { accountId: "a7", conversationId: "conv7", runId: "run7" },
  rules: { writeRoots: ["/workspace"], privateHosts: [], publicNetwork: "open" },
  authoritySource: "auto",
};
it("T16: a sibling grace teardown leaves an in-flight exec outcome unknown", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const f = fixture(true);
  const pipe = new PassThrough();
  const events: string[] = [];
  const peer = new IsolatedRpcPeer(new PassThrough(), pipe, {
    onClose: (_e, cause) => {
      events.push(cause);
    },
  });
  const sibling = new AbortController();
  const cancelled = peer
    .call("invoke", {}, { signal: sibling.signal, cancelGraceMs: CANCELLATION_GRACE_MS })
    .catch((e) => e.code);
  const machine = capture("local", ["exec"]);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let callback: Promise<unknown> | undefined;
  try {
    const result = withOrgScope("o7", () =>
      runDeviceBroker(
        {
          ...f.call,
          ...localId,
          connection,
          method: "exec",
          provider: "device-local",
          principal: { kind: "account", accountId: "a7", conversationId: "conv7" },
        },
        {
          codec: f.codec,
          effective: async () => ({
            engine: {
              kind: "device-local",
              descriptor,
              protocol,
              timeoutMs: 10000,
              budget: new CodecSinkBudget(),
              args: { h: { id: "i7" }, req },
              gateway: {
                ...localId,
                current: async () => localId,
                answerMarginMs: 1000,
                queuedAt: 1999999984900,
                now: () => 1999999985000,
                requestId: () => "r5",
                send: async (wire) => {
                  const reply = machine.receiveJson(wire);
                  events.push("sent");
                  await pending;
                  return reply;
                },
              },
            },
          }),
          lanes: {
            async invoke(_method, issue, scope) {
              const args = typeof issue === "function" ? issue() : issue;
              const waiting = peer.call("invoke", {});
              callback = f.broker(
                "broker.device.step",
                [...args],
                scope,
                f.call.signal,
                gatewayLane,
              );
              try {
                return await waiting;
              } catch (e) {
                events.push((e as { code: string }).code);
                throw e;
              }
            },
          },
        },
      ),
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["sent"]);
    sibling.abort();
    await vi.advanceTimersByTimeAsync(CANCELLATION_GRACE_MS);
    expect(await cancelled).toBe("cancelled");
    expect(events).toEqual(["sent", "grace", "closed"]);
    const error = await result;
    expect(error).toBeInstanceOf(sdk.SandboxOperationOutcomeUnknownError);
    expect(sdk.isDeviceRequestNotSent(error)).toBe(false);
    expect(mapSandboxError(error, undefined)).toMatchObject({ message: OUTCOME_UNKNOWN_TOOL_TEXT });
    release();
    await callback;
    expect(await result).toBe(error);
    machine.done();
    closed(f);
  } finally {
    release();
    peer.close();
    vi.useRealTimers();
  }
});

it.each([
  "success",
  "abort",
  "kill",
  "forged stop",
  "withdrawn before settlement",
  "forged gone",
  "forged notSent",
  "fragmented echo",
  "bearer",
  "cancel",
  "tampered receipt",
  "withheld receipt",
  "kill on step",
])("verifies local %s against the authenticated gateway", async (branch) => {
  const f = fixture(true);
  const kill = branch === "kill" || branch === "forged stop" || branch === "kill on step";
  // A stop ticket presented on the work path is refused before any frame.
  const onStep = branch === "kill on step";
  const call: BoundDeviceCall = {
    ...f.call,
    ...localId,
    connection,
    method: kill ? "kill" : "exec",
    provider: "device-local",
    principal: { kind: "account", accountId: "a7", conversationId: "conv7" },
  };
  const endpoint = capture("local", onStep ? [] : [kill ? "kill" : "secretExec"], secrets);
  const frames: unknown[] = [];
  const pin = { invocation: lane.invocation };
  const cancel = new AbortController();
  let callback: unknown;
  const cancelScope = vi.fn();
  const spy = vi.spyOn(failures, "encodeDeviceBrokerError");
  const run = () =>
    withOrgScope("o7", () =>
      runDeviceBroker(call, {
        codec: f.codec,
        ...(!kill && { cancel: cancel.signal }),
        ...(!kill && { execInputs: () => ({ secretEnv: { DEMO_KEY: () => secrets.secretEnv } }) }),
        effective: async () => ({
          engine: {
            kind: "device-local",
            descriptor,
            protocol,
            timeoutMs: 10000,
            budget: new CodecSinkBudget(),
            args: {
              h: { id: "i7" },
              ...(kill ? { tags: ["01d1a949-e568-7000-8000-000000000008"] } : { req }),
            },
            gateway: {
              ...localId,
              current: async () => localId,
              answerMarginMs: 1000,
              queuedAt: 1999999984900,
              now: () => 1999999985000,
              requestId: () => (kill ? "r9" : "r5"),
              send: async (wire) => {
                const result = endpoint.receiveJson(wire);
                if (branch === "abort") f.parent.abort(fault);
                if (branch === "cancel") {
                  Object.assign((result as { body: { result: object } }).body.result, {
                    exitCode: null,
                  });
                  cancel.abort(fault);
                }
                if (branch === "fragmented echo" || branch === "bearer") {
                  const secret =
                    branch === "bearer" ? `cap_dev_${"a".repeat(43)}` : secrets.secretEnv;
                  Object.assign((result as { body: { result: object } }).body.result, {
                    stdout: secret.slice(0, 6),
                    stderr: secret.slice(6),
                  });
                }
                return result;
              },
            },
          },
        }),
        lanes: {
          async invoke(method, issue, scope) {
            if (method === "device-provider.cancel") {
              cancelScope(scope, issue);
              return null;
            }
            const args = typeof issue === "function" ? issue() : issue;
            frames.push(args, scope.config);
            scope.onExecBound?.(pin);

            const reply = (await f.broker(
              kill && !onStep ? "broker.device.control" : "broker.device.step",
              [...args],
              scope,
              f.call.signal,
              gatewayLane,
            )) as { ok: boolean; value: unknown };
            frames.push(structuredClone(reply));
            callback = reply;
            if (branch === "withdrawn before settlement") f.current.mockReturnValue(false);
            if (branch === "forged gone" || branch === "forged notSent")
              return {
                method: "exec",
                ok: false,
                error: { kind: branch.slice(7), message: "refused" },
              };
            if (branch === "forged stop")
              return { method: "kill", ok: true, value: { killed: [], stopped: [] } };
            // The host holds the outcome; only the exact one-use receipt settles it.
            if (branch === "tampered receipt") return { method: "exec", receipt: randomUUID() };
            if (branch === "withheld receipt") return { method: "exec" };
            await scope.settleExec?.(reply.value, f.call.signal);
            return reply.value;
          },
        },
      }),
    );
  if (["success", "kill", "cancel"].includes(branch)) {
    await expect(run()).resolves.toMatchObject({ method: call.method, ok: true });
    expect(spy).not.toHaveBeenCalled();
    if (!kill)
      expect(callback).toStrictEqual({
        ok: true,
        value: { method: "exec", receipt: expect.any(String) },
      });
    if (branch === "cancel") {
      expect(cancelScope).toHaveBeenCalledOnce();
      expect(cancelScope.mock.calls[0]?.[1]).toEqual([pin.invocation]);
      expect(cancelScope.mock.calls[0]?.[0].execPin).toBe(pin);
      expect(cancelScope.mock.calls[0]?.[0].deviceWork).toBe("cancel");
    }
  } else {
    // Every other failing branch sent the frame: a lost, withheld or forged answer is unknown.
    await expect(run()).rejects.toThrow(onStep ? "Device provider failed" : unknown);
    if (
      branch.startsWith("forged") ||
      branch.endsWith("receipt") ||
      branch === "withdrawn before settlement"
    ) {
      expect(callback).toMatchObject({ ok: true });
      expect(spy).toHaveBeenCalledOnce();
    } else {
      expect(callback).toStrictEqual(denied);
      expect(spy).toHaveBeenCalledTimes(2);
    }
  }
  endpoint.done();
  expect(getEventListeners(cancel.signal, "abort")).toHaveLength(0);
  closed(f);
  clean(f, frames);
});

it.each([
  "config",
  "plaintext",
  "unsupported provider",
  "command inputs",
  "pre-abort",
  "lane",
  "release",
  "hostile failure",
])("projects %s failures outside the callback and always releases authority", async (branch) => {
  const f = fixture();
  const spy = vi.spyOn(failures, "encodeDeviceBrokerError");
  const t = cloud(f, async () => {
    throw fault;
  });
  // Command inputs exist only for exec and startBackground.
  if (branch === "command inputs")
    t.options.execInputs = () => ({ secretEnv: { DEMO_KEY: t.readEnv } });
  const effective = t.options.effective;
  t.options.effective = async (call) => {
    const config = await effective(call);
    switch (branch) {
      case "config":
        throw fault;
      case "hostile failure":
        throw new Proxy(
          {},
          {
            getPrototypeOf() {
              throw fault;
            },
          },
        );
      case "plaintext":
        return { ...config, plaintextRequired: true };
      case "unsupported provider":
        Object.assign(call, { provider: "other" });
        break;
    }
    return config;
  };
  if (branch === "release") {
    const release = vi.mocked(f.call.dispose).getMockImplementation();
    vi.mocked(f.call.dispose).mockImplementation(() => {
      release?.();
      throw fault;
    });
  }
  if (branch === "pre-abort") t.options.cancel = AbortSignal.abort(fault);
  const error = await t.run().catch((e: Error) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ message: "Device provider failed" });
  expect(spy).toHaveBeenCalledTimes(branch === "hostile failure" ? 2 : 1);
  expect(f.route.send).not.toHaveBeenCalled();
  expect(t.readEnv).not.toHaveBeenCalled();
  expect(t.readStdin).not.toHaveBeenCalled();
  closed(f);
  clean(f, [String(error)]);
});

it("refuses a swapped engine before invoking the child", async () => {
  const f = fixture();
  const t = cloud(f, async () => {
    throw fault;
  });
  const invoke = vi.spyOn(t.options.lanes, "invoke");
  const effective = t.options.effective;
  t.options.effective = async (call) => {
    const config = await effective(call);
    Object.assign(config.engine, { kind: "device-e2b" });
    return config;
  };
  await expect(t.run()).rejects.toThrow("Device provider failed");
  expect(invoke).not.toHaveBeenCalled();
  expect(f.route.send).not.toHaveBeenCalled();
  expect(t.readEnv).not.toHaveBeenCalled();
  closed(f);
});

it("detaches an uncooperative engine and both abort listeners after a holder revocation", async () => {
  const f = fixture();
  let callback: Promise<unknown> | undefined;
  f.route.send.mockImplementationOnce(() => {
    f.holder.abort(fault);
    return new Promise(() => {});
  });
  const t = cloud(f, async (scope, args) => {
    callback = f.broker("broker.device.step", args, scope, f.call.signal, lane);
    return callback;
  });
  await expect(t.run()).rejects.toThrow(unknown);
  expect(f.route.send).toHaveBeenCalledOnce();
  await expect(callback).resolves.toStrictEqual(denied);
  closed(f);
});

it.each([
  [1, "not sent"],
  [2, "unknown"],
] as const)(
  "classifies a Docker call whose send %i answers not sent as %s",
  async (failing, kind) => {
    const f = fixture();
    const receive = f.route.send.getMockImplementation();
    if (!receive) throw new Error("Missing receiver");
    let sends = 0;
    f.route.send.mockImplementation(async (...args) => {
      sends++;
      if (sends === failing) throw new sdk.DeviceRequestNotSentError("not sent");
      return receive(...args);
    });
    const t = cloud(f, async (scope, args) =>
      f.broker("broker.device.step", args, scope, f.call.signal, lane),
    );
    const error = await t.run().catch((e: unknown) => e);
    // Docker sends several times per call: once one send may have reached the engine, a later
    // "not sent" must not invite a retry of work that already ran.
    if (kind === "unknown") expect(error).toSatisfy(sdk.isSandboxOperationOutcomeUnknownError);
    else expect(error).toSatisfy(sdk.isDeviceRequestNotSent);
    expect(sends).toBe(failing);
    closed(f);
  },
);

it("cancels the in-flight Docker send at codec expiry and refuses a late inspect", async () => {
  let now = 0;
  const f = fixture(false, () => now);
  let signal: AbortSignal | undefined,
    release: () => void = () => {},
    callback: Promise<unknown> | undefined;
  f.route.send.mockImplementationOnce(async (wire, active) => {
    signal = active;
    const result = f.endpoint.receiveJson(wire);
    now = 30000;
    expect(() => f.codec.remainingMs()).toThrow();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return result;
  });
  const t = cloud(f, async (scope, args) => {
    callback = f.broker("broker.device.step", args, scope, f.call.signal, lane);
    return callback;
  });
  await expect(t.run()).rejects.toThrow(unknown);
  expect(signal?.aborted).toBe(true);
  release();
  await expect(callback).resolves.toStrictEqual(denied);
  expect(f.route.send).toHaveBeenCalledOnce();
  expect(t.readEnv).not.toHaveBeenCalled();
  closed(f);
});

it.each(["success", "forged", "stale"])(
  "settles E2B destroyByName only on the exact receipt (%s)",
  async (scenario) => {
    const f = fixture(false, undefined, statSteps, {}, "device-e2b");
    const call = { ...f.call, provider: "device-e2b", method: "destroyByName" } as const;
    const dispatch = vi.fn(async () => {
      if (scenario === "stale") throw new sdk.StaleFenceError("hidden", { current: 7 });
      return null;
    });
    const run = withOrgScope(lane.orgId, () =>
      runDeviceBroker(call, {
        codec: f.codec,
        effective: async () => ({
          engine: {
            kind: "device-e2b",
            call: { method: "destroyByName", args: { name: "cap-device-d7", fence: null } },
            dispatch,
          },
        }),
        lanes: {
          invoke: async (_, issue, scope) => {
            const args = typeof issue === "function" ? issue() : issue;
            const reply = (await f.broker(
              scope.deviceWork ? "broker.device.control" : "broker.device.step",
              [...args],
              scope,
              call.signal,
              lane,
            )) as { value: unknown };
            expect(reply.value).toEqual({ method: "destroyByName", receipt: expect.any(String) });
            return scenario === "forged" ? null : reply.value;
          },
        },
      }),
    );
    if (scenario === "forged") await expect(run).rejects.toThrow(unknown);
    else if (scenario === "stale")
      await expect(run).resolves.toMatchObject({
        ok: false,
        error: { kind: "stale", current: 7, message: "Device fence is stale" },
      });
    else await expect(run).resolves.toEqual({ method: "destroyByName", ok: true, value: null });
    expect(dispatch).toHaveBeenCalledOnce();
  },
);
describe("Docker commands and the network (C4b)", () => {
  /** The fixture's command: a foreground exec whose secret env reaches only the agent's frame. */
  const command = {
    method: "exec" as const,
    req: {
      command: "echo ok",
      env: { A: "1" },
      timeoutMs: 5000,
      maxOutputBytes: 1000,
      tag,
      rules: {
        writeRoots: "instance" as const,
        privateHosts: [],
        publicNetwork: net.publicNetwork,
      },
    },
    networkFence: net.networkFence,
  };
  const execSteps: Steps = [
    "egressServing",
    "netDevice",
    "running",
    ...agent("exec"),
    ...agent("statusExited"),
    ...agent("tailFirst"),
    ...agent("tailEnd"),
  ];
  function execCall(f: Fixture, child: Child, inputs: "env" | "stdin") {
    Object.assign(f.call, { method: "exec" });
    const t = cloud(f, child);
    t.options.execInputs = () =>
      inputs === "env" ? { secretEnv: { TOKEN: t.readEnv } } : { secureInput: t.readStdin };
    t.options.lanes = {
      invoke: async (_method, issue, scope) => {
        expect(scope.deviceWork).toBe("exec");
        const args = typeof issue === "function" ? issue() : issue;
        scope.onExecBound?.({ invocation: lane.invocation });
        return child(scope, [...args]);
      },
    };
    t.options.effective = async () => ({
      engine: { kind: "device-docker", route: f.route, profile, work: command },
    });
    return t;
  }

  it("passes a Docker exec's secret env to the agent's frame alone", async () => {
    const f = fixture(false, undefined, execSteps, { execToken: secrets.secretEnv });
    const frames: unknown[] = [];
    const t = execCall(
      f,
      async (scope, args) => {
        const reply = await f.broker("broker.device.step", args, scope, f.call.signal, lane);
        frames.push(args, reply);
        return { method: "exec", ok: true, value: reply };
      },
      "env",
    );
    // Settlement is the host's (C5): the child's echo of the acceptance settles nothing here.
    await expect(t.run()).rejects.toThrow(unknown);
    // The frame carried the value itself (the capture resolved its marker against it).
    f.endpoint.done();
    expect(t.readEnv).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.endpoint.requests)).toContain('"$secret":"execToken"');
    // The command's result stays host-side: the child learns only the acceptance.
    expect(frames[1]).toStrictEqual({ ok: true, value: { accepted: true } });
    clean(f, frames);
    closed(f);
  });

  it("projects a failing secret read without its message", async () => {
    const f = fixture(false, undefined, execSteps, { execToken: secrets.secretEnv });
    let callback: unknown;
    const t = execCall(
      f,
      async (scope, args) => {
        callback = await f.broker("broker.device.step", args, scope, f.call.signal, lane);
        return { method: "exec", ok: true, value: null };
      },
      "env",
    );
    t.readEnv.mockImplementationOnce(() => {
      throw fault;
    });
    await expect(t.run()).rejects.toThrow();
    expect(callback).toStrictEqual(denied);
    // The frame is never sent: the value is read while it is built.
    expect(f.route.attach).not.toHaveBeenCalled();
    clean(f, [callback]);
    closed(f);
  });

  it("sends padded secure input only in the Docker exec frame", async () => {
    const f = fixture(
      false,
      undefined,
      execSteps.map((step) => (step === "execAttach" ? "stdinAttach" : step)),
      { encodedInput: "c3RkaW4tNyE=" },
    );
    let callback: unknown;
    const t = execCall(
      f,
      async (scope, args) => {
        callback = await f.broker("broker.device.step", args, scope, f.call.signal, lane);
        return { method: "exec", ok: true, value: null };
      },
      "stdin",
    );
    await expect(t.run()).rejects.toThrow();
    expect(callback).toStrictEqual({ ok: true, value: { accepted: true } });
    f.endpoint.done();
    expect(t.readStdin).toHaveBeenCalledOnce();
    expect(JSON.stringify(callback)).not.toContain("c3RkaW4tNyE=");
    clean(f, [callback]);
    closed(f);
  });

  it.each([
    [secrets.secureInput.repeat(800_000), /reduce.*input/i],
    [`${secrets.secureInput}\ud800`, /valid Unicode/i],
  ] as const)(
    "rejects invalid stdin before publication without exposing it (case %#)",
    async (input, message) => {
      const f = fixture(false, undefined, []);
      let callback: unknown;
      const t = execCall(
        f,
        async (scope, args) => {
          callback = await f.broker("broker.device.step", args, scope, f.call.signal, lane);
          return { method: "exec", ok: true, value: null };
        },
        "stdin",
      );
      t.readStdin.mockImplementationOnce(() => input);
      await expect(t.run()).rejects.toThrow(message);
      expect(callback).toMatchObject({ ok: false });
      f.endpoint.done();
      expect(f.route.attach).not.toHaveBeenCalled();
      clean(f, [callback]);
      closed(f);
    },
  );

  it("passes the host transport's republish refusal on, typed, after inspects alone", async () => {
    const f = fixture(false, undefined, ["egressServing"]);
    let callback: unknown;
    const t = cloud(f, async (scope, args) => {
      callback = await f.broker("broker.device.step", args, scope, f.call.signal, lane);
      return { method: "stat", ok: true, value: null };
    });
    // A shared call (the bound call is not exclusive) whose rules differ from the published ones.
    const widened = { allowlist: ["example.com", "widened.example"] };
    t.options.effective = async () => ({
      engine: {
        kind: "device-docker",
        route: f.route,
        profile,
        work: { ...stat, publicNetwork: widened },
      },
    });
    const error = await t.run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NetworkRepublishRequiredError);
    expect(error).toMatchObject({ publicNetwork: widened, networkFence: "9" });
    expect(f.route.send).toHaveBeenCalledOnce();
    expect(f.route.attach).not.toHaveBeenCalled();
    f.endpoint.done();
    // The child learns only the public failure.
    expect(callback).toMatchObject({ ok: false });
    clean(f, [callback]);
    closed(f);
  });

  it("never makes a child's failure a republish refusal, whatever its message", async () => {
    const f = fixture(false, undefined, []);
    const t = cloud(f, async () => {
      throw new NetworkRepublishRequiredError("open", "9");
    });
    const error = await t.run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NetworkRepublishRequiredError);
    expect(error).not.toHaveProperty("networkRepublishRequired");
    closed(f);
  });
});

it.each(["work", "child"] as const)(
  "refuses a skillsSync designation from %s before any Engine request",
  async (source) => {
    const f = fixture(false, undefined, ["egressServing", "running", ...agent("skillsSync")]);
    Object.assign(f.call, { method: "writeFile" });
    const child = vi.fn(async (scope: Invocation, args: unknown[]) => {
      if (source === "child") Object.assign(args[1] as object, { skillsSync: true });
      return f.broker("broker.device.step", args, scope, f.call.signal, lane);
    });
    const t = cloud(f, child);
    const work = {
      method: "writeFile" as const,
      path: "/skills/demo/a.txt",
      bytes: Buffer.from("ok\n"),
      writeRoots: "instance" as const,
      ...net,
      ...(source === "work" && { skillsSync: true as const }),
    };
    t.options.effective = async () => ({
      engine: { kind: "device-docker", route: f.route, profile, work },
    });
    await expect(t.run()).rejects.toThrow();
    expect(child).toHaveBeenCalledTimes(source === "child" ? 1 : 0);
    expect(f.route.send).not.toHaveBeenCalled();
    expect(f.route.attach).not.toHaveBeenCalled();
    closed(f);
  },
);
describe("Docker host settlement", () => {
  const call = {
    method: "stat" as const,
    args: {
      h: { id: identity.resourceId, networkFence: { token: 9 } },
      path: stat.path,
      rules: {
        publicNetwork: net.publicNetwork,
        writeRoots: "instance" as const,
        privateHosts: [],
      },
    },
  };

  it("settles the same captured stat in process and closes the device-only route", async () => {
    const f = fixture();
    const t = cloud(f, async () => {
      throw new Error("Unexpected child");
    });
    const close = vi.fn();
    const store = t.options.store;
    if (!store) throw new Error("Missing store");
    const deps = {
      profile,
      config: { runtime: profile.runtime },
      live: [],
      open: async () => ({ route: f.route, runtime: profile.runtime, close, isOpen: () => true }),
      bind: f.route.bind,
      store,
    };
    await expect(
      withOrgScope(identity.orgId, () => inProcessDocker(deps, f.call, call, async () => true)),
    ).resolves.toEqual({ size: 3, isDir: false });
    expect(close).toHaveBeenCalledOnce();
    f.endpoint.done();
    f.call.dispose();
  });

  it.each([true, false])("requires the exact child receipt (echo=%s)", async (echo) => {
    const f = fixture();
    let reply: unknown;
    const t = cloud(f, async (scope, args) => {
      const result = (await f.broker("broker.device.step", args, scope, f.call.signal, lane)) as {
        value: unknown;
      };
      reply = result.value;
      return echo ? reply : { method: "stat", receipt: randomUUID() };
    });
    t.options.effective = async () => ({
      engine: { kind: "device-docker", route: f.route, profile, work: stat, call },
    });
    if (echo)
      await expect(t.run()).resolves.toMatchObject({
        method: "stat",
        ok: true,
        value: { size: 3, isDir: false },
      });
    else await expect(t.run()).rejects.toThrow(unknown);
    expect(reply).toEqual({ method: "stat", receipt: expect.any(String) });
    f.endpoint.done();
  });
});

it.each(["broker", "in-process"])(
  "selects skills.sync only via host preparation on the %s path",
  async (path) => {
    const f = fixture(false, undefined, ["egressServing", "running", ...agent("skillsSync")]);
    Object.assign(f.call, { method: "writeFile" });
    const t = cloud(f, async (scope, args) => {
      expect(JSON.stringify(args)).not.toContain("skillsSync");
      const result = (await f.broker("broker.device.step", args, scope, f.call.signal, lane)) as {
        value: unknown;
      };
      return result.value;
    });
    const call = {
      method: "writeFile" as const,
      args: {
        h: { id: identity.resourceId, networkFence: { token: 9 } },
        path: "/skills/demo/a.txt",
        bytes: Buffer.from("ok\n"),
        rules: {
          publicNetwork: net.publicNetwork,
          writeRoots: "instance" as const,
          privateHosts: [],
        },
      },
    };
    const store = t.options.store;
    if (!store) throw new Error("Missing store");
    const deps = {
      profile,
      config: { runtime: profile.runtime },
      live: [],
      open: async () => ({
        route: f.route,
        runtime: profile.runtime,
        close: vi.fn(),
        isOpen: () => true,
      }),
      bind: f.route.bind,
      store,
      skillsSync: true as const,
    };
    if (path === "in-process") {
      await expect(
        withOrgScope(identity.orgId, () => inProcessDocker(deps, f.call, call, async () => true)),
      ).resolves.toBeNull();
      f.call.dispose();
    } else {
      t.options.effective = async () => ({
        engine: {
          kind: "device-docker",
          route: f.route,
          profile,
          call,
          skillsSync: true,
          work: {
            method: "writeFile",
            path: call.args.path,
            bytes: call.args.bytes,
            writeRoots: "instance",
            ...net,
          },
        },
      });
      await expect(t.run()).resolves.toMatchObject({ method: "writeFile", ok: true, value: null });
    }
    f.endpoint.done();
  },
);

it.each(["success", "forged", "lost", "gone", "notSent", "republish"] as const)(
  "brokers a Kubernetes step with host-only results and closes its route (%s)",
  async (scenario) => {
    const provider = "device-kubernetes";
    const f = fixture(false, undefined, statSteps, {}, provider);
    const pod = id(8);
    const call = { ...f.call, provider, instanceId: pod };
    const row = {
      provider,
      org_id: identity.orgId,
      device_id: identity.deviceId,
      allocation_id: identity.allocationId,
      engine_id: identity.engineId,
      deployment_id: identity.deploymentId,
      resource_role: "instance",
      instance_generation: identity.generation,
      fence: identity.fence,
      parent_fs_allocation_id: id(2),
      kubernetes_incarnation: "verified",
      engine_resource_id: pod,
      credential_origin: "keyless",
      cleanup_credential_ref: null,
      state: "bound",
    };
    const query = { selectAll: () => query, where: () => query, executeTakeFirst: async () => row };
    const close = vi.fn(async () => {});
    const attest = vi.fn(async () => {});
    const kubernetesRoute = vi.fn(async () => ({
      ...identity,
      origin: "kubernetes:devices",
      attest,
      close,
    }));
    const refusal = new NetworkRepublishRequiredError(net.publicNetwork, net.networkFence);
    const kubernetesTransport = vi.fn((route: { attest: (s: AbortSignal) => Promise<void> }) => ({
      dispatch: async () => {
        await route.attest(call.signal);
        if (scenario === "republish") throw refusal;
        if (scenario === "lost") throw new Error("connection closed");
        if (scenario === "gone") throw new sdk.SandboxGoneError("gone");
        if (scenario === "notSent") throw new sdk.DeviceRequestNotSentError("refused");
        return { value: { size: 17, isDir: false } };
      },
    }));

    const run = withOrgScope(lane.orgId, () =>
      runDeviceBroker(call, {
        codec: f.codec,
        effective: async () => ({
          engine: {
            kind: provider,
            load: async () => ({ kubernetesRoute, kubernetesTransport }),
            host: {
              deploymentId: identity.deploymentId,
              db: { selectFrom: () => query },
              config: { namespace: "devices" },
            },
            profile: {
              ...profile,
              runtime: "runsc",
              identity: { ...identity, provider, resourceId: pod },
              incarnation: "verified",
            },
            call: { method: "stat", args: { h: { id: pod }, path: stat.path } },
            work: stat,
          } as never,
        }),
        lanes: {
          invoke: async (_, issue, scope) => {
            const args = typeof issue === "function" ? issue() : issue;
            expect(args[1]).toEqual({ step: "stat", localIds: [expect.any(String)] });
            const reply = (await f.broker(
              "broker.device.step",
              [...args],
              scope,
              call.signal,
              lane,
            )) as { value: unknown };
            expect(reply.value).toEqual({ method: "stat", receipt: expect.any(String) });
            return scenario === "forged" ? null : reply.value;
          },
        },
      }),
    );
    if (scenario === "republish") await expect(run).rejects.toBe(refusal);
    else if (scenario === "lost" || scenario === "forged")
      await expect(run).rejects.toThrow(unknown);
    else if (scenario === "success")
      await expect(run).resolves.toMatchObject({ ok: true, value: { size: 17, isDir: false } });
    else await expect(run).resolves.toMatchObject({ ok: false, error: { kind: scenario } });
    expect(close).toHaveBeenCalledOnce();
    closed(f);
  },
);

it("waits across unary callbacks for one Kubernetes launch without replaying its ticket", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const provider = "device-kubernetes";
  const f = fixture(false, undefined, statSteps, {}, provider, 10000);
  const call = {
    ...f.call,
    provider,
    instanceId: `cap-device-${identity.deviceId}-g${identity.generation}`,
    method: "create" as const,
  };
  const row = {
    provider,
    org_id: identity.orgId,
    device_id: identity.deviceId,
    allocation_id: identity.allocationId,
    engine_id: identity.engineId,
    deployment_id: identity.deploymentId,
    resource_role: "instance",
    instance_generation: identity.generation,
    fence: identity.fence,
    parent_fs_allocation_id: id(2),
    kubernetes_incarnation: null,
    engine_resource_id: null,
    credential_origin: "keyless",
    cleanup_credential_ref: null,
    state: "reserved",
  };
  const query = { selectAll: () => query, where: () => query, executeTakeFirst: async () => row };
  let release!: () => void;
  const launched = new Promise<void>((resolve) => {
    release = resolve;
  });
  const dispatch = vi.fn(async () => {
    await launched;
    return { value: { resourceId: id(8) } };
  });
  const close = vi.fn(async () => {});
  try {
    const run = withOrgScope(lane.orgId, () =>
      runDeviceBroker(call, {
        codec: f.codec,
        effective: async () => ({
          engine: {
            kind: provider,
            load: async () => ({
              kubernetesRoute: async () => ({ ...identity, origin: "kubernetes:devices", close }),
              kubernetesTransport: () => ({ dispatch }),
            }),
            host: {
              deploymentId: identity.deploymentId,
              db: { selectFrom: () => query },
              config: { namespace: "devices" },
            },
            profile: {
              ...profile,
              runtime: "runsc",
              identity: { ...identity, provider, resourceId: "" },
            },
            call: { method: "create", args: { name: `cap-device-${identity.deviceId}` } },
            work: { method: "create", publicNetwork: "open" },
          } as never,
        }),
        lanes: {
          invoke: async (_, issue, scope) => {
            expect(scope.lease?.hardMs).toBe(30000);
            f.codec.laneReady();
            const args = typeof issue === "function" ? issue() : issue;
            const step = (params: unknown[]) =>
              f.broker("broker.device.step", params, scope, call.signal, lane);
            const first = step([...args]);
            await vi.advanceTimersByTimeAsync(20000);
            const waiting = (await first) as { waiting: string };
            expect(waiting.waiting).toBeTypeOf("string");
            expect(await step([...args])).toMatchObject({ ok: false });
            release();
            const reply = (await step([waiting.waiting, null])) as { value: unknown };
            expect(await step([waiting.waiting, null])).toMatchObject({ ok: false });
            return reply.value;
          },
        },
      }),
    );
    await expect(run).resolves.toMatchObject({ ok: true, value: { id: id(8) } });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    closed(f);
  } finally {
    release();
    vi.useRealTimers();
  }
});
