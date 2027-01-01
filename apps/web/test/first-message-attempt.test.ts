// @vitest-environment jsdom
// The first send's attempt lifecycle (Task 10 slice C): a pure state machine, no React.
import { describe, expect, it } from "vitest";
import {
  type FirstMessageAttempt,
  failureOutcome,
  firstMessageControls,
  firstMessageIntent,
  isRecoverable,
  recoverableFor,
  retryFirstMessage,
  settleFirstMessage,
  startFirstMessage,
} from "../src/components/conversation/first-message-attempt";
import { ApiClientError } from "../src/lib/api";
import type {
  AgentFirstMessageRequest,
  FirstMessageRequest,
  TargetFirstMessageRequest,
} from "../src/lib/conversations";
import type { GrantInput } from "../src/lib/query/owner";

const request = (over: Partial<AgentFirstMessageRequest> = {}): AgentFirstMessageRequest => ({
  agentId: "ag1",
  message: { text: "go" },
  permission: { profile: "approve-for-me" },
  deviceId: "d1",
  ...over,
});
const composed = { text: "go", clientMessageId: "draft-id" };
const network = () => new ApiClientError(0, "network", "Failed to fetch");
const conflict = () => new ApiClientError(409, "conflict", "Conflict");

describe("first-message intent: what makes it the same logical request", () => {
  it("binds a retry to the reviewed grant in the original POST", () => {
    const grant: GrantInput = {
      machineId: "m",
      epoch: "e",
      ceilingRevision: 1,
      expectedRevision: 0,
      outsideConsent: { enabled: false, revision: 0, enable: true },
      scope: {
        kinds: ["outside-sandbox"],
        services: [],
        serviceScopes: {},
        hosts: [],
        directories: [],
      },
    };
    const attempt = startFirstMessage(
      "o1",
      request({ permission: { profile: "approve-for-me", deviceGrant: grant } }),
      composed,
      "id",
    );
    expect(isRecoverable(settleFirstMessage(attempt, { error: conflict() }))).toBe(false);
    expect(isRecoverable(settleFirstMessage(attempt, { error: network() }))).toBe(true);
    expect(attempt.intentKey).not.toBe(
      firstMessageIntent(
        "o1",
        request({
          permission: { profile: "approve-for-me", deviceGrant: { ...grant, expectedRevision: 2 } },
        }),
      ),
    );
    const reviewedAgain = request({
      permission: {
        profile: "approve-for-me",
        deviceGrant: { ...grant, outsideConsent: { enabled: false, revision: 2, enable: true } },
      },
    });
    expect(firstMessageIntent("o1", reviewedAgain)).not.toBe(attempt.intentKey);
    expect(firstMessageControls("o1", reviewedAgain)).not.toBe(attempt.controlsKey);
    expect(attempt.controlsKey).not.toBe(firstMessageControls("o1", request()));
    expect(JSON.parse(retryFirstMessage(attempt).serializedBody).permission.deviceGrant).toEqual(
      grant,
    );
  });
  it("ignores nothing the person chose: profile, consent, device, project, model and effort all count", () => {
    const base = firstMessageIntent("o1", request());
    expect(firstMessageIntent("o1", request())).toBe(base);
    const changes: AgentFirstMessageRequest[] = [
      request({ permission: { profile: "request-approval" } }),
      request({ permission: { profile: "full-access", consentScopeRevision: "scope-2" } }),
      request({ deviceId: "d2" }),
      { agentId: "ag1", message: { text: "go" }, permission: { profile: "approve-for-me" } },
      request({ project: "core" }),
      request({ message: { text: "go", model: { provider: "p", model: "m" } } }),
      request({ message: { text: "go", effort: "high" } }),
      request({ message: { text: "go", skill: { name: "triage" } } }),
      request({ message: { text: "go", files: ["f1"] } }),
      request({
        message: { text: "go \uFFFC", tokens: [{ type: "conversation", id: "c2" }] },
      }),
      request({ message: { text: "go!" } }),
      request({ agentId: "ag2" }),
    ];
    for (const changed of changes) expect(firstMessageIntent("o1", changed)).not.toBe(base);
    expect(firstMessageIntent("o2", request())).not.toBe(base);
    // empty lists are the same as none (the body leaves both out)
    expect(firstMessageIntent("o1", request({ message: { text: "go", files: [] } }))).toBe(base);
    expect(firstMessageIntent("o1", request({ message: { text: "go", tokens: [] } }))).toBe(base);
    // another token is another request
    const one = request({
      message: { text: "go \uFFFC", tokens: [{ type: "conversation", id: "c2" }] },
    });
    const other = request({
      message: { text: "go \uFFFC", tokens: [{ type: "conversation", id: "c3" }] },
    });
    expect(firstMessageIntent("o1", one)).not.toBe(firstMessageIntent("o1", other));
  });
});

