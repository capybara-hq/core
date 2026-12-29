import { expect, it } from "vitest";
import { offeredDecision, refusalState } from "../../src/device-access/host-decisions.js";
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
