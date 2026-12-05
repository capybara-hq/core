import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PolicyStore } from "../src/policy-store.js";
import {
  DEFAULT_POLICY,
  MISSING_POLICY_OWNER_CEILING,
  type Policy,
  policyLockPath,
  policyPath,
  readPolicy,
  withPolicyLock,
  writePolicy,
} from "../src/state.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "device-policy-store-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const withDomains = (allowedDomains: string[]): Policy => ({ ...DEFAULT_POLICY, allowedDomains });

describe("PolicyStore", () => {
  it("starts from the file, or the closed missing-file policy without one", () => {
    expect(new PolicyStore(dir).current().ownerCeiling).toEqual(MISSING_POLICY_OWNER_CEILING);
    writePolicy(dir, withDomains(["a.com"]));
    expect(new PolicyStore(dir).current().allowedDomains).toEqual(["a.com"]);
  });

  it("refuses a policy file in another version and hands out a new object per version only", () => {
    writeFileSync(policyPath(dir), JSON.stringify({ tier: "open" }));
    expect(() => new PolicyStore(dir)).toThrow(/capybara-device ceiling set/);
    writePolicy(dir, withDomains(["a.com"]));
    const store = new PolicyStore(dir);
    const first = store.current();
    expect(store.current()).toBe(first);
    writePolicy(dir, withDomains(["b.com"]));
    expect(store.current()).not.toBe(first);
  });

  it("re-reads policy.json when it changes, without a restart", () => {
    writePolicy(dir, withDomains(["a.com"]));
    const store = new PolicyStore(dir);
    expect(store.current().allowedDomains).toEqual(["a.com"]);
    writePolicy(dir, withDomains(["b.com"]));
    expect(store.current().allowedDomains).toEqual(["b.com"]);
  });

  it("an in-place edit with the same size is seen through its mtime", () => {
    writeFileSync(policyPath(dir), JSON.stringify({ version: 4, ...withDomains(["a.com"]) }));
    const store = new PolicyStore(dir);
    expect(store.current().allowedDomains).toEqual(["a.com"]);
    writeFileSync(policyPath(dir), JSON.stringify({ version: 4, ...withDomains(["b.com"]) }));
    const later = new Date(statSync(policyPath(dir)).mtimeMs + 5_000);
    utimesSync(policyPath(dir), later, later);
    expect(store.current().allowedDomains).toEqual(["b.com"]);
  });

  it("an invalid file is no authority: current() refuses it, never a last good policy", () => {
    writePolicy(dir, withDomains(["a.com"]));
    const store = new PolicyStore(dir);
    expect(store.current().allowedDomains).toEqual(["a.com"]);
    writeFileSync(policyPath(dir), "{nope");
    expect(() => store.current()).toThrow(/policy\.json is not valid JSON/);
    // every read refuses it until it is fixed, not only the first
    expect(() => store.current()).toThrow(/policy\.json is not valid JSON/);
    writeFileSync(policyPath(dir), JSON.stringify({ cpu: "lots" }));
    expect(() => store.current()).toThrow();
    writePolicy(dir, withDomains(["c.com"]));
    expect(store.current().allowedDomains).toEqual(["c.com"]);
  });

  it("a broken file never keeps a wider ceiling than the file now says", () => {
    writePolicy(dir, {
      ...withDomains(["a.com"]),
      ownerCeiling: { outsideSandbox: true, network: "open", projectReach: "machine" },
    });
    const store = new PolicyStore(dir);
    expect(store.current().ownerCeiling).toEqual({
      outsideSandbox: true,
      network: "open",
      projectReach: "machine",
    });
    writeFileSync(
      policyPath(dir),
      JSON.stringify({ version: 2, ownerCeiling: { fullAccess: "yes" } }),
    );
    expect(() => store.current()).toThrow();
    // a fixed file applies as written
    writePolicy(dir, {
      ...withDomains(["a.com"]),
      ownerCeiling: { outsideSandbox: false, network: "allowlist", projectReach: "workspace" },
    });
    expect(store.current().ownerCeiling).toEqual({
      outsideSandbox: false,
      network: "allowlist",
      projectReach: "workspace",
    });
  });

  it("a deleted file means the closed missing-file policy, never the open default", () => {
    writePolicy(dir, withDomains(["a.com"]));
    const store = new PolicyStore(dir);
    expect(store.current().allowedDomains).toEqual(["a.com"]);
    rmSync(policyPath(dir));
    expect(store.current().ownerCeiling).toEqual(MISSING_POLICY_OWNER_CEILING);
    expect(store.current().allowedDomains).toEqual([]);
  });

  it("uses the initial policy until the file changes", () => {
    writePolicy(dir, withDomains(["a.com"]));
    const store = new PolicyStore(dir, { initial: withDomains(["init.com"]) });
    expect(store.current().allowedDomains).toEqual(["init.com"]);
    writePolicy(dir, withDomains(["b.com"]));
    expect(store.current().allowedDomains).toEqual(["b.com"]);
  });

  it("update reads the file, writes the change, swaps the policy and keeps unknown keys", () => {
    writeFileSync(
      policyPath(dir),
      JSON.stringify({ version: 4, ...withDomains(["a.com"]), futureKey: { x: 1 } }),
    );
    const store = new PolicyStore(dir);
    const next = store.update((p) => ({ ...p, allowedDomains: [...p.allowedDomains, "b.com"] }));
    expect(next.allowedDomains).toEqual(["a.com", "b.com"]);
    expect(store.current().allowedDomains).toEqual(["a.com", "b.com"]);
    const raw = JSON.parse(readFileSync(policyPath(dir), "utf8"));
    expect(raw).toMatchObject({ allowedDomains: ["a.com", "b.com"], futureKey: { x: 1 } });
    expect(statSync(policyPath(dir)).mode & 0o777).toBe(0o600);
    expect(existsSync(policyLockPath(dir))).toBe(false);
  });

  it("update refuses to overwrite an invalid file", () => {
    writeFileSync(policyPath(dir), "{nope");
    // Without an initial policy, an invalid file fails construction (start then refuses).
    expect(() => new PolicyStore(dir)).toThrow(/policy\.json is not valid JSON/);
    const store = new PolicyStore(dir, { initial: DEFAULT_POLICY });
    expect(() => store.update((p) => p)).toThrow(/policy\.json is not valid JSON/);
    expect(readFileSync(policyPath(dir), "utf8")).toBe("{nope");
  });

  it("update sees a change another process wrote since the last read", () => {
    const store = new PolicyStore(dir);
    expect(store.current().ownerCeiling).toEqual(MISSING_POLICY_OWNER_CEILING);
    writePolicy(dir, withDomains(["other.com"]));
    store.update((p) => ({ ...p, allowedDomains: [...p.allowedDomains, "mine.com"] }));
    expect(readPolicy(dir).allowedDomains).toEqual(["other.com", "mine.com"]);
  });
});

