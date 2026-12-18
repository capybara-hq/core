import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const boot = vi.hoisted(() => ({ current: undefined as string | undefined }));
vi.mock("../src/boot-id.js", () => ({ currentBootId: () => boot.current }));

import { type LogoutDeps, logout } from "../src/commands/logout.js";
import { connectionDir } from "../src/connections.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { digest } from "../src/exec/operation-types.js";
import { inspectStores } from "../src/logout-evidence.js";
import { type OperationRecord, readOperations, updateOperations } from "../src/operations.js";
import type { StagedDevice } from "../src/staged-device.js";
import { readCredential, writeCredential } from "../src/state.js";

const BEFORE = "742221cd-f359-41dc-9d47-2db14f74b87d";
const NOW = "6DC0F520-CBDE-4661-878C-DFFA191C06A2";
const TAG = "01a2897c-564f-7e2c-bc02-51ed2b29ebe5";

let home: string;
let out: string[];
let err: string[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "device-logout-reboot-"));
  out = [];
  err = [];
  boot.current = NOW;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const machine = () => join(home, ".capybara", "device");
const dir = () => connectionDir(machine(), "dev-a");
const connect = () => {
  const d = dir();
  mkdirSync(d, { recursive: true, mode: 0o700 });
  writeCredential(d, {
    url: "https://x.test",
    connectUrl: "wss://x.test/device/connect",
    credential: "cap_dev_dev-a",
    orgId: "org-1",
    deviceId: "dev-a",
    dir: join(home, "work", "dev-a"),
    protocol: 10,
    reconnectGraceSeconds: 90,
    maxFrameBytes: 16_777_216,
  });
  new ConsentStore(d).initialize(false, false);
  return d;
};
/** The command journal holding `entry`, and its stop control as the supervisor wrote it. */
const journal = (
  entry: Record<string, unknown> | undefined,
  control?: "cancel-pending" | "stopped",
  retired: { history?: unknown[]; watermark?: number } = {},
) => {
  writeFileSync(
    join(dir(), `operation-journal-v9-${digest("dev-a")}.json`),
    JSON.stringify({
      version: 1,
      entries: entry === undefined ? [] : [{ tag: TAG, ...entry }],
      history: [],
      ...retired,
    }),
    { mode: 0o600 },
  );
  if (control)
    writeFileSync(
      join(dir(), `operation-control-${digest(TAG)}.json`),
      JSON.stringify({ version: 1, tag: TAG, revoked: true, fault: false, stop: control }),
      { mode: 0o600 },
    );
};
/** The run the service started after the reboot, reconciled. */
const reconciledRun = () =>
  updateOperations(machine(), "dev-a", (r) => ({
    ...(r ?? { revision: 0 }),
    run: { id: "run-1", pid: 1, bootId: NOW, startedAt: "x", state: "reconciled" },
  }));
/** The cold reader's items with `current` as the host's boot id (undefined: unreadable). */
const inspect = (current: string | undefined) => {
  boot.current = current;
  return inspectStores(machine(), "dev-a", readOperations(machine(), "dev-a")).outstanding.map(
    (o) => o.item,
  );
};
const deps = (): LogoutDeps => ({
  out: (l) => out.push(l),
  err: (l) => err.push(l),
  home,
  platform: "linux",
  ps: () => ({ command: "node /x/bin/capybara-device.mjs start", started: new Date(0) }),
  sleep: async () => {},
  tickMs: 1,
  createStaged: () =>
    ({ initialize: async () => {}, dispose: async () => {} }) as unknown as StagedDevice,
  // the deployment is unreachable: nothing owed here is settled by a session
  connectStaged: () => ({ done: Promise.resolve(1), drain: () => {}, stop: () => {} }),
  fetch: (async () => new Response(null, { status: 204 })) as typeof fetch,
});

