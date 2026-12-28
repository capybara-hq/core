import { getEventListeners } from "node:events";
import { type LocalTitleHookScope, ModelError } from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import {
  claimLocalTitle,
  type LocalTitleClaim,
  recheckLocalTitleClaim,
} from "../../src/conversations/external/service/title-claim.js";
import {
  type LocalTitleDeps,
  runLocalTitleJob,
} from "../../src/conversations/local-title-runner.js";
import { TITLE_PROMPT, TITLE_TIMEOUT_MS } from "../../src/conversations/title-format.js";
import { PurposeAttemptError } from "../../src/models/purposes.js";
import type { PurposeChatResult } from "../../src/runtime/model-request-policy.js";

vi.mock("../../src/conversations/external/service/title-claim.js", () => ({
  claimLocalTitle: vi.fn(),
  recheckLocalTitleClaim: vi.fn(),
}));

const key = { orgId: "org", accountId: "owner", conversationId: "conversation", turnId: "first" };
const scope: LocalTitleHookScope = {
  orgId: key.orgId,
  accountId: key.accountId,
  conversationId: key.conversationId,
  conversationKind: "local",
  runId: "",
};
const claim: LocalTitleClaim = {
  ...key,
  prompt: "private prompt",
  reply: "private reply",
  candidate: {
    accountId: key.accountId,
    deviceId: "device",
    turnId: key.turnId,
    modeId: "mode",
    rollout: "first_exchange",
    binding: {
      treeId: "tree",
      bindingId: "binding",
      placementId: "placement",
      decisionId: "decision",
    },
    completion: { terminalSeq: 3, messageIds: ["message"] },
  },
};
const cost = {
  provider: "configured",
  model: "title-model",
  usage: { inputTokens: 9, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
};
const output: PurposeChatResult = {
  ...cost,
  content: [
    { type: "thinking", text: "hidden" },
    { type: "text", text: "Title: “Testing”\nOther" },
  ],
  stopReason: "end_turn",
};
const receipt = { written: true, usage: { seq: 4 } as ConversationEvent };
type Chat = LocalTitleDeps["purposes"]["chat"];

beforeEach(() => {
  vi.mocked(claimLocalTitle).mockResolvedValue(claim);
  vi.mocked(recheckLocalTitleClaim).mockResolvedValue(true);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

function fixture() {
  const ac = new AbortController();
  const hooks = { has: vi.fn(() => true), run: vi.fn(async () => ({ allowed: true as const })) };
  const access = vi.fn(async () => true);
  const write = vi.fn<LocalTitleDeps["writes"]["writeLocalTitle"]>().mockResolvedValue(receipt);
  const audit = vi.fn<LocalTitleDeps["writes"]["auditDenied"]>().mockResolvedValue(undefined);
  const warn = vi.fn();
  const notify = vi.fn(async () => {});
  const publishChanged = vi.fn(async () => {});
  const chat = vi.fn<Chat>(async (_org, _purpose, req, signal, opts) => {
    if (!opts.localTitleAccess || !(await opts.localTitleAccess(opts.scope, signal)))
      throw Error("policy guard");
    await opts.beforeSend?.(
      { provider: cost.provider, model: cost.model },
      { ...req, model: cost.model, params: {} },
    );
    if (!(await opts.localTitleAccess(opts.scope, signal))) throw Error("dispatch guard");
    return output;
  });
  const deps: LocalTitleDeps = {
    db: {} as LocalTitleDeps["db"],
    txHost: { run: vi.fn() },
    purposes: { chat },
    hooks,
    signal: ac.signal,
    log: { warn },
    access: { isAccessible: access },
    writes: { writeLocalTitle: write, auditDenied: audit },
    eventLog: { readAfter: vi.fn(), notify, publishChanged },
  };
  const run = () => runLocalTitleJob(deps, key);
  return { ac, deps, run, chat, hooks, access, write, audit, warn, notify, publishChanged };
}

it("gives the mapped title model exactly the authorized exchange and checks each disclosure", async () => {
  const f = fixture();
  await f.run();
  expect(claimLocalTitle).toHaveBeenCalledTimes(1);
  expect(f.chat).toHaveBeenCalledTimes(1);
  const call = f.chat.mock.calls[0];
  if (!call) throw Error("Expected title call");
  expect(call.slice(0, 3)).toStrictEqual([
    "org",
    "title",
    {
      system: [{ text: TITLE_PROMPT, cache: false }],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "User message:\nprivate prompt\n\nAssistant reply:\nprivate reply",
            },
          ],
        },
      ],
      purpose: "title",
      tools: [],
      toolChoice: "none",
      maxOutputTokens: 32,
    },
  ]);
  expect(call[4].scope).toStrictEqual(scope);
  expect(call[4].hooks).toBe(f.hooks);
  expect(call[4].paramDefaults).toStrictEqual({ thinking: "off" });
  expect(call[4]).not.toHaveProperty("fallback");
  expect(call[4]).not.toHaveProperty("budgetSite");
  expect(f.access.mock.calls).toEqual(Array(3).fill(["org", "conversation", "owner"]));
  expect(recheckLocalTitleClaim).toHaveBeenCalledTimes(3);
  expect(f.write).toHaveBeenCalledWith(claim, cost, "Testing");
  expect(f.notify).toHaveBeenCalledWith("conversation", 4);
  expect(f.publishChanged).toHaveBeenCalledWith("conversation", "title");
  expect(f.write).toHaveBeenCalledBefore(f.notify);
  expect(f.write).toHaveBeenCalledBefore(f.publishChanged);
  expect(f.hooks.run).toHaveBeenCalledExactlyOnceWith(
    "model.response",
    {
      ...scope,
      ...output,
      purpose: "title",
      step: 0,
      attempt: 1,
      outcome: "ok",
      latencyMs: expect.any(Number),
    },
    f.ac.signal,
  );
  expect(getEventListeners(f.ac.signal, "abort")).toHaveLength(0);
});

