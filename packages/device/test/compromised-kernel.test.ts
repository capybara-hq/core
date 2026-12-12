import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLOCK_SKEW_MS,
  keyFingerprint,
  machineConsentSubject,
  type SandboxOperationRef,
  signingKeySubject,
  statementDigestId,
} from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { keysCommand } from "../src/commands/keys.js";
import { login } from "../src/commands/login.js";
import { outsideSandboxCommand } from "../src/commands/outside-sandbox.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { DELEGATED_OPERATIONS_MAX, VERIFICATIONS_PER_OP_MAX } from "../src/keys/admit.js";
import { readStore, storeFile } from "../src/keys/private-file.js";
import { REVOKED_UNKNOWN_MAX } from "../src/keys/revocations.js";
import { VERIFIED_MAX } from "../src/keys/signed-store.js";
import { effectiveWriteRoots } from "../src/rules/write-roots.js";
import {
  createFakeAppKey,
  createFakePasskey,
  DEVICE,
  delegation,
  type Machine,
  machine,
  ORIGIN,
  RP_ID,
  rules,
  startSubject,
  statement,
  T0,
} from "./helpers/signing.js";

/** The arguments digest of a start without arguments (`hostServiceArgsDigest([])`). */
const NO_ARGS_DIGEST = "sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";

// Round 2 of the Task 4 review (core#1556): each test models a compromised deployment, which
// sends whatever rules, approvals and signed operations it likes, and a sandboxed command that
// plants links where it may write. Each fails without its fix.

let m: Machine | undefined;
const dirs: string[] = [];
afterEach(() => {
  m?.cleanup();
  m = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A real directory tree: the workspace, the person's documents, an approved directory. */
function tree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cap-c1-")));
  dirs.push(root);
  const workspace = join(root, "workspace");
  const documents = join(root, "Documents");
  const approved = join(root, "src", "app");
  for (const d of [workspace, documents, approved]) mkdirSync(d, { recursive: true });
  return { root, workspace, documents, approved };
}

const FIXED = { denyRead: [], protectedWrite: [], home: "/nonexistent", stateDir: "/nonexistent" };
const keyAdd = (k: { key: import("@capybara-hq/plugin-sdk").PinnedKey }) => {
  const { signCount: _c, ...subject } = k.key;
  return signingKeySubject(subject);
};

describe("C1: a write root reached through a link", () => {
  it("a link a sandboxed command planted in the workspace is no signature-free root", async () => {
    const t = tree();
    m = await machine({ base: [t.workspace] });
    // the sandboxed command: ln -s ~/Documents <workspace>/l; the kernel then names <workspace>/l
    symlinkSync(t.documents, join(t.workspace, "l"));
    const r = await m.signatures.admitWidening({}, rules({ writeRoots: [join(t.workspace, "l")] }));
    expect(r).toMatchObject({ ok: false, reason: "missing", kind: "directory" });
    expect((r as { message: string }).message).toContain("reached through a link");
    // and the backend writes nowhere through it either
    expect(effectiveWriteRoots(rules({ writeRoots: [join(t.workspace, "l")] }), FIXED)).toEqual({
      roots: [],
      refused: [{ root: join(t.workspace, "l"), reason: "link" }],
    });
    // the workspace itself still needs no signature
    expect((await m.signatures.admitWidening({}, rules({ writeRoots: [t.workspace] }))).ok).toBe(
      true,
    );
  });

  it("an approved directory replaced by a link no longer admits writes", async () => {
    const t = tree();
    m = await machine({ base: [t.workspace] });
    const sub = join(t.approved, "sub");
    mkdirSync(sub);
    const a = await m.passkey.sign(statement("directory", sub, "conversation", T0));
    const r = rules({ writeRoots: [sub], approvals: [a] });
    expect((await m.signatures.admitWidening({}, r)).ok).toBe(true);
    // a command writing in the approved directory swaps it for a link to the documents
    rmSync(sub, { recursive: true });
    symlinkSync(t.documents, sub);
    expect(await m.signatures.admitWidening({}, r)).toMatchObject({ ok: false, reason: "missing" });
  });

  it("a link inside a delegation root does not reach outside the root", async () => {
    const t = tree();
    m = await machine({ base: [t.workspace] });
    const d = await m.passkey.sign(
      delegation({ kinds: ["directory"], directories: [t.approved] }, T0),
    );
    symlinkSync(t.documents, join(t.approved, "l"));
    expect(
      await m.signatures.admitWidening(
        {},
        rules({ writeRoots: [join(t.approved, "l")], approvals: [d] }),
      ),
    ).toMatchObject({ ok: false, reason: "missing", kind: "directory" });
    // a real directory inside the root is still admitted
    mkdirSync(join(t.approved, "web"));
    expect(
      (
        await m.signatures.admitWidening(
          {},
          rules({ writeRoots: [join(t.approved, "web")], approvals: [d] }),
        )
      ).ok,
    ).toBe(true);
  });
});

describe("I1: a statement dated ahead within the clock skew", () => {
  it("a machine consent dated 119 s ahead is refused after an off 30 s from now", async () => {
    m = await machine();
    const outside = machineConsentSubject({ switch: "outside-sandbox" });
    // signed now, dated 119 s ahead (the skew accepts it), captured by the deployment
    const captured = await m.passkey.sign(
      statement("machine-consent", outside, "device", T0 + 119_000),
    );
    m.clock.now = T0 + 30_000;
    m.consent.set("outsideSandbox", "off");
    m.clock.now = T0 + 31_000;
    expect(await m.signatures.applySigned({ type: "record", approval: captured })).toEqual({
      applied: false,
      reason: "revoked",
    });
    expect(m.consent.readFile().outsideSandbox).toBe("off");
  });

  it("a key-add dated 119 s ahead is refused after a key-remove 30 s from now", async () => {
    m = await machine();
    const phone = await createFakeAppKey();
    await m.signatures.applySigned({
      type: "record",
      approval: await m.passkey.sign(statement("key-add", keyAdd(phone), "device", T0)),
    });
    // a second key-add of the phone, dated 119 s ahead, captured by the deployment
    const captured = await m.passkey.sign(
      statement("key-add", keyAdd(phone), "device", T0 + 119_000),
    );
    // the owner removes the phone on the machine 30 s from now
    m.clock.now = T0 + 30_000;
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
          now: () => T0 + 30_000,
        },
      ),
    ).toBe(0);
    m.clock.now = T0 + 31_000;
    expect(await m.signatures.applySigned({ type: "record", approval: captured })).toEqual({
      applied: false,
      reason: "revoked",
    });
    expect(m.signatures.keys.keys().map((k) => k.keyId)).toEqual([m.passkey.key.keyId]);
  });
});

