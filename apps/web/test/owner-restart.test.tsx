import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { OwnerRestart } from "../src/components/OwnerRestart";
import { deviceQuery } from "../src/lib/query/devices";
import { restartStatusQuery } from "../src/lib/query/local-restart";
import { meQuery } from "../src/lib/query/shell";
import { bodyOf, json, noContent, stubApi } from "./support/api";
import { currentPageClient, ME, renderPage, testQueryClient } from "./support/render";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const base = "/api/v1/orgs/o1/devices/mac/local-restart";
function setup(initial: string, online = true, other = false, failed = () => false) {
  let state = initial;
  const record = { snapshotId: "snapshot", expiresAt: Date.now() + 7200000 };
  const calls = stubApi({
    ["GET /api/v1/orgs/o1/devices/mac"]: () => json(200, { device: { online } }),
    [`GET ${base}`]: () =>
      failed()
        ? json(503, { error: { code: "unavailable" } })
        : json(200, {
            state,
            ...(state === "eligible" ? { count: 3 } : state === "commandBlocked" ? {} : record),
          }),
    [`POST ${base}/prepare`]: () => {
      state = "preparationRecorded";
      return json(202, { state: "preparing", snapshotId: "snapshot" });
    },
    [`POST ${base}/check`]: () => json(200, { state: "ready", checkedAt: Date.now(), ...record }),
    [`POST ${base}/abandon`]: () => {
      state = "none";
      return noContent();
    },
    [`POST ${base}/review`]: () =>
      json(200, {
        reviewId: "review",
        deadline: Date.now() + 60000,
        deviceId: other ? "other" : "mac",
        deviceName: "Test Mac",
        service: "local-agents.agents",
        conversations: [{ id: "1", title: "Test" }],
      }),
    [`POST ${base}/confirm`]: () => json(202, { state: "confirming" }),
    [`POST ${base}/cancel`]: () => {
      state = "observationNeeded";
      return noContent();
    },
    [`POST ${base}/recheck`]: () => noContent(),
  });
  const client = testQueryClient();
  client.setQueryData(deviceQuery("o1", "mac").queryKey, { device: { online } });
  client.setQueryData(meQuery().queryKey, ME);
  renderPage(
    <OwnerRestart
      binding="binding"
      orgId="o1"
      deviceId="mac"
      deviceName="Test Mac"
      serviceName={() => "Local tools"}
    />,
    { client },
  );
  return () =>
    calls.filter((c) => c.method === "POST").map((c) => [c.url.slice(base.length), bodyOf(c)]);
}
const button = (name: string) => screen.findByRole("button", { name });
it("requests readiness once for the exact preparation returned to this page", async () => {
  const sent = setup("eligible");
  fireEvent.click(await button("Prepare recovery"));
  await screen.findByText(/Apple menu/);
  expect(sent()).toEqual([
    ["/prepare", {}],
    ["/check", { snapshotId: "snapshot" }],
  ]);
});
it("leaves saved data passive on return and abandons only after acknowledgment", async () => {
  const sent = setup("preparationRecorded");
  await button("Check restart conditions");
  expect(sent()).toEqual([]);
  fireEvent.click(await button("Abandon preparation"));
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(await button("Confirm abandonment"));
  await waitFor(() =>
    expect(sent()).toEqual([["/abandon", { snapshotId: "snapshot", acknowledged: true }]]),
  );
});
it.each(["cancel", "confirm"])("uses only the displayed review ID on %s", async (action) => {
  const sent = setup("observationRecorded");
  fireEvent.click(await button("Review conversations"));
  const box = await screen.findByRole("checkbox");
  expect((box as HTMLInputElement).checked).toBe(false);
  if (action === "confirm") fireEvent.click(box);
  fireEvent.click(await button(action === "confirm" ? "Confirm and recover" : "Cancel"));
  await waitFor(() =>
    expect(sent()).toEqual([
      ["/review", {}],
      [`/${action}`, { reviewId: "review" }],
    ]),
  );
});
it("never asks for confirmation on a mismatched machine", async () => {
  const sent = setup("observationRecorded", true, true);
  fireEvent.click(await button("Review conversations"));
  await screen.findByText(/could not be verified/);
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(sent()).toEqual([["/review", {}]]);
});
it("does not act on an offline machine or a saved observation", async () => {
  const sent = setup("observationRecorded", false);
  await screen.findByText(/reconnect/);
  expect(screen.queryByRole("button", { name: "Review conversations" })).toBeNull();
  expect(sent()).toEqual([]);
});

