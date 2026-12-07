import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSearchParams } from "../src/i18n/navigation";
import { pushAddress, replaceAddress } from "../src/lib/address";
import type { AutomationsUrl } from "../src/lib/automation-calendar";
import { useAutomationsUrl } from "../src/lib/automations-url";
import { useUrlParam } from "../src/lib/url-tab";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

// #1402: every address write passes a null state, so Next's router follows it even on a history
// entry Next made (its state marked `__NA`, which Next 16 skips when passed through). The test
// double of `src/i18n/navigation` follows writes as Next 16 does.

/** A history entry Next made: its state carries Next's marker. */
function nextEntry(url: string) {
  window.history.replaceState({ __NA: true }, "", url);
}

beforeEach(() => window.history.replaceState(null, "", "/"));
afterEach(() => cleanup());

describe("replaceAddress / pushAddress", () => {
  it("the router's search params follow a replace on a Next history entry", () => {
    nextEntry("/skills/s1");
    const { result, rerender } = renderHook(() => useSearchParams().get("tab"));
    act(() => replaceAddress("/skills/s1?tab=files"));
    rerender();
    expect(result.current).toBe("files");
    expect(window.history.state).toBeNull();
  });

  it("a push adds an entry the router follows; Back returns to the previous address", async () => {
    nextEntry("/inbox?filter=open");
    const { result, rerender } = renderHook(() => useSearchParams().get("filter"));
    const length = window.history.length;
    act(() => pushAddress("/inbox?filter=done#item=r1"));
    rerender();
    expect(result.current).toBe("done");
    expect(window.history.length).toBe(length + 1);
    await act(
      () =>
        new Promise<void>((resolve) => {
          window.addEventListener("popstate", () => resolve(), { once: true });
          window.history.back();
        }),
    );
    rerender();
    expect(result.current).toBe("open");
  });
});

describe("useUrlParam", () => {
  it("a choice sticks on a Next history entry and reaches the router's search params", () => {
    nextEntry("/skills/s1");
    const { result, rerender } = renderHook(() => ({
      tab: useUrlParam("tab", "content", (raw) => raw ?? "content", "content"),
      address: useSearchParams().get("tab"),
    }));
    act(() => result.current.tab[1]("files"));
    rerender();
    expect(result.current.tab[0]).toBe("files");
    expect(result.current.address).toBe("files");
    expect(window.location.search).toBe("?tab=files");
  });
});

describe("useAutomationsUrl", () => {
  const calendar: AutomationsUrl = {
    view: "calendar",
    range: "week",
    date: null,
    scope: "mine",
    rules: false,
  };

  it("a choice sticks on a Next history entry and reaches the router's search params", () => {
    nextEntry("/automations");
    const { result, rerender } = renderHook(() => ({
      url: useAutomationsUrl(calendar),
      address: useSearchParams().toString(),
    }));
    act(() => result.current.url[1]({ ...calendar, range: "month", scope: "all" }));
    rerender();
    expect(result.current.url[0]).toMatchObject({ view: "calendar", range: "month", scope: "all" });
    expect(result.current.address).toBe("range=month&scope=all");
  });
});