describe("I2: a revocation between the check and the apply", () => {
  it("an off on the machine after the verification refuses the signed consent", async () => {
    const outside = machineConsentSubject({ switch: "outside-sandbox" });
    m = await machine({
      beforeApply: () => (m as Machine).consent.set("outsideSandbox", "off"),
    });
    const a = await m.passkey.sign(statement("machine-consent", outside, "device", T0));
    expect(await m.signatures.applySigned({ type: "record", approval: a })).toEqual({
      applied: false,
      reason: "revoked",
    });
    expect(m.consent.readFile().outsideSandbox).toBe("off");
  });

  it("a never on the machine after the verification is never overridden", async () => {
    const outside = machineConsentSubject({ switch: "outside-sandbox" });
    m = await machine({
      beforeApply: () => (m as Machine).consent.set("outsideSandbox", "never"),
    });
    const a = await m.passkey.sign(statement("machine-consent", outside, "device", T0));
    expect((await m.signatures.applySigned({ type: "record", approval: a })).applied).toBe(false);
    expect(m.consent.readFile().outsideSandbox).toBe("never");
  });

  it("a re-enrollment after the verification refuses the statement", async () => {
    const outside = machineConsentSubject({ switch: "outside-sandbox" });
    m = await machine({
      beforeApply: () => {
        (m as Machine).signatures.keys.enroll([(m as Machine).passkey.key], T0 - 600_000);
      },
    });
    const a = await m.passkey.sign(statement("machine-consent", outside, "device", T0));
    expect(await m.signatures.applySigned({ type: "record", approval: a })).toEqual({
      applied: false,
      reason: "revoked",
    });
    expect(m.consent.readFile().outsideSandbox).toBe("off");
  });

  it("the combined host-services consent is one write: the switch and the approval together", async () => {
    m = await machine();
    const before = m.consent.readFile().revision;
    const a = await m.passkey.sign(
      statement(
        "machine-consent",
        machineConsentSubject({
          switch: "host-services",
          service: "agents.claude",
          digest: `sha256:${"a".repeat(64)}`,
          entry: "main.js",
          argsDigest: NO_ARGS_DIGEST,
        }),
        "device",
        T0,
      ),
    );
    expect(await m.signatures.applySigned({ type: "record", approval: a })).toEqual({
      applied: true,
    });
    const f = m.consent.readFile();
    expect(f.revision).toBe(before + 1);
    expect(f.hostServices).toBe("on");
    expect(f.services.map((x) => x.id)).toEqual(["agents.claude"]);
  });
});