it.each(["missing hooks", "no claim", "stopped"])(
  "skips before request with %s",
  async (reason) => {
    const f = fixture();
    if (reason === "missing hooks") f.deps.hooks = undefined;
    if (reason === "no claim") vi.mocked(claimLocalTitle).mockResolvedValueOnce(null);
    if (reason === "stopped") f.ac.abort();
    await f.run();
    expect(f.chat).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect(f.hooks.run).not.toHaveBeenCalled();
  },
);

it.each(["policy", "dispatch", "unavailable", "budget"])(
  "does not observe or charge a request rejected at %s",
  async (stage) => {
    const f = fixture();
    if (stage === "policy") f.access.mockResolvedValueOnce(false);
    if (stage === "dispatch")
      vi.mocked(recheckLocalTitleClaim).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    if (stage === "unavailable" || stage === "budget")
      f.chat.mockRejectedValueOnce(Error("private details"));
    await f.run();
    expect(f.chat).toHaveBeenCalledOnce();
    expect(f.hooks.run).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
    expect(JSON.stringify(f.warn.mock.calls)).not.toContain("private");
  },
);

it.each(["orgId", "accountId", "conversationId"])(
  "rejects changed %s before any access probe",
  async (field) => {
    const f = fixture();
    const decisions: boolean[] = [];
    f.chat.mockImplementationOnce(async (_org, _purpose, _req, signal, opts) => {
      if (opts.localTitleAccess)
        decisions.push(await opts.localTitleAccess({ ...scope, [field]: "other" }, signal));
      throw Error("blocked");
    });
    await f.run();
    expect(decisions).toEqual([false]);
    expect(f.access).not.toHaveBeenCalled();
  },
);

it("audits a denied title without storing plugin-provided excerpts or an invented agent", async () => {
  const f = fixture();
  f.chat.mockImplementationOnce(async (_org, _purpose, _req, _signal, opts) => {
    await opts.onDenied?.({
      allowed: false,
      plugin: "policy",
      cause: "hook_error",
      reason: "private prompt",
      detail: "private reply",
      notLoaded: true,
    });
    throw Error("blocked");
  });
  await f.run();
  expect(f.audit).toHaveBeenCalledOnce();
  const entry = f.audit.mock.calls[0]?.[0];
  expect(entry).toMatchObject({
    orgId: "org",
    actorAccountId: "owner",
    action: "hook.denied",
    target: "conversation",
    detail: {
      mount: "model.request",
      plugin: "policy",
      cause: "hook_error",
      notLoaded: true,
      purpose: "title",
      runId: "",
      step: 0,
      attempt: 1,
    },
  });
  expect(entry?.detail).not.toHaveProperty("agentId");
  expect(JSON.stringify([entry, f.warn.mock.calls])).not.toContain("private");
  expect(f.write).not.toHaveBeenCalled();
  expect(f.hooks.run).not.toHaveBeenCalled();
});

