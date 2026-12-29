import {
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  type DeviceServiceSpec,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { createDeviceAccessApis } from "../../src/ctx/create-ctx/device-access.js";
import type { DeviceAccessCaller } from "../../src/device-access/device-access.service.js";
import { offeredDecision, refusalState } from "../../src/device-access/host-decisions.js";
import { hostPlan, unpack } from "../../src/device-access/host-intents.js";
import { coversLocalAgent } from "../../src/device-access/host-scope.js";
import { localRequest } from "../../src/device-access/local-admissions.js";
import { launchOptions } from "../../src/device-access/local-launches.js";
import {
  issuePersonHandle,
  personOf,
  revokePersonHandle,
} from "../../src/device-access/person-handles.js";

const label = { en: "Allow", zh: "允许" };
it.each(["allow", "allow-session", "deny", "cancel", "choice"] as const)(
  "resolves %s from metadata alone",
  (decision) => {
    const options = [{ id: "deny", label, answer: { decision } }];
    expect(offeredDecision(options, "deny", "web")).toBe(decision);
    if (decision === "deny") expect(offeredDecision(options, "deny", "im")).toBe("deny");
    else expect(() => offeredDecision(options, "deny", "im")).toThrow();
  },
);
it("refuses absent, ambiguous, forged and launch options", () => {
  const option = { id: "allow", label, answer: { decision: "allow" as const } };
  for (const options of [
    [{ id: "allow", label }],
    [],
    [option, option],
    [{ ...option, answer: { decision: "other" } }],
    [{ ...option, launch: { agent: "agy", mode: "yolo" } }],
  ]) {
    expect(() => offeredDecision(options as (typeof option)[], "allow", "web")).toThrow();
  }
});
it("binds a person handle to the kernel invocation until revoked", () => {
  const handle = issuePersonHandle("org", "person", "device", {
    call: "answer",
    conversationId: "c",
    decisionId: "one",
  });
  expect(personOf(handle)?.invocation?.decisionId).toBe("one");
  expect(personOf({ ...handle })).toBeNull();
  revokePersonHandle(handle);
  expect(personOf(handle)).toBeNull();
});
it("rejects caller-supplied initiators, classifications and mode changes", () => {
  const decode = (value: unknown) => localRequest(Buffer.from(JSON.stringify(value)));
  const request = { op: "answer", conversationId: "c", requestId: "a", optionId: "o" };
  expect(decode(request)).toEqual(request);
  for (const extra of [
    { decision: "allow" },
    { initiator: "person" },
    { op: "set-mode" },
    { admission: {} },
  ])
    expect(() => decode({ ...request, ...extra })).toThrow();
});
it("requires agent, mode and exact root on a grant for agent initiators", () => {
  const grant = { initiators: ["agent"], agents: ["claude"], modes: ["auto"], roots: ["/work"] };
  const need = { agent: "claude", mode: "auto", root: "/work" };
  expect(coversLocalAgent(grant, need)).toBe(true);
  for (const change of [
    { initiators: ["person"] },
    { agents: ["agy"] },
    { modes: ["bypassPermissions"] },
    { roots: ["/work/other"] },
  ])
    expect(coversLocalAgent({ ...grant, ...change }, need)).toBe(false);
});
it.each([
  { op: "detect", background: true },
  { op: "usage", kind: "codex" },
  { op: "stop", conversationId: "one" },
  { op: "delete", conversationId: "one" },
])(
  "accepts the non-launch protocol for $op without an admission supplied by the plugin",
  (request) => {
    expect(localRequest(Buffer.from(JSON.stringify(request)))).toEqual(request);
    expect(() =>
      localRequest(Buffer.from(JSON.stringify({ ...request, admission: {} }))),
    ).toThrow();
  },
);

import { dispatchReceipt } from "../../src/device-access/local-admissions.js";
import { attachCallScope, endCall, markCallLive } from "../../src/tools/call-scope.js";
import { bindHostCall, hostCall } from "../../src/tools/host-call.js";

it("requires correlated strict receipts and treats malformed responses as uncertain", () => {
  const receipt = (r: unknown) => dispatchReceipt(Buffer.from(JSON.stringify(r)));
  expect(dispatchReceipt()).toBe("uncertain");
  expect(receipt({ code: "tree_gone" })).toBe("uncertain");
  expect(receipt({ ok: false, code: "tree_gone", error: "gone", reported: true })).toBe(
    "uncertain",
  );
  expect(receipt({ ok: false, code: "tree_gone", error: "gone" })).toBe("tree_gone");
  for (const reason of ["placement_sealed", "reconciliation_pending"])
    expect(receipt({ ok: false, code: "service_restarting", reason, error: "busy" })).toBe(reason);
  expect(receipt({ ok: false, code: "service_restarting", error: "busy" })).toBe("uncertain");
  expect(receipt({ ok: true, code: "already_handled" })).toBe("already_handled");
  expect(receipt({ ok: true })).toBe("accepted");
});
it("binds the live principal, root, plugin and invocation before handing the call to a tool", () => {
  const call = {
    orgId: "o",
    accountId: "a",
    ownerAccountId: "a",
    agentId: "agent",
    conversationId: "c",
    rootConversationId: "root",
    callId: "id",
    idempotencyKey: "key",
    signal: new AbortController().signal,
  };
  const facts = {
    toolKey: "tool",
    runId: "r",
    step: 1,
    agentVersion: 1,
    unattended: true,
    rootConversationId: "root",
  };
  const scope = attachCallScope(call, facts);
  markCallLive(call);
  bindHostCall(call, "plugin", "wrong");
  expect(hostCall(call, "plugin")).toBeUndefined();
  bindHostCall(call, "plugin", "tool");
  expect(hostCall(call, "plugin")?.runId).toBe("r");
  expect(hostCall(call, "other")).toBeUndefined();
  for (const field of [
    "accountId",
    "ownerAccountId",
    "conversationId",
    "rootConversationId",
    "callId",
    "idempotencyKey",
  ] as const) {
    const old = call[field];
    call[field] = "other";
    expect(hostCall(call, "plugin")).toBeUndefined();
    call[field] = old;
  }
  scope.facts = { ...facts, runId: "other" };
  expect(hostCall(call, "plugin")).toBeUndefined();
  scope.facts = facts;
  scope.watch = true;
  expect(hostCall(call, "plugin")).toBeUndefined();
  delete scope.watch;
  endCall(call);
  expect(hostCall(call, "plugin")).toBeUndefined();
});

it("keeps a single tree_gone retry across other verified refusals", () => {
  const refused = (outcome: string, treeGoneRetried = false) =>
    refusalState({ decision: { outcome }, scope: { treeGoneRetried } });
  expect(refused("tree_gone")).toEqual({
    reason: "tree_gone",
    treeGoneRetried: true,
    launch: false,
  });
  for (const reason of ["reconciliation_pending", "placement_sealed", "unsent"]) {
    expect(refused(reason, true)).toMatchObject({ reason, treeGoneRetried: true });
  }
  expect(refused("tree_gone", true)).toBe("exhausted");
  for (const reason of ["uncertain", "accepted", "already_handled", "host_service_restarting"])
    expect(refused(reason)).toBe("uncertain");
  expect(refusalState({ decision: null, scope: {} })).toBe("uncertain");
});

it("pins the effective start options, distinguishing unknown launches from omitted choices", () => {
  const start = { op: "start" as const };
  expect(launchOptions(start, undefined)).toEqual({ model: null, effort: null });
  expect(launchOptions({ ...start, model: "saved" }, {})).toEqual({ model: "saved", effort: null });
  const pair = { model: "saved", effort: "high" };
  for (const choices of [undefined, { model: "saved" }, { effort: "high" }, pair])
    expect(launchOptions({ ...start, ...pair }, choices)).toEqual(pair);
  expect(launchOptions({ op: "send" }, pair)).toBeUndefined();
  expect(launchOptions({ op: "answer" }, pair)).toBeUndefined();
});

it.each(["model", "effort"] as const)("requires an exact explicit %s on start", (field) => {
  const choices = { [field]: "chosen" };
  for (const value of [undefined, "different", "chosen "])
    expect(() => launchOptions({ op: "start", [field]: value }, choices)).toThrow(
      expect.objectContaining({ code: "invalid_request" }),
    );
});

it.each(["model", "effort"] as const)("bounds effective %s in well-formed UTF-8 bytes", (field) => {
  const start = (value: string) => launchOptions({ op: "start", [field]: value }, undefined);
  const limit = "🌍".repeat(64);
  expect(start(limit)?.[field]).toBe(limit);
  for (const value of ["", " \t\u3000", "a\0b", "\ud800", "\udfff", `${limit}x`])
    expect(() => start(value)).toThrow(expect.objectContaining({ code: "invalid_request" }));
});

const localSpec: DeviceServiceSpec = {
  name: "agents",
  host: true,
  runtime: "node",
  entry: "index.js",
  args: [],
  files: { "index.js": Buffer.from("test") },
};
const keys = [
  `${DEVICE_ACCESS_KEY_PREFIX}agents`,
  `${DEVICE_HOST_KEY_PREFIX}agents`,
  "provides:conversation-target@1",
];
function localCalls(inProcess?: boolean, name = "local-agents", leased = true) {
  const state = {
    status: "approved",
    generation: 1,
    serving: new Set(keys),
    hostNoIsolation: false,
  };
  const lease = {
    current: () => state,
    confirmedAllows: vi.fn((key: string) => state.serving.has(key)),
  };
  const revoked = vi.fn(async (_key: string) => {});
  const ensureHostService = vi.fn(async (_caller: DeviceAccessCaller) => ({ state: "running" }));
  const api = createDeviceAccessApis(
    { deviceAccess: () => ({ ensureHostService }) } as never,
    name,
    {} as never,
    { deviceAccess: { services: ["agents"], hostServices: ["agents"] } },
    { sha256: "a".repeat(64), ...(inProcess !== undefined && { inProcess }) },
    {
      lease: leased ? lease : undefined,
      revoked,
      lifecycleSignal: new AbortController().signal,
    } as never,
    { isDisposing: () => false } as never,
  ).deviceAccessApi;
  async function ensure(service = "agents") {
    const forged = { localReadGrant: { generation: 99, realm: "in-process" } };
    await api?.ensureHostService({ ...forged } as never, {
      ...localSpec,
      ...forged,
      name: service,
    });
    const caller = ensureHostService.mock.calls.at(-1)?.[0];
    if (!caller) throw new Error("Host call missing");
    return caller;
  }
  return { state, lease, ensure, revoked };
}
it.each([true, false])(
  "preserves the confirmed local caller across consent and rotation (inProcess=%s)",
  async (inProcess) => {
    const { state, ensure, revoked } = localCalls(inProcess);
    if (inProcess) state.serving.add("execution.full-access:server");
    revoked.mockImplementationOnce(async () => {
      state.generation = 2;
    });
    const caller = await ensure();
    const proof = { generation: 2, realm: inProcess ? "in-process" : "isolated" };
    expect(caller.localReadGrant).toEqual(proof);
    const approved = JSON.stringify(hostPlan(caller, localSpec));
    state.generation = 3;
    state.status = "partially_revoked";
    expect((await ensure()).localReadGrant?.generation).toBe(3);
    const rotated = unpack(JSON.parse(approved));
    expect(hostPlan(rotated.caller, rotated.spec).caller.localReadGrant).toEqual(proof);
  },
);
it("omits unverifiable local caller evidence without blocking ordinary host service", async () => {
  const { state, lease, ensure } = localCalls(false);
  for (const key of keys) {
    state.serving.delete(key);
    expect(await ensure()).not.toHaveProperty("localReadGrant");
    state.serving.add(key);
  }
  for (const generation of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    state.generation = generation;
    expect(await ensure()).not.toHaveProperty("localReadGrant");
  }
  state.generation = 1;
  state.status = "retired";
  expect(await ensure()).not.toHaveProperty("localReadGrant");
  state.status = "approved";
  lease.confirmedAllows.mockReturnValue(false);
  expect(await ensure()).not.toHaveProperty("localReadGrant");

  expect(await localCalls().ensure()).not.toHaveProperty("localReadGrant");
  expect(await localCalls(false, "another").ensure()).not.toHaveProperty("localReadGrant");
  expect(await localCalls(false).ensure("other")).not.toHaveProperty("localReadGrant");
});

it("keeps legacy plans without a lease unproven through replay", async () => {
  const caller = await localCalls(false, "local-agents", false).ensure();
  expect(caller).not.toHaveProperty("localReadGrant");
  const legacy = unpack(JSON.parse(JSON.stringify(hostPlan(caller, localSpec))));
  expect(hostPlan(legacy.caller, legacy.spec).caller).not.toHaveProperty("localReadGrant");
});

it("requires current server full access even on a host without isolation", async () => {
  const { state, ensure, lease } = localCalls(true);
  state.hostNoIsolation = true;
  expect(await ensure()).not.toHaveProperty("localReadGrant");
  state.serving.add("execution.full-access:server");
  lease.confirmedAllows.mockImplementation((key) => key !== "execution.full-access:server");
  expect(await ensure()).not.toHaveProperty("localReadGrant");
});