describe("I3: a retired key", () => {
  it("never verifies a fresh statement backdated before its removal", async () => {
    m = await machine();
    const phone = await createFakeAppKey({ clientName: "Phone" });
    await m.signatures.applySigned({
      type: "record",
      approval: await m.passkey.sign(statement("key-add", keyAdd(phone), "device", T0)),
    });
    m.clock.now = T0 + 600_000;
    await m.signatures.applySigned({
      type: "record",
      approval: await m.passkey.sign(
        statement("key-remove", phone.key.keyId, "device", T0 + 600_000),
      ),
    });
    // whoever holds the lost phone signs a host the machine never saw, dated before the removal
    const backdated = await phone.sign(statement("private-host", "db.lan:5432", "device", T0));
    expect(
      await m.signatures.admitWidening(
        { operationId: "x" },
        rules({ privateHosts: ["db.lan:5432"], approvals: [backdated] }),
      ),
    ).toMatchObject({ ok: false, reason: "unknown_key" });
  });
});

describe("I4: host-service starts", () => {
  it("a host-service start without a valid signature is refused (dialogs: host-verify.test.ts)", async () => {
    m = await machine();
    const digest = `sha256:${"a".repeat(64)}`;
    const start = { service: "ext.agents", digest, entry: "main.js", args: [] };
    const subject = await startSubject(digest);
    // the deployment starts a host service on the person's machine with no signature at all
    expect(await m.signatures.admitHostStart(start)).toMatchObject({
      ok: false,
      reason: "missing",
      kind: "host-service",
    });
    // or with one it made up
    const stranger = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN });
    const forged = await stranger.sign(
      statement("host-service", subject, "call", T0, { service: "ext.agents" }),
    );
    expect(await m.signatures.admitHostStart({ ...start, approvals: [forged] })).toMatchObject({
      ok: false,
      reason: "unknown_key",
    });
    // or with the person's signature for other files
    const other = await m.passkey.sign(
      statement("host-service", await startSubject(`sha256:${"b".repeat(64)}`), "call", T0, {
        service: "ext.agents",
      }),
    );
    expect(await m.signatures.admitHostStart({ ...start, approvals: [other] })).toMatchObject({
      ok: false,
      reason: "missing",
    });
    const signed = await m.passkey.sign(
      statement("host-service", subject, "call", T0, { service: "ext.agents" }),
    );
    expect((await m.signatures.admitHostStart({ ...start, approvals: [signed] })).ok).toBe(true);
  });
});

