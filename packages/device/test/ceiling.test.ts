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
  const result = store.lower(lower);
  expect(result).toEqual({ ...lower, hostServices: true });
  expect(new ConsentStore(dir).lower(lower)).toEqual(result);
  expect(() => store.lower({ ...lower, hostServices: false })).toThrow();
  expect(() => store.lower({ ...lower, revision: revision + 3 })).toThrow();
  store.set("outsideSandbox", true);
  expect(() => store.lower(lower)).toThrow();
  store.initialize(false, false);
  expect(() => store.lower(lower)).toThrow();
});
