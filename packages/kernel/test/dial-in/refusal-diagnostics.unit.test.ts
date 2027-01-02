import { randomUUID } from "node:crypto";
import {
  DeviceAccessError,
  DeviceOfflineError,
  DeviceReplacementRequiredError,
  DeviceRequestNotSentError,
  DialInAnswerTimeoutError,
  DialInStreamElsewhereError,
  FileSystemGoneError,
  SandboxGoneError,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
  SandboxWorkUnsettledError,
} from "@capybara-hq/plugin-sdk";
import type { Job } from "bullmq";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExternalCallJobData } from "../../src/conversations/external/external-calls.js";
import { ExternalCallsProcessor } from "../../src/conversations/external/external-calls.processor.js";
import { ApiError } from "../../src/errors.js";
import { IsolatedGrantUncertain } from "../../src/extensions/isolated/authorization.js";
import {
  answer,
  liveCall,
  personOwner,
  personUse,
  recordBrokerRefusal,
  remainingMs,
} from "../../src/extensions/isolated/device-access-broker/common.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc.js";
import {
  createRefusalRateLimiter,
  currentExternalCallCorrelation,
  logRefusal,
  REFUSAL_REASONS,
  REFUSAL_STAGES,
  recordRelayId,
  resetRefusalRateLimiter,
  setRefusalRateLimiter,
  withExternalCallCorrelation,
} from "../../src/infra/logging/refusal-diagnostics.js";
import { SandboxProviderUnreachableError } from "../../src/sandbox/unreachable.js";

afterEach(() => {
  resetRefusalRateLimiter();
});

function makeScope(overrides: Partial<Invocation> = {}): Invocation {
  return {
    mode: "org",
    orgId: "org-1",
    deadline: performance.now() + 10_000,
    ...overrides,
  };
}

