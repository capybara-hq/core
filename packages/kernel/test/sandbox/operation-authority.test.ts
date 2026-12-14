import { describe, expect, it } from "vitest";
import { operationRulesFor } from "../../src/sandbox/operation-authority.js";
import { permissionScopeHash } from "../../src/sandbox/permission-facts.js";

const cloud = {
  owner: false,
  outsideSandbox: false,
  privateHosts: false,
  hostServices: false,
  egressAllowlist: true,
};
const network = { kind: "allowlist" as const, hosts: ["api.example.com"] };
describe("operation rules", () => {
  it("carries the effective allowlist and no owner authority on an instance", () => {
    const hosts = [...network.hosts];
    const rules = operationRulesFor(cloud, { ...network, hosts }, ["/work"], ["db.internal:443"]);
    hosts.push("other.example.com");
    expect(rules).toEqual({
      writeRoots: "instance",
      privateHosts: [],
      publicNetwork: { allowlist: network.hosts },
    });
  });
  it("refuses unsupported allowlists even when the list is empty", () => {
    for (const hosts of [network.hosts, []])
      expect(() =>
        operationRulesFor({ ...cloud, egressAllowlist: false }, { ...network, hosts }, [], []),
      ).toThrow(expect.objectContaining({ code: "device.provider_no_allowlist" }));
  });
  it("keeps a closed network closed", () => {
    expect(operationRulesFor(cloud, { ...network, hosts: [] }, [], []).publicNetwork).toEqual({
      allowlist: [],
    });
  });
});

it("preserves canonical permission scope fingerprints across object key order and omitted fields", () => {
  expect(
    permissionScopeHash({ z: null, a: ["workspace", { y: 2, x: 1 }], omitted: undefined }),
  ).toBe("f92f26a2fd2af84edb3a43e5d7436e73dc3e80891a35ca22cf013ab2b107b397");
  expect(permissionScopeHash({ a: ["workspace", { x: 1, y: 2 }], z: null })).toBe(
    "f92f26a2fd2af84edb3a43e5d7436e73dc3e80891a35ca22cf013ab2b107b397",
  );
});

import type { PermissionReviewSnapshot } from "../../src/sandbox/permission-call-types.js";
import {
  approverForProfile,
  buildPermissionCandidate,
  ESCALATION_JUSTIFICATION_MISSING_TEXT,
  escalationCeilingWhy,
  escalationRefusedText,
} from "../../src/sandbox/review/permission-candidate.js";

const ESCALATION_CEILING_WHY = escalationCeilingWhy({ layer: "provider", boundary: "operation" });

