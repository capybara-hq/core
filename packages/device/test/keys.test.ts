import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  keyFingerprint,
  machineConsentSubject,
  type SandboxOperationRef,
  signingKeySubject,
} from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { keysCommand } from "../src/commands/keys.js";
import { type LoginDeps, login } from "../src/commands/login.js";
import { logout } from "../src/commands/logout.js";
import { connectionDir } from "../src/connections.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { KeyStore } from "../src/keys/key-store.js";
import { ReplayStore } from "../src/keys/replay-store.js";
import { Revocations } from "../src/keys/revocations.js";
import { SignedStore } from "../src/keys/signed-store.js";
import { readCredential, writeCredential } from "../src/state.js";
import {
  createFakeAppKey,
  createFakePasskey,
  DEVICE,
  delegation,
  type Machine,
  machine,
  ORG,
  ORIGIN,
  RP_ID,
  rules,
  statement,
  T0,
} from "./helpers/signing.js";

let m: Machine | undefined;
const dirs: string[] = [];
afterEach(() => {
  m?.cleanup();
  m = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const keyAdd = (k: { key: import("@capybara-hq/plugin-sdk").PinnedKey }) => {
  const { signCount: _c, ...subject } = k.key;
  return signingKeySubject(subject);
};

describe("keys on the machine", () => {
  it("key.add signed by a pinned key pins; signed by an unknown key refused", async () => {
    m = await machine();
    const phone = await createFakeAppKey({ clientName: "Phone" });
    const stranger = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN });
    const forged = await stranger.sign(statement("key-add", keyAdd(phone), "device", T0));
    expect(await m.signatures.applySigned({ type: "record", approval: forged })).toEqual({
      applied: false,
      reason: "unknown_key",
    });
    expect(m.signatures.keys.keys().map((k) => k.keyId)).toEqual([m.passkey.key.keyId]);
    const revision = m.signatures.keys.revision();
    const add = await m.passkey.sign(statement("key-add", keyAdd(phone), "device", T0));
    expect(await m.signatures.applySigned({ type: "record", approval: add })).toEqual({
      applied: true,
    });
    expect(m.signatures.keys.keys().map((k) => k.keyId)).toEqual([
      m.passkey.key.keyId,
      phone.key.keyId,
    ]);
    // the revision moves within the same enrollment (the hello and the keys event report it)
    expect(m.signatures.keys.revision()).toEqual({
      epoch: revision.epoch,
      revision: revision.revision + 1,
    });
    // the new key signs from now on
    const dir = await phone.sign(statement("directory", "/srv/p", "conversation", T0));
    expect(
      (await m.signatures.admitWidening({}, rules({ writeRoots: ["/srv/p"], approvals: [dir] })))
        .ok,
    ).toBe(true);
  });

  it("key-add replayed after key-remove is refused", async () => {
    m = await machine();
    const phone = await createFakeAppKey({ clientName: "Phone" });
    const add = await m.passkey.sign(statement("key-add", keyAdd(phone), "device", T0));
    await m.signatures.applySigned({ type: "record", approval: add });
    m.clock.now = T0 + 1000;
    const remove = await m.passkey.sign(
      statement("key-remove", phone.key.keyId, "device", m.clock.now),
    );
    expect(await m.signatures.applySigned({ type: "record", approval: remove })).toEqual({
      applied: true,
    });
    expect(m.signatures.keys.keys().map((k) => k.keyId)).toEqual([m.passkey.key.keyId]);
    // the captured key-add is sent again: refused, and the key stays unpinned
    expect((await m.signatures.applySigned({ type: "record", approval: add })).applied).toBe(false);
    // even a fresh-nonce key-add issued before the removal is refused as revoked
    const older = await m.passkey.sign(statement("key-add", keyAdd(phone), "device", T0 + 500));
    expect(await m.signatures.applySigned({ type: "record", approval: older })).toMatchObject({
      applied: false,
    });
    expect(m.signatures.keys.keys().map((k) => k.keyId)).toEqual([m.passkey.key.keyId]);
  });

  it("key removal revokes its delegations", async () => {
    m = await machine();
    const phone = await createFakeAppKey({ clientName: "Phone" });
    await m.signatures.applySigned({
      type: "record",
      approval: await m.passkey.sign(statement("key-add", keyAdd(phone), "device", T0)),
    });
    const d = await phone.sign(delegation({ kinds: ["private-host"], hosts: ["db.lan:5432"] }, T0));
    expect(await m.signatures.applySigned({ type: "remember", approval: d })).toEqual({
      applied: true,
    });
    const r = rules({ privateHosts: ["db.lan:5432"], approvals: [d] });
    const verdict = await m.signatures.admitWidening({ operationId: "op-d" }, r);
    expect(verdict).toMatchObject({ ok: true, admitted: [{ via: "delegation" }] });
    const ref: SandboxOperationRef = { operationId: "op-d", admitBeforeMs: T0 + 5000 };
    m.signatures.track(ref, verdict.ok ? verdict.admitted : []);
    const stopped: SandboxOperationRef[] = [];
    m.signatures.onRevokedOperations((refs) => stopped.push(...refs));
    // removed on the machine (another process): the running program follows the file
    const watch = m.signatures.watchKeys({ pollMs: 20 });
    try {
      const fp = await keyFingerprint(phone.key.publicKeySpki);
      const out: string[] = [];
      expect(
        await keysCommand(
          { command: "keys", action: "remove", fingerprint: fp },
          {
            conn: { stateDir: m.dir, url: ORIGIN, deviceId: DEVICE },
            out: (l) => out.push(l),
            err: (l) => out.push(l),
            login: { machineDir: m.dir, home: m.dir },
            now: () => T0 + 1000,
          },
        ),
      ).toBe(0);
      // the running command it admitted is stopped at once
      await expect.poll(() => stopped).toEqual([ref]);
    } finally {
      watch.close();
    }
    expect(m.signatures.signed.read().verified).toHaveLength(0);
    // and the delegation admits nothing more
    expect(await m.signatures.admitWidening({ operationId: "op-e" }, r)).toMatchObject({
      ok: false,
      reason: "unknown_key",
    });
    expect(m.logged().find((e) => e.op === "keys")).toMatchObject({ signedBy: "machine" });
  });

  it("a signed key removal stops what the key's delegations admitted", async () => {
    m = await machine();
    const phone = await createFakeAppKey();
    await m.signatures.applySigned({
      type: "record",
      approval: await m.passkey.sign(statement("key-add", keyAdd(phone), "device", T0)),
    });
    const d = await phone.sign(delegation({ kinds: ["outside-sandbox"] }, T0));
    const exec = { command: "ls", timeoutMs: 1000 };
    const verdict = await m.signatures.admitWidening(
      { operationId: "o", exec },
      rules({ outsideSandbox: true, approvals: [d] }),
    );
    const ref = { operationId: "o", admitBeforeMs: T0 + 1 };
    m.signatures.track(ref, verdict.ok ? verdict.admitted : []);
    const stopped: SandboxOperationRef[] = [];
    m.signatures.onRevokedOperations((refs) => stopped.push(...refs));
    m.clock.now = T0 + 1000;
    await m.signatures.applySigned({
      type: "record",
      approval: await m.passkey.sign(statement("key-remove", phone.key.keyId, "device", T0 + 1000)),
    });
    expect(stopped).toEqual([ref]);
    expect(m.signatures.signed.read().verified).toHaveLength(0);
  });
});