describe("withPolicyLock", () => {
  it("holds policy.json.lock while the function runs and removes it after", () => {
    const seen = withPolicyLock(dir, () => existsSync(policyLockPath(dir)));
    expect(seen).toBe(true);
    expect(existsSync(policyLockPath(dir))).toBe(false);
  });

  it("removes the lock when the function throws", () => {
    expect(() =>
      withPolicyLock(dir, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(existsSync(policyLockPath(dir))).toBe(false);
  });

  it("waits for a held lock and gives up with an actionable error", () => {
    writeFileSync(policyLockPath(dir), "123");
    let ran = false;
    const t0 = Date.now();
    expect(() =>
      withPolicyLock(
        dir,
        () => {
          ran = true;
        },
        { waitMs: 150 },
      ),
    ).toThrow(/policy\.json\.lock.*another capybara-device/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    expect(ran).toBe(false);
    // The other holder's lock is left alone.
    expect(readFileSync(policyLockPath(dir), "utf8")).toBe("123");
  });

  it("never takes over a lock whose holder is alive, however old", () => {
    writeFileSync(policyLockPath(dir), String(process.pid));
    const lockAt = statSync(policyLockPath(dir)).mtimeMs;
    expect(() => withPolicyLock(dir, () => 0, { waitMs: 0, now: () => lockAt + 60_000 })).toThrow(
      /another capybara-device/,
    );
    expect(existsSync(policyLockPath(dir))).toBe(true);
  });

  it("takes over a lock written before the current boot even when its pid runs", () => {
    // After a reboot the old pid can name an unrelated running process.
    writeFileSync(policyLockPath(dir), String(process.pid));
    const lockAt = statSync(policyLockPath(dir)).mtimeMs;
    const opts = { now: () => lockAt + 1_000, bootTime: () => lockAt + 60_000 };
    expect(withPolicyLock(dir, () => "ran", opts)).toBe("ran");
    expect(existsSync(policyLockPath(dir))).toBe(false);
  });

  it("respects a fresh lock of a running pid written after the current boot", () => {
    writeFileSync(policyLockPath(dir), String(process.pid));
    const lockAt = statSync(policyLockPath(dir)).mtimeMs;
    const opts = { waitMs: 0, now: () => lockAt + 1_000, bootTime: () => lockAt - 60_000 };
    expect(() => withPolicyLock(dir, () => 0, opts)).toThrow(/another capybara-device/);
    expect(readFileSync(policyLockPath(dir), "utf8")).toBe(String(process.pid));
  });

  it("keeps a lock written within the boot-time margin", () => {
    writeFileSync(policyLockPath(dir), String(process.pid));
    const lockAt = statSync(policyLockPath(dir)).mtimeMs;
    const opts = { waitMs: 0, now: () => lockAt + 1_000, bootTime: () => lockAt + 1_000 };
    expect(() => withPolicyLock(dir, () => 0, opts)).toThrow(/another capybara-device/);
  });

  it("a holder whose lock was taken over leaves the new holder's lock alone", () => {
    withPolicyLock(dir, () => {
      // Another process judged this lock stale and took it over.
      rmSync(policyLockPath(dir));
      writeFileSync(policyLockPath(dir), "other");
    });
    expect(readFileSync(policyLockPath(dir), "utf8")).toBe("other");
  });

  it("serializes writers in separate processes: no update is lost", async () => {
    const script = join(dir, "writer.ts");
    const store = join(import.meta.dirname, "../src/policy-store.ts");
    writeFileSync(
      script,
      `import { PolicyStore } from ${JSON.stringify(store)};
const [, , d, who] = process.argv;
const s = new PolicyStore(d as string);
for (let i = 0; i < 15; i++) {
  s.update((p) => ({ ...p, allowedDomains: [...p.allowedDomains, \`h\${i}.\${who}.com\`] }));
}
`,
    );
    const tsx = join(import.meta.dirname, "../../../node_modules/.bin/tsx");
    const run = (who: string) =>
      new Promise<number | null>((resolve) => {
        // source condition: the workspace packages it imports (plugin-sdk) are not built in CI
        const c = spawn(tsx, ["--conditions=@capybara-hq/source", script, dir, who], {
          stdio: "inherit",
        });
        c.on("exit", (code) => resolve(code));
      });
    expect(await Promise.all(["a", "b", "c", "d"].map(run))).toEqual([0, 0, 0, 0]);
    const all = readPolicy(dir).allowedDomains;
    expect(all).toHaveLength(60);
    expect(new Set(all).size).toBe(60);
  }, 60_000);

  it("takes over a lock older than 10 s", () => {
    // A pid no process has.
    writeFileSync(policyLockPath(dir), "2147483646");
    const lockAt = statSync(policyLockPath(dir)).mtimeMs;
    expect(() => withPolicyLock(dir, () => 0, { waitMs: 0, now: () => lockAt + 9_000 })).toThrow();
    expect(withPolicyLock(dir, () => "ran", { now: () => lockAt + 10_500 })).toBe("ran");
    expect(existsSync(policyLockPath(dir))).toBe(false);
  });
});

describe("PolicyStore keepAwake", () => {
  it("keeps keepAwake through an update of another field and applies an outside change", () => {
    writePolicy(dir, { ...DEFAULT_POLICY, keepAwake: "connected" });
    const store = new PolicyStore(dir);
    store.update((p) => ({ ...p, allowedDomains: ["a.com"] }));
    expect(readPolicy(dir).keepAwake).toBe("connected");
    writePolicy(dir, { ...DEFAULT_POLICY, keepAwake: "off" });
    expect(store.current().keepAwake).toBe("off");
  });
});
