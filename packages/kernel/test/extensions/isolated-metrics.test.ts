import { describe, expect, it, vi } from "vitest";
import {
  callbackFamily,
  ORG_LABEL_REFRESH_MS,
  OrgLabels,
  pickLabelledOrgs,
  revisionLabel,
} from "../../src/extensions/isolated/metrics.js";
import { ExtensionUsageCounters, hourOf } from "../../src/extensions/isolated/usage.js";

const many = (count: number, members: (i: number) => number) =>
  Array.from({ length: count }, (_, i) => ({
    orgId: `org-${String(i).padStart(4, "0")}`,
    members: members(i),
  }));

describe("org label cardinality", () => {
  it("labels only orgs at the member threshold, the largest first, never more than the cap", () => {
    const counts = [
      { orgId: "small", members: 999 },
      { orgId: "b", members: 5_000 },
      { orgId: "a", members: 5_000 },
      { orgId: "huge", members: 100_000 },
    ];
    expect([...pickLabelledOrgs(counts, 1_000, 20)]).toEqual(["huge", "a", "b"]);
    expect([...pickLabelledOrgs(counts, 1_000, 2)]).toEqual(["huge", "a"]);
    expect(pickLabelledOrgs(counts, 1_000, 0).size).toBe(0);
  });

  it("keeps the label set within the cap with many large orgs, whatever the read returns", async () => {
    const counts = many(5_000, (i) => 1_000 + i);
    const labels = new OrgLabels({
      // A read that ignores its limit must not widen the label set.
      read: async () => counts,
      limits: () => ({ minMembers: 1_000, maxOrgs: 20 }),
    });
    await labels.refresh();
    expect(labels.current().size).toBe(20);
    const seen = new Set(counts.map(({ orgId }) => labels.label(orgId)));
    seen.add(labels.label(undefined));
    seen.add(labels.label("unknown"));
    // 20 org ids plus "other" and "none".
    expect(seen.size).toBe(22);
    expect(seen.has("other")).toBe(true);
    expect(seen.has("none")).toBe(true);
    expect(labels.label("org-4999")).toBe("org-4999");
    expect(labels.label("org-0000")).toBe("other");
  });

  it("refreshes lazily at most every five minutes and keeps the last set on a failed read", async () => {
    let now = 0;
    const read = vi.fn(async () => [{ orgId: "big", members: 2_000 }]);
    const onError = vi.fn();
    const labels = new OrgLabels({
      read,
      limits: () => ({ minMembers: 1_000, maxOrgs: 20 }),
      onError,
      now: () => now,
    });
    expect(labels.label("big")).toBe("other");
    await vi.waitFor(() => expect(labels.label("big")).toBe("big"));
    expect(read).toHaveBeenCalledTimes(1);
    now += ORG_LABEL_REFRESH_MS - 1;
    labels.label("big");
    expect(read).toHaveBeenCalledTimes(1);
    read.mockRejectedValueOnce(new Error("database down"));
    now += 1;
    labels.label("big");
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(labels.label("big")).toBe("big");
  });
});

describe("labels", () => {
  it("names the broker callback family and shortens the revision", () => {
    expect(callbackFamily("broker.kv.get")).toBe("kv");
    expect(callbackFamily("broker.storage.write")).toBe("storage");
    expect(callbackFamily("broker.")).toBe("other");
    expect(callbackFamily("broker.Weird-Family.x")).toBe("other");
    expect(revisionLabel("f".repeat(64))).toBe("ffffffffffff");
    expect(revisionLabel("file:///plugins/fixture/index.js")).toBe("local");
  });
});

describe("usage counter aggregation", () => {
  it("sums increments per org, plugin, hour and counter and hands them over once", () => {
    let now = Date.parse("2026-12-04T10:59:59.000Z");
    const counters = new ExtensionUsageCounters(() => now);
    counters.add("org-a", "fixture", "invocations", 1);
    counters.add("org-a", "fixture", "invocations", 2);
    counters.add("org-b", "fixture", "invocations", 1);
    counters.add("org-a", "fixture", "broker.kv", 4);
    counters.add("org-a", "fixture", "net_bytes_out", 0);
    counters.add("org-a", "fixture", "net_bytes_in", Number.NaN);
    now += 1_000;
    counters.add("org-a", "fixture", "invocations", 5);
    const { increments, dropped } = counters.take();
    expect(dropped).toBe(0);
    expect(increments).toEqual([
      {
        orgId: "org-a",
        plugin: "fixture",
        hour: "2026-12-04T10:00:00.000Z",
        counter: "invocations",
        amount: 3,
      },
      {
        orgId: "org-b",
        plugin: "fixture",
        hour: "2026-12-04T10:00:00.000Z",
        counter: "invocations",
        amount: 1,
      },
      {
        orgId: "org-a",
        plugin: "fixture",
        hour: "2026-12-04T10:00:00.000Z",
        counter: "broker.kv",
        amount: 4,
      },
      {
        orgId: "org-a",
        plugin: "fixture",
        hour: "2026-12-04T11:00:00.000Z",
        counter: "invocations",
        amount: 5,
      },
    ]);
    expect(counters.take().increments).toEqual([]);
  });

  it("books running work through the checkpoints before each hand-over", () => {
    const counters = new ExtensionUsageCounters(() => 0);
    const stop = counters.onCheckpoint(() => counters.add("org-a", "p", "busy_lane_ms", 10));
    expect(counters.take().increments.map((row) => row.amount)).toEqual([10]);
    stop();
    expect(counters.take().increments).toEqual([]);
    expect(hourOf(Date.parse("2026-12-04T23:30:00.000Z"))).toBe("2026-12-04T23:00:00.000Z");
  });
});
