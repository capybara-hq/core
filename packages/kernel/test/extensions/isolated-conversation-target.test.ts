import { randomUUID } from "node:crypto";
import {
  type ConversationTarget,
  CtxReadError,
  type LocalTargetReadCall,
} from "@capybara-hq/plugin-sdk";
import { expect, expectTypeOf, it, vi } from "vitest";
import { mirrorScope } from "../../src/conversations/external/mirror-scope.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import {
  issueLocalReadPerson,
  type LocalReadMethod,
  revokeLocalReadPerson,
} from "../../src/device-access/local-read-person.js";
import { issuePersonHandle, revokePersonHandle } from "../../src/device-access/person-handles.js";
import { SERVICE_EVENT_HANDLER_TIMEOUT_MS } from "../../src/device-access/service-events.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { ChildRegistrationLedger } from "../../src/extensions/isolated/child-registration.js";
import { childFailureDetail } from "../../src/extensions/isolated/child-session/types.js";
import {
  issueServiceMirror,
  issueTargetHandles,
  resolveTargetPerson,
  runTargetMirror,
  type TargetDispatch,
  targetPersonFacade,
} from "../../src/extensions/isolated/codecs/conversation-target.js";
import {
  CodecInvocation,
  type CodecScope,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import {
  ChildTarget,
  SERVICE_EVENT_CODEC_MS,
  type TargetMethod,
  targetCodec,
} from "../../src/extensions/isolated/codecs/target-wire.js";
import { reportHandlerFailed } from "../../src/extensions/isolated/lanes/dispatch.js";
import { buildDbLeaseForScope } from "../../src/extensions/isolated/lanes/rpc-handler.js";
import { runSendInvoke } from "../../src/extensions/isolated/lanes/send.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { bindLocalReads } from "../../src/extensions/isolated/revision/bind-local-reads.js";
import { buildInvocationScope } from "../../src/extensions/isolated/revision/preflight.js";
import { registeredCallbacks } from "../../src/extensions/isolated/revision/registration.js";
import type { SendFn } from "../../src/extensions/isolated/revision/types.js";
import {
  frameError,
  IsolatedRpcError,
  RpcByteChunk,
} from "../../src/extensions/isolated/rpc-frame.js";
import { TargetExchange } from "../../src/extensions/isolated/target-exchange.js";
import { linkSignals } from "../../src/linked-signal.js";
import { accountAuthority } from "../../src/sandbox/device-call-authority.js";

const legacyProvider = {
  targets: async () => [],
  start: async () => {},
  send: async () => {},
  answer: async () => {},
  stop: async () => {},
  deleted: async () => {},
} satisfies ConversationTarget;
it("keeps local reads outside target delivery, person resolution and mirror writes", () => {
  type Delivery = "start" | "send" | "answer" | "stop" | "deleted";
  type Legacy = "targets" | Delivery;
  expectTypeOf<TargetMethod>().toEqualTypeOf<Legacy>();
  expectTypeOf<TargetDispatch["method"]>().toEqualTypeOf<Legacy>();
  expectTypeOf<Parameters<typeof resolveTargetPerson>[3]>().toEqualTypeOf<Legacy>();
  expectTypeOf<Parameters<typeof runTargetMirror>[3]>().toEqualTypeOf<Delivery | "service">();
});

it("registers only supported local reads alongside the six mandatory target methods", () => {
  const legacy = legacyProvider;
  const localReadInputV1 = { readLocalCommands: true, readLocalGoal: true } as const;
  const withReads = {
    ...legacy,
    localReadInputV1,
    readLocalCommands: async () => ({ state: "unknown" }),
    readLocalGoal: async () => ({ state: "absent" }),
  } satisfies ConversationTarget;
  for (const provider of [
    legacy,
    { ...legacy, localReadInputV1, readLocalGoal: withReads.readLocalGoal },
    { ...legacy, localReadInputV1, readLocalCommands: withReads.readLocalCommands },
    withReads,
  ]) {
    const target = new ChildTarget(vi.fn());
    const ledger = new ChildRegistrationLedger(undefined, undefined, undefined, undefined, target);
    ledger.runners().provide("conversation-target@1", provider);
    for (const method of Object.keys(legacy)) {
      expect(ledger.handler(`conversation-target.${method}`)).toBeTypeOf("function");
    }
    for (const method of ["readLocalCommands", "readLocalGoal"]) {
      expect(targetCodec.methods).toHaveProperty(method);
      if (Object.hasOwn(provider, method)) {
        expect(ledger.declarations[0]).toHaveProperty(`localReadInputV1.${method}`, true);
        expect(ledger.handler(`conversation-target.${method}`)).toBeTypeOf("function");
        continue;
      }
      expect(ledger.declarations[0]).not.toHaveProperty(`localReadInputV1.${method}`);
      expect(() => ledger.handler(`conversation-target.${method}`)).toThrow(/unavailable/);
    }
  }
});

function setup(role: CodecScope["role"] = "worker", deviceId: string | null = "d") {
  const lane: CodecScope = {
    role,
    invocation: "inv",
    lane: "lane",
    orgId: "org",
    mode: "org",
    revision: "rev",
  };
  const codec = new CodecInvocation<unknown, unknown>(lane, {
    parentDeadline: performance.now() + 10000,
    maxTimeoutMs: 10000,
    maxReferences: 3,
  });
  const revoked = new AbortController();
  const authority = { extension: "ext", signal: revoked.signal, check: vi.fn() };
  const args = {
    orgId: "org",
    accountId: "owner",
    conversationId: "c",
    deviceId,
    config: {},
    signal: codec.signal,
    person: issuePersonHandle(
      "org",
      "owner",
      deviceId,
      undefined,
      accountAuthority({ accountId: "owner", conversationId: null }),
    ),
  };
  return { lane, codec, authority, args, revoked };
}

it("accepts only the bound lane, revision, invocation, extension, device and reference kind", () => {
  const { codec, lane, authority, args, revoked } = setup();
  const { person, mirror } = issueTargetHandles(codec, authority, { method: "start", args });
  const resolve = (scope = lane, id: string = person, device = "d", ext = "ext") =>
    resolveTargetPerson(codec, scope, ext, "start", id, device);
  expect(resolve()).toBe(args.person);
  expect(() => resolveTargetPerson(codec, lane, "ext", "send", person, "d")).toThrow();
  expect(() => runTargetMirror(codec, lane, "ext", "send", mirror ?? "", () => {})).toThrow();
  for (const wrong of [
    { orgId: "else" },
    { revision: "old" },
    { lane: "other" },
    { invocation: "previous" },
    { role: "gateway" as const },
  ]) {
    expect(() => resolve({ ...lane, ...wrong })).toThrow();
  }
  expect(() => resolve(lane, "unknown")).toThrow();
  expect(() => resolve(lane, mirror)).toThrow();
  expect(() => resolve(lane, person, "another")).toThrow();
  expect(() => resolve(lane, person, "d", "other")).toThrow();
  const read = () => mirrorScope("ext", "org", "c");
  expect(() => runTargetMirror(codec, lane, "ext", "start", person, read)).toThrow();
  expect(runTargetMirror(codec, lane, "ext", "start", mirror ?? "", read)).toMatchObject({
    accountId: "owner",
    deviceId: "d",
  });
  expect(read()).toBeUndefined();
  const sibling = setup();
  expect(() =>
    resolveTargetPerson(sibling.codec, sibling.lane, "ext", "start", person, "d"),
  ).toThrow();
  sibling.codec.close();
  revoked.abort();
  expect(() => resolve()).toThrow();
  expect(() => runTargetMirror(codec, lane, "ext", "start", mirror ?? "", read)).toThrow();
  codec.close();
});

it("preserves a selected device on targets and invalidates both the facade and original", () => {
  const { codec, lane, authority, args } = setup("api");
  const { person, mirror } = issueTargetHandles(codec, authority, { method: "targets", args });
  expect(mirror).toBeUndefined();
  const facade = targetPersonFacade(person, codec.signal);
  expect(facade.reference(facade.person)).toBe(person);
  expect(() => facade.reference({ ...facade.person })).toThrow();
  expect(() => resolveTargetPerson(codec, lane, "ext", "targets", person, "other")).toThrow();
  revokePersonHandle(args.person);
  expect(() => resolveTargetPerson(codec, lane, "ext", "targets", person, "d")).toThrow();
  codec.complete();
  expect(() => facade.reference(facade.person)).toThrow();
});

it("distinguishes account scope from a null device and never mirrors deleted calls", () => {
  const api = setup("api");
  const owner = issuePersonHandle(
    "org",
    "owner",
    undefined,
    undefined,
    accountAuthority({ accountId: "owner", conversationId: null }),
  );
  const account = issueTargetHandles(api.codec, api.authority, {
    method: "targets",
    args: { ...api.args, person: owner },
  });
  expect(
    resolveTargetPerson(api.codec, api.lane, "ext", "targets", account.person, "another"),
  ).toBe(owner);
  api.codec.close();
  const { codec, lane, authority, args } = setup("worker", null);
  const deleted = issueTargetHandles(codec, authority, { method: "deleted", args });
  expect(deleted.mirror).toBeUndefined();
  expect(() => resolveTargetPerson(codec, lane, "ext", "deleted", deleted.person, "d")).toThrow();
  expect(() =>
    issueTargetHandles(codec, authority, { method: "send", args: { ...args, deviceId: "d" } }),
  ).toThrow();
  codec.close();
});

it("binds a service event's writes to its owner and device, each naming its conversation", () => {
  const { codec, lane, authority } = setup("worker");
  const binding = { orgId: "org", accountId: "owner", deviceId: "d" };
  // only a worker lane of the event's own org, with an owner and a device
  for (const wrong of [{ orgId: "else" }, { accountId: "" }, { deviceId: "" }])
    expect(() => issueServiceMirror(codec, authority, { ...binding, ...wrong })).toThrow();
  const gateway = setup("gateway");
  expect(() => issueServiceMirror(gateway.codec, gateway.authority, binding)).toThrow();
  gateway.codec.close();
  const id = issueServiceMirror(codec, authority, binding);
  const write = (conversationId: unknown, named = conversationId) =>
    runTargetMirror(codec, lane, "ext", "service", id, (scoped) =>
      scoped(conversationId, () => mirrorScope("ext", "org", String(named))),
    );
  expect(write("c1")).toMatchObject({ accountId: "owner", deviceId: "d", conversationId: "c1" });
  expect(write("c2")?.conversationId).toBe("c2");
  // a write must name a conversation, and the backend sees only the one it named
  for (const missing of [undefined, "", 7]) expect(() => write(missing)).toThrow();
  expect(() => write("c1", "c2")).toThrow();
  // outside `scoped`, nothing is bound
  expect(
    runTargetMirror(codec, lane, "ext", "service", id, () => mirrorScope("ext", "org", "c1")),
  ).toBeUndefined();
  // another extension, a delivery method or another lane scope does not reach it
  expect(() => runTargetMirror(codec, lane, "other", "service", id, () => {})).toThrow();
  expect(() => runTargetMirror(codec, lane, "ext", "send", id, () => {})).toThrow();
  expect(() =>
    runTargetMirror(codec, { ...lane, invocation: "previous" }, "ext", "service", id, () => {}),
  ).toThrow();
  codec.close();
  expect(() => write("c1")).toThrow();
});

it("refuses a service event's writes once the revision's authority is revoked", () => {
  const { codec, lane, authority, revoked } = setup("worker");
  const id = issueServiceMirror(codec, authority, {
    orgId: "org",
    accountId: "owner",
    deviceId: "d",
  });
  revoked.abort();
  expect(() =>
    runTargetMirror(codec, lane, "ext", "service", id, (scoped) => scoped("c", () => 1)),
  ).toThrow();
  codec.close();
});

it("restricts input pulls to the issuing scope and exact offset and releases partial uploads", async () => {
  const { lane, codec, args } = setup();
  const budget = new CodecSinkBudget();
  const exchange = new TargetExchange(
    codec,
    {
      method: "send",
      args: {
        ...args,
        ...{
          text: "\u0001".repeat(60000),
          messageId: "m",
          interrupt: false,
          internal: "must-not-cross",
        },
      },
    },
    "ext",
    codec.signal,
    budget,
  );
  const request = exchange.request();
  expect(exchange.request()).toBe(request);
  expect(request.input.pull).toBeTruthy();
  expect(codec.referenceCount).toBe(3);
  const ctx = {
    appendExternal: vi.fn(),
    setExternalState: vi.fn(),
    streamExternalText: vi.fn(),
    bySubject: vi.fn(),
  };
  const pull = (offset: number, scope = lane) =>
    exchange.callback("target.read", [request.input.pull, offset], scope, ctx, codec.signal);
  await expect(pull(1)).rejects.toThrow();
  await expect(pull(0, { ...lane, revision: "other" })).rejects.toThrow();
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < (request.input.size ?? 0); ) {
    const part = await pull(offset);
    if (!(part instanceof RpcByteChunk)) throw Error("missing input");
    parts.push(part.bytes);
    offset += part.bytes.length;
  }
  expect(JSON.parse(Buffer.concat(parts).toString())).not.toHaveProperty("internal");
  await expect(pull(0)).rejects.toThrow();
  expect(codec.referenceCount).toBe(2);
  const transfer = randomUUID();
  const chunk = (offset: number) =>
    exchange.callback(
      "target.chunk",
      [request.mirror, "appendExternal", { transfer, offset, total: 70000 }, Buffer.alloc(65536)],
      lane,
      ctx,
      codec.signal,
    );
  await chunk(0);
  expect(budget.usedBytes).toBe(65536);
  await expect(chunk(0)).rejects.toThrow();
  expect(budget.usedBytes).toBe(0);
  expect(ctx.appendExternal).not.toHaveBeenCalled();
  ctx.appendExternal.mockRejectedValueOnce(new CtxReadError("external_event_limit", "Daily limit"));
  await expect(
    exchange.callback(
      "target.write",
      [request.mirror, "appendExternal", { orgId: "org", conversationId: "c", events: [] }],
      lane,
      ctx,
      codec.signal,
    ),
  ).resolves.toBe("external_event_limit");
  const write = () =>
    exchange.callback(
      "target.write",
      [request.mirror, "setExternalState", { orgId: "org", conversationId: "c", state: "idle" }],
      lane,
      ctx,
      codec.signal,
    );
  await expect(write()).resolves.toBeNull();
  await chunk(0);
  // An inline write supersedes an abandoned upload on this serialized channel.
  await expect(write()).resolves.toBeNull();
  expect(ctx.setExternalState).toHaveBeenCalledTimes(2);
  expect(budget.usedBytes).toBe(0);
  await chunk(0);
  expect(budget.usedBytes).toBe(65536);
  codec.close();
  expect(budget.usedBytes).toBe(0);
});