describe("refusal-diagnostics", () => {
  it("rate-limits per (stage, reason) window, reports suppressed count, and isolates keys", () => {
    let clock = 1_000;
    const limiter = createRefusalRateLimiter({
      windowMs: 1_000,
      maxPerWindow: 2,
      now: () => clock,
    });
    const warn = vi.fn();
    const relayId = randomUUID();
    const correlationId = randomUUID();

    for (let i = 0; i < 5; i++) {
      logRefusal(
        { warn },
        { stage: "gateway.take", reason: "HOST_STOP_OWED", relayId, correlationId, attempt: 1 },
        limiter,
      );
    }
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenNthCalledWith(1, "Isolated device dispatch refused", {
      stage: "gateway.take",
      reason: "HOST_STOP_OWED",
      relayId,
      correlationId,
      attempt: 1,
    });

    // Another (stage, reason) key is not starved by the saturated bucket.
    logRefusal({ warn }, { stage: "gateway.write", reason: "LEASE_LOST", relayId }, limiter);
    expect(warn).toHaveBeenCalledTimes(3);

    // Next window emits again with the suppressed count from the previous window.
    clock += 1_000;
    logRefusal({ warn }, { stage: "gateway.take", reason: "HOST_STOP_OWED", relayId }, limiter);
    expect(warn).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenLastCalledWith("Isolated device dispatch refused", {
      stage: "gateway.take",
      reason: "HOST_STOP_OWED",
      relayId,
      suppressed: 3,
    });
  });

  it("rejects non-UUID correlation/relay values and swallows throwing loggers", () => {
    const warn = vi.fn();
    logRefusal(
      { warn },
      {
        stage: "broker.device_access",
        reason: "CHECK_FAILED",
        relayId: "SELECT * FROM secrets WHERE token='sk-live-secret'",
        correlationId: "/etc/passwd; rm -rf /",
        attempt: 0,
      },
    );
    expect(warn).toHaveBeenCalledWith("Isolated device dispatch refused", {
      stage: "broker.device_access",
      reason: "CHECK_FAILED",
    });

    const brokenWarn = vi.fn(() => {
      throw new Error("logger sink crashed");
    });
    expect(() =>
      logRefusal(
        { warn: brokenWarn },
        { stage: "gateway.reply", reason: "GRANT_STALE", relayId: randomUUID() },
      ),
    ).not.toThrow();
    expect(brokenWarn).toHaveBeenCalledTimes(1);
  });

  it("keeps IsolatedRpcError('refused') unchanged and logs fixed enum + relayId + correlationId without leaking sensitive text", async () => {
    setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
    const warn = vi.fn();
    const correlationId = randomUUID();
    const relayId = randomUUID();
    const secret = "cap_dev_SUPER_SECRET_TOKEN_1234567890";
    const sensitiveMsg = `SQL SELECT * FROM device_machines WHERE path=/Users/alice/.ssh/id_rsa cmd="cat /etc/shadow" body="hello private" key=${secret}`;

    const cases: Array<{ name: string; err: unknown; expected: (typeof REFUSAL_REASONS)[number] }> =
      [
        {
          name: "DeviceRequestNotSentError",
          err: new DeviceRequestNotSentError(sensitiveMsg),
          expected: "TRANSPORT_UNAVAILABLE",
        },
        {
          name: "SandboxOperationOutcomeUnknownError",
          err: new SandboxOperationOutcomeUnknownError(sensitiveMsg),
          expected: "TRANSPORT_UNAVAILABLE",
        },
        {
          name: "DeviceOfflineError",
          err: new DeviceOfflineError(sensitiveMsg),
          expected: "TRANSPORT_UNAVAILABLE",
        },
        {
          name: "DialInAnswerTimeoutError",
          err: new DialInAnswerTimeoutError(5_000),
          expected: "TRANSPORT_UNAVAILABLE",
        },
        {
          name: "DialInStreamElsewhereError",
          err: new DialInStreamElsewhereError(sensitiveMsg),
          expected: "TRANSPORT_UNAVAILABLE",
        },
        {
          name: "SandboxProviderUnreachableError",
          err: new SandboxProviderUnreachableError("connect", sensitiveMsg),
          expected: "TRANSPORT_UNAVAILABLE",
        },
        {
          name: "SandboxWorkUnsettledError",
          err: new SandboxWorkUnsettledError(sensitiveMsg),
          expected: "CHECK_FAILED",
        },
        {
          name: "SandboxScopeDeniedError",
          err: new SandboxScopeDeniedError(sensitiveMsg),
          expected: "CHECK_FAILED",
        },
        {
          name: "IsolatedGrantUncertain",
          err: new IsolatedGrantUncertain("epoch_expired", "in_flight"),
          expected: "GRANT_STALE",
        },
        {
          name: "SandboxGoneError",
          err: new SandboxGoneError(sensitiveMsg),
          expected: "IDENTITY_CHANGED",
        },
        {
          name: "FileSystemGoneError",
          err: new FileSystemGoneError(sensitiveMsg),
          expected: "IDENTITY_CHANGED",
        },
        {
          name: "DeviceReplacementRequiredError",
          err: new DeviceReplacementRequiredError(sensitiveMsg),
          expected: "IDENTITY_CHANGED",
        },
        {
          name: "IsolatedRpcError deadline",
          err: new IsolatedRpcError("deadline"),
          expected: "TRANSPORT_UNAVAILABLE",
        },
        {
          name: "unknown error with SQL/path/command/body/secret",
          err: new Error(sensitiveMsg),
          expected: "CHECK_FAILED",
        },
      ];

    for (const c of cases) {
      warn.mockClear();
      const scope = makeScope({ refusalCorrelation: { correlationId, attempt: 2 } });
      const ac = new AbortController();
      await expect(
        answer(
          scope,
          ac.signal,
          async () => {
            recordRelayId(relayId);
            throw c.err;
          },
          "ensureHostService",
          { warn },
        ),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof IsolatedRpcError &&
          e.code === "refused" &&
          e.message === "Isolated RPC call refused",
      );
      expect(warn, c.name).toHaveBeenCalledTimes(1);
      expect(warn, c.name).toHaveBeenCalledWith("Isolated device dispatch refused", {
        stage: "broker.device_access",
        reason: c.expected,
        relayId,
        correlationId,
        attempt: 2,
      });
      const serialized = JSON.stringify(warn.mock.calls);
      expect(serialized).not.toContain("SELECT");
      expect(serialized).not.toContain("/Users/alice");
      expect(serialized).not.toContain("/etc/shadow");
      expect(serialized).not.toContain("hello private");
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain("at ");
    }
  });

  it("classifies abort with authoritySignal as GRANT_STALE, passes DeviceAccessError through unchanged, and survives logger failure", async () => {
    setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
    const warn = vi.fn();
    const correlationId = randomUUID();

    // Authority-aborted refusal -> GRANT_STALE
    const authAbort = new AbortController();
    const callAbort = new AbortController();
    const scope = makeScope({
      authoritySignal: authAbort.signal,
      refusalCorrelation: { correlationId, attempt: 1 },
    });
    const pending = answer(
      scope,
      callAbort.signal,
      () => new Promise(() => {}),
      "ensureHostService",
      { warn },
    );
    authAbort.abort();
    callAbort.abort();
    await expect(pending).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof IsolatedRpcError &&
        e.code === "refused" &&
        e.message === "Isolated RPC call refused",
    );
    expect(warn).toHaveBeenCalledWith("Isolated device dispatch refused", {
      stage: "broker.device_access",
      reason: "GRANT_STALE",
      correlationId,
      attempt: 1,
    });

    // DeviceAccessError and mapped ApiError still return their exact broker reply without logging refusal
    warn.mockClear();
    const accessReply = await answer(
      makeScope(),
      new AbortController().signal,
      () => {
        throw new DeviceAccessError("not_running", "service is down");
      },
      undefined,
      { warn },
    );
    expect(accessReply).toEqual({
      ok: false,
      error: { kind: "access", code: "not_running", message: "Device access was refused" },
    });
    expect(warn).not.toHaveBeenCalled();

    const apiReply = await answer(
      makeScope(),
      new AbortController().signal,
      () => {
        throw new ApiError("device.network_not_allowed", "bad input");
      },
      "addNetworkHosts",
      { warn },
    );
    expect(apiReply.ok).toBe(false);
    expect(warn).not.toHaveBeenCalled();

    // Logging failure never prevents refusal
    const broken = {
      warn: () => {
        throw new Error("disk full");
      },
    };
    await expect(
      answer(
        makeScope({ refusalCorrelation: { correlationId, attempt: 1 } }),
        new AbortController().signal,
        () => {
          throw new Error("unexpected db failure");
        },
        undefined,
        broken,
      ),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof IsolatedRpcError &&
        e.code === "refused" &&
        e.message === "Isolated RPC call refused",
    );

    // Authorization helpers log broker.auth and still throw IsolatedRpcError('refused')
    warn.mockClear();
    expect(() =>
      liveCall(
        makeScope({ refusalCorrelation: { correlationId, attempt: 1 } }),
        "org-1",
        { callId: "c1", conversationId: "conv-1" },
        "refuse",
        { warn },
      ),
    ).toThrow("Isolated RPC call refused");
    expect(() =>
      personUse(
        makeScope({ refusalCorrelation: { correlationId, attempt: 1 } }),
        "org-1",
        undefined,
        { person: "p1", deviceId: "d1" },
        { warn },
      ),
    ).toThrow("Isolated RPC call refused");
    expect(() =>
      personOwner(
        makeScope({ refusalCorrelation: { correlationId, attempt: 1 } }),
        "org-1",
        undefined,
        { warn },
      ),
    ).toThrow("Isolated RPC call refused");
    expect(() =>
      remainingMs(
        makeScope({
          deadline: performance.now() - 10,
          refusalCorrelation: { correlationId, attempt: 1 },
        }),
        { warn },
      ),
    ).toThrow("Isolated RPC call refused");
    expect(warn.mock.calls.every(([, fields]) => REFUSAL_STAGES.includes(fields.stage))).toBe(true);
    expect(warn.mock.calls.every(([, fields]) => REFUSAL_REASONS.includes(fields.reason))).toBe(
      true,
    );
  });

  it("does not log refusal on normal caller cancellation or normal connection close", async () => {
    setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
    const warn = vi.fn();

    // Normal caller abort without authoritySignal abort -> still refuses, logs nothing
    const ac = new AbortController();
    const pending = answer(makeScope(), ac.signal, () => new Promise(() => {}), undefined, {
      warn,
    });
    ac.abort();
    await expect(pending).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof IsolatedRpcError &&
        e.code === "refused" &&
        e.message === "Isolated RPC call refused",
    );
    expect(warn).not.toHaveBeenCalled();

    // Normal RPC cancellation / close -> still refuses, logs nothing
    for (const code of ["cancelled", "closed"] as const) {
      warn.mockClear();
      await expect(
        answer(
          makeScope(),
          new AbortController().signal,
          () => {
            throw new IsolatedRpcError(code);
          },
          undefined,
          { warn },
        ),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof IsolatedRpcError &&
          e.code === "refused" &&
          e.message === "Isolated RPC call refused",
      );
      expect(warn, code).not.toHaveBeenCalled();
    }
  });

  it("keeps RPC error code refused when error getters, classification, correlation lookup, or logging throw", async () => {
    setRefusalRateLimiter(createRefusalRateLimiter({ maxPerWindow: 100 }));
    const warn = vi.fn();

    // 1. Error object whose getters throw when predicates inspect code / name
    const badCodeError = Object.defineProperty(new Error("boom"), "code", {
      get() {
        throw new Error("code getter exploded");
      },
    });
    const badNameObject = Object.defineProperty({}, "name", {
      get() {
        throw new Error("name getter exploded");
      },
    });
    for (const err of [badCodeError, badNameObject]) {
      warn.mockClear();
      await expect(
        answer(
          makeScope(),
          new AbortController().signal,
          () => {
            throw err;
          },
          undefined,
          { warn },
        ),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof IsolatedRpcError &&
          e.code === "refused" &&
          e.message === "Isolated RPC call refused",
      );
    }

    // 2. Classification throws (directly in helper and via scope.authoritySignal getter in answer)
    warn.mockClear();
    expect(() =>
      recordBrokerRefusal({ warn }, "broker.device_access", makeScope(), () => {
        throw new Error("classifier exploded");
      }),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledWith("Isolated device dispatch refused", {
      stage: "broker.device_access",
      reason: "CHECK_FAILED",
    });

    const ac = new AbortController();
    const badAuthorityScope = makeScope();
    Object.defineProperty(badAuthorityScope, "authoritySignal", {
      get() {
        throw new Error("authoritySignal getter exploded");
      },
    });
    const pending = answer(badAuthorityScope, ac.signal, () => new Promise(() => {}), undefined, {
      warn,
    });
    ac.abort();
    await expect(pending).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof IsolatedRpcError &&
        e.code === "refused" &&
        e.message === "Isolated RPC call refused",
    );

    // 3. Correlation getter throws on both answer() and auth refusal helpers
    const badCorrelationScope = makeScope();
    Object.defineProperty(badCorrelationScope, "refusalCorrelation", {
      get() {
        throw new Error("refusalCorrelation getter exploded");
      },
    });
    await expect(
      answer(
        badCorrelationScope,
        new AbortController().signal,
        () => {
          throw new Error("regular failure");
        },
        undefined,
        { warn },
      ),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof IsolatedRpcError &&
        e.code === "refused" &&
        e.message === "Isolated RPC call refused",
    );
    expect(() =>
      liveCall(badCorrelationScope, "org-1", { callId: "c1", conversationId: "conv-1" }, "refuse", {
        warn,
      }),
    ).toThrow(IsolatedRpcError);

    // 4. Logger write throws -> still IsolatedRpcError("refused")
    const throwingLog = {
      warn: () => {
        throw new Error("logger write exploded");
      },
    };
    await expect(
      answer(
        makeScope(),
        new AbortController().signal,
        () => {
          throw new Error("backend failure");
        },
        undefined,
        throwingLog,
      ),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof IsolatedRpcError &&
        e.code === "refused" &&
        e.message === "Isolated RPC call refused",
    );
  });

  it("ExternalCallsProcessor generates a fresh correlationId per attempt and includes it in failed logs", async () => {
    const seen: Array<{ correlationId: string; attempt: number } | undefined> = [];
    const external = {
      deliver: vi.fn(async () => {
        seen.push(currentExternalCallCorrelation());
        throw new Error("boom");
      }),
    };
    const warn = vi.fn();
    const error = vi.fn();
    const processor = new ExternalCallsProcessor(external, { warn, error });

    const job1 = {
      id: "ext-send-conv-1",
      name: "external-send",
      attemptsMade: 0,
      opts: { attempts: 3 },
      data: { orgId: "org-1", conversationId: "conv-1", call: "send", seq: 2 },
    } as unknown as Job<ExternalCallJobData>;

    await expect(processor.process(job1)).rejects.toThrow("boom");
    processor.failed(job1, new Error("boom"));

    const job2 = {
      ...job1,
      attemptsMade: 1,
    } as unknown as Job<ExternalCallJobData>;
    await expect(processor.process(job2)).rejects.toThrow("boom");
    processor.failed(job2, new Error("boom"));

    expect(seen).toHaveLength(2);
    expect(seen[0]?.attempt).toBe(1);
    expect(seen[1]?.attempt).toBe(2);
    expect(seen[0]?.correlationId).toBeTruthy();
    expect(seen[1]?.correlationId).toBeTruthy();
    expect(seen[0]?.correlationId).not.toBe(seen[1]?.correlationId);

    expect(warn).toHaveBeenNthCalledWith(
      1,
      "external call failed; retrying",
      expect.objectContaining({
        jobId: "ext-send-conv-1",
        conversationId: "conv-1",
        call: "send",
        correlationId: seen[0]?.correlationId,
      }),
    );
    expect(warn).toHaveBeenNthCalledWith(
      2,
      "external call failed; retrying",
      expect.objectContaining({
        jobId: "ext-send-conv-1",
        conversationId: "conv-1",
        call: "send",
        correlationId: seen[1]?.correlationId,
      }),
    );
  });

  it("propagates withExternalCallCorrelation inside nested async calls", async () => {
    const correlationId = randomUUID();
    const observed = await withExternalCallCorrelation({ correlationId, attempt: 3 }, async () => {
      await Promise.resolve();
      return currentExternalCallCorrelation();
    });
    expect(observed).toEqual({ correlationId, attempt: 3 });
    expect(currentExternalCallCorrelation()).toBeUndefined();
  });
});
