import {
  chmodSync,
  copyFileSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICE_DEFAULT_STATE_PATH } from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConsentStore } from "../src/consent/consent-store.js";
import { outsideWithdrawal } from "../src/exec/operation-worker.js";
import { operationsPath, readOperations, updateOperations } from "../src/operations.js";
import {
  type Credential,
  type CredentialPin,
  capybaraHome,
  credentialPath,
  deviceDir,
  deviceWorkspace,
  GENERATION_POINTER,
  generationPath,
  isCurrentCredential,
  OLD_FORMAT_FILES,
  pinCredential,
  publishGeneration,
  readCredential,
  removeOldFormatFiles,
  samePin,
  selectCredential,
  selectedGeneration,
  setFsForTest,
  stateDir,
  writeCredential,
  writePrivate,
} from "../src/state.js";

const cred: Credential = {
  url: "https://x.test",
  connectUrl: "wss://x.test/device/connect",
  credential: "cap_dev_abc",
  orgId: "o",
  deviceId: "e",
  dir: "/tmp/d",
  protocol: 10,
  reconnectGraceSeconds: 120,
  maxFrameBytes: 1_000_000,
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "device-state-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("state", () => {
  it("the state lives in ~/.capybara/device; devices and workspaces beside it", () => {
    expect(capybaraHome("/h")).toBe("/h/.capybara");
    expect(stateDir("/h")).toBe("/h/.capybara/device");
    // the kernel refuses approvals under the SDK's copy of this default
    expect(stateDir("/h")).toBe(join("/h", DEVICE_DEFAULT_STATE_PATH.slice(2)));
    expect(deviceDir(stateDir("/h"), "d1")).toBe("/h/.capybara/devices/d1");
    expect(deviceWorkspace(stateDir("/h"), "d1")).toBe("/h/.capybara/workspace/d1");
  });

  it("a credential of an older protocol is not current", () => {
    expect(isCurrentCredential(cred)).toBe(true);
    const { protocol: _p, ...old } = cred;
    expect(isCurrentCredential(old)).toBe(false);
    expect(isCurrentCredential({ ...cred, protocol: 6 })).toBe(false);
  });

  it("removes only the old-format files it names", () => {
    for (const name of OLD_FORMAT_FILES) writeFileSync(join(dir, name), "{}");
    writeFileSync(join(dir, "ceiling.json"), "{}");
    expect(removeOldFormatFiles(dir).sort()).toEqual([...OLD_FORMAT_FILES].sort());
    expect(readdirSync(dir)).toEqual(["ceiling.json"]);
    expect(removeOldFormatFiles(dir)).toEqual([]);
  });

  it("writes the credential 0600 and reads it back", () => {
    writeCredential(dir, cred);
    expect(statSync(credentialPath(dir)).mode & 0o777).toBe(0o600);
    expect(readCredential(dir)).toEqual(cred);
  });

  it("keeps the device and organization names when present and refuses names that are not strings", () => {
    writeCredential(dir, { ...cred, deviceName: "Laptop", orgName: "Acme" });
    expect(readCredential(dir)).toMatchObject({ deviceName: "Laptop", orgName: "Acme" });
    writeCredential(dir, { ...cred, deviceName: 7 } as unknown as Credential);
    expect(() => readCredential(dir)).toThrow(/deviceName must be a string/);
    writeCredential(dir, { ...cred, orgName: null } as unknown as Credential);
    expect(() => readCredential(dir)).toThrow(/orgName must be a string/);
  });

  it("writes 0600 under umask 0 and replaces a stale tmp file", () => {
    const old = process.umask(0);
    try {
      writeFileSync(`${credentialPath(dir)}.${process.pid}.tmp`, "stale", { mode: 0o666 });
      writeCredential(dir, cred);
      expect(statSync(credentialPath(dir)).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir)).toEqual(["credential.json"]);
    } finally {
      process.umask(old);
    }
  });

  it("defaults reconnectGraceSeconds to 120 and validates it", () => {
    const { reconnectGraceSeconds: _g, ...rest } = cred;
    writeFileSync(credentialPath(dir), JSON.stringify(rest), { mode: 0o600 });
    expect(readCredential(dir)?.reconnectGraceSeconds).toBe(120);
    writeFileSync(credentialPath(dir), JSON.stringify({ ...cred, reconnectGraceSeconds: 0 }), {
      mode: 0o600,
    });
    expect(() => readCredential(dir)).toThrow(/positive integer/);
  });

  it("defaults maxFrameBytes to 16 MiB and validates it", () => {
    const { maxFrameBytes: _m, ...rest } = cred;
    writeFileSync(credentialPath(dir), JSON.stringify(rest), { mode: 0o600 });
    expect(readCredential(dir)?.maxFrameBytes).toBe(16_777_216);
    writeCredential(dir, cred);
    expect(readCredential(dir)?.maxFrameBytes).toBe(1_000_000);
    writeFileSync(credentialPath(dir), JSON.stringify({ ...cred, maxFrameBytes: "big" }), {
      mode: 0o600,
    });
    expect(() => readCredential(dir)).toThrow(/maxFrameBytes must be a positive integer/);
  });

  it("names the file when the JSON is invalid", () => {
    writeFileSync(credentialPath(dir), "{nope", { mode: 0o600 });
    expect(() => readCredential(dir)).toThrow(/credential\.json is not valid JSON/);
  });

  it("refuses a credential file readable by others", () => {
    writeCredential(dir, cred);
    chmodSync(credentialPath(dir), 0o644);
    expect(() => readCredential(dir)).toThrow(/readable by other users/);
  });

  it("rejects an incomplete credential file", () => {
    writeFileSync(credentialPath(dir), "{}", { mode: 0o600 });
    expect(() => readCredential(dir)).toThrow(/missing url/);
  });
});