it("removes an open review after the signed-in account changes", async () => {
  const sent = setup("observationRecorded");
  fireEvent.click(await button("Review conversations"));
  await screen.findByRole("checkbox");
  act(() => {
    currentPageClient().setQueryData(meQuery().queryKey, {
      ...ME,
      account: { ...ME.account, id: "other" },
    });
  });
  await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
  expect(sent()).toEqual([["/review", {}]]);
});

it.each(["eligible", "observationRecorded"])(
  "does not replay %s after a transient read failure",
  async (initial) => {
    let failure = false;
    const sent = setup(initial, true, false, () => failure);
    if (initial === "eligible") {
      fireEvent.click(await button("Prepare recovery"));
      await screen.findByText(/Apple menu/);
    } else {
      fireEvent.click(await button("Review conversations"));
      await screen.findByRole("checkbox");
    }
    const before = sent();
    failure = true;
    await act(async () => {
      await currentPageClient().invalidateQueries({
        queryKey: restartStatusQuery("o1", "mac", "a1", "binding").queryKey,
      });
    });
    await screen.findByText(/could not be verified/);
    failure = false;
    fireEvent.click(await button("Refresh status"));
    await button(initial === "eligible" ? "Check restart conditions" : "Review conversations");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText(/Apple menu/)).toBeNull();
    expect(sent()).toEqual(before);
  },
);

it("drops a paused confirmation if its page leaves before reconnect", async () => {
  const sent = setup("observationRecorded");
  fireEvent.click(await button("Review conversations"));
  fireEvent.click(await screen.findByRole("checkbox"));
  try {
    const confirm = await button("Confirm and recover");
    act(() => {
      onlineManager.setOnline(false);
      fireEvent.click(confirm);
    });
    await waitFor(() => expect(currentPageClient().isMutating()).toBe(1));
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await act(async () => {
      onlineManager.setOnline(true);
      await currentPageClient().resumePausedMutations();
    });
    await waitFor(() => expect(currentPageClient().isMutating()).toBe(0));
    expect(sent()).toEqual([["/review", {}]]);
  } finally {
    onlineManager.setOnline(true);
  }
});

it("withdraws fresh restart guidance on lost browser connectivity and requires a manual recheck", async () => {
  const sent = setup("eligible");
  fireEvent.click(await button("Prepare recovery"));
  await screen.findByText(/Apple menu/);
  try {
    act(() => onlineManager.setOnline(false));
    expect(screen.queryByText(/Apple menu/)).toBeNull();
  } finally {
    act(() => onlineManager.setOnline(true));
  }
  await button("Check restart conditions");
  expect(sent()).toEqual([
    ["/prepare", {}],
    ["/check", { snapshotId: "snapshot" }],
  ]);
});