describe("M1: delegated operations", () => {
  it("a re-enrollment stops what the old enrollment's delegations admitted", async () => {
    m = await machine();
    const d = await m.passkey.sign(delegation({ kinds: ["outside-sandbox"] }, T0));
    const exec = { command: "ls", timeoutMs: 1000 };
    const verdict = await m.signatures.admitWidening(
      { operationId: "o", exec },
      rules({ outsideSandbox: true, approvals: [d] }),
    );
    const ref = { operationId: "o", admitBeforeMs: T0 + 1 };
    m.signatures.track(ref, verdict.ok ? verdict.admitted : []);
    const stopped: SandboxOperationRef[] = [];
    m.signatures.onRevokedOperations((refs) => stopped.push(...refs));
    const watch = m.signatures.watchKeys({ pollMs: 20 });
    try {
      // the same key ids pinned again: a new enrollment all the same
      m.signatures.keys.enroll([m.passkey.key], T0);
      await expect.poll(() => stopped).toEqual([ref]);
    } finally {
      watch.close();
    }
  });

  it("past the cap a new delegated operation is refused, none is forgotten", async () => {
    m = await machine();
    const d = await m.passkey.sign(delegation({ kinds: ["outside-sandbox"] }, T0));
    const exec = { command: "ls", timeoutMs: 1000 };
    const admitted = [
      {
        keyId: m.passkey.key.keyId,
        kind: "outside-sandbox" as const,
        digest: "d",
        via: "delegation" as const,
      },
    ];
    for (let i = 0; i < DELEGATED_OPERATIONS_MAX; i++)
      m.signatures.track({ operationId: `old-${i}`, admitBeforeMs: T0 }, admitted);
    expect(
      await m.signatures.admitWidening(
        { operationId: "new", exec },
        rules({ outsideSandbox: true, approvals: [d] }),
      ),
    ).toMatchObject({ ok: false, reason: "missing" });
    // the first one tracked is still stopped when its key goes
    const stopped: SandboxOperationRef[] = [];
    m.signatures.onRevokedOperations((refs) => stopped.push(...refs));
    m.signatures.revokeAdmitted({ keyIds: [m.passkey.key.keyId] });
    expect(stopped).toHaveLength(DELEGATED_OPERATIONS_MAX);
  });
});

describe("M2: a re-enrollment is a clean slate for the consent", () => {
  it("what a key no longer pinned answered goes; what the owner set stays", async () => {
    m = await machine();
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
    m.consent.set("hostServices", "on");
    const other = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN });
    m.signatures.keys.enroll([other.key], T0 + 1000);
    new ConsentStore(m.dir).clearSigned((id) => id === other.key.keyId);
    const f = m.consent.readFile();
    expect(f.outsideSandbox).toBe("off");
    expect(f.signedBy).toBeUndefined();
    expect(f.hostServices).toBe("on");
  });
});

describe("M3: a revocation time that cannot be written", () => {
  it("fails the command loudly and leaves the switch off", async () => {
    m = await machine();
    m.consent.set("outsideSandbox", "on");
    // an untrusted revocations file (other users can write it)
    m.signatures.revocations.revokeSubject("switch:host-services", T0);
    chmodSync(m.signatures.revocations.file, 0o666);
    const err: string[] = [];
    expect(
      await outsideSandboxCommand(
        { command: "outside-sandbox", action: "off" },
        { stateDir: m.dir, out: () => {}, err: (l) => err.push(l) },
      ),
    ).toBe(1);
    expect(err.join("\n")).toContain("could not be recorded");
    expect(m.consent.readFile().outsideSandbox).toBe("off");
  });
});

