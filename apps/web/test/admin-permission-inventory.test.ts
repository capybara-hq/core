import { describe, expect, it } from "vitest";
import {
  canSummarizePlacements,
  hostWithoutSupervisor,
  type PermissionInventoryEntry,
  pendingCandidate,
} from "../src/lib/admin-permission-inventory";

type Placement = PermissionInventoryEntry["placements"][number];

const placement = (replicaId: string, host: Placement["host"]): Placement => ({
  replicaId,
  version: "1.0.0",
  host,
  placement: "in_process",
  uncovered: {},
  hostReasonRetired: false,
});

const entry = (over: Partial<PermissionInventoryEntry>): PermissionInventoryEntry =>
  ({
    plugin: "p",
    revision: { version: "1.0.0", sha512: "a" },
    candidate: null,
    placements: [],
    ...over,
  }) as PermissionInventoryEntry;

describe("permission inventory helpers (#1725)", () => {
  it("a candidate equal to the running revision is not pending", () => {
    expect(pendingCandidate(entry({ candidate: { version: "1.0.0", sha512: "a" } }))).toBeNull();
    expect(pendingCandidate(entry({ candidate: { version: "1.1.0", sha512: "b" } }))).toEqual({
      version: "1.1.0",
      sha512: "b",
    });
    // same version, other bytes: still a candidate
    expect(pendingCandidate(entry({ candidate: { version: "1.0.0", sha512: "c" } }))).toEqual({
      version: "1.0.0",
      sha512: "c",
    });
  });

  it("the host lacks a supervisor only when every replica of every entry does", () => {
    const none = [placement("r1", "not_configured"), placement("r2", "not_configured")];
    expect(hostWithoutSupervisor([entry({ placements: none })])).toBe(true);
    expect(
      hostWithoutSupervisor([
        entry({ placements: none }),
        entry({ placements: [placement("r3", "available")] }),
      ]),
    ).toBe(false);
    expect(hostWithoutSupervisor([entry({ placements: [placement("r1", "failing")] })])).toBe(
      false,
    );
    expect(hostWithoutSupervisor([])).toBe(false);
  });
});

describe("compact permission inventory", () => {
  const normal = placement("api", "available");
  const granted = entry({
    status: "granted",
    decision: { status: "granted", wouldServe: true, missingPurposes: [] },
    placements: [normal],
  });
  it("reserves only ordinary same-version replicas for revision details", () => {
    expect(canSummarizePlacements(granted, false)).toBe(true);
    expect(
      canSummarizePlacements({ ...granted, placements: [placement("a", "not_configured")] }, true),
    ).toBe(true);
    for (const over of [
      { host: "failing" },
      { host: "not_configured" },
      { placement: "pending_review" },
      { placement: "unavailable" },
      { version: "0.9" },
      { hostReasonRetired: true },
      { uncovered: { server: ["key"] } },
    ] as Partial<Placement>[]) {
      expect(
        canSummarizePlacements({ ...granted, placements: [normal, { ...normal, ...over }] }, false),
      ).toBe(false);
    }
    expect(
      canSummarizePlacements(
        { ...granted, placements: [normal, { ...normal, placement: "isolated" }] },
        false,
      ),
    ).toBe(false);
    expect(canSummarizePlacements({ ...granted, status: "partially_revoked" }, false)).toBe(false);
    expect(
      canSummarizePlacements({ ...granted, candidate: { version: "2", sha512: "b" } }, false),
    ).toBe(false);
    expect(
      canSummarizePlacements(
        { ...granted, decision: { ...granted.decision, wouldServe: false } },
        false,
      ),
    ).toBe(false);
  });
});
