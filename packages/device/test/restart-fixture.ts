import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICE_PROTOCOL_VERSION } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach } from "vitest";
import { Placements } from "../src/services/placements.js";
import { writeCredential, writePrivate } from "../src/state.js";

export const oldBoot = "bafbdedc-3743-4eee-8000-4237be6f70ec";
export const nextBoot = "d5b25249-4e95-46e9-acb7-857baad5c428";
export const token = "ab".repeat(16);
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

export function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "restart-journal-")));
  roots.push(root);
  const stateDir = join(root, "device", "connections", "device");
  const dir = join(root, "devices", "device");
  const cred = {
    url: "https://test.invalid",
    connectUrl: "wss://test.invalid",
    credential: "private-test-login",
    deviceId: "device",
    orgId: "org",
    dir,
    protocol: DEVICE_PROTOCOL_VERSION,
    reconnectGraceSeconds: 120,
    maxFrameBytes: 8192,
  };
  writeCredential(stateDir, cred);
  const service = "local-agents.agents";
  const fields = {
    machineId: "e914c006-20eb-4621-aef2-d91b18e24237",
    placementId: "placement",
    generation: 4,
    bootId: oldBoot,
    digest: `sha256:${"f".repeat(64)}`,
    entry: "main.js",
  };
  const treeIds = ["first", "second", "third"];
  const expected = { ...fields, service, treeIds };
  const host = join(stateDir, "host-services-run", `${service}.json`);
  const placement = join(dir, "placements", `${service}.json`);
  function launch(value: string) {
    writePrivate(
      host,
      JSON.stringify({
        containment: "process-group",
        pid: 402,
        pgid: 402,
        startMs: 100,
        entry: join(dir, "svc-files", service, fields.entry),
        token: value,
        observation: "pending",
        bootId: oldBoot,
      }),
    );
    writePrivate(
      placement,
      JSON.stringify({
        ...fields,
        launch: { token: value },
        pending: treeIds,
        stopping: treeIds,
        stopped: [],
        unsent: [],
      }),
    );
  }
  launch(token);
  new Placements(cred.dir).confirmExit(service, token);
  rmSync(host);
  const scope = {
    sequence: 1,
    snapshotId: "first",
    orgId: "org",
    deviceId: "device",
    ownerId: "owner",
    epoch: "epoch",
    scopeDigest: "e".repeat(64),
    expiresAt: 2000,
  };
  const common = { stateDir, cred, platform: "darwin" as const, now: () => 1000 };
  const prep = { ...common, scope, expected, currentBootId: nextBoot };
  const capture = { ...common, currentBootId: nextBoot, originalBootId: oldBoot, service };
  const path = join(stateDir, "restart-journal.json");
  const text = () => readFileSync(path, "utf8");
  const read = () => JSON.parse(text());
  return { root, prep, capture, path, text, read, host, placement, launch };
}

export function probeFixture() {
  const f = fixture();
  const { machineId, bootId, ...work } = f.prep.expected;
  const scope = {
    ...f.prep.scope,
    snapshotId: "11111111-1111-4444-8888-111111111111",
    expiresAt: 7200000,
  };
  const base = {
    type: "restart.challenge",
    machineId,
    bootId,
    scope,
    connectionId: "22222222-2222-4444-8888-222222222222",
    attempt: "33333333-3333-4444-8888-333333333333",
    nonce: "44444444-4444-4444-8888-444444444444",
    issuedAt: 900,
    deadline: 1500,
  } as const;
  const prepare = {
    ...base,
    phase: "prepare",
    work: { ...work, service: "local-agents.agents" },
  } as const;
  const observe = { ...base, phase: "observe", observedBootId: nextBoot } as const;
  const source = {
    stateDir: f.prep.stateDir,
    cred: f.prep.cred,
    platform: f.prep.platform,
    currentBootId: nextBoot,
    now: () => 1000,
    current: () => true,
    idle: () => true,
  };
  return { ...f, source, prepare, observe };
}