describe("logout after a reboot", () => {
  it("settles a command the journal confirmed stopped while its control still says pending", async () => {
    // seen live: the shutdown wrote the control pending; the next run reaped the orphan and
    // settled it in the journal only
    connect();
    journal(
      { bootId: BEFORE, state: "unknown", revoked: true, stop: { outcome: "stopped" } },
      "cancel-pending",
    );
    reconciledRun();
    expect(await logout({ stateDir: dir(), deviceId: "dev-a" }, deps())).toBe(0);
    expect(err.join("\n")).toBe("");
    expect(readCredential(dir())).toBeUndefined();
    expect((readOperations(machine(), "dev-a") as OperationRecord).logout?.phase).toBe("done");
  });

  it("settles a command of an earlier boot whose stop was never confirmed", async () => {
    connect();
    journal(
      { bootId: BEFORE, state: "running", revoked: true, stop: { outcome: "cancel-pending" } },
      "cancel-pending",
    );
    reconciledRun();
    expect(await logout({ stateDir: dir(), deviceId: "dev-a" }, deps())).toBe(0);
    expect(err.join("\n")).toBe("");
    expect(readCredential(dir())).toBeUndefined();
  });

  it("keeps the credential while a command of this boot may still run", async () => {
    connect();
    journal(
      { bootId: NOW.toLowerCase(), state: "running", stop: { outcome: "cancel-pending" } },
      "cancel-pending",
    );
    reconciledRun();
    expect(await logout({ stateDir: dir(), deviceId: "dev-a" }, deps())).toBe(1);
    expect(err.join("\n")).toContain(`the stop of command ${TAG} is unconfirmed`);
    expect(err.join("\n")).toContain("the last run is not confirmed stopped");
    expect(readCredential(dir())).toBeDefined();
  });

  it("an earlier boot proves nothing when the current boot or the entry's is unknown", () => {
    connect();
    reconciledRun();
    const owed = [`command ${TAG} may still run`, `the stop of command ${TAG} is unconfirmed`];
    journal(
      { bootId: BEFORE, state: "running", stop: { outcome: "cancel-pending" } },
      "cancel-pending",
    );
    expect(inspect(BEFORE.toUpperCase())).toEqual([...owed, owed[1]]);
    expect(inspect(undefined)).toEqual([...owed, owed[1]]);
    expect(inspect("")).toEqual([...owed, owed[1]]);
    expect(inspect(NOW)).toEqual([]);
    journal({ state: "running", stop: { outcome: "cancel-pending" } }, "cancel-pending");
    expect(inspect(NOW)).toEqual([...owed, owed[1]]);
    journal(
      { bootId: "", state: "running", stop: { outcome: "cancel-pending" } },
      "cancel-pending",
    );
    expect(inspect(NOW)).toEqual([...owed, owed[1]]);
  });

  it("a stop the journal confirmed in this boot settles a pending control", () => {
    connect();
    reconciledRun();
    journal(
      { bootId: NOW.toLowerCase(), state: "unknown", stop: { outcome: "stopped" } },
      "cancel-pending",
    );
    expect(inspect(NOW)).toEqual([]);
  });

  it("a pending control under another tag's name stays owed", () => {
    connect();
    reconciledRun();
    journal({ bootId: NOW, state: "unknown", stop: { outcome: "stopped" } });
    writeFileSync(
      join(dir(), `operation-control-${digest("another")}.json`),
      JSON.stringify({ version: 1, tag: TAG, revoked: true, fault: false, stop: "cancel-pending" }),
      { mode: 0o600 },
    );
    expect(inspect(NOW)).toEqual([`the stop of command ${TAG} is unconfirmed`]);
  });

  it("a pending control of a tag the journal retired is settled", () => {
    // pruning crashed after its journal commit and before the control was removed
    connect();
    reconciledRun();
    journal(undefined, "cancel-pending", {
      history: [[TAG, { hash: "h", startedAt: null }]],
    });
    expect(inspect(NOW)).toEqual([]);
    // retired below the watermark (the tag's UUIDv7 time is earlier)
    journal(undefined, "cancel-pending", { watermark: Number.MAX_SAFE_INTEGER });
    expect(inspect(NOW)).toEqual([]);
    // neither spent nor covered: owed
    journal(undefined, "cancel-pending", { history: [["other", {}]], watermark: 0 });
    expect(inspect(NOW)).toEqual([`the stop of command ${TAG} is unconfirmed`]);
  });

  it("a pending control whose journal entry is missing or not stopped stays owed", () => {
    connect();
    reconciledRun();
    const pending = `the stop of command ${TAG} is unconfirmed`;
    journal(
      { bootId: NOW, state: "unknown", stop: { outcome: "already-exited" } },
      "cancel-pending",
    );
    expect(inspect(NOW)).toEqual([pending]);
    rmSync(join(dir(), `operation-journal-v9-${digest("dev-a")}.json`));
    expect(inspect(NOW)).toEqual([pending]);
  });
});
