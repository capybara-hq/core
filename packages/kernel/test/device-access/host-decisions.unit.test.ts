import { expect, it } from "vitest";
import { offeredDecision } from "../../src/device-access/host-decisions.js";
import { coversLocalAgent } from "../../src/device-access/host-scope.js";
import { localRequest } from "../../src/device-access/local-admissions.js";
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