it("rejects unknown target broker methods and wrong arities before reaching ctx", async () => {
  const { lane, codec, args } = setup();
  const target = new TargetExchange(
    codec,
    { method: "stop", args },
    "ext",
    codec.signal,
    undefined,
  );
  const { mirror } = target.request();
  const setExternalState = vi.fn();
  const broker = createIsolatedBroker({
    ctx: { conversations: { setExternalState } } as unknown as KernelExtensionContext,
    plugin: "ext",
    current: () => true,
    network: async () => false,
    effects: vi.fn(),
    keys: vi.fn(),
  });
  const call = (method: string, values: unknown[]) =>
    broker(
      `broker.target.${method}`,
      values,
      { mode: "org", orgId: "org", target, codec },
      codec.signal,
      lane,
    );
  const valid = [mirror, "setExternalState", { orgId: "org", conversationId: "c", state: "idle" }];
  await expect(call("publish", valid)).rejects.toThrow();
  await expect(call("read", valid)).rejects.toThrow();
  await expect(call("write", valid.slice(0, 2))).rejects.toThrow();
  await expect(call("write", [...valid, null])).rejects.toThrow();
  await expect(call("chunk", valid)).rejects.toThrow();
  expect(setExternalState).not.toHaveBeenCalled();
  await expect(call("write", valid)).resolves.toBeNull();
  expect(setExternalState).toHaveBeenCalledOnce();
  codec.close();
});

