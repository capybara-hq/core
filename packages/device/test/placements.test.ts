import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_AGENT_PLACEMENT_TREE_LIMIT } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { Placements } from "../src/services/placements.js";
import { setFsForTest, writePrivate } from "../src/state.js";

it("seals the last slot including unseen stops, preserves debt across restart and compacts only at retirement", ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "cap-placement-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const service = "local-agents.agents",
    p = { placementId: "p", generation: 1 };
  const tree = { service, placementId: "p", treeId: "last" };
  const file = join(dir, "placements", service + ".json");
  let store = new Placements(dir);
  store.install(service, p, "digest", "entry");
  const b = store.read(service);
  writePrivate(
    file,
    JSON.stringify({
      ...b,
      stopped: Array.from({ length: LOCAL_AGENT_PLACEMENT_TREE_LIMIT - 1 }, (_, i) => "old-" + i),
    }),
  );
  expect(store.fence(tree)).toBe(false);
  store = new Placements(dir);
  expect(() => store.reserve(tree)).toThrow();
  expect(() => store.reserve({ ...tree, treeId: "overflow" })).toThrow();
  expect(store.fence({ ...tree, treeId: "overflow" })).toBe(true);
  const next = { placementId: "next", generation: 2 };
  expect(() => store.install(service, next, "digest", "entry")).toThrow();
  expect(store.fence(tree)).toBe(false);
  store.settled(tree);
  expect(new Placements(dir).fence(tree)).toBe(true);
  store.install(service, next, "digest", "entry");
  expect(readFileSync(file).length).toBeLessThan(512);
  expect(() => store.reserve(tree)).toThrow();
  expect(() => store.install(service, p, "digest", "entry")).toThrow();
  expect(() =>
    store.install(service, { ...next, placementId: "other" }, "digest", "entry"),
  ).toThrow();
});

it("a placement pending stop is not acknowledged when its write fails", ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "cap-placement-"));
  onTestFinished(() => {
    setFsForTest(undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  const service = "local-agents.agents";
  const tree = { service, placementId: "p", treeId: "t1" };
  const store = new Placements(dir);
  store.install(service, { placementId: "p", generation: 1 }, "digest", "entry");
  setFsForTest({
    fsyncSync: () => {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    },
  });
  // the fence (the durable record of the owed stop) failed: no caller may treat it as written
  expect(() => store.fence(tree)).toThrow(/EIO/);
});
