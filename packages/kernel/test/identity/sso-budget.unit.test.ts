import type { IdentitySource } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isolatedIdentityRevision } from "../../src/extensions/isolated/codecs/identity-source.js";
import {
  IsolatedLaneColdStart,
  isolatedPointImpl,
  LANE_COLD_START_BUDGET_MS,
} from "../../src/extensions/isolated/cold-start.js";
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
  Object.defineProperty(source, isolatedPointImpl, { value: true });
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
      reason: "lane_cold_start",
    });
    expect(set).not.toHaveBeenCalled();
  });
});