it("allows acknowledged abandonment while the Mac is disconnected, but never checks readiness", async () => {
  const sent = setup("preparationRecorded", false);
  expect(((await button("Check restart conditions")) as HTMLButtonElement).disabled).toBe(true);
  const abandon = await button("Abandon preparation");
  expect((abandon as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(abandon);
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(await button("Confirm abandonment"));
  await waitFor(() =>
    expect(sent()).toEqual([["/abandon", { snapshotId: "snapshot", acknowledged: true }]]),
  );
});

it("does not retry confirmation on a different page after a delayed login refresh", async () => {
  setup("observationRecorded");
  fireEvent.click(await button("Review conversations"));
  fireEvent.click(await screen.findByRole("checkbox"));
  let release!: () => void;
  const refreshed = new Promise<void>((done) => {
    release = done;
  });
  let attempts = 0;
  const original = globalThis.fetch;
  const refresh = vi.fn(async () => {
    await refreshed;
    return noContent();
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/v1/auth/refresh") return refresh();
    if (String(input) === `${base}/confirm`) {
      init?.signal?.throwIfAborted();
      attempts++;
      return json(401, { error: { code: "auth.required" } });
    }
    return original(input, init);
  });
  try {
    fireEvent.click(await button("Confirm and recover"));
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
  } finally {
    release();
  }
  await waitFor(() => expect(currentPageClient().isMutating()).toBe(0));
  expect(attempts).toBe(1);
});

it("withdraws instructions when the Mac disconnects while the browser stays online", async () => {
  const sent = setup("eligible");
  fireEvent.click(await button("Prepare recovery"));
  await screen.findByText(/Apple menu/);
  const key = deviceQuery("o1", "mac").queryKey;
  act(() => {
    currentPageClient().setQueryData(key, { device: { online: false } });
  });
  await screen.findByText(/reconnect/);
  expect(screen.queryByText(/Apple menu/)).toBeNull();
  act(() => {
    currentPageClient().setQueryData(key, { device: { online: true } });
  });
  const check = await button("Check restart conditions");
  expect(screen.queryByText(/Apple menu/)).toBeNull();
  expect(sent()).toHaveLength(2);
  const original = globalThis.fetch;
  vi.stubGlobal("fetch", (path: RequestInfo | URL, init?: RequestInit) =>
    String(path) === `${base}/check`
      ? json(409, { error: { code: "conflict" } })
      : original(path, init),
  );
  fireEvent.click(check);
  await screen.findByText(/prepare again after it expires/);
  expect(screen.queryByText(/Apple menu/)).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(sent()).toHaveLength(2);
});

it("offers a fresh check after cancellation without sending or restoring a review", async () => {
  const sent = setup("observationRecorded");
  fireEvent.click(await button("Review conversations"));
  fireEvent.click(await button("Cancel"));
  const retry = await button("Request device record again");
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Review conversations" })).toBeNull();
  expect(sent()).toEqual([
    ["/review", {}],
    ["/cancel", { reviewId: "review" }],
  ]);
  fireEvent.click(retry);
  await waitFor(() =>
    expect(sent()).toEqual([
      ["/review", {}],
      ["/cancel", { reviewId: "review" }],
      ["/recheck", { snapshotId: "snapshot", phase: "observe" }],
    ]),
  );
});
it.each([
  ["preparing", "prepare"],
  ["awaitingObservation", "observe"],
] as const)(
  "waits for an explicit retry on %s without giving restart instructions",
  async (state, phase) => {
    vi.useFakeTimers();
    try {
      const sent = setup(state);
      const tick = async (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      await tick(10);
      const retry = () => screen.queryByRole("button", { name: "Request device record again" });
      expect(retry()).toBeNull();
      await tick(15000);
      expect(sent()).toEqual([]);
      const action = retry();
      if (!action) throw Error("missing retry");
      fireEvent.click(action);
      await tick(10);
      expect(sent()).toEqual([["/recheck", { snapshotId: "snapshot", phase }]]);
      expect(retry()).toBeNull();
      expect(screen.queryByText(/Apple menu/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("bounds an unanswered readiness check without recommending abandonment", async () => {
  setup("preparationRecorded");
  const check = await button("Check restart conditions");
  const original = globalThis.fetch;
  const signals: AbortSignal[] = [];
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) !== `${base}/check`) return original(url, init);
    if (init?.signal) signals.push(init.signal);
    return new Promise<Response>(() => {});
  });
  vi.useFakeTimers();
  try {
    fireEvent.click(check);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15010);
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(screen.queryByText(/prepare again after it expires/)).toBeNull();
    expect(screen.getByText(/Could not verify the device/)).toBeTruthy();
    expect(screen.queryByText(/Apple menu/)).toBeNull();
    expect((check as HTMLButtonElement).disabled).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("reads back a lost confirmation without replaying it even when the read also stalls", async () => {
  setup("observationRecorded");
  fireEvent.click(await button("Review conversations"));
  fireEvent.click(await screen.findByRole("checkbox"));
  const confirm = await button("Confirm and recover");
  const original = globalThis.fetch;
  const calls: string[] = [];
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) !== base && String(url) !== `${base}/confirm`) return original(url, init);
    calls.push(String(url));
    return new Promise<Response>(() => {});
  });
  vi.useFakeTimers();
  try {
    fireEvent.click(confirm);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30030);
    });
    expect(calls.filter((x) => x === `${base}/confirm`)).toHaveLength(1);
    expect(calls).toContain(base);
    expect(currentPageClient().isMutating()).toBe(0);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh status" })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("withdraws restart guidance when a new hello arrives between two online readings", async () => {
  const sent = setup("eligible");
  const key = deviceQuery("o1", "mac").queryKey;
  act(() => {
    currentPageClient().setQueryData(key, {
      device: { online: true, machine: { id: "m1", lastSeenAt: "2030-01-01T00:00:00.000Z" } },
    });
  });
  fireEvent.click(await button("Prepare recovery"));
  await screen.findByText(/Apple menu/);
  act(() => {
    currentPageClient().setQueryData(key, {
      device: { online: true, machine: { id: "m1", lastSeenAt: "2030-01-01T00:01:00.000Z" } },
    });
  });
  await waitFor(() => expect(screen.queryByText(/Apple menu/)).toBeNull());
  await button("Check restart conditions");
  expect(sent()).toEqual([
    ["/prepare", {}],
    ["/check", { snapshotId: "snapshot" }],
  ]);
});

it("explains outstanding command stops and only re-reads the status", async () => {
  const sent = setup("commandBlocked");
  await screen.findByText(/cannot confirm that earlier commands have stopped/i);
  expect(screen.getAllByRole("button")).toHaveLength(1);
  fireEvent.click(await button("Refresh status"));
  await waitFor(() => expect(currentPageClient().isFetching()).toBe(0));
  expect(sent()).toEqual([]);
});