describe("credential pin", () => {
  it("pinCredential changes when the file is replaced with identical bytes", () => {
    writeCredential(dir, cred);
    const first = pinCredential(dir) as CredentialPin;
    expect(first).toMatchObject({ deviceId: "e", deployment: "https://x.test", orgId: "o" });
    expect(samePin(first, pinCredential(dir) as CredentialPin)).toBe(true);
    copyFileSync(credentialPath(dir), `${credentialPath(dir)}.copy`);
    renameSync(`${credentialPath(dir)}.copy`, credentialPath(dir));
    const second = pinCredential(dir) as CredentialPin;
    expect(second.sha256).toBe(first.sha256);
    expect(samePin(first, second)).toBe(false);
  });

  it("selectCredential refuses a symlink, an unreadable file and reports absence", () => {
    expect(selectCredential(dir)).toEqual({ refused: "absent" });
    symlinkSync(join(dir, "elsewhere.json"), credentialPath(dir));
    expect(selectCredential(dir)).toEqual({ refused: "symlink" });
    rmSync(credentialPath(dir));
    writeFileSync(credentialPath(dir), "{nope", { mode: 0o600 });
    expect(selectCredential(dir)).toEqual({ refused: "unreadable" });
    writeCredential(dir, cred);
    expect(selectCredential(dir)).toEqual({ cred, file: credentialPath(dir) });
  });
});