describe("M4: a deployment flooding the checks and the lists", () => {
  it("duplicates are verified once and the verifications per operation are capped", async () => {
    m = await machine();
    const stranger = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN });
    const forged = await stranger.sign(statement("private-host", "db.lan:5432", "device", T0));
    // 70 copies of one forged approval: verified once, refused for what it is
    expect(
      await m.signatures.admitWidening(
        {},
        rules({ privateHosts: ["db.lan:5432"], approvals: Array(70).fill(forged) }),
      ),
    ).toMatchObject({ ok: false, reason: "unknown_key" });
    // more distinct verifications than the cap: refused before they all run
    const hosts = Array.from({ length: VERIFICATIONS_PER_OP_MAX + 1 }, (_, i) => `db${i}.lan:5432`);
    const approvals = await Promise.all(
      hosts.map((h) => m?.passkey.sign(statement("private-host", h, "device", T0))),
    );
    expect(
      await m.signatures.admitWidening(
        {},
        rules({ privateHosts: hosts, approvals: approvals as never }),
      ),
    ).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("revocations of statements the machine never saw cannot crowd out the known ones", async () => {
    m = await machine();
    const host = await m.passkey.sign(statement("private-host", "db.lan:5432", "device", T0));
    const r = rules({ privateHosts: ["db.lan:5432"], approvals: [host] });
    expect((await m.signatures.admitWidening({}, r)).ok).toBe(true);
    const known = await statementDigestId(host.statement);
    await m.signatures.applySigned({ type: "revocations", digests: [known] });
    const flood = (i: number) =>
      Buffer.alloc(32, 0)
        .fill(i % 256, 0, 1)
        .fill(Math.floor(i / 256), 1, 2)
        .toString("base64url");
    for (let batch = 0; batch < 8; batch++)
      await m.signatures.applySigned({
        type: "revocations",
        digests: Array.from({ length: 256 }, (_, i) => flood(batch * 256 + i)),
      });
    const digests = m.signatures.revocations.read().digests;
    expect(digests.filter((d) => d.unknown)).toHaveLength(REVOKED_UNKNOWN_MAX);
    expect(digests.find((d) => d.digest === known)).toEqual({ digest: known, until: null });
    expect(await m.signatures.admitWidening({}, r)).toMatchObject({ ok: false, reason: "revoked" });
  });

  it("a store file is parsed once per content", async () => {
    m = await machine();
    m.signatures.revocations.revokeSubject("switch:host-services", T0);
    const parse = (raw: unknown) => ({ raw });
    const file = storeFile(m.dir, "revoked.json");
    const first = readStore(file, parse);
    expect(readStore(file, parse)).toBe(first);
    m.signatures.revocations.revokeSubject("switch:outside-sandbox", T0);
    expect(readStore(file, parse)).not.toBe(first);
  });
});

describe("M5: the remembered verifications", () => {
  it("past the cap a new remembered approval is refused; a live one is never evicted", async () => {
    m = await machine();
    const live = Array.from({ length: VERIFIED_MAX }, (_, i) => ({
      digest: `d${i}`,
      keyId: m?.passkey.key.keyId as string,
      signCount: 0,
      expiresAt: null,
      verifiedAt: T0,
    }));
    expect(m.signatures.signed.remember(live, T0)).toBe(true);
    const host = await m.passkey.sign(statement("private-host", "db.lan:5432", "device", T0));
    const r = await m.signatures.admitWidening(
      {},
      rules({ privateHosts: ["db.lan:5432"], approvals: [host] }),
    );
    expect(r).toMatchObject({ ok: false, reason: "full" });
    expect((r as { message: string }).message).toMatch(
      /^approval_signature_invalid\[full kind=private-host\]: This computer has too many remembered approvals; revoke some on the device page/,
    );
    expect(m.signatures.signed.read().verified).toHaveLength(VERIFIED_MAX);
    expect(m.signatures.signed.verified("d0", m.passkey.key.keyId)).toBeDefined();
  });
});

describe("fix round 3: the enrollment bound by the keys epoch", () => {
  it("a statement signed right after a login verifies; one of the earlier enrollment never does", async () => {
    m = await machine();
    const earlier = statement("private-host", "db.lan:5432", "device", T0);
    // the person logs in again: a new enrollment (new epoch), the same passkey chosen again
    m.clock.now = T0 + 60_000;
    m.signatures.keys.enroll([m.passkey.key], m.clock.now, "epoch-2");
    // signed the same second, for the new enrollment: no dead zone after a login
    const after = await m.passkey.sign(
      statement("private-host", "db.lan:5432", "device", m.clock.now, { keysEpoch: "epoch-2" }),
    );
    expect(
      (
        await m.signatures.admitWidening(
          { operationId: "a" },
          rules({ privateHosts: ["db.lan:5432"], approvals: [after] }),
        )
      ).ok,
    ).toBe(true);
    // what the deployment kept from the earlier enrollment is refused, whatever its date (signed
    // last here, so its sign count is the highest: the epoch alone refuses it)
    const before = await m.passkey.sign(earlier);
    const r = await m.signatures.admitWidening(
      { operationId: "b" },
      rules({ privateHosts: ["db.lan:5432"], approvals: [before] }),
    );
    expect(r).toMatchObject({ ok: false, reason: "revoked" });
    expect((r as { message: string }).message).toContain("earlier enrollment");
  });

  it("a recorded project directory of the earlier enrollment no longer admits writes", async () => {
    m = await machine();
    const project = await m.passkey.sign(statement("directory", "/srv/proj", "device", T0));
    expect(await m.signatures.applySigned({ type: "record", approval: project })).toEqual({
      applied: true,
    });
    const r = rules({ writeRoots: ["/srv/proj"] });
    expect((await m.signatures.admitWidening({}, r)).ok).toBe(true);
    m.signatures.keys.enroll([m.passkey.key], T0 + 1000, "epoch-2");
    // refused as revoked, saying why, so the person signs it again
    const refused = await m.signatures.admitWidening({}, r);
    expect(refused).toMatchObject({ ok: false, reason: "revoked", kind: "directory" });
    expect((refused as { message: string }).message).toContain(
      "signed before this computer was logged in again; sign it again",
    );
  });

  it("a revocation of the subject keeps its short margin, and says to try again shortly", async () => {
    m = await machine();
    m.consent.set("outsideSandbox", "on");
    const host = await m.passkey.sign(
      statement("private-host", "db.lan:5432", "device", T0 + 60_000),
    );
    // the owner removed this remembered host on the machine a minute before it was signed
    m.signatures.revocations.revokeSubject("private-host:db.lan:5432", T0);
    m.clock.now = T0 + 60_000;
    const r = await m.signatures.admitWidening(
      {},
      rules({ privateHosts: ["db.lan:5432"], approvals: [host] }),
    );
    expect(r).toMatchObject({ ok: false, reason: "revoked" });
    expect((r as { message: string }).message).toContain("try again in a couple of minutes");
  });
});