it("delivers a service event to the child's handler and binds its writes (5.1e PR 4e)", async () => {
  const { lane, codec, authority } = setup("worker");
  const body = new Uint8Array(200 * 1024).fill(7);
  const exchange = new TargetExchange(
    codec,
    { method: "service", args: { orgId: "org", accountId: "owner", deviceId: "d", seq: 3, body } },
    "ext",
    authority.signal,
    new CodecSinkBudget(),
  );
  // a service event carries no person: no host service call reaches a device from it
  expect(() => exchange.person(lane, "x".repeat(32), "d")).toThrow();
  expect(() => exchange.owner(lane)).toThrow();
  const request = exchange.request();
  expect(request).not.toHaveProperty("person");
  // a body above the inline budget is pulled
  expect(request.input.pull).toBeTruthy();
  const seen: unknown[] = [];
  const ctx = {
    appendExternal: vi.fn(async (args: { conversationId: string }) => {
      seen.push(mirrorScope("ext", "org", args.conversationId));
    }),
    setExternalState: vi.fn(),
    streamExternalText: vi.fn(),
    bySubject: vi.fn(),
  };
  const calls = new AbortController();
  const child = new ChildTarget(((
    ns: string,
    op: string,
    args: unknown[],
    s: AbortSignal,
    bytes?: Uint8Array,
  ) =>
    exchange.callback(
      `${ns}.${op}`,
      bytes ? [...args, bytes] : args,
      lane,
      ctx as never,
      s,
    )) as never);
  let received: { seq: number; body: Uint8Array } | undefined;
  await expect(
    child.service(
      async (event) => {
        received = event;
        await child.write(calls.signal, "appendExternal", {
          orgId: "org",
          conversationId: "c1",
          events: [],
        });
        await child.write(calls.signal, "appendExternal", {
          orgId: "org",
          conversationId: "c2",
          events: [],
        });
      },
      request,
      calls.signal,
    ),
  ).resolves.toBeNull();
  expect(received?.seq).toBe(3);
  expect(received?.body).toEqual(body);
  expect(seen).toMatchObject([
    { accountId: "owner", deviceId: "d", conversationId: "c1" },
    { accountId: "owner", deviceId: "d", conversationId: "c2" },
  ]);
  // once the handler returned, the child holds no mirror for the call
  await expect(
    child.write(calls.signal, "appendExternal", { orgId: "org", conversationId: "c1", events: [] }),
  ).rejects.toMatchObject({ code: "refused" });
  // nor does the host once the codec ended
  codec.close();
  await expect(
    exchange.callback(
      "target.write",
      [request.mirror, "appendExternal", { orgId: "org", conversationId: "c1", events: [] }],
      lane,
      ctx as never,
      codec.signal,
    ),
  ).rejects.toThrow();
  expect(ctx.appendExternal).toHaveBeenCalledTimes(2);
});

