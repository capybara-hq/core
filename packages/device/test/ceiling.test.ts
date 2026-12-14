import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ConsentStore } from "../src/consent/consent-store.js";

it("requires a local raise and persists exact reductions across reconnect", ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "cap-ceiling-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const store = new ConsentStore(dir);
  expect(store.read()).toMatchObject({ hostServices: false, outsideSandbox: false });
  store.initialize(true, true);
  const { epoch, revision } = store.read();
  const lower = { epoch, revision: revision + 1, outsideSandbox: false } as const;
  expect(store.lower(lower).complete).toBe(false);
  expect(new ConsentStore(dir).lower(lower).complete).toBe(false);
  expect(() => store.set("outsideSandbox", true)).toThrow(/pending/);
  const result = store.complete(lower);
  expect(result).toEqual({ ...lower, hostServices: true });
  store.set("hostServices", false);
  expect(new ConsentStore(dir).lower(lower)).toEqual({ complete: true, reply: result, lower });
  expect(store.read().hostServices).toBe(false);
  expect(() => store.lower({ ...lower, hostServices: false })).toThrow();
  expect(() => store.lower({ ...lower, revision: store.read().revision + 2 })).toThrow();
  store.set("outsideSandbox", true);
  expect(new ConsentStore(dir).lower(lower).reply).toEqual(result);
  expect(store.read().outsideSandbox).toBe(true);
  store.initialize(false, false);
  expect(() => store.lower(lower)).toThrow();
});