it("bills a failed attempt with separate estimated input and output, omitting private errors", async () => {
  const f = fixture();
  f.chat.mockRejectedValueOnce(
    new PurposeAttemptError(
      new ModelError("network", "private body"),
      9,
      cost.provider,
      cost.model,
      2,
    ),
  );
  f.write.mockResolvedValueOnce({ ...receipt, written: false });
  await f.run();
  expect(f.write).toHaveBeenCalledExactlyOnceWith(claim, cost, null);
  expect(f.hooks.run).toHaveBeenCalledExactlyOnceWith(
    "model.response",
    {
      ...scope,
      purpose: "title",
      step: 0,
      attempt: 1,
      outcome: "failed",
      provider: cost.provider,
      model: cost.model,
      usage: null,
      content: [],
      stopReason: null,
      latencyMs: expect.any(Number),
      errorCode: "model.network",
    },
    f.ac.signal,
  );
  expect(JSON.stringify([f.hooks.run.mock.calls, f.warn.mock.calls])).not.toContain("private");
  expect(f.publishChanged).not.toHaveBeenCalled();
  expect(f.notify).toHaveBeenCalledWith("conversation", 4);
});

it("uses the title deadline, without charging cancellation before provider dispatch", async () => {
  vi.useFakeTimers();
  const f = fixture();
  let expired = false;
  f.chat.mockImplementationOnce(async (_org, _purpose, _req, signal) => {
    vi.advanceTimersByTime(TITLE_TIMEOUT_MS);
    expired = signal.aborted;
    throw signal.reason;
  });
  await f.run();
  expect(expired).toBe(true);
  expect(f.ac.signal.aborted).toBe(false);
  expect(f.hooks.run).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["refusal", "tool_use", "max_tokens", "other"] as const)(
  "rejects %s output while still accounting for the call",
  async (stopReason) => {
    const f = fixture();
    f.chat.mockResolvedValueOnce({ ...output, stopReason });
    f.write.mockResolvedValueOnce({ ...receipt, written: false });
    await f.run();
    expect(f.write).toHaveBeenCalledExactlyOnceWith(claim, cost, null);
    expect(f.publishChanged).not.toHaveBeenCalled();
  },
);

it.each(["revoked", "not serving", "lookup failed", "blank", "shutdown"])(
  "bills but suppresses a title after %s",
  async (reason) => {
    const f = fixture();
    if (reason === "revoked")
      vi.mocked(recheckLocalTitleClaim)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
    if (reason === "not serving")
      f.access.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    if (reason === "lookup failed")
      f.access
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(Error("private"));
    if (reason === "blank")
      f.chat.mockResolvedValueOnce({ ...output, content: [{ type: "text", text: "  " }] });
    if (reason === "shutdown")
      f.chat.mockImplementationOnce(async () => {
        f.ac.abort();
        return output;
      });
    f.write.mockResolvedValueOnce({ ...receipt, written: false });
    await f.run();
    expect(f.write).toHaveBeenCalledExactlyOnceWith(claim, cost, null);
    expect(f.publishChanged).not.toHaveBeenCalled();
    expect(f.notify).toHaveBeenCalledOnce();
  },
);

it("does not publish after losing a rename race or when no usage was appended", async () => {
  const f = fixture();
  f.write.mockResolvedValueOnce({ written: false, usage: undefined });
  await f.run();
  expect(f.write).toHaveBeenCalledExactlyOnceWith(claim, cost, "Testing");
  expect(f.notify).not.toHaveBeenCalled();
  expect(f.publishChanged).not.toHaveBeenCalled();
});

it("protects accounting and keeps observer diagnostics static", async () => {
  const f = fixture();
  f.hooks.run.mockRejectedValueOnce(Error("private observer failure"));
  await f.run();
  expect(f.write).toHaveBeenCalledExactlyOnceWith(claim, cost, "Testing");
  expect(f.warn).toHaveBeenCalledExactlyOnceWith("Local title response observer failed");
});

it("does not notify if the settlement transaction rolls back", async () => {
  const f = fixture();
  f.write.mockRejectedValueOnce(Error("transaction rollback"));
  await expect(f.run()).rejects.toThrow("transaction rollback");
  expect(f.notify).not.toHaveBeenCalled();
  expect(f.publishChanged).not.toHaveBeenCalled();
});

it("settles usage alone for a provider response after the title deadline", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.chat.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(TITLE_TIMEOUT_MS);
    return output;
  });
  f.write.mockResolvedValueOnce({ ...receipt, written: false });
  await f.run();
  expect(f.write).toHaveBeenCalledExactlyOnceWith(claim, cost, null);
  expect(f.publishChanged).not.toHaveBeenCalled();
  expect(getEventListeners(f.ac.signal, "abort")).toHaveLength(0);
});
