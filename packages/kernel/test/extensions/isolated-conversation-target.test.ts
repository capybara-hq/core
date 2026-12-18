import { randomUUID } from "node:crypto";
import { CtxReadError } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { mirrorScope } from "../../src/conversations/external/mirror-scope.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { issuePersonHandle, revokePersonHandle } from "../../src/device-access/person-handles.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import {
  issueServiceMirror,
  issueTargetHandles,
  resolveTargetPerson,
  runTargetMirror,
  targetPersonFacade,
} from "../../src/extensions/isolated/codecs/conversation-target.js";
import {
  CodecInvocation,
  type CodecScope,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc-frame.js";
import { TargetExchange } from "../../src/extensions/isolated/target-exchange.js";
import { accountAuthority } from "../../src/sandbox/device-call-authority.js";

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

it("scopes a later service callback independently and refuses it after cancellation", () => {
  const { codec, lane, authority } = setup("gateway");
  const id = issueServiceMirror(codec, authority, {
    orgId: "org",
    accountId: "owner",
    deviceId: "d",
    conversationId: "c",
  });
  const run = () =>
    runTargetMirror(codec, lane, "ext", "service", id, () => mirrorScope("ext", "org", "c"));
  expect(run()?.accountId).toBe("owner");
  codec.close();
  expect(run).toThrow();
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
