import { fsyncSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  const file = join(dir, "placements", `${service}.json`);
  let store = new Placements(dir);
  store.install(service, p, "digest", "entry");
  const b = store.read(service);
  writePrivate(
    file,
    JSON.stringify({
      ...b,
      stopped: Array.from({ length: LOCAL_AGENT_PLACEMENT_TREE_LIMIT - 1 }, (_, i) => `old-${i}`),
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

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cap-mutation-"));
  const store = new Placements(dir);
  const service = "local-agents.agents";
  const p = { placementId: "p", generation: 5 };
  const tree = { service, placementId: "p", treeId: "first" };
  const file = join(dir, "placements", `${service}.json`);
  const bytes = () => readFileSync(file, "utf8");
  const read = () => JSON.parse(bytes());
  const token = "b".repeat(32);
  store.install(service, p, "digest", "entry");
  return {
    dir,
    store,
    service,
    p,
    tree,
    file,
    bytes,
    read,
    token,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

it("advances once per durable mutation including rollback and replacement", ({
  onTestFinished,
}) => {
  const { store, service, p, tree, read, token, cleanup } = fixture();
  onTestFinished(cleanup);
  const step = (mutation: number) => expect(read().mutation).toBe(mutation);
  step(1);
  store.install(service, p, "digest", "entry");
  step(1);
  store.begin(service, p.placementId, token);
  step(2);
  store.reserve(tree, true);
  step(3);
  const undo = store.dispatch(tree);
  step(4);
  undo?.();
  step(5);
  expect(() => undo?.()).toThrow();
  const other = { ...tree, treeId: "second" };
  store.reserve(other, true);
  store.abandonUnsent(other);
  step(7);
  const third = { ...tree, treeId: "third" };
  store.reserve(third);
  store.reserve(third);
  step(8);
  store.fence(third);
  store.fence(third);
  step(9);
  store.settled(third);
  step(10);
  store.confirmExit(service, token);
  store.confirmExit(service, token);
  step(11);
  store.retire(service, p.placementId);
  store.retire(service, p.placementId);
  step(12);
  store.install(service, { generation: 6, placementId: "next" }, "digest", "entry");
  step(13);
});

it("does not restore a dispatch snapshot over intervening work", ({ onTestFinished }) => {
  const { store, tree, bytes, cleanup } = fixture();
  onTestFinished(cleanup);
  store.reserve(tree, true);
  const undo = store.dispatch(tree);
  store.fence(tree);
  const fenced = bytes();
  expect(() => undo?.()).toThrow();
  expect(bytes()).toBe(fenced);
});

it("moves legacy placement bytes forward only on write and refuses corrupt or exhausted counters", ({
  onTestFinished,
}) => {
  const { store, service, token, p, file, bytes, read, cleanup } = fixture();
  onTestFinished(cleanup);
  store.begin(service, p.placementId, token);
  const legacy = { ...read(), mutation: undefined };
  writePrivate(file, JSON.stringify(legacy));
  store.read(service);
  expect(bytes()).toBe(JSON.stringify(legacy));
  store.confirmExit(service, token);
  expect(bytes()).toBe(JSON.stringify({ ...legacy, launch: "exited", mutation: 1 }));
  for (const mutation of [
    0,
    -1,
    1.5,
    null,
    "1",
    Number.MAX_SAFE_INTEGER + 1,
    Number.MAX_SAFE_INTEGER,
  ]) {
    const original = JSON.stringify({ ...legacy, mutation });
    writePrivate(file, original);
    expect(() => store.confirmExit(service, token)).toThrow();
    expect(bytes()).toBe(original);
  }
});

it("resyncs an uncertain retirement without advancing the placement again", ({
  onTestFinished,
}) => {
  const { store, service, p, bytes, read, cleanup } = fixture();
  onTestFinished(() => {
    setFsForTest(undefined);
    cleanup();
  });
  const retire = () => store.retire(service, p.placementId);
  setFsForTest({
    fsyncSync(fd) {
      if (read().retiredCurrent) throw Error("directory sync failed");
      fsyncSync(fd);
    },
  });
  expect(retire).toThrow(/directory sync failed/);
  expect(read()).toMatchObject({ retiredCurrent: true, mutation: 2 });
  const visible = bytes();
  expect(retire).toThrow(/directory sync failed/);
  expect(bytes()).toBe(visible);
  setFsForTest(undefined);
  retire();
  expect(bytes()).toBe(visible);
});
