import { createHash } from "node:crypto";
import type { IdentitySource } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isolatedIdentityRevision } from "../../src/extensions/isolated/codecs/identity-source.js";
import {
  IsolatedLaneColdStart,
  LANE_COLD_START_BUDGET_MS,
  markIsolatedPoint,
} from "../../src/extensions/isolated/cold-start.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import type { ExternalIdentities } from "../../src/identity/external.js";
import type { SessionStepUp } from "../../src/identity/session-step-up.js";
import { SSO_AUTHORIZE_TIMEOUT_MS, SsoFlow } from "../../src/identity/sso.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";

/**
 * The authorize URL's time limit: the SDK's 2 s for an in-process identity source; for an isolated
 * one that plus the lane start budget, and a lane that did not start in time is logged as such
 * (#1519).
 */

function flow(source: IdentitySource) {
  const warn = vi.fn();
  const set = vi.fn(async () => "OK");
  const sso = new SsoFlow(
    { set } as unknown as Redis,
    {
      get: () => ({ http: { publicUrl: "https://cap.example" }, auth: { cookieSecure: false } }),
    } as unknown as Pick<KernelConfigService, "get">,
    {
      deploymentConfig: () => ({}),
      current: () => ({ sha256: "revision", configHash: "config" }),
    } as never,
    { enabled: async () => [{ plugin: "idp", source, settings: {} }] } as never,
    {} as ExternalIdentities,
    { create: vi.fn() },
    { warn },
    {} as SessionStepUp,
  );
  return { sso, warn, set };
}

function isolated(source: IdentitySource): IdentitySource {
  Object.defineProperty(source, isolatedIdentityRevision, { value: "revision" });
  markIsolatedPoint(source);
  return source;
}

const label = { zh: "IdP", en: "IdP" };

afterEach(() => vi.restoreAllMocks());

describe("SsoFlow authorize budget", () => {
  it("gives an in-process identity source the plain authorize timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const { sso, set } = flow({
      label,
      authorizeUrl: async () => "https://idp.example/authorize",
      callback: vi.fn(),
    } as unknown as IdentitySource);
    await expect(sso.start("idp", "/", "binding")).resolves.toBe("https://idp.example/authorize");
    expect(timeout).toHaveBeenCalledExactlyOnceWith(SSO_AUTHORIZE_TIMEOUT_MS);
    expect(set).toHaveBeenCalledTimes(1);
  });

  it("adds the lane start budget for an isolated source and logs a cold start as such", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const { sso, warn, set } = flow(
      isolated({
        label,
        authorizeUrl: async () => {
          throw new IsolatedLaneColdStart();
        },
        callback: vi.fn(),
      } as unknown as IdentitySource),
    );
    expect(await sso.start("idp", "/", "binding")).toContain("error=sso.unavailable");
    expect(timeout).toHaveBeenCalledExactlyOnceWith(
      SSO_AUTHORIZE_TIMEOUT_MS + LANE_COLD_START_BUDGET_MS,
    );
    expect(warn).toHaveBeenCalledExactlyOnceWith("Isolated identity request refused", {
      stage: "authorize",
      code: "deadline",
      reason: "lane_cold_start",
      elapsedMs: expect.any(Number),
    });
    expect(set).not.toHaveBeenCalled();
  });

  it("logs its own time limit ending an isolated call as caller_timeout, not the call's code", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      // An isolated call ended by its caller's signal answers `cancelled`.
      const { sso, warn } = flow(
        isolated({
          label,
          authorizeUrl: ({ signal }: { signal: AbortSignal }) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new IsolatedRpcError("cancelled")), {
                once: true,
              });
            }),
          callback: vi.fn(),
        } as unknown as IdentitySource),
      );
      const started = sso.start("idp", "/", "binding");
      await vi.advanceTimersByTimeAsync(SSO_AUTHORIZE_TIMEOUT_MS + LANE_COLD_START_BUDGET_MS);
      expect(await started).toContain("error=sso.unavailable");
      expect(warn).toHaveBeenCalledExactlyOnceWith("Isolated identity request refused", {
        stage: "authorize",
        code: "caller_timeout",
        elapsedMs: expect.any(Number),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SsoFlow isolated refusal diagnostics", () => {
  const SECRET = "child-chosen secret text";

  it("logs the closed code and the elapsed time of an authorize refusal, never a message", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      const { sso, warn } = flow(
        isolated({
          label,
          authorizeUrl: async () => {
            await new Promise((resolve) => setTimeout(resolve, SSO_AUTHORIZE_TIMEOUT_MS));
            throw new IsolatedRpcError("deadline");
          },
          callback: vi.fn(),
        } as unknown as IdentitySource),
      );
      const started = sso.start("idp", "/", "binding");
      await vi.advanceTimersByTimeAsync(SSO_AUTHORIZE_TIMEOUT_MS);
      expect(await started).toContain("error=sso.unavailable");
      expect(warn).toHaveBeenCalledExactlyOnceWith("Isolated identity request refused", {
        stage: "authorize",
        code: "deadline",
        elapsedMs: SSO_AUTHORIZE_TIMEOUT_MS,
      });
    } finally {
      vi.useRealTimers();
    }
    // Any other error is `other`: its text is not logged.
    const { sso, warn } = flow(
      isolated({
        label,
        authorizeUrl: async () => {
          throw new Error(SECRET);
        },
        callback: vi.fn(),
      } as unknown as IdentitySource),
    );
    expect(await sso.start("idp", "/", "binding")).toContain("error=sso.unavailable");
    expect(warn).toHaveBeenCalledExactlyOnceWith("Isolated identity request refused", {
      stage: "authorize",
      code: "other",
      elapsedMs: expect.any(Number),
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
  });

  it("logs the closed code of a callback refusal at the callback stage", async () => {
    const state = "s".repeat(43);
    const binding = "binding";
    const { sso, warn } = flow(
      isolated({
        label,
        authorizeUrl: vi.fn(),
        callback: async () => {
          throw new IsolatedRpcError("refused");
        },
      } as unknown as IdentitySource),
    );
    const record = {
      plugin: "idp",
      nonce: "n",
      redirectUri: "https://cap.example/api/v1/auth/sso/idp/callback",
      returnTo: "/",
      binding: createHash("sha256").update(binding).digest("base64url"),
      codeVerifier: "v",
      isolatedBinding: JSON.stringify(["revision", "config"]),
      intent: "signin",
    };
    (sso as unknown as { redis: Partial<Redis> }).redis = {
      getdel: async () => JSON.stringify(record),
    };
    const result = await sso.callback("idp", { state, code: "c" }, binding);
    expect(result).toEqual({ ok: false, error: "sso.provider_error" });
    expect(warn).toHaveBeenCalledExactlyOnceWith("Isolated identity request refused", {
      stage: "callback",
      code: "refused",
      elapsedMs: expect.any(Number),
    });
  });
});
