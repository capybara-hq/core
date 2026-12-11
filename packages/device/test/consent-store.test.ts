import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineConsent } from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CONSENT_FILE, ConsentFileError, ConsentStore } from "../src/consent/consent-store.js";
import { CONSENT_TEXT_DIGEST } from "../src/consent/texts.js";

const D1 = `sha256:${"1".repeat(64)}`;
const D2 = `sha256:${"2".repeat(64)}`;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cap-consent-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("no file means everything off at revision 0; reporting creates it with a new epoch", () => {
  const store = new ConsentStore(dir);
  expect(store.readFile()).toMatchObject({
    revision: 0,
    outsideSandbox: "off",
    hostServices: "off",
    services: [],
  });
  expect(store.exists()).toBe(false);
  const reported = store.read();
  expect(reported).toEqual({
    epoch: expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/),
    revision: 1,
    outsideSandbox: "off",
    hostServices: "off",
    services: [],
  });
  expect(store.exists()).toBe(true);
});

it("consent epoch is kept for the file's life and new when the file is recreated", () => {
  const store = new ConsentStore(dir);
  store.initialize("off");
  const first = store.read().epoch;
  store.set("hostServices", "on");
  store.set("outsideSandbox", "on");
  expect(store.read()).toMatchObject({ epoch: first, revision: 3 });
  rmSync(join(dir, CONSENT_FILE));
  // a change on a missing file writes a new one with a new epoch
  store.set("hostServices", "on");
  const second = store.read();
  expect(second.epoch).not.toBe(first);
  expect(second.revision).toBe(1);
  rmSync(join(dir, CONSENT_FILE));
  expect(store.read().epoch).not.toBe(second.epoch);
});

it("consent revision stays at most 2^31-1: past it a new epoch starts", () => {
  const store = new ConsentStore(dir);
  store.initialize("off");
  const file = join(dir, CONSENT_FILE);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...raw, revision: 2 ** 31 - 1 }), { mode: 0o600 });
  expect(store.read().revision).toBe(2 ** 31 - 1);
  store.set("hostServices", "on");
  expect(store.read()).toMatchObject({ revision: 1, hostServices: "on" });
  expect(store.read().epoch).not.toBe(raw.epoch);
  // a file past the bound is not trusted
  writeFileSync(file, JSON.stringify({ ...raw, revision: 2 ** 31 }), { mode: 0o600 });
  expect(() => store.read()).toThrow(ConsentFileError);
});

it("writes 0600 and bumps revision", () => {
  const now = new Date("2026-12-11T10:00:00.000Z");
  const store = new ConsentStore(dir, () => now);
  store.set("hostServices", "on");
  const file = join(dir, CONSENT_FILE);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(store.read().revision).toBe(1);
  // an unchanged switch writes nothing
  store.set("hostServices", "on");
  expect(store.read().revision).toBe(1);
  store.allowService("ext.agents", D1, "main.js");
  store.set("outsideSandbox", "never");
  expect(store.read()).toEqual({
    epoch: expect.any(String),
    revision: 3,
    outsideSandbox: "never",
    hostServices: "on",
    services: [{ id: "ext.agents", digest: D1 }],
  });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    version: 1,
    epoch: store.read().epoch,
    textDigest: CONSENT_TEXT_DIGEST,
    consentedAt: now.toISOString(),
    outsideSandbox: "never",
    hostServices: "on",
    services: [{ id: "ext.agents", digest: D1, entry: "main.js", allowedAt: now.toISOString() }],
    revision: 3,
  });
  // a new digest replaces the service's approval
  store.allowService("ext.agents", D2, "main.js");
  expect(store.read().services).toEqual([{ id: "ext.agents", digest: D2 }]);
  expect(store.holds("ext.agents", D2, "main.js")).toBe(true);
  // the approval is bound to the entry the owner was shown too
  expect(store.holds("ext.agents", D2, "other.js")).toBe(false);
  expect(() => store.allowService("ext.agents", D2, "a\u202eb.js")).toThrow(
    /Invalid service entry/,
  );
  expect(store.holds("ext.agents", D1, "main.js")).toBe(false);
});

it("initialize writes the first file once with the login answer", () => {
  const store = new ConsentStore(dir);
  expect(store.initialize("on")).toBe(true);
  expect(store.read()).toMatchObject({ revision: 1, hostServices: "on", outsideSandbox: "off" });
  expect(store.initialize("off")).toBe(false);
  expect(store.read().hostServices).toBe("on");
});

it("refuses a file not owned by the user", () => {
  const store = new ConsentStore(dir);
  store.set("hostServices", "on");
  const file = join(dir, CONSENT_FILE);
  const uid = process.getuid?.() ?? 0;
  const spy = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
  try {
    expect(() => store.read()).toThrow(ConsentFileError);
    expect(() => store.read()).toThrow(/belongs to another user/);
    // and nothing holds on it (fail closed)
    expect(store.holds("ext.agents", D1, "main.js")).toBe(false);
  } finally {
    spy.mockRestore();
  }
  // other users can write it: refused too
  chmodSync(file, 0o620);
  expect(() => store.read()).toThrow(/other users can read or write it/);
  chmodSync(file, 0o600);
  // a malformed file allows nothing and is never rewritten
  writeFileSync(file, JSON.stringify({ version: 1, hostServices: "on" }), { mode: 0o600 });
  expect(() => store.read()).toThrow(ConsentFileError);
  expect(() => store.set("hostServices", "off")).toThrow(ConsentFileError);
});

it("revokeService stops holds (the watch fires)", async () => {
  const store = new ConsentStore(dir);
  store.set("hostServices", "on");
  store.allowService("ext.agents", D1, "main.js");
  const seen: (MachineConsent | undefined)[] = [];
  // a change notification or the poll, whichever comes first (FSEvents may miss a change made
  // right after the watch starts)
  const watch = store.watch((c) => seen.push(c), { pollMs: 50 });
  try {
    expect(store.revokeService("ext.agents")).toBe(true);
    expect(store.holds("ext.agents", D1, "main.js")).toBe(false);
    await vi.waitFor(() => expect(seen.at(-1)?.services).toEqual([]), { timeout: 5000 });
    expect(seen.at(-1)?.revision).toBe(3);
  } finally {
    watch.close();
  }
  expect(store.revokeService("ext.agents")).toBe(false);
});

it("revokeAllServices turns host services off and removes every approval", () => {
  const store = new ConsentStore(dir);
  store.set("hostServices", "never");
  store.allowService("ext.agents", D1, "main.js");
  store.allowService("ext.other", D2, "main.js");
  store.revokeAllServices();
  expect(store.read()).toMatchObject({ hostServices: "off", services: [] });
});