it("registers a child's onServiceEvent during setup only, and only with a target (5.1e PR 4e)", async () => {
  const handler = vi.fn(async () => {});
  expect(() => new ChildRegistrationLedger().serviceEvent("agents", handler)).toThrow();
  const target = new ChildTarget((async () => null) as never);
  const service = vi.spyOn(target, "service").mockResolvedValue(null);
  const ledger = new ChildRegistrationLedger(undefined, undefined, undefined, undefined, target);
  ledger.serviceEvent("agents", handler);
  expect(ledger.declarations).toEqual([
    { kind: "service.event", id: "service.event:agents", service: "agents" },
  ]);
  // one handler per service
  expect(() => ledger.serviceEvent("agents", handler)).toThrow();
  const signal = new AbortController().signal;
  await ledger.handler("service.event:agents")(["request"], signal, undefined);
  expect(service).toHaveBeenCalledWith(handler, "request", signal);
  ledger.seal();
  expect(() => ledger.serviceEvent("other", handler)).toThrow();
});

it("bounds an isolated service event by the delivery job's handler limit", () => {
  expect(SERVICE_EVENT_CODEC_MS).toBe(SERVICE_EVENT_HANDLER_TIMEOUT_MS);
  expect(targetCodec.methods.service?.maxTimeoutMs).toBe(SERVICE_EVENT_HANDLER_TIMEOUT_MS);
});
const fields = { orgId: "org", accountId: "owner", deviceId: "d", conversationId: "c" };
const catalog = {
  state: "reported",
  source: "acp",
  commands: [{ name: "/run", acceptsInput: true }],
} as const;
const goal = {
  state: "present",
  status: "usageLimited",
  objective: `${" ".repeat(4095)}x`,
  tokensUsed: 12,
  timeUsedSeconds: 3,
} as const;

const readInputs = {
  readLocalCommands: { ...fields, method: "readLocalCommands", observation: catalog },
  readLocalGoal: { ...fields, method: "readLocalGoal", observation: goal },
} as const satisfies {
  [M in LocalReadMethod]: Omit<LocalTargetReadCall<M>, "person" | "signal" | "config">;
};

function localCall<M extends LocalReadMethod>(method: M) {
  const controller = new AbortController();
  const signal = controller.signal;
  const check = vi.fn(() => true);
  const person = issueLocalReadPerson({
    ...fields,
    method,
    extension: "ext",
    signal,
    check,
    confirm: async () => true,
  });
  return {
    controller,
    check,
    args: {
      ...readInputs[method],
      person,
      signal,
      config: { setting: 1 },
    },
  };
}

function register(provider: ConversationTarget, child: ChildTarget) {
  const ledger = new ChildRegistrationLedger(undefined, undefined, undefined, undefined, child);
  ledger.runners().provide("conversation-target@1", provider);
  const [descriptor] = registeredCallbacks(ledger.declarations, [], { refused: vi.fn() });
  if (descriptor?.kind !== "conversation-target") throw Error("Missing target");
  return { ledger, descriptor };
}