describe("the attempt lifecycle", () => {
  const start = () => startFirstMessage("o1", request(), composed, "m1");

  it("freezes the id and the serialized bytes once; a retry sends the same ones", () => {
    const a = start();
    expect(a.state).toBe("sending");
    expect(a.clientMessageId).toBe("m1");
    expect(JSON.parse(a.serializedBody).message.clientMessageId).toBe("m1");
    const lost = settleFirstMessage(a, { error: network() });
    expect(lost.state).toBe("outcome-unknown");
    expect(lost.hadUnknownOutcome).toBe(true);
    const again = retryFirstMessage(lost);
    expect(again.state).toBe("sending");
    expect(again.serializedBody).toBe(a.serializedBody);
    expect(again.clientMessageId).toBe("m1");
    expect(again.hadUnknownOutcome).toBe(true);
  });

  it("classifies failures: no answer or a server error is unknown; a 4xx is a refusal", () => {
    expect(failureOutcome(new ApiClientError(408, "http_error", "timeout"))).toBe(
      "outcome-unknown",
    );
    expect(failureOutcome(network())).toBe("outcome-unknown");
    expect(failureOutcome(new ApiClientError(502, "http_error", "HTTP 502"))).toBe(
      "outcome-unknown",
    );
    expect(failureOutcome(new TypeError("boom"))).toBe("outcome-unknown");
    expect(failureOutcome(conflict())).toBe("rejected");
    expect(failureOutcome(new ApiClientError(400, "validation", "bad"))).toBe("rejected");
  });

  it("a conflict keeps the envelope and the earlier unknown outcome; it proves no rollback", () => {
    const lost = settleFirstMessage(start(), { error: network() });
    const refused = settleFirstMessage(retryFirstMessage(lost), { error: conflict() });
    expect(refused).toMatchObject({
      state: "rejected",
      conflict: true,
      hadUnknownOutcome: true,
      clientMessageId: "m1",
      serializedBody: lost.serializedBody,
    });
    expect(isRecoverable(refused)).toBe(true);
  });

  it("only unconfirmed or conflicted attempts stay recoverable", () => {
    const a = start();
    expect(isRecoverable(a)).toBe(false);
    expect(isRecoverable(settleFirstMessage(a, { error: conflict() }))).toBe(true);
    expect(
      isRecoverable(
        settleFirstMessage(a, { error: new ApiClientError(400, "validation", "bad request") }),
      ),
    ).toBe(false);
    const done = settleFirstMessage(a, { conversationId: "c9" });
    expect(done).toMatchObject({ state: "resolved", result: { conversationId: "c9" } });
    expect(isRecoverable(done)).toBe(false);
  });

  it("finds the recoverable attempt for an unchanged request, never for a changed one", () => {
    const lost = settleFirstMessage(start(), { error: network() });
    const other: FirstMessageAttempt = settleFirstMessage(
      startFirstMessage("o1", request({ deviceId: "d2" }), composed, "m2"),
      { error: network() },
    );
    const list = [lost, other];
    expect(recoverableFor(list, firstMessageIntent("o1", request()))).toBe(lost);
    expect(
      recoverableFor(
        list,
        firstMessageIntent("o1", request({ permission: { profile: "request-approval" } })),
      ),
    ).toBeUndefined();
  });
});

describe("a first message to a local agent", () => {
  const toTarget = (over: Partial<TargetFirstMessageRequest> = {}): TargetFirstMessageRequest => ({
    target: { extension: "agent-codex", targetKey: "codex" },
    message: { text: "go" },
    deviceId: "d1",
    model: "m1",
    mode: "plan",
    ...over,
  });

  it("every choice makes another logical request, and it is not an agent's", () => {
    const base = firstMessageIntent("o1", toTarget());
    expect(firstMessageIntent("o1", toTarget())).toBe(base);
    const changes: TargetFirstMessageRequest[] = [
      toTarget({ target: { extension: "agent-codex", targetKey: "other" } }),
      toTarget({ target: { extension: "agent-x", targetKey: "codex" } }),
      toTarget({ message: { text: "go!" } }),
      toTarget({ deviceId: "d2" }),
      toTarget({ project: "core" }),
      toTarget({ model: "m2" }),
      toTarget({ effort: "high" }),
      toTarget({ mode: "build" }),
    ];
    for (const changed of changes) expect(firstMessageIntent("o1", changed)).not.toBe(base);
    expect(firstMessageIntent("o1", request())).not.toBe(base);
  });

  it("starts an attempt without an agent or a profile, with the target body frozen", () => {
    const a = startFirstMessage("o1", toTarget(), composed, "id-1");
    expect(a.agentId).toBeNull();
    expect(a.profile).toBeNull();
    expect(a.deviceId).toBe("d1");
    expect(JSON.parse(a.serializedBody)).toMatchObject({
      target: { extension: "agent-codex", targetKey: "codex" },
      message: { text: "go", clientMessageId: "id-1" },
      deviceId: "d1",
      model: "m1",
      mode: "plan",
    });
    expect(JSON.parse(a.serializedBody)).not.toHaveProperty("permission");
    // an unanswered send is the same request again
    const lost = settleFirstMessage(a, { error: network() });
    expect(recoverableFor([lost], firstMessageIntent("o1", toTarget()))).toBe(lost);
  });

  it("distinguishes same-name project replacements on both first-send paths", () => {
    for (const base of [request(), toTarget()]) {
      const oldRoot = { ...base, project: "core", projectBinding: "a".repeat(64) };
      const replacement = { ...oldRoot, projectBinding: "b".repeat(64) };
      expect(firstMessageControls("o1", oldRoot)).not.toBe(firstMessageControls("o1", replacement));
      expect(firstMessageIntent("o1", oldRoot)).not.toBe(firstMessageIntent("o1", replacement));
    }
  });

  it("a changed pick changes the controls the page compares", () => {
    const a: FirstMessageRequest = toTarget();
    const b: FirstMessageRequest = toTarget({ mode: "build" });
    expect(firstMessageControls("o1", a)).not.toBe(firstMessageControls("o1", b));
  });
});