describe("retired keys", () => {
  it("a removed key keeps the remembered approvals it signed before, and nothing else", async () => {
    m = await machine();
    const phone = await createFakeAppKey({ clientName: "Phone" });
    await m.signatures.applySigned({
      type: "record",
      approval: await m.passkey.sign(statement("key-add", keyAdd(phone), "device", T0)),
    });
    const host = await phone.sign(statement("private-host", "db.lan:5432", "device", T0));
    const dir = await phone.sign(statement("directory", "/srv/app", "conversation", T0));
    const project = await phone.sign(statement("directory", "/srv/proj", "device", T0));
    const d = await phone.sign(
      delegation({ kinds: ["private-host"], hosts: ["cache.lan:6379"] }, T0),
    );
    const exec = { command: "ls", timeoutMs: 1000 };
    const { outsideSandboxSubject } = await import("@capybara-hq/plugin-sdk");
    const call = await phone.sign(
      statement("outside-sandbox", await outsideSandboxSubject(exec), "call", T0),
    );
    expect(await m.signatures.applySigned({ type: "record", approval: project })).toEqual({
      applied: true,
    });
    const remembered = rules({
      writeRoots: ["/srv/app", "/srv/proj"],
      privateHosts: ["db.lan:5432"],
      approvals: [host, dir],
    });
    expect((await m.signatures.admitWidening({ operationId: "a" }, remembered)).ok).toBe(true);
    // the phone is lost: removed on another client with a signed key-remove
    m.clock.now = T0 + 1000;
    await m.signatures.applySigned({
      type: "record",
      approval: await m.passkey.sign(statement("key-remove", phone.key.keyId, "device", T0 + 1000)),
    });
    expect(m.signatures.keys.keys().map((k) => k.keyId)).toEqual([m.passkey.key.keyId]);
    expect(m.signatures.keys.retired()).toMatchObject([
      { key: { keyId: phone.key.keyId }, removedAt: T0 + 1000 },
    ]);
    // what it approved earlier stays: the private host, the directory, the recorded project
    expect(await m.signatures.admitWidening({ operationId: "b" }, remembered)).toMatchObject({
      ok: true,
      admitted: [
        { kind: "directory", via: "approval", keyId: phone.key.keyId },
        { kind: "directory", via: "recorded", keyId: phone.key.keyId },
        { kind: "private-host", via: "approval", keyId: phone.key.keyId },
      ],
    });
    // its delegation and a call it signed before do not
    expect(
      await m.signatures.admitWidening(
        { operationId: "c" },
        rules({ privateHosts: ["cache.lan:6379"], approvals: [d] }),
      ),
    ).toMatchObject({ ok: false, reason: "unknown_key" });
    expect(
      await m.signatures.admitWidening(
        { operationId: "d", exec },
        rules({ outsideSandbox: true, approvals: [call] }),
      ),
    ).toMatchObject({ ok: false, reason: "unknown_key" });
    // nothing it signed after its removal verifies, remembered or not
    const late = await phone.sign(statement("private-host", "db2.lan:5432", "device", T0 + 2000));
    m.clock.now = T0 + 2000;
    expect(
      await m.signatures.admitWidening(
        { operationId: "e" },
        rules({ privateHosts: ["db2.lan:5432"], approvals: [late] }),
      ),
    ).toMatchObject({ ok: false, reason: "unknown_key" });
    // a revocation of the remembered approval still refuses it
    const { statementDigestId } = await import("@capybara-hq/plugin-sdk");
    await m.signatures.applySigned({
      type: "revocations",
      digests: [await statementDigestId(host.statement)],
    });
    expect(
      await m.signatures.admitWidening(
        { operationId: "f" },
        rules({ privateHosts: ["db.lan:5432"], approvals: [host] }),
      ),
      // refused: the revocation also forgets the remembered verification, so the retired key no
      // longer verifies it at all
    ).toMatchObject({ ok: false, reason: "unknown_key" });
  });

  it("keys remove on the machine retires the key; a new enrollment drops retired keys", async () => {
    m = await machine();
    const phone = await createFakeAppKey({ clientName: "Phone" });
    await m.signatures.applySigned({
      type: "record",
      approval: await m.passkey.sign(statement("key-add", keyAdd(phone), "device", T0)),
    });
    const host = await phone.sign(statement("private-host", "db.lan:5432", "device", T0));
    const r = rules({ privateHosts: ["db.lan:5432"], approvals: [host] });
    // remembered: the machine verified it while the key was pinned
    expect((await m.signatures.admitWidening({ operationId: "first" }, r)).ok).toBe(true);
    expect(
      await keysCommand(
        {
          command: "keys",
          action: "remove",
          fingerprint: await keyFingerprint(phone.key.publicKeySpki),
        },
        {
          conn: { stateDir: m.dir, url: ORIGIN, deviceId: DEVICE },
          out: () => {},
          err: () => {},
          login: { machineDir: m.dir, home: m.dir },
          now: () => T0 + 1000,
        },
      ),
    ).toBe(0);
    expect((await m.signatures.admitWidening({ operationId: "a" }, r)).ok).toBe(true);
    // re-enrollment is a clean slate: the retired key goes with the others
    m.signatures.keys.enroll([m.passkey.key], T0 - 1000);
    expect(m.signatures.keys.retired()).toEqual([]);
    expect(await m.signatures.admitWidening({ operationId: "b" }, r)).toMatchObject({
      ok: false,
      reason: "unknown_key",
    });
  });
});

