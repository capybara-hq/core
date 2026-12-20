import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import * as sdk from "@capybara-hq/plugin-sdk";
import { DEVICE_PROVIDER_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { type BrokerOptions, createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import {
  deviceProviderCodec,
  parseDeviceDescriptor,
} from "../../src/extensions/isolated/codecs/device-provider.js";
import * as failures from "../../src/extensions/isolated/codecs/device-provider-errors.js";
import { encodeCodecFrame } from "../../src/extensions/isolated/codecs/framing.js";
import { CodecInvocation, CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { runDeviceBroker } from "../../src/extensions/isolated/device-provider-broker.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { decodeFrame, readFrameHeader, VERSION } from "../../src/extensions/isolated/rpc-frame.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { linkSignals } from "../../src/linked-signal.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import { dockerTransport } from "../../src/sandbox/provider-transports/docker.js";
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
  deviceId: "d7",
  generation: id(1),
  provider: "device-docker",
  deploymentId: "deployment",
  engineId: "engine",
  resourceId: "c7",
  allocationId: id(4),
  role: "instance",
  fence: "9",
};
const image = `registry.invalid/sandbox@sha256:${"a".repeat(64)}`;
const profile = {
  identity,
  image,
  memory: 536870912,
  nanoCpus: 1_000_000_000,
  diskMb: 1024,
  runtime: "runc" as const,
  workspace: { name: "fs7", allocationId: id(2) },
  skills: { name: "skills7", allocationId: id(5) },
  services: { name: "services7", allocationId: id(6) },
  network: { name: "private7", allocationId: id(3), resourceId: "net7" },
};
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
};
const fault = new Error("private-message", { cause: new Error("private-cause") });
fault.stack = "private-stack";
afterEach(() => vi.restoreAllMocks());

function fixture(local = false, now = () => performance.now(), plugin = identity.provider) {
  const parent = new AbortController(),
    holder = new AbortController();
  const link = linkSignals([parent.signal, holder.signal]);
  const call: BoundDeviceCall<"exec"> = {
    ...identity,
    generation: id(4),
    instanceId: "c7",
    revision: "rev",
    holder: "held",
    point: DEVICE_PROVIDER_EXTENSION_POINT,
    method: "exec",
    principal: { kind: "worker" },
    signal: link.signal,
    parentDeadline: performance.now() + 30000,
    check: vi.fn(async () => {}),
    dispose: vi.fn(link.dispose),
  };
  const codec = new CodecInvocation<unknown, unknown>(local ? gatewayLane : lane, {
    parentDeadline: call.parentDeadline,
    maxTimeoutMs: 30000,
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
  const endpoint = capture(
    "docker",
    ["inspect", "secretExec", "execInspect", "execStart", "stdin"],
    secrets,
  );
  const received: unknown[] = [];
  const route = {
    ...proof,
    attest: vi.fn(async () => proof),
    bind: async () => true,
    secret: (k: keyof typeof secrets) => secrets[k],
    send: vi.fn(async (wire: string, _signal?: AbortSignal): Promise<unknown> => {
      received.push(JSON.parse(wire));
      return endpoint.receiveJson(wire);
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
const step = { step: "exec", localIds: ["opaque"] } as const;
const unknown = "Device operation outcome is unknown";
const denied = { ok: false, error: { kind: "ordinary", message: "Device provider failed" } };
it.each([secrets.secretEnv, secrets.secureInput])(
  "refuses an echoed credential split across a supervisor reply",
  async (value) => {
    const f = fixture();
    const send = f.route.send.getMockImplementation();
    if (!send) throw new Error("Missing receiver");
    f.route.send.mockImplementation(async (wire) => {
      const reply = await send(wire);
      return f.received.length === 5
        ? [Buffer.from(value.slice(0, 3)), Buffer.from(value.slice(3))]
        : reply;
    });
    try {
      const t = dockerTransport(
        f.route,
        profile,
        f.call,
        {
          ...exec,
          secretEnv: { DEMO_KEY: () => secrets.secretEnv },
          secureInput: () => secrets.secureInput,
        },
        "opaque",
      );
      await expect(withOrgScope("org", () => t.dispatch(f.call, step))).rejects.toThrow();
      f.endpoint.done();
    } finally {
      f.codec.close();
      f.call.dispose();
    }
  },
);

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
    execInputs: () => ({ secretEnv: { DEMO_KEY: readEnv }, secureInput: readStdin }),
    codec: f.codec,
    lanes: {
      invoke: async (_method, issue, scope) => {
        expect(scope.deviceWork).toBe("exec");
        expect(scope.work).toBe("stream");
        const args = typeof issue === "function" ? issue() : issue;
        scope.onExecBound?.({ invocation: lane.invocation });
        return child(scope, [...args]);
      },
    },
    effective: async () => ({
      engine: { kind: "device-docker", route: f.route, profile, work: exec },
    }),
    // the Docker transport is unmarked (#2312): only the isolated test grant reaches it
    cloudEngines: true,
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
  "secret read",
  "fragmented stdin",
  "fragmented env",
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
      case "secret read":
        t.readEnv.mockImplementationOnce(() => {
          throw fault;
        });
        break;
      case "after reply":
      case "fragmented stdin":
      case "fragmented env": {
        const send = f.route.send.getMockImplementation();
        if (!send) throw new Error("Missing receiver");
        f.route.send.mockImplementation(async (wire) => {
          const reply = await send(wire);
          if (branch === "after reply") f.current.mockReturnValue(false);
          if (f.received.length !== 5) return reply;
          const value = branch === "fragmented stdin" ? secrets.secureInput : secrets.secretEnv;
          return { bytes: 8, echo: [value.slice(0, 4), value.slice(4)] };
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
    return { method: "exec", ok: true, value: null };
  });
  const sent =
    branch.startsWith("fragmented") ||
    ["send failure", "after reply", "secret read"].includes(branch);
  // A request that may have reached the engine leaves its effect unknown.
  await expect(t.run()).rejects.toThrow(sent ? unknown : "Device provider failed");
  expect(callback).toStrictEqual(denied);
  expect(spy).toHaveBeenCalledTimes(2);
  expect(f.route.send).toHaveBeenCalledTimes(
    branch.startsWith("fragmented")
      ? 5
      : ["send failure", "after reply", "secret read"].includes(branch)
        ? 1
        : 0,
  );
  if (branch === "during attestation") expect(f.route.attest).toHaveBeenCalledOnce();
  if (branch === "secret read") expect(t.readEnv).toHaveBeenCalledOnce();
  clean(f, [callback]);
  closed(f);
});

it("delivers two separate credentials only at the authenticated endpoint and consumes the handle before awaiting", async () => {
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
    return { method: "exec", ok: true, value: accepted };
  });
  await expect(t.run()).rejects.toThrow(unknown);
  expect(replay).toStrictEqual(denied);
  expect(accepted).toStrictEqual({ ok: true, value: { accepted: true } });
  expect(spy).toHaveBeenCalledTimes(2);
  expect(t.readEnv).toHaveBeenCalledOnce();
  expect(t.readStdin).toHaveBeenCalledOnce();
  expect(f.received[1]).toMatchObject({
    body: { Env: ["LANG=C.UTF-8", `DEMO_KEY=${secrets.secretEnv}`] },
  });
  expect(f.received[4]).toStrictEqual({
    destination: "exec7/stdin",
    data: secrets.secureInput,
    bytes: 8,
  });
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
  "env name",
  "env reader",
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
  if (branch === "env name") t.options.execInputs = () => ({ secretEnv: { PATH: t.readEnv } });
  if (branch === "env reader")
    t.options.execInputs = () => ({
      secretEnv: { KEY: secrets.secretEnv as unknown as () => string },
    });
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

// 5.3a defense in depth: Docker and E2B stay unmarked until #2312, so without the isolated test
// grant the broker refuses either engine kind before any step reaches the child or the engine.
it.each(["device-docker", "device-e2b"] as const)(
  "refuses the %s engine without the test grant, before any step",
  async (kind) => {
    const f = fixture();
    const t = cloud(f, async () => {
      throw fault;
    });
    delete t.options.cloudEngines;
    const invoke = vi.spyOn(t.options.lanes, "invoke");
    const effective = t.options.effective;
    t.options.effective = async (call) => {
      const config = await effective(call);
      if (kind === "device-docker") return config;
      // the bound call names the E2B provider, as a real E2B revision's would
      Object.assign(call, { provider: kind });
      const docker = config.engine as Extract<typeof config.engine, { kind: "device-docker" }>;
      return {
        engine: {
          kind,
          host: { route: f.route, profile: {} },
          generation: identity.generation,
          work: docker.work,
        } as unknown as typeof config.engine,
      };
    };
    const error = await t.run().catch((e: Error) => e);
    expect(error).toMatchObject({ message: "Device provider failed" });
    expect(invoke).not.toHaveBeenCalled();
    expect(f.route.send).not.toHaveBeenCalled();
    expect(t.readEnv).not.toHaveBeenCalled();
    closed(f);
  },
);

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

it("honors multiple host names instead of a demo-key mapping", async () => {
  const f = fixture();
  const receive = f.route.send.getMockImplementation();
  if (!receive) throw new Error("Missing receiver");
  let env: unknown;
  f.route.send.mockImplementation(async (wire) => {
    const data = JSON.parse(wire);
    if (data.path.endsWith("/exec")) {
      env = data.body.Env;
      throw fault;
    }
    return receive(wire);
  });
  const t = cloud(f, async (scope, args) =>
    f.broker("broker.device.step", args, scope, f.call.signal, lane),
  );
  t.options.execInputs = () => ({ secretEnv: { APP_TOKEN: t.readEnv, KEY_2: () => "second" } });
  await expect(t.run()).rejects.toThrow();
  expect(env).toStrictEqual(["LANG=C.UTF-8", `APP_TOKEN=${secrets.secretEnv}`, "KEY_2=second"]);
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
    const f = fixture(false, undefined, "device-e2b");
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
        // the E2B transport is unmarked (#2312): only the isolated test grant reaches it
        cloudEngines: true,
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
