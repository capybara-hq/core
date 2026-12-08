import { describe, expect, it } from "vitest";
import {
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
