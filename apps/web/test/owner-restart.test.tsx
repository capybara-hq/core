import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { OwnerRestart } from "../src/components/OwnerRestart";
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
    [`GET ${base}`]: () =>
      failed()
        ? json(503, { error: { code: "unavailable" } })
        : json(200, { state, ...(state === "eligible" ? { count: 3 } : record) }),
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
    [`POST ${base}/cancel`]: () => noContent(),
  });
  const client = testQueryClient();
  client.setQueryData(meQuery().queryKey, ME);
  renderPage(
    <OwnerRestart
      binding="binding"
      orgId="o1"
      deviceId="mac"
      deviceName="Test Mac"
      online={online}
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
