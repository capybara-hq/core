import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveReauthContinuation, takeReauthContinuation } from "../src/lib/reauthentication";

const scope = { accountId: "a1", orgId: "o1", path: "/settings/tokens" } as const;
const prefix = "capybara:reauth-continuation:";
function idOf(returnTo: string): string {
  const id = new URL(returnTo, "https://local.test").searchParams.get("reauthAttempt");
  if (id === null) throw new Error("No reauthentication attempt");
  return id;
}

describe("Reauthentication continuations", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    sessionStorage.clear();
  });

  it("prunes expired records on save and on take without touching other tab state", () => {
    const started = Date.now();
    sessionStorage.setItem("unrelated", "kept");
    const old = saveReauthContinuation(scope, { search: "page=2" });
    vi.setSystemTime(started + 600_000);
    const older = saveReauthContinuation(scope, { search: "page=3" });
    expect(sessionStorage.getItem(prefix + idOf(old.returnTo))).toBeNull();

    vi.setSystemTime(started + 900_000);
    const current = saveReauthContinuation(scope, { search: "page=4" });
    vi.setSystemTime(started + 1_200_000);
    expect(takeReauthContinuation(idOf(current.returnTo), scope)).toEqual({ search: "page=4" });
    expect(sessionStorage.getItem(prefix + idOf(older.returnTo))).toBeNull();
    expect(sessionStorage.getItem("unrelated")).toBe("kept");
    expect(takeReauthContinuation(idOf(current.returnTo), scope)).toBeUndefined();
  });
});