// ---------------------------------------------------------------------------------------------
// login, keys add and logout

const BASE = "https://cap.example.com";

async function linkKeys() {
  const laptop = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN, clientName: "Laptop" });
  const phone = await createFakeAppKey({ clientName: "Phone" });
  return { laptop, phone };
}

/** A deployment answering the link flow with `keys`; counts the token polls. */
function deployment(keys: unknown[]) {
  const calls: string[] = [];
  const fetch: typeof globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    calls.push(u);
    const body = u.endsWith("/authorize")
      ? {
          deviceCode: "dc",
          userCode: "ABCD-EFGH",
          verificationUri: `${BASE}/device`,
          verificationUriComplete: `${BASE}/devices/link?code=ABCD-EFGH`,
          interval: 1,
          expiresIn: 600,
        }
      : u.endsWith("/token")
        ? {
            credential: "cap_dev_secret",
            orgId: ORG,
            deviceId: DEVICE,
            connectUrl: "wss://cap.example.com/dial-in",
            reconnectGraceSeconds: 60,
            keys,
          }
        : null;
    return new Response(body === null ? "" : JSON.stringify(body), {
      status: body === null ? 204 : 200,
    });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

function loginDeps(home: string, fetch: typeof globalThis.fetch, extra: Partial<LoginDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const deps: LoginDeps = {
    machineDir: join(home, ".capybara", "device"),
    home,
    fetch,
    sleep: async () => {},
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    platform: "linux",
    hostname: "box",
    sandboxAvailable: () => ({ ok: true }),
    filesystemProblem: () => undefined,
    sysctl: () => undefined,
    ask: async (q) => {
      asked.push(q);
      return "n";
    },
    lang: "en",
    env: {},
    now: () => T0,
    ...extra,
  };
  return { deps, out, err, asked };
}

const shortHome = () => {
  const d = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : "/tmp", "dk-"));
  dirs.push(d);
  return d;
};