describe("fix round 4", () => {
  it("a re-login takes back every signed consent, even the same key's; local switches stay", async () => {
    const home = realpathSync(mkdtempSync(join("/tmp", "dk4-")));
    dirs.push(home);
    const passkey = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN, clientName: "Laptop" });
    const fetch = (async (url: string | URL) => {
      const u = String(url);
      const body = u.endsWith("/authorize")
        ? {
            deviceCode: "dc",
            userCode: "ABCD-EFGH",
            verificationUri: `${ORIGIN}/device`,
            verificationUriComplete: `${ORIGIN}/devices/link?code=ABCD-EFGH`,
            interval: 1,
            expiresIn: 600,
          }
        : {
            credential: "cap_dev_secret",
            orgId: "org-1",
            deviceId: DEVICE,
            connectUrl: "wss://cap.example.com/dial-in",
            reconnectGraceSeconds: 60,
            keys: [passkey.key],
          };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const deps = {
      machineDir: join(home, ".capybara", "device"),
      home,
      fetch,
      sleep: async () => {},
      out: () => {},
      err: () => {},
      platform: "linux" as const,
      hostname: "box",
      sandboxAvailable: () => ({ ok: true }) as const,
      filesystemProblem: () => undefined,
      sysctl: () => undefined,
      ask: async () => "n",
      lang: "en" as const,
      env: {},
    };
    expect(await login({ command: "login", url: ORIGIN, browser: false }, deps)).toBe(0);
    const dir = join(deps.machineDir, "connections", DEVICE);
    const signer = {
      keyId: passkey.key.keyId,
      clientName: "Laptop",
      fingerprint: await keyFingerprint(passkey.key.publicKeySpki),
    };
    const consent = new ConsentStore(dir);
    // answered by the pinned key (signed statements) and by the owner on the machine
    consent.set("outsideSandbox", "on", signer);
    consent.allowServiceWithSwitch("agents.claude", `sha256:${"a".repeat(64)}`, "main.js", signer);
    consent.allowService("agents.local", `sha256:${"b".repeat(64)}`, "main.js");
    // the same passkey is chosen again on the link page: a new enrollment all the same
    expect(await login({ command: "login", url: ORIGIN, browser: false }, deps)).toBe(0);
    const f = consent.readFile();
    expect(f.outsideSandbox).toBe("off");
    expect(f.hostServices).toBe("off");
    expect(f.signedBy).toBeUndefined();
    expect(f.services.map((x) => x.id)).toEqual(["agents.local"]);
    // a switch the owner set on the machine stays across a re-login
    consent.set("hostServices", "on");
    expect(await login({ command: "login", url: ORIGIN, browser: false }, deps)).toBe(0);
    expect(consent.readFile().hostServices).toBe("on");
  });

  it("a project directory of an earlier enrollment is refused as revoked after a re-login", async () => {
    m = await machine();
    const project = await m.passkey.sign(statement("directory", "/srv/proj", "device", T0));
    await m.signatures.applySigned({ type: "record", approval: project });
    // what login does: a new epoch, the remembered state started afresh
    m.signatures.keys.enroll([m.passkey.key], T0 + 1000, "epoch-2");
    m.signatures.signed.startEnrollment();
    expect(m.signatures.signed.read().directories).toEqual([]);
    const r = await m.signatures.admitWidening({}, rules({ writeRoots: ["/srv/proj"] }));
    expect(r).toMatchObject({ ok: false, reason: "revoked", kind: "directory" });
    expect((r as { message: string }).message).toContain(
      "signed before this computer was logged in again; sign it again",
    );
  });

  it("a recorded directory revoked between the check and the commit is refused", async () => {
    let digest = "";
    m = await machine({
      beforeApply: () =>
        (m as Machine).signatures.revocations.revokeDigests([{ digest, until: null }], T0),
    });
    const project = await m.passkey.sign(statement("directory", "/srv/proj", "device", T0));
    digest = await statementDigestId(project.statement);
    // the record is applied with the hook still harmless (no digest revoked yet by then)
    const hook = digest;
    digest = "A".repeat(43);
    expect(await m.signatures.applySigned({ type: "record", approval: project })).toEqual({
      applied: true,
    });
    digest = hook;
    expect(
      await m.signatures.admitWidening({}, rules({ writeRoots: ["/srv/proj"] })),
    ).toMatchObject({ ok: false, reason: "revoked", kind: "directory" });
  });

  it("revoking remembered approvals on the device page frees room for new ones", async () => {
    m = await machine();
    const host = await m.passkey.sign(statement("private-host", "db.lan:5432", "device", T0));
    expect(
      (
        await m.signatures.admitWidening(
          {},
          rules({ privateHosts: ["db.lan:5432"], approvals: [host] }),
        )
      ).ok,
    ).toBe(true);
    const filler = Array.from({ length: VERIFIED_MAX - 1 }, (_, i) => ({
      digest: `d${i}`,
      keyId: m?.passkey.key.keyId as string,
      signCount: 0,
      expiresAt: null,
      verifiedAt: T0,
    }));
    expect(m.signatures.signed.remember(filler, T0)).toBe(true);
    const next = await m.passkey.sign(statement("private-host", "db2.lan:5432", "device", T0));
    const r = rules({ privateHosts: ["db2.lan:5432"], approvals: [next] });
    expect(await m.signatures.admitWidening({}, r)).toMatchObject({ ok: false, reason: "full" });
    // the person revokes the first host on the device page: the kernel owes the revocation
    await m.signatures.applySigned({
      type: "revocations",
      digests: [await statementDigestId(host.statement)],
    });
    expect((await m.signatures.admitWidening({}, r)).ok).toBe(true);
  });

  it("the machine's own check skips an approval revoked within the margin and uses the next", async () => {
    m = await machine();
    // the owner removed this host on the machine; a statement dated within the skew after it
    // (signed before the removal, dated ahead) and a fresh one signed well after it
    m.signatures.revocations.revokeSubject("private-host:db.lan:5432", T0);
    const ahead = await m.passkey.sign(
      statement("private-host", "db.lan:5432", "conversation", T0 + 60_000),
    );
    m.clock.now = T0 + CLOCK_SKEW_MS + 2000;
    const fresh = await m.passkey.sign(
      statement("private-host", "db.lan:5432", "conversation", m.clock.now),
    );
    const r = await m.signatures.admitWidening(
      { operationId: "o" },
      rules({ privateHosts: ["db.lan:5432"], approvals: [ahead, fresh] }),
    );
    // the verifier refuses the first itself, so the operation is admitted by the second; were
    // the margin only in the machine's later recheck, the first would be chosen and then refused
    expect(r).toMatchObject({
      ok: true,
      admitted: [{ kind: "private-host", digest: await statementDigestId(fresh.statement) }],
    });
  });
});
