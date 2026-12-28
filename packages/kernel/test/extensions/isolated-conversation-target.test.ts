import { randomUUID } from "node:crypto";
import { type ConversationTarget, CtxReadError } from "@capybara-hq/plugin-sdk";
import { expect, expectTypeOf, it, vi } from "vitest";
import { mirrorScope } from "../../src/conversations/external/mirror-scope.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { issuePersonHandle, revokePersonHandle } from "../../src/device-access/person-handles.js";
import { SERVICE_EVENT_HANDLER_TIMEOUT_MS } from "../../src/device-access/service-events.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { ChildRegistrationLedger } from "../../src/extensions/isolated/child-registration.js";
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
import { RpcByteChunk } from "../../src/extensions/isolated/rpc-frame.js";
import { TargetExchange } from "../../src/extensions/isolated/target-exchange.js";
import { accountAuthority } from "../../src/sandbox/device-call-authority.js";

it("keeps local reads outside target delivery, person resolution and mirror writes", () => {
  type Delivery = "start" | "send" | "answer" | "stop" | "deleted";
  type Legacy = "targets" | Delivery;
  expectTypeOf<TargetMethod>().toEqualTypeOf<Legacy>();
  expectTypeOf<TargetDispatch["method"]>().toEqualTypeOf<Legacy>();
  expectTypeOf<Parameters<typeof resolveTargetPerson>[3]>().toEqualTypeOf<Legacy>();
  expectTypeOf<Parameters<typeof runTargetMirror>[3]>().toEqualTypeOf<Delivery | "service">();
});

it("registers legacy targets with or without local readers and exposes neither read on the wire", () => {
  const legacy = {
    targets: async () => [],
    start: async () => {},
    send: async () => {},
    answer: async () => {},
    stop: async () => {},
    deleted: async () => {},
  } satisfies ConversationTarget;
  const withReads = {
    ...legacy,
    readLocalCommands: async () => ({ state: "unknown" }),
    readLocalGoal: async () => ({ state: "absent" }),
  } satisfies ConversationTarget;
  for (const provider of [legacy, withReads]) {
    const target = new ChildTarget(vi.fn());
    const ledger = new ChildRegistrationLedger(undefined, undefined, undefined, undefined, target);
    ledger.runners().provide("conversation-target@1", provider);
    for (const method of Object.keys(legacy)) {
      expect(ledger.handler(`conversation-target.${method}`)).toBeTypeOf("function");
    }
    for (const method of ["readLocalCommands", "readLocalGoal"]) {
      expect(targetCodec.methods).not.toHaveProperty(method);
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