describe("enrollment", () => {
  it("login pins keys and prints fingerprints", async () => {
    const home = shortHome();
    const { laptop, phone } = await linkKeys();
    const { deps, out } = loginDeps(home, deployment([laptop.key, phone.key]).fetch);
    expect(await login({ command: "login", url: BASE, browser: false }, deps)).toBe(0);
    const dir = connectionDir(deps.machineDir, DEVICE);
    const pinned = new KeyStore(dir).read();
    expect(pinned?.keys.map((k) => k.keyId)).toEqual([laptop.key.keyId, phone.key.keyId]);
    expect(pinned?.enrolledAt).toBe(T0);
    for (const k of [laptop, phone])
      expect(out.join("\n")).toContain(
        `${k.key.clientName}  ${await keyFingerprint(k.key.publicKeySpki)}`,
      );
  });

  it("login again replaces the pinned keys", async () => {
    const home = shortHome();
    const first = await linkKeys();
    const one = loginDeps(home, deployment([first.laptop.key, first.phone.key]).fetch);
    await login({ command: "login", url: BASE, browser: false }, one.deps);
    const dir = connectionDir(one.deps.machineDir, DEVICE);
    const before = new KeyStore(dir).read();
    const store = new SignedStore(dir);
    expect(
      store.remember(
        [
          {
            digest: "A".repeat(43),
            keyId: first.laptop.key.keyId,
            signCount: 10,
            verifiedAt: T0,
            expiresAt: T0 + 60000,
            deferred: true,
          },
        ],
        T0,
      ),
    ).toBe(true);
    const second = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN, clientName: "New" });
    const two = loginDeps(home, deployment([second.key]).fetch, { now: () => T0 + 5000 });
    expect(await login({ command: "login", url: BASE, browser: false }, two.deps)).toBe(0);
    const after = new KeyStore(dir).read();
    expect(after?.keys.map((k) => k.keyId)).toEqual([second.key.keyId]);
    // a new enrollment: a new epoch and a later cutoff
    expect(after?.epoch).not.toBe(before?.epoch);
    expect(store.read().verified).toEqual([]);
    expect(after?.enrolledAt).toBe(T0 + 5000);
  });

  it("login leaves out a malformed key and says so", async () => {
    const home = shortHome();
    const { laptop } = await linkKeys();
    const { deps, err } = loginDeps(
      home,
      deployment([laptop.key, { ...laptop.key, keyId: "x", publicKeySpki: "AAAA" }]).fetch,
    );
    expect(await login({ command: "login", url: BASE, browser: false }, deps)).toBe(0);
    expect(new KeyStore(connectionDir(deps.machineDir, DEVICE)).keys()).toHaveLength(1);
    expect(err.join("\n")).toContain("Left out a signing key");
  });

  it("keys add asks no consent question", async () => {
    const home = shortHome();
    const { laptop } = await linkKeys();
    const first = loginDeps(home, deployment([laptop.key]).fetch);
    await login({ command: "login", url: BASE, browser: false }, first.deps);
    // the first login asked the host-services question (no consent file yet)
    expect(first.asked).toHaveLength(1);
    const fresh = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN, clientName: "Spare" });
    let probed = false;
    const again = loginDeps(home, deployment([fresh.key]).fetch, {
      sandboxAvailable: () => {
        probed = true;
        return { ok: true };
      },
      now: () => T0 + 9000,
    });
    // rewrite the consent file away: a keys add must not ask even without one
    rmSync(join(connectionDir(first.deps.machineDir, DEVICE), "consent.json"));
    const dir = connectionDir(first.deps.machineDir, DEVICE);
    expect(
      await keysCommand(
        { command: "keys", action: "add", browser: false },
        {
          conn: { stateDir: dir, url: BASE, deviceId: DEVICE },
          out: again.deps.out as (l: string) => void,
          err: again.deps.err as (l: string) => void,
          login: again.deps,
        },
      ),
    ).toBe(0);
    expect(again.asked).toEqual([]);
    expect(probed).toBe(false);
    expect(again.out.join("\n")).not.toContain("Commands from this connection run in a sandbox");
    expect(new KeyStore(dir).keys().map((k) => k.keyId)).toEqual([fresh.key.keyId]);
    expect(readCredential(dir)?.deviceId).toBe(DEVICE);
  });

  it("logout clears keys, signed consents, replay and revoked lists", async () => {
    m = await machine();
    // a signed consent and a machine-set one
    m.consent.set("hostServices", "on");
    await m.signatures.applySigned({
      type: "record",
      approval: await m.passkey.sign(
        statement(
          "machine-consent",
          machineConsentSubject({ switch: "outside-sandbox" }),
          "device",
          T0,
        ),
      ),
    });
    m.consent.allowService("agents.machine", `sha256:${"e".repeat(64)}`, "main.js");
    await m.signatures.applySigned({ type: "revocations", digests: ["A".repeat(43)] });
    writeCredential(m.dir, {
      url: BASE,
      connectUrl: "wss://x",
      credential: "c",
      orgId: ORG,
      deviceId: DEVICE,
      dir: join(m.dir, "dev"),
      reconnectGraceSeconds: 1,
      maxFrameBytes: 1024,
    });
    const out: string[] = [];
    expect(
      await logout(
        { stateDir: m.dir, deviceId: DEVICE },
        {
          out: (l) => out.push(l),
          home: m.dir,
          platform: "linux",
          fetch: deployment([]).fetch,
        },
      ),
    ).toBe(0);
    for (const f of ["keys.json", "replay.json", "revoked.json", "signed.json"])
      expect(existsSync(join(m.dir, f))).toBe(false);
    expect(new KeyStore(m.dir).keys()).toEqual([]);
    expect(new ReplayStore(m.dir).list()).toEqual([]);
    expect(new Revocations(m.dir).read().digests).toEqual([]);
    const consent = new ConsentStore(m.dir).readFile();
    // the signed answer went, the owner's own stayed
    expect(consent.outsideSandbox).toBe("off");
    expect(consent.signedBy).toBeUndefined();
    expect(consent.hostServices).toBe("on");
    expect(consent.services.map((s) => s.id)).toEqual(["agents.machine"]);
  });

  it("keys list shows client names and fingerprints", async () => {
    m = await machine();
    const out: string[] = [];
    const home = shortHome();
    writeCredential(connectionDir(join(home, ".capybara", "device"), DEVICE), {
      url: BASE,
      connectUrl: "wss://x",
      credential: "c",
      orgId: ORG,
      deviceId: DEVICE,
      dir: join(home, "dev"),
      protocol: 8,
      reconnectGraceSeconds: 1,
      maxFrameBytes: 1024,
    });
    new KeyStore(connectionDir(join(home, ".capybara", "device"), DEVICE)).enroll(
      [m.passkey.key],
      T0,
    );
    expect(
      await runCli(["keys", "list"], {
        home,
        platform: "linux",
        out: (l) => out.push(l),
        err: (l) => out.push(l),
      }),
    ).toBe(0);
    expect(out.join("\n")).toContain(
      `Laptop  ${await keyFingerprint(m.passkey.key.publicKeySpki)}`,
    );
  });
});
