import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useDetailReview } from "../src/components/conversation/use-detail-review";
import { useLocalSendWaits } from "../src/components/conversation/use-local-send-waits";
import { useLocalActivity, useLocalStartReviews } from "../src/components/shell/use-local-activity";
import { ObservationClock } from "../src/lib/observation-clock";
import { conversationQuery } from "../src/lib/query/conversation";
import { json, stubApi } from "./support/api";
import { CONV } from "./support/conversation";
import { testQueryClient } from "./support/render";

const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const local = (remainingMs?: number) =>
  CONV("c1", {
    kind: "external",
    deviceId: "d1",
    external: { extension: "local-agents" },
    ...(remainingMs !== undefined && { localStartReview: { remainingMs } }),
  });
const path = "GET /api/v1/orgs/o1/conversations/c1";
const query = conversationQuery("o1", "c1");
function mount(read: () => Response | Promise<Response>, cached = false) {
  const client = testQueryClient();
  if (cached) client.setQueryData(query.queryKey, local(10000).conversation);
  const calls = stubApi({ [path]: read });
  const hook = renderHook(
    (accountId) => useDetailReview("o1", "c1", accountId, useQuery(query)).localStartReview,
    {
      initialProps: "a1",
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  return { ...hook, calls, client };
}
it("expires a turn at the original observation deadline and reads its terminal once", async () => {
  const client = testQueryClient();
  const read = vi
    .fn()
    .mockReturnValueOnce(
      json(200, {
        conversation: {
          ...local().conversation,
          localTurn: { state: "running", remainingMs: 1000 },
        },
      }),
    )
    .mockReturnValue(
      json(200, { conversation: { ...local().conversation, localTurn: { state: "stopped" } } }),
    );
  stubApi({ [path]: read });
  const { result } = renderHook(
    () => useDetailReview("o1", "c1", "a1", useQuery(query)).localTurn,
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  await tick(50);
  expect(result.current).toBe("running");
  await tick(1000);
  expect(result.current).toBe("stopped");
  await tick(30000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("never lends a hydrated hint a new lifetime and charges the whole round trip", async () => {
  let respond!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  const read = vi.fn().mockReturnValueOnce(pending).mockReturnValue(json(200, local()));
  const { result, calls } = mount(read, true);
  expect(result.current).toBe(false);
  await tick(300);
  respond(json(200, local(1000)));
  await tick(10);
  expect(result.current).toBe(true);
  await tick(690);
  expect(result.current).toBe(false);
  expect(calls).toHaveLength(2);
  await tick(30000);
  expect(calls).toHaveLength(2);
});
it("withdraws on failed refresh, focus, and viewer change without reviving cached evidence", async () => {
  const read = vi.fn(() => json(200, local(30000)));
  const { result, client, rerender } = mount(read);
  await tick(10);
  expect(result.current).toBe(true);
  read.mockReturnValueOnce(json(403, { error: { code: "forbidden" } }));
  await act(async () => {
    await client.refetchQueries({ queryKey: query.queryKey });
  });
  await tick(10);
  expect(result.current).toBe(false);
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await tick(10);
  expect(result.current).toBe(true);
  rerender("someone-else");
  expect(result.current).toBe(false);
  await tick(10);
  expect(result.current).toBe(false);
});
it.each([0, 0.5, 600001])("rejects bad remaining time %s without a read loop", async (ms) => {
  const { result, calls } = mount(() => json(200, local(ms)));
  await tick(2000);
  expect(result.current).toBe(false);
  expect(calls).toHaveLength(1);
});
it("times group, row, and overflow independently and never copies a sample to another identity", async () => {
  const clock = new ObservationClock();
  const a = { id: "a", localStartReview: { remainingMs: 2000 } };
  const b = { id: "b", localStartReview: { remainingMs: 3000 } };
  const g = { key: "a", localStartReview: { remainingMs: 1000 }, conversations: [a] };
  await clock.read(async () => ({ groups: [g] }));
  await clock.read(async () => ({ conversations: [b] }), undefined, "more");
  const refresh = vi.fn(async () => {});
  const { result } = renderHook(() => {
    useLocalActivity(clock, [], refresh);
    return useLocalStartReviews(clock, [{ ...g, conversations: [a, b] }], refresh, true, "/");
  });
  expect(result.current(g)).toBe(true);
  expect(result.current({ ...a, id: "b" })).toBe(false);
  expect(result.current({ ...a, key: "a" })).toBe(false);
  await tick(1000);
  expect(result.current(g)).toBe(false);
  expect(result.current(a)).toBe(true);
  expect(result.current(b)).toBe(true);
  expect(refresh).toHaveBeenCalledTimes(1);
  act(() => clock.invalidate());
  expect(result.current(b)).toBe(false);
});

it("does not renew an exhausted reply and rechecks a new sample only at its own deadline", async () => {
  let resolve!: (response: Response) => void;
  const delayed = new Promise<Response>((done) => {
    resolve = done;
  });
  const read = vi
    .fn()
    .mockReturnValueOnce(delayed)
    .mockImplementation(() => json(200, local(30000)));
  const { result, client, calls } = mount(read);
  await tick(500);
  resolve(json(200, local(500)));
  await tick(10000);
  expect(result.current).toBe(false);
  expect(calls).toHaveLength(1);
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await tick(10000);
  expect(result.current).toBe(true);
  await act(async () => {
    await client.refetchQueries({ queryKey: query.queryKey });
  });
  await tick(20000);
  expect(result.current).toBe(true);
  expect(calls).toHaveLength(3);
  read.mockReturnValueOnce(json(403, { error: { code: "forbidden" } }));
  await tick(10001);
  expect(result.current).toBe(false);
  await tick(60000);
  expect(calls).toHaveLength(4);
});

it("withdraws an active group on route return or focus before its replacement answers", async () => {
  const clock = new ObservationClock();
  const group = { key: "g", localStartReview: { remainingMs: 30000 }, conversations: [] };
  await clock.read(async () => ({ groups: [group] }));
  const refresh = vi.fn(async () => {});
  const { result, rerender } = renderHook(
    (path) => {
      useLocalActivity(clock, [], refresh);
      return useLocalStartReviews(clock, [group], refresh, true, path);
    },
    { initialProps: "/" },
  );
  expect(result.current(group)).toBe(true);
  rerender("/chat/c1");
  expect(result.current(group)).toBe(false);
  expect(refresh).toHaveBeenCalledTimes(1);
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("rechecks once after a foreground return overtakes the first local detail without a stream", async () => {
  let resolve!: (response: Response) => void;
  const first = new Promise<Response>((done) => {
    resolve = done;
  });
  const read = vi
    .fn()
    .mockReturnValueOnce(first)
    .mockImplementation(() => json(200, local(30000)));
  const { result, calls } = mount(read);
  await tick(1);
  const visibility = vi.spyOn(document, "visibilityState", "get");
  try {
    for (const state of ["hidden", "visible"] as const) {
      visibility.mockReturnValue(state);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    }
    expect(calls).toHaveLength(1);
    resolve(json(200, local()));
    await tick(10);
    expect(calls).toHaveLength(2);
    expect(result.current).toBe(true);
    await tick(1000);
    expect(calls).toHaveLength(2);
  } finally {
    visibility.mockRestore();
  }
});

it("retires an offline send button at the original deadline and only rereads the detail", async () => {
  const client = testQueryClient();
  const read = vi
    .fn()
    .mockReturnValueOnce(
      json(200, {
        conversation: {
          ...local().conversation,
          localSendWaits: [{ messageId: "pending", remainingMs: 1000 }],
        },
      }),
    )
    .mockReturnValue(json(200, local()));
  const calls = stubApi({ [path]: read });
  const { result } = renderHook(() => useLocalSendWaits("o1", "c1", "a1", useQuery(query).data), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await tick(50);
  expect(result.current).toEqual(["pending"]);
  await tick(1000);
  expect(result.current ?? []).toEqual([]);
  await tick(30000);
  expect(calls.map((c) => c.method)).toEqual(["GET", "GET"]);
});