describe("per-call sandbox escalation", () => {
  it("requires both owner and outside-sandbox declarations for an approved call", () => {
    const owner = { ...cloud, owner: true, outsideSandbox: true };
    expect(operationRulesFor(owner, network, ["/work"], [], true).outsideSandbox).toBe(true);
    for (const declarations of [cloud, { ...owner, outsideSandbox: false }])
      expect(() => operationRulesFor(declarations, network, ["/work"], [], true)).toThrow(
        /outside the sandbox/,
      );
  });
  it("the profile chooses the approver: person, review model or none", () => {
    expect(approverForProfile("request-approval")).toBe("person");
    expect(approverForProfile("approve-for-me")).toBe("review-model");
    expect(approverForProfile("full-access")).toBe("none");
  });

  const facts = (over: Partial<PermissionReviewSnapshot> = {}): PermissionReviewSnapshot => ({
    orgId: "org",
    rootConversationId: "root",
    conversationId: "root",
    deviceId: "device",
    accountId: "owner",
    runId: "run",
    callId: "call",
    profile: "approve-for-me",
    profileRevision: 1,
    scopeRevision: "scope",
    authorityRevision: "authority",
    baseWriteDirectories: ["/work"],
    baseHosts: [],
    workingRoot: "/work",
    projectRoot: "/work",
    outsideSandboxCeiling: true,
    unattended: false,
    fullConsent: false,
    availability: { state: "supported" },
    escalationRefusal: null,
    policy: {
      mode: "auto",
      allowedMode: "auto",
      network: { kind: "allowlist", hosts: [] },
    },
    ...over,
  });
  const build = (input: Record<string, unknown>, over: Partial<PermissionReviewSnapshot> = {}) =>
    buildPermissionCandidate(
      { toolKey: "Bash", specHash: "bash-spec", rawInput: input, validatedInput: input },
      facts(over),
    );
  const escalated = {
    command: "cd /outside && npm run dev",
    sandbox: "escalated",
    justification: "The dev server must bind a port on the machine.",
  };
  it("proposes exactly one escalation bound to the call input, never a directory expansion", () => {
    const built = build(escalated);
    if (built.kind !== "proposal") throw new Error(JSON.stringify(built));
    expect(built.candidate).toMatchObject({
      scopeKind: "sandbox-escalation",
      escalation: { justification: escalated.justification },
      permissionScope: { writeDirectories: [], hosts: [] },
      binding: { toolKey: "Bash", callId: "call", profile: "approve-for-me" },
    });
    // a changed input is another binding: the grant of one call never covers another input
    const other = build({ ...escalated, command: "npm run build" });
    if (other.kind !== "proposal") throw new Error("Expected proposal");
    expect(other.candidate.binding.callInputHash).not.toBe(built.candidate.binding.callInputHash);
    expect(other.candidate.candidateHash).not.toBe(built.candidate.candidateHash);
  });
  it("a missing justification is refused with what to pass", () => {
    expect(build({ command: "make", sandbox: "escalated" })).toEqual({
      kind: "unsupported",
      code: "escalation-unavailable",
      message: ESCALATION_JUSTIFICATION_MISSING_TEXT,
    });
    expect(build({ command: "make", sandbox: "escalated", justification: "  " }).kind).toBe(
      "unsupported",
    );
  });
  it("a refused escalation names the layer that blocks it and how to lift it", () => {
    const why = (layer: Parameters<typeof escalationCeilingWhy>[0]["layer"], instance = false) =>
      escalationCeilingWhy({
        layer,
        boundary: instance ? "instance" : "operation",
        description: "Runs on a test machine.",
      });
    // the provider's support says no now: its own description of the device says why
    expect(why("provider")).toBe(
      "this device's provider does not allow running outside the sandbox now: Runs on a test machine",
    );
    expect(why("org")).toMatch(/an organization admin/);
    expect(why("platform")).toMatch(/a super admin/);
    // an instance is its sandbox: there is nothing outside it to allow, whatever layer is off
    for (const layer of ["device", "org", "platform", "provider"] as const)
      expect(why(layer, true)).toMatch(/no outside of its sandbox/);
    const texts = [why("provider"), why("org"), why("platform"), why("provider", true)];
    expect(new Set(texts).size).toBe(4);
    for (const text of texts) {
      expect(text).not.toMatch(/Full access/);
      expect(escalationRefusedText(text, "/work")).not.toMatch(/Full access/);
    }
  });
  it("a refusal from the provider names that layer and appends the change hint", () => {
    expect(
      escalationCeilingWhy({
        layer: "provider",
        boundary: "operation",
        changeHint: "Ask the super admin.",
      }),
    ).toBe(
      "this device's provider does not allow running outside the sandbox now (to change this, as the device's provider says: Ask the super admin)",
    );
    // an instance has no outside whatever the hint says
    expect(
      escalationCeilingWhy({ layer: "provider", boundary: "instance", changeHint: "x" }),
    ).toMatch(/no outside of its sandbox/);
  });
  it("a ceiling or an unattended run refuses it with an actionable text", () => {
    expect(build(escalated, { escalationRefusal: ESCALATION_CEILING_WHY })).toEqual({
      kind: "unsupported",
      code: "escalation-unavailable",
      message: escalationRefusedText(ESCALATION_CEILING_WHY, "/work"),
    });
    const unattended = build(escalated, { unattended: true });
    expect(unattended.kind).toBe("unsupported");
    expect(unattended.kind === "unsupported" && unattended.message).toMatch(/unattended/);
  });
  it("no approver (Full access): proposed for its auto-grant within the ceiling, refused past it", () => {
    expect(build(escalated, { profile: "full-access" })).toMatchObject({
      kind: "proposal",
      candidate: { scopeKind: "sandbox-escalation" },
    });
    expect(
      build(escalated, { profile: "full-access", escalationRefusal: ESCALATION_CEILING_WHY }).kind,
    ).toBe("unsupported");
  });
});