describe("login generations", () => {
  const next: Credential = { ...cred, credential: "cap_dev_next" };
  /** Stages `c` as generation `g` with its own consent, as re-login does. */
  const stage = (g: string, c: Credential) => {
    const d = generationPath(dir, g);
    mkdirSync(d, { recursive: true, mode: 0o700 });
    writeCredential(d, c);
    new ConsentStore(d).initialize(false, true, c.credential);
    return d;
  };

  it("every reader selects the published generation, even with the old files present", () => {
    writeCredential(dir, cred);
    new ConsentStore(dir).initialize(true, false, cred.credential);
    const before = pinCredential(dir) as CredentialPin;
    stage("g1", next);
    // staged only: the original stays selected
    expect(readCredential(dir)).toEqual(cred);
    expect(new ConsentStore(dir).readFile()).toMatchObject({ outsideSandbox: true });
    publishGeneration(dir, "g1");
    expect(selectedGeneration(dir)).toBe("g1");
    expect(readCredential(dir)).toEqual(next);
    expect(credentialPath(dir)).toBe(join(generationPath(dir, "g1"), "credential.json"));
    expect(new ConsentStore(dir).readFile()).toMatchObject({
      outsideSandbox: false,
      hostServices: true,
    });
    expect(samePin(before, pinCredential(dir) as CredentialPin)).toBe(false);
    // the original pair is kept byte for byte
    expect(JSON.parse(readFileSync(join(dir, "credential.json"), "utf8"))).toEqual(cred);
  });

  it("an outside-sandbox command rechecks the published generation's consent", () => {
    writeCredential(dir, cred);
    new ConsentStore(dir).initialize(true, false, cred.credential);
    stage("g1", next);
    new ConsentStore(generationPath(dir, "g1")).set("outsideSandbox", true);
    publishGeneration(dir, "g1");
    const store = new ConsentStore(dir);
    const binding = store.binding("outsideSandbox") as string;
    const check = outsideWithdrawal(dir, binding);
    expect(check.file).toBe(join(generationPath(dir, "g1"), "ceiling.json"));
    // what the worker reads at execute matches the binding it was admitted under
    const { consent, withdrawals } = JSON.parse(readFileSync(check.file, "utf8"));
    expect(`${consent.epoch}.${withdrawals.outsideSandbox}`).toBe(binding);
  });

  it("a removed or damaged current generation never selects a retained predecessor", () => {
    writeCredential(dir, cred);
    stage("g1", next);
    publishGeneration(dir, "g1");
    rmSync(credentialPath(dir));
    expect(selectCredential(dir)).toEqual({ refused: "absent" });
    expect(readCredential(dir)).toBeUndefined();
    writeFileSync(join(dir, GENERATION_POINTER), "{nope", { mode: 0o600 });
    expect(selectCredential(dir)).toEqual({ refused: "unreadable" });
    writeFileSync(join(dir, GENERATION_POINTER), JSON.stringify({ generation: "../x" }), {
      mode: 0o600,
    });
    expect(selectCredential(dir)).toEqual({ refused: "unreadable" });
    rmSync(join(dir, GENERATION_POINTER));
    symlinkSync(join(dir, "elsewhere"), join(dir, GENERATION_POINTER));
    expect(selectCredential(dir)).toEqual({ refused: "unreadable" });
  });
});

describe("checked durable writes", () => {
  afterEach(() => setFsForTest(undefined));

  /** Records the path behind each descriptor the seam opens, and fsyncs by path. */
  const tracking = (failDir?: string) => {
    const paths = new Map<number, string>();
    const synced: string[] = [];
    setFsForTest({
      openSync: ((path: string, ...rest: unknown[]) => {
        const fd = (openSync as (...a: unknown[]) => number)(path, ...rest);
        paths.set(fd, String(path));
        return fd;
      }) as typeof openSync,
      fsyncSync: (fd: number) => {
        const path = paths.get(fd) ?? "";
        if (path === failDir) throw Object.assign(new Error("EIO"), { code: "EIO" });
        synced.push(path);
        fsyncSync(fd);
      },
    });
    return synced;
  };

  it("writePrivate throws when the directory sync fails", () => {
    tracking(dir);
    expect(() => writePrivate(join(dir, "owed.json"), "{}")).toThrow(/EIO/);
  });

  it("a new parent directory is synced", () => {
    const synced = tracking();
    writePrivate(join(dir, "a", "b", "owed.json"), "{}");
    expect(synced).toEqual(expect.arrayContaining([dir, join(dir, "a"), join(dir, "a", "b")]));
  });

  it("concurrent updates keep both fields", () => {
    const pin: CredentialPin = {
      deviceId: "d1",
      deployment: "https://x.test",
      orgId: "o",
      dev: 1,
      ino: 2,
      sha256: "0".repeat(64),
    };
    const file = operationsPath(dir, "d1");
    let fired = false;
    setFsForTest({
      readFileSync: ((path: unknown, ...rest: unknown[]) => {
        const text = (readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
        if (String(path) === file && !fired) {
          fired = true;
          // another process's update lands between this reader's read and its write
          updateOperations(dir, "d1", (r) => ({
            ...(r ?? { revision: 0 }),
            logout: { id: "l1", pin, phase: "pending" },
          }));
        }
        return text;
      }) as typeof readFileSync,
    });
    updateOperations(dir, "d1", (r) => ({ ...(r ?? { revision: 0 }) }));
    fired = false;
    const after = updateOperations(dir, "d1", (r) => ({
      ...(r ?? { revision: 0 }),
      run: { id: "r1", pid: 1, bootId: "b", startedAt: "t", state: "running" },
    }));
    expect(after.logout?.phase).toBe("pending");
    expect(after.run?.state).toBe("running");
    const read = readOperations(dir, "d1");
    expect(read).toMatchObject({ logout: { phase: "pending" }, run: { state: "running" } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
