import { describe, expect, it } from "vitest";
import {
  extensionInventory,
  filterExtensionInventory,
  type InventoryExtension,
} from "../src/app/(app)/admin/plugins/extensions/inventory";

const extension = (
  name: string,
  overrides: Partial<InventoryExtension> = {},
): InventoryExtension => ({
  name,
  status: "enabled",
  replicas: [],
  provides: [],
  permissions: [],
  ...overrides,
});

const extensions = [
  extension("aaa"),
  extension("gone", { status: "disabled" }),
  extension("slack", {
    status: "failed",
    provides: ["channel@1", "directory@1"],
    sourceItemIds: ["a", "b", "a", "missing-label"],
    replicas: [
      {
        replicaId: "private-host",
        version: "2.0.0",
        state: "failed",
        reason: "setup_failed",
        detail: "token=private",
        servingVersion: "1.0.0",
        heartbeatAt: "",
      },
    ],
  }),
  extension("bedrock", { status: "pending_config" }),
  extension("unreviewed", { status: "pending_approval" }),
];

const packages = [
  { id: "a", name: "corp-slack", displayName: { en: "Work chat", zh: "工作消息" } },
  { id: "b", name: "slack-plus", displayName: null },
];

const inventory = () => extensionInventory(extensions, packages, "en");

describe("platform extension inventory", () => {
  it("ranks failures and setup blockers first, with a single row and all live package links per extension", () => {
    const rows = inventory();
    expect(rows.map((row) => row.name)).toEqual(["slack", "unreviewed", "bedrock", "aaa", "gone"]);
    expect(rows[0]).toMatchObject({
      packages: [
        { id: "a", label: "Work chat" },
        { id: "b", label: "slack-plus" },
        { id: "missing-label", label: null },
      ],
      capabilities: ["channel", "directory"],
      runningVersions: ["1.0.0"],
      diagnostic: "failed",
    });
    expect(JSON.stringify(rows)).not.toMatch(/private|token=|setup_failed/);
  });

  it("matches package names, translated capability labels and explicit filters", () => {
    const label = (id: string) => (id === "directory" ? "Address book" : id);
    for (const q of ["Work chat", "corp-slack", "Address book"]) {
      expect(
        filterExtensionInventory(inventory(), { q, state: null, capability: null }, label).map(
          (r) => r.name,
        ),
      ).toEqual(["slack"]);
    }
    expect(
      filterExtensionInventory(
        inventory(),
        { q: "", state: "pending_config", capability: "directory" },
        label,
      ),
    ).toEqual([]);
  });
});