it("refuses invalid reader declarations, unknown operations, and providers missing a legacy method", () => {
  const child = new ChildTarget(vi.fn());
  for (const invalid of [
    { readLocalGoal: 1 },
    { readLocalCommands: null },
    { answer: undefined },
  ]) {
    expect(() =>
      register({ ...legacyProvider, ...invalid } as unknown as ConversationTarget, child),
    ).toThrow();
  }
  const { descriptor } = register(legacyProvider, child);
  for (const invalid of [
    { readLocalGoal: true },
    { localReadInputV1: { readLocalGoal: false } },
    { localReadInputV1: { readLocalCommands: "yes" } },
    { localReadInputV1: { writeLocalGoal: true } },
    { readLocalGoal: false },
    { readLocalCommands: "yes" },
    { writeLocalGoal: true },
  ]) {
    expect(() =>
      registeredCallbacks([{ ...descriptor, ...invalid }], [], { refused: vi.fn() }),
    ).toThrow();
  }
});

function readCodec(role: CodecScope["role"] = "api", orgId = "org") {
  const lane: CodecScope = {
    role,
    orgId,
    mode: "org",
    invocation: "inv",
    lane: "lane",
    revision: "rev",
  };
  const codec = new CodecInvocation<unknown, unknown>(lane, {
    maxReferences: 0,
    maxTimeoutMs: 10000,
    parentDeadline: performance.now() + 10000,
    sinkBytes: 32768,
  });
  return { lane, codec };
}

it.each(["readLocalCommands", "readLocalGoal"] as const)(
  "round trips %s alone with no person or mirror reference",
  async (method) => {
    const { args } = localCall(method);
    const { lane, codec } = readCodec();
    const broker = createIsolatedBroker({
      ctx: {} as KernelExtensionContext,
      plugin: "ext",
      current: () => true,
      network: async () => false,
      effects: vi.fn(),
      keys: vi.fn(),
    });
    const childSignal = new AbortController().signal;
    const child = new ChildTarget(
      async <T>(
        domain: string,
        op: string,
        values: unknown[],
        signal?: AbortSignal | null,
        bytes?: Uint8Array,
      ) => {
        expect([domain, op, values, signal]).toEqual(["codec", "write", [], childSignal]);
        return (await broker("broker.codec.write", [bytes], scope, codec.signal, lane)) as T;
      },
    );
    const expected = {
      ...fields,
      method,
      observation:
        method === "readLocalCommands"
          ? { ...catalog, commands: [{ name: "run", acceptsInput: true }] }
          : goal,
    };
    const reader = vi.fn(async (input: LocalTargetReadCall) => {
      expect(input).toEqual({
        ...expected,
        config: args.config,
        signal: childSignal,
        person: { kind: "device-person" },
      });
      expect(input.observation).not.toBe(args.observation);
      expect(Object.isFrozen(input.observation)).toBe(true);
      if ("commands" in input.observation) {
        expect(Object.isFrozen(input.observation.commands)).toBe(true);
        expect(Object.isFrozen(input.observation.commands[0])).toBe(true);
        expect(catalog.commands[0].name).toBe("/run");
      }
      expect(input.person).not.toBe(args.person);
      expect(child.personReference(input.signal, input.person)).toBeUndefined();
      await expect(child.write(input.signal, "appendExternal", fields)).rejects.toThrow();
      return method === "readLocalCommands" ? catalog : goal;
    });
    const { ledger, descriptor } = register(
      { ...legacyProvider, localReadInputV1: { [method]: true }, [method]: reader },
      child,
    );
    let scope: Invocation;
    const send: SendFn = async (id, build, meta, options) => {
      expect(id).toBe(`conversation-target.${method}`);
      expect(meta).toEqual({ orgId: "org", signal: args.signal, config: args.config });
      expect(options?.codecCall).toEqual({
        method,
        point: "conversation-target@1",
        admission: { accountId: "owner", conversationId: "c" },
        roles: ["api"],
        sinkBytes: 32768,
      });
      if (typeof build !== "function" || !options?.finish || !options.exchange?.localRead)
        throw Error("missing read");
      scope = {
        mode: "org",
        orgId: "org",
        role: "api",
        codec,
        signal: codec.signal,
        ...options.exchange,
      };
      const request = build(codec, meta?.config);
      expect(request).toEqual([expected]);
      expect(request[0]).not.toBe(args);
      const sent = request[0] as LocalTargetReadCall;
      expect(sent.observation).not.toBe(args.observation);
      expect(Object.isFrozen(sent.observation)).toBe(true);
      expect(codec.referenceCount).toBe(0);
      expect(buildDbLeaseForScope({} as never, "org", { ...scope, id: "inv" })).toBeUndefined();
      for (const name of [
        "target.write",
        "target.read",
        "deviceAccess.personalDevices",
        "deviceAccess.ensureHostService",
        "deviceAccess.hostRequest",
        "kv.get",
        "log.info",
      ]) {
        await expect(broker(`broker.${name}`, [], scope, codec.signal, lane)).rejects.toThrow();
      }
      await expect(
        broker("broker.codec.write", [Buffer.from("x")], scope, codec.signal, {
          ...lane,
          invocation: "another",
        }),
      ).rejects.toThrow();
      const result = await ledger.handler(id)(
        JSON.parse(JSON.stringify(request)),
        childSignal,
        meta?.config,
      );
      return options.finish(result, codec);
    };
    const point = bindLocalReads(descriptor, send, "ext");
    expect(Object.keys(point)).toEqual(["localReadInputV1", method]);
    expect(point.localReadInputV1).toEqual({ [method]: true });
    try {
      await expect(point[method]?.(args as never)).resolves.toEqual(
        method === "readLocalCommands"
          ? { ...catalog, commands: [{ name: "run", acceptsInput: true }] }
          : goal,
      );
      expect(reader).toHaveBeenCalledOnce();
    } finally {
      codec.close();
    }
  },
);

