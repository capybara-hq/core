import { describe, expect, it, vi } from "vitest";
import { isolatedDestinationAllowed } from "../../src/extensions/isolated/network-allowance.js";

/**
 * An isolated identity source may declare reviewed outbound hosts (`permissions.network`) for its
 * setup checks: outside an organization they are the only destinations its broker admits.
 */
describe("isolatedDestinationAllowed", () => {
  const declared = ["accounts.google.com", "https://oauth2.googleapis.com"];
  const noOrg = vi.fn(async () => ({
    trustedOrigins: ["https://org.example"],
    allowPrivateHosts: [],
  }));
  const allowed = (url: string, orgId?: string) =>
    isolatedDestinationAllowed(declared, new URL(url), orgId, noOrg);

  it("admits exactly the declared hosts and origins outside an organization", async () => {
    expect(await allowed("https://accounts.google.com/.well-known/openid-configuration")).toBe(
      true,
    );
    expect(await allowed("https://oauth2.googleapis.com/token")).toBe(true);
    expect(noOrg).not.toHaveBeenCalled();
  });

  it.each([
    "https://evil.example/collect",
    "https://sub.accounts.google.com/",
    "https://accounts.google.com.evil.example/",
    "http://oauth2.googleapis.com/token",
    "https://oauth2.googleapis.com:8443/token",
    "https://www.googleapis.com/oauth2/v3/certs",
    "https://127.0.0.1/",
    "https://org.example/",
  ])("refuses an undeclared destination %s outside an organization", async (url) => {
    expect(await allowed(url)).toBe(false);
    expect(noOrg).not.toHaveBeenCalled();
  });

  it("adds only the organization's own allowances for an organization's request", async () => {
    expect(await allowed("https://org.example/x", "org-a")).toBe(true);
    expect(await allowed("https://other.example/x", "org-a")).toBe(false);
    expect(noOrg).toHaveBeenCalledWith("org-a");
  });
});
