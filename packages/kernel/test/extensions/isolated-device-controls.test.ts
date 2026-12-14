import { afterEach, expect, it, vi } from "vitest";
import {
  DeviceControls,
  readDeviceBody,
} from "../../src/extensions/isolated/codecs/device-controls.js";
import {
  CodecInvocation,
  type CodecScope,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc-frame.js";
import { gate } from "../helpers/runs.js";

const scope: CodecScope = {
  mode: "org",
  orgId: "org",
  role: "gateway",
  revision: "revision",
  lane: "lane",
  invocation: "call",
};
const frame = () => ({
  op: "service.request",
  name: "plugin.svc",
  body: "AQ==",
  timeoutMs: 900,
  approvals: [
    { statement: { kind: "host-call" }, signature: "first" },
    { statement: { kind: "delegation" }, signature: "second" },
  ],
});
const invocations: CodecInvocation<unknown, unknown>[] = [];
afterEach(() => {
  for (const invocation of invocations.splice(0)) invocation.close();
});

const connectionId = "787ab4d8-7e88-4411-ba72-4581311fe927";
function fixture(
  role: CodecScope["role"] = "gateway",
  connection: { connectionId: string } | null = { connectionId },
) {
  let now = 0;
  const invocation = new CodecInvocation<unknown, unknown>(
    { ...scope, role },
    {
      now: () => now,
      parentDeadline: 1000,
      maxTimeoutMs: 1000,
      maxReferences: 8,
    },
  );
  invocations.push(invocation);
  const check = vi.fn(async () => true);
  const budget = new CodecSinkBudget();
  const controls = new DeviceControls(invocation, {
    ...(connection && {
      connection: {
        machineId: "machine",
        connectionId: connection.connectionId,
        leaseGeneration: "lease",
      },
    }),
    deviceId: "device",
    provider: "local",
    generation: "generation",
    maxFrameBytes: 160000,
    check,
    budget,
  });
  const send = vi.fn(
    async (_id: string, _body: unknown, _opts: unknown): Promise<unknown> => ({ ok: true }),
  );
  const original = frame();
  const ticket = controls.request(original, 900, send);
  return {
    invocation,
    controls,
    send,
    check,
    budget,
    original,
    ticket,
    expire: () => {
      now = 1000;
    },
  };
}

it.each([
  ["insert", (v: ReturnType<typeof frame>) => v.approvals.push(...v.approvals.slice(0, 1))],
  ["delete", (v: ReturnType<typeof frame>) => v.approvals.pop()],
  ["reorder", (v: ReturnType<typeof frame>) => v.approvals.reverse()],
  [
    "replace",
    (v: ReturnType<typeof frame>) => {
      v.approvals[0] = { statement: { kind: "host-call" }, signature: "other" };
    },
  ],
  [
    "body",
    (v: ReturnType<typeof frame>) => {
      v.body = "Ag==";
    },
  ],
  [
    "service",
    (v: ReturnType<typeof frame>) => {
      v.name = "plugin.other";
    },
  ],
] as const)("rejects a child-supplied operation (%s)", async (_, mutate) => {
  const { controls, ticket, send } = fixture();
  const body = frame();
  mutate(body);
  await expect(controls.dispatch(scope, { ...ticket, body })).rejects.toBeDefined();
  expect(send).not.toHaveBeenCalled();
});

it("never accepts raw dial-in requests or a different verb", async () => {
  const { controls, ticket, send } = fixture();
  for (const raw of [
    frame(),
    { kind: "request", body: frame() },
    { ...ticket, kind: "stop" },
    { ...ticket, approvals: [] },
    { ...ticket, expectedConnectionId: "8b5ba645-21fa-4528-9456-f2377cbe0349" },
  ])
    await expect(controls.dispatch(scope, raw)).rejects.toBeDefined();
  expect(send).not.toHaveBeenCalled();
});

it("spends the private operation before the first await and ignores later source mutation", async () => {
  const { controls, ticket, send, original } = fixture();
  original.approvals.reverse();
  original.name = "other";
  expect(Object.keys(ticket).sort()).toEqual(["handle", "kind"]);
  const first = controls.dispatch(scope, ticket);
  await expect(controls.dispatch(scope, ticket)).rejects.toBeDefined();
  await first;
  await expect(controls.dispatch(scope, ticket)).rejects.toBeDefined();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(
    "device",
    frame(),
    expect.objectContaining({ timeoutMs: 900, expectedConnectionId: connectionId }),
  );
});

it.each(["role", "lane", "orgId", "revision", "invocation"] as const)(
  "refuses another %s",
  async (field) => {
    const { controls, ticket, send } = fixture();
    await expect(controls.dispatch({ ...scope, [field]: "other" }, ticket)).rejects.toBeDefined();
    expect(send).not.toHaveBeenCalled();
  },
);

it.each(["deadline", "revoked", "exit"] as const)(
  "refuses before dispatch on %s",
  async (fault) => {
    const { controls, ticket, send, expire, check, invocation } = fixture();
    if (fault === "deadline") expire();
    if (fault === "revoked") check.mockResolvedValue(false);
    if (fault === "exit") invocation.close();
    await expect(controls.dispatch(scope, ticket)).rejects.toBeDefined();
    expect(send).not.toHaveBeenCalled();
  },
);

it.each(["deadline", "revoked", "exit"] as const)(
  "rejects an in-flight reply on %s",
  async (fault) => {
    const { controls, ticket, send, expire, check, invocation } = fixture();
    const started = gate();
    const finish = gate();
    send.mockImplementation(async () => {
      started.open();
      await finish.promise;
      return { ok: true };
    });
    const reply = controls.dispatch(scope, ticket);
    await started.promise;
    if (fault === "deadline") expire();
    if (fault === "revoked") check.mockResolvedValue(false);
    if (fault === "exit") invocation.close();
    finish.open();
    await expect(reply).rejects.toBeDefined();
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it("reassembles a fragmented response and frees credit exactly once", async () => {
  const { controls, budget } = fixture();
  const body = { message: "a".repeat(140000) };
  const ref = controls.body(body);
  expect(budget.usedBytes).toBeGreaterThan(140000);
  expect(await readDeviceBody(ref, 160000, (t) => controls.dispatch(scope, t))).toEqual(body);
  expect(budget.usedBytes).toBe(0);
  await expect(
    controls.dispatch(scope, { kind: "pull", handle: ref.handle }),
  ).rejects.toBeDefined();
});

it("orders site reports on the same live call and never interprets a report as a decision", async () => {
  const { controls } = fixture();
  const started = gate();
  const finish = gate();
  const recorded: string[] = [];
  const record = async (ask: { detail: string }) => {
    if (ask.detail === "first") {
      started.open();
      await finish.promise;
    }
    recorded.push(ask.detail);
  };
  const submit = (detail: string) =>
    controls.dispatch(scope, {
      ...controls.site("svc", record),
      ask: { service: "svc", action: "evaluate", detail, origin: "https://example.org" },
    });
  const first = submit("first");
  await started.promise;
  const second = submit("second");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(recorded).toEqual([]);
  finish.open();
  await expect(Promise.all([first, second])).resolves.toEqual([
    { recorded: true },
    { recorded: true },
  ]);
  expect(recorded).toEqual(["first", "second"]);
});

it.each([
  { origin: "http://localhost" },
  { action: "other" },
  { service: "other" },
  { detail: "" },
  { detail: "x".repeat(20001) },
  { approved: true },
  { done: true },
])("rejects an invalid site report %#", async (change) => {
  const { controls } = fixture();
  const record = vi.fn();
  await expect(
    controls.dispatch(scope, {
      ...controls.site("svc", record),
      ask: {
        service: "svc",
        action: "evaluate",
        detail: "test",
        origin: "https://example.org",
        ...change,
      },
    }),
  ).rejects.toBeDefined();
  expect(record).not.toHaveBeenCalled();
});

it("does not reflect machine credentials or accept oversize messages", () => {
  const { controls } = fixture();
  expect(() => controls.body({ token: `cap_dev_${"a".repeat(43)}` })).toThrow();
  expect(() => controls.body("a".repeat(160001))).toThrow();
});

it("does not send if the invocation ended while checking the binding", async () => {
  const { controls, invocation, check, ticket, send } = fixture();
  check.mockImplementation(async () => {
    invocation.close();
    return true;
  });
  await expect(controls.dispatch(scope, ticket)).rejects.toBeDefined();
  expect(send).not.toHaveBeenCalled();
});

it("pins stream opens to the gateway, bounds each credit and closes on cancellation", async () => {
  const { controls, invocation } = fixture();
  const send = vi.fn(async (_data: Uint8Array) => {});
  const close = vi.fn();
  const open = vi.fn(async () => ({
    send,
    close,
    closed: new Promise<{ reason: string }>(() => {}),
    messages: (async function* () {
      yield Uint8Array.of(1, 2);
    })(),
  }));
  const ref = controls.openStream({ service: "svc" }, open);
  await expect(
    controls.dispatch(scope, { ...ref, expectedConnectionId: connectionId }),
  ).rejects.toBeDefined();
  expect(open).not.toHaveBeenCalled();
  const stream = (await controls.dispatch(scope, ref)) as { send: object; read: object };
  expect(open).toHaveBeenCalledWith(
    "device",
    { service: "svc" },
    expect.objectContaining({
      signal: expect.any(AbortSignal),
      expectedConnectionId: connectionId,
    }),
  );
  await expect(
    controls.dispatch(
      scope,
      new RpcByteChunk({ ...stream.send, final: true }, new Uint8Array(65537)),
    ),
  ).rejects.toBeDefined();
  const sent = new RpcByteChunk({ ...stream.send, final: true }, Uint8Array.of(3));
  await controls.dispatch(scope, sent);
  await expect(controls.dispatch(scope, sent)).rejects.toBeDefined();
  expect(send).toHaveBeenCalledTimes(1);
  const next = (await controls.dispatch(scope, stream.read)) as { body: unknown };
  expect(await readDeviceBody(next.body, 160000, (t) => controls.dispatch(scope, t))).toBe("AQI=");
  invocation.close();
  expect(close).toHaveBeenCalledOnce();
});

it("rejects stream opens on a non-holder role", () => {
  const { controls } = fixture("worker");
  expect(() => controls.openStream({ service: "svc" }, vi.fn())).toThrowError(/refused/);
});

const reversed = [
  { statement: { kind: "host-call" }, signature: "z" },
  { statement: { kind: "delegation" }, signature: "a" },
];
// A test encoder can bind several operations. Revocations are signed operations,
// never extra SignedApproval entries in a host service request.
it.each([
  ["absent", {}],
  ["empty", { approvals: [] }],
  ["reverse order", { approvals: reversed }],
  [
    "multiple signatures and revocations",
    {
      approvals: reversed,
      signed: [{ type: "revocations", digests: ["f".repeat(64), "a".repeat(64)] }],
    },
  ],
] as const)("preserves the exact bytes selected at issuance (%s)", async (_, fields) => {
  const { controls, send } = fixture();
  const operation = structuredClone({ op: "fixture.bundle", service: "plugin.svc", ...fields });
  const expected = Buffer.from(JSON.stringify(operation));
  const ref = controls.request(operation, 900, send);
  Object.assign(operation, { approvals: null, signed: null });
  await controls.dispatch(scope, ref);
  expect(send).toHaveBeenCalledOnce();
  expect(Buffer.from(JSON.stringify(send.mock.calls[0]?.[1]))).toEqual(expected);
});

it.each([undefined, Number.NaN, Infinity, -Infinity, -0])(
  "refuses a lossy nested JSON value %# before issuing a handle",
  (value) => {
    const { controls, send, invocation } = fixture();
    const before = invocation.referenceCount;
    expect(() => controls.request({ op: "test", args: [value] }, 900, send)).toThrow();
    expect(() => controls.request({ op: "test", args: { value } }, 900, send)).toThrow();
    expect(invocation.referenceCount).toBe(before);
  },
);

it("records a later site report even if the previous report failed", async () => {
  const { controls } = fixture();
  const record = vi.fn(async ({ detail }: { detail: string }) => {
    if (detail === "first") throw new Error("not recorded");
  });
  const submit = (detail: string) =>
    controls.dispatch(scope, {
      ...controls.site("svc", record),
      ask: { service: "svc", action: "evaluate", detail, origin: "https://example.org" },
    });
  const results = await Promise.allSettled([submit("first"), submit("second")]);
  expect(results).toEqual([
    { status: "rejected", reason: expect.any(Error) },
    { status: "fulfilled", value: { recorded: true } },
  ]);
  expect(record.mock.calls.map(([ask]) => ask.detail)).toEqual(["first", "second"]);
});

it.each(["", "connection", null, undefined, 42, `${connectionId} `])(
  "refuses malformed bound connection ID %#",
  (id) => {
    expect(() => fixture("gateway", { connectionId: id as string })).toThrow();
  },
);

it("keeps unbound requests unpinned and refuses unbound streams", async () => {
  const { controls, send, ticket } = fixture("gateway", null);
  await controls.dispatch(scope, ticket);
  expect(send.mock.calls[0]?.[2]).not.toHaveProperty("expectedConnectionId");
  expect(() => controls.openStream({}, vi.fn())).toThrowError(/refused/);
});