it("rejects foreign, ordinary, forged, revoked and wrong-method handles before admission", async () => {
  const send = vi.fn();
  const descriptor = {
    kind: "conversation-target",
    id: "conversation-target",
    localReadInputV1: { readLocalCommands: true, readLocalGoal: true },
  } as const;
  const point = bindLocalReads(descriptor, send, "ext");
  const { args } = localCall("readLocalCommands");
  const ordinary = setup("api");
  for (const wrong of [
    { orgId: "other" },
    { method: "readLocalGoal" as never },
    { accountId: "other" },
    { conversationId: "other" },
    { deviceId: "other" },
    { signal: new AbortController().signal },
    { person: ordinary.args.person },
    { person: { ...args.person } },
  ]) {
    await expect(point.readLocalCommands?.({ ...args, ...wrong })).rejects.toThrow();
  }
  ordinary.codec.close();
  await expect(
    bindLocalReads(descriptor, send, "other").readLocalCommands?.(args),
  ).rejects.toThrow();
  await expect(point.readLocalGoal?.(args as never)).rejects.toThrow();
  revokeLocalReadPerson(args.person);
  await expect(point.readLocalCommands?.(args)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

it("rechecks the exact binding before dispatch and after return, including the API lane", async () => {
  for (const stage of ["dispatch", "finish"]) {
    for (const reason of [
      "revoke",
      "abort",
      "check",
      "signal",
      "conversation",
      "person",
      "role",
      "org",
    ]) {
      const { args, controller, check } = localCall("readLocalCommands");
      const { codec } = readCodec(
        reason === "role" ? "worker" : "api",
        reason === "org" ? "other" : "org",
      );
      const expire = () => {
        if (reason === "abort") controller.abort();
        if (reason === "revoke") revokeLocalReadPerson(args.person);
        if (reason === "check")
          check.mockImplementation(() => {
            throw Error("expired");
          });
        if (reason === "signal") args.signal = new AbortController().signal;
        if (reason === "conversation") Object.assign(args, { conversationId: "other" });
        if (reason === "person") args.person = localCall("readLocalCommands").args.person;
      };
      const send: SendFn = async (_id, build, _meta, options) => {
        if (typeof build !== "function" || !options?.finish) throw Error("missing read");
        if (stage === "dispatch") expire();
        build(codec, {});
        if (stage === "finish") expire();
        const bytes = Buffer.from('{"state":"unknown"}');
        codec.sink?.write(bytes);
        return options.finish(bytes.length, codec);
      };
      const point = bindLocalReads(
        {
          kind: "conversation-target",
          id: "conversation-target",
          localReadInputV1: { readLocalCommands: true },
        },
        send,
        "ext",
      );
      try {
        await expect(point.readLocalCommands?.(args)).rejects.toMatchObject({ code: "refused" });
      } finally {
        codec.close();
      }
    }
  }
});

it("validates the closed child request and observation before serialization", async () => {
  const broker = vi.fn();
  const child = new ChildTarget(broker);
  const readLocalGoal = vi.fn();
  const { ledger } = register(
    { ...legacyProvider, localReadInputV1: { readLocalGoal: true }, readLocalGoal },
    child,
  );
  const invoke = async (...args: unknown[]) =>
    ledger.handler("conversation-target.readLocalGoal")(args, new AbortController().signal, {});
  const valid = readInputs.readLocalGoal;
  for (const request of [
    [valid, valid],
    [fields],
    [{ ...valid, method: "readLocalCommands" }],
    [{ ...valid, observation: catalog }],
    [{ ...valid, observation: { ...goal, objective: "x".repeat(4097) } }],
    [{ ...valid, mirror: "x" }],
    [{ ...valid, deviceId: null }],
    [{ ...valid, deviceId: "d".repeat(129) }],
    [{ ...valid, deviceId: "/private" }],
    [{ ...valid, accountId: "a".repeat(48 * 1024) }],
    [
      {
        ...valid,
        get observation() {
          throw Error(privateObjective);
        },
      },
    ],
    [{ ...valid, person: "x" }],
  ])
    await expect(invoke(...request)).rejects.toThrow();
  expect(readLocalGoal).not.toHaveBeenCalled();
  for (const invalid of [
    { ...goal, extra: undefined },
    { ...goal, objective: "x".repeat(4097) },
    catalog,
    { state: "absent", toJSON: () => ({ state: "absent" }) },
  ]) {
    readLocalGoal.mockResolvedValueOnce(invalid);
    await expect(invoke(valid)).rejects.toMatchObject({ code: "invalid" });
  }
  expect(broker).not.toHaveBeenCalled();
});

it("rejects malformed, oversized, wrong-method and incomplete replies at the host boundary", async () => {
  for (const [wire, delta] of [
    ["{", 0],
    ['{"state":"present","state":"absent"}', 0],
    [JSON.stringify({ ...goal, objective: "x".repeat(4097) }), 0],
    [JSON.stringify(catalog), 0],
    [JSON.stringify(goal), 1],
    [JSON.stringify({ ...goal, extra: true }), 0],
    [`${" ".repeat(32768)}{}`, 0],
  ] as const) {
    const { args } = localCall("readLocalGoal");
    const { codec } = readCodec();
    const send: SendFn = async (_id, _build, _meta, options) => {
      if (!options?.finish) throw Error("missing read");
      const bytes = Buffer.from(wire);
      codec.sink?.write(bytes);
      return options.finish(bytes.length + delta, codec);
    };
    const point = bindLocalReads(
      {
        kind: "conversation-target",
        id: "conversation-target",
        localReadInputV1: { readLocalGoal: true },
      },
      send,
      "ext",
    );
    try {
      await expect(point.readLocalGoal?.(args)).rejects.toMatchObject({
        code: wire.length > 32768 ? "refused" : "invalid",
      });
    } finally {
      codec.close();
    }
  }
});

it("rejects invalid catalog observations on either side of the wire", async () => {
  const { args } = localCall("readLocalCommands");
  const broker = vi.fn();
  const child = new ChildTarget(broker);
  const readLocalCommands = vi.fn();
  const { ledger, descriptor } = register(
    { ...legacyProvider, localReadInputV1: { readLocalCommands: true }, readLocalCommands },
    child,
  );
  for (const invalid of [
    goal,
    ...["goal.set", "goal.pause", "goal.resume", "goal.clear"].map((control) => ({
      state: "reported",
      source: "codex",
      controls: ["goal.read", control],
    })),
    { ...catalog, commands: [{ name: "/run" }, { name: "Run" }] },
    { ...catalog, commands: Array.from({ length: 129 }, (_, i) => ({ name: `cmd${i}` })) },
  ]) {
    const sendInvalid = vi.fn();
    await expect(
      bindLocalReads(descriptor, sendInvalid, "ext").readLocalCommands?.({
        ...args,
        observation: invalid,
      } as never),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(sendInvalid).not.toHaveBeenCalled();
    await expect(
      ledger.handler("conversation-target.readLocalCommands")(
        [{ ...readInputs.readLocalCommands, observation: invalid }],
        args.signal,
        {},
      ),
    ).rejects.toThrow();
    expect(readLocalCommands).not.toHaveBeenCalled();
    readLocalCommands.mockResolvedValueOnce(invalid);
    await expect(
      ledger.handler("conversation-target.readLocalCommands")(
        [readInputs.readLocalCommands],
        args.signal,
        {},
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    readLocalCommands.mockClear();
    const { codec } = readCodec();
    const send: SendFn = async (_id, _build, _meta, options) => {
      if (!options?.finish) throw Error("missing read");
      const bytes = Buffer.from(JSON.stringify(invalid));
      codec.sink?.write(bytes);
      return options.finish(bytes.length, codec);
    };
    try {
      await expect(
        bindLocalReads(descriptor, send, "ext").readLocalCommands?.(args),
      ).rejects.toMatchObject({ code: "invalid" });
    } finally {
      codec.close();
    }
  }
  expect(broker).not.toHaveBeenCalled();
});

const privateObjective = "sentinel-owner-objective-2410";

it.each(["readLocalCommands", "readLocalGoal"] as const)(
  "closes %s failures and cancellation before the child's error frame",
  async (method) => {
    const child = new ChildTarget(vi.fn());
    const controller = new AbortController();
    const reader = vi.fn().mockRejectedValue(new Error(privateObjective));
    const { ledger } = register(
      { ...legacyProvider, localReadInputV1: { [method]: true }, [method]: reader },
      child,
    );
    const invoke = async () =>
      ledger.handler(`conversation-target.${method}`)([readInputs[method]], controller.signal, {});
    const failure = await invoke().catch((error: unknown) => error);
    expect(childFailureDetail(failure)).toBeUndefined();
    expect(failure).toBeInstanceOf(IsolatedRpcError);
    expect(String(failure)).not.toContain(privateObjective);
    reader.mockImplementationOnce(async () => {
      controller.abort(new Error(privateObjective));
      throw new Error(privateObjective);
    });
    const cancelled = await invoke().catch((error: unknown) => error);
    expect(cancelled).toMatchObject({ code: "cancelled" });
    expect(childFailureDetail(cancelled)).toBeUndefined();
    expect(String(cancelled)).not.toContain(privateObjective);
  },
);

it("withholds direct failed frame details from diagnostics only for the private read scope", () => {
  const onHandlerFailed = vi.fn();
  const ctx = { options: { onHandlerFailed } } as unknown as Parameters<
    typeof reportHandlerFailed
  >[0];
  const failure = frameError({ code: "failed", detail: privateObjective });
  const invocation: Invocation = { mode: "org", orgId: "org" };
  for (const method of ["readLocalCommands", "readLocalGoal", "send"]) {
    reportHandlerFailed(
      ctx,
      `conversation-target.${method}`,
      { ...invocation, localRead: vi.fn() },
      failure,
    );
  }
  expect(onHandlerFailed).not.toHaveBeenCalled();
  reportHandlerFailed(ctx, "conversation-target.send", invocation, failure);
  expect(onHandlerFailed).toHaveBeenCalledExactlyOnceWith({
    callback: "conversation-target.send",
    invocation,
    message: privateObjective,
  });
});

it("requires an own true V1 flag and callable reader at registration and handoff", async () => {
  const child = new ChildTarget(vi.fn());
  const readLocalGoal = vi.fn();
  const target = { ...legacyProvider, readLocalGoal };
  for (const provider of [
    target,
    { ...target, localReadInputV1: { readLocalCommands: true } },
    { ...target, localReadInputV1: Object.create({ readLocalGoal: true }) },
    { ...target, localReadInputV1: { readLocalGoal: 1 } },
    Object.assign(Object.create({ localReadInputV1: { readLocalGoal: true } }), target),
    Object.assign(Object.create({ readLocalGoal }), legacyProvider, {
      localReadInputV1: { readLocalGoal: true },
    }),
    {
      ...legacyProvider,
      localReadInputV1: { readLocalGoal: true },
      get readLocalGoal() {
        throw Error(privateObjective);
      },
    },
  ]) {
    const { descriptor } = register(provider, child);
    expect(bindLocalReads(descriptor, vi.fn(), "ext")).toEqual({});
  }
  const replacement = vi.fn();
  for (const change of [
    { localReadInputV1: {} },
    { readLocalGoal: undefined },
    { readLocalGoal: replacement },
  ]) {
    const provider = { ...target, localReadInputV1: { readLocalGoal: true as const } };
    const { ledger } = register(provider, child);
    Object.assign(provider, change);
    await expect(
      ledger.handler("conversation-target.readLocalGoal")(
        [readInputs.readLocalGoal],
        new AbortController().signal,
        {},
      ),
    ).rejects.toThrow();
  }
  expect(readLocalGoal).not.toHaveBeenCalled();
  expect(replacement).not.toHaveBeenCalled();
});

it.each(["owner-revoked", "owner-error", "revoked", "replaced", "missing", "current"])(
  "confirms the same grant epoch after the configuration wait (%s)",
  async (state) => {
    const call = linkSignals([]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refresh = vi.fn(async (_signal: AbortSignal) => {
      if (state === "owner-error") throw Error(privateObjective);
      return state !== "owner-revoked";
    });
    const confirm = vi.fn(async (_binding?: string) => {
      if (state === "replaced") lane.invocations.delete("inv");
      return state !== "revoked";
    });
    const scope = buildInvocationScope({
      deps: { manifest: { name: "ext" } },
      config: {},
      signal: call.signal,
      admitted: { confirm: state === "missing" ? undefined : confirm, signal: call.signal },
      exchange: { localRead: () => ({ confirm: refresh }) },
      mode: "org",
      orgId: "org",
      role: "api",
    } as never);
    const build = vi.fn(() => [readInputs.readLocalGoal]);
    const invoke = vi.fn(async () => null);
    const lane = {
      invocations: new Map([["inv", scope]]),
      ended: new AbortController().signal,
      configs: {
        withVersion: async (
          _config: unknown,
          _signal: unknown,
          dispatch: () => Promise<unknown>,
        ) => {
          await gate;
          return dispatch();
        },
      },
      rpc: { call: invoke },
      preissueDbLease: vi.fn(),
      pgAcquireSink: vi.fn(),
    };
    const ctx = {
      isFrozen: () => false,
      assertServing: vi.fn(),
      pendingCalls: new Set(),
      dispatched: new Set(),
      options: { manifest: { name: "ext" } },
    };
    try {
      const pending = runSendInvoke(
        ctx as never,
        lane as never,
        "conversation-target.readLocalGoal",
        "inv",
        build,
        {},
        call,
        performance.now() + 10000,
        false,
        vi.fn(),
      );
      expect(confirm).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      release();
      if (state === "current") {
        await expect(pending).resolves.toBeNull();
        expect(confirm).toHaveBeenCalledExactlyOnceWith("sameEpoch");
        expect(refresh).toHaveBeenCalledExactlyOnceWith(call.signal);
        expect(refresh).toHaveBeenCalledBefore(confirm);
        expect(build).toHaveBeenCalledOnce();
        expect(invoke).toHaveBeenCalledOnce();
        return;
      }
      await expect(pending).rejects.toMatchObject({
        code: state === "replaced" ? "cancelled" : "refused",
      });
      expect(refresh).toHaveBeenCalledExactlyOnceWith(call.signal);
      if (state.startsWith("owner-") || state === "missing") expect(confirm).not.toHaveBeenCalled();
      else expect(confirm).toHaveBeenCalledExactlyOnceWith("sameEpoch");
      expect(build).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      call.dispose();
    }
  },
);

it("accepts a full 32 KiB observation with maximum IDs and rejects one extra byte", async () => {
  const commands = Array.from({ length: 64 }, (_, i) => ({
    name: `cmd${i}`,
    description: "",
  }));
  const observation = { state: "reported", source: "acp", commands } as const;
  const last = commands.at(-1);
  if (!last) throw Error("missing entry");
  const remainder = 32768 - Buffer.byteLength(JSON.stringify(observation));
  for (const [index, entry] of commands.entries()) {
    const extra = index < remainder % 64 ? 1 : 0;
    entry.description = "x".repeat(Math.floor(remainder / 64) + extra);
  }
  expect(Buffer.byteLength(JSON.stringify(observation))).toBe(32768);
  const maximum = "z".repeat(128);
  const input = {
    orgId: maximum,
    deviceId: maximum,
    accountId: maximum,
    conversationId: maximum,
    method: "readLocalCommands" as const,
    observation,
  };
  const signal = new AbortController().signal;
  const reader = vi.fn(async () => observation);
  const { ledger } = register(
    {
      ...legacyProvider,
      localReadInputV1: { readLocalCommands: true },
      readLocalCommands: reader,
    },
    new ChildTarget(vi.fn()),
  );
  const invoke = () => ledger.handler("conversation-target.readLocalCommands")([input], signal, {});
  await expect(invoke()).resolves.toBe(32768);
  last.description += "x";
  await expect(invoke()).rejects.toMatchObject({ code: "invalid" });
  expect(reader).toHaveBeenCalledOnce();
});

it("preserves exact approval evidence across the isolated answer codec", async () => {
  const answer = vi.fn();
  const fields = {
    orgId: "org",
    accountId: "owner",
    deviceId: "d",
    conversationId: "c",
    optionId: "one",
    requestId: "r",
    digest: "a".repeat(64),
    expiresAt: Date.now() + 10000,
  };
  await new ChildTarget(vi.fn()).invoke(
    { ...legacyProvider, answer },
    "answer",
    { person: "1".repeat(32), input: { fields } },
    new AbortController().signal,
    {},
  );
  expect(answer).toHaveBeenCalledWith(expect.objectContaining(fields));
});
