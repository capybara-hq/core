import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// The one cross-package import of the SDK's tests: the fake authenticator lives in
// @capybara-hq/testing, which the SDK may not depend on (it depends on no @capybara-hq/* package),
// so the tests import its source file directly.
import { createFakeAppKey, createFakePasskey } from "../../testing/src/fake-authenticator.js";
import {
  canonicalStatement,
  type DelegationBody,
  delegationAdmits,
  delegationSubject,
  keyFingerprint,
  machineConsentSubject,
  OUTSIDE_SANDBOX_BACKGROUND_FIELDS,
  OUTSIDE_SANDBOX_EXEC_FIELDS,
  outsideSandboxSubject,
  type PinnedKey,
  parseMachineConsentSubject,
  SandboxScopeDeniedError,
  type SignedApproval,
  type SignedStatement,
  scopeIssue,
  signedApprovalRefusalMessage,
  signedApprovalRefusalOf,
  statementDigest,
  verifySignedApproval,
} from "../src/index.js";

/** The arguments digest of a start without arguments (`hostServiceArgsDigest([])`). */
const NO_ARGS_DIGEST = "sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";

/*
 * Signed statements (device model simplification §5.4): the canonical form and its digest, the
 * subjects, delegations, the machine's refusal head, and the checked-in vectors.
 */

const statement: SignedStatement = {
  v: 1,
  origin: "https://capy.example.com",
  orgId: "org-1",
  deviceId: "dev-1",
  keysEpoch: "epoch-1",
  kind: "directory",
  subject: "/Users/ann/src/app",
  lifetime: "conversation",
  conversationId: "conv-1",
  issuedAt: 1_800_000_000_000,
  expiresAt: 1_800_086_400_000,
  nonce: "AAAAAAAAAAAAAAAAAAAAAA",
};

describe("canonical statements", () => {
  it("sorts keys and throws on floats and unknown fields", async () => {
    const c = canonicalStatement(statement);
    expect(c.startsWith('{"conversationId":"conv-1","deviceId":"dev-1"')).toBe(true);
    expect(canonicalStatement({ ...statement })).toBe(c);
    expect(() => canonicalStatement({ ...statement, issuedAt: 1.5 })).toThrow(TypeError);
    expect(() =>
      canonicalStatement({ ...statement, extra: 1 } as unknown as SignedStatement),
    ).toThrow(TypeError);
    const digest = await statementDigest(statement);
    expect(digest).toBeInstanceOf(Uint8Array);
    expect(digest.length).toBe(32);
  });

  it("scopeIssue bounds a scope", () => {
    expect(scopeIssue({ modes: ["ask"], n: 3 })).toBeNull();
    expect(scopeIssue({ ratio: 0.5 })).toMatch(/integer/);
    expect(scopeIssue({ big: "x".repeat(4096) })).toMatch(/4096/);
    expect(scopeIssue(undefined as never)).not.toBeNull();
  });

  it("keyFingerprint is four groups of four hex characters", async () => {
    const auth = await createFakeAppKey();
    const fp = await keyFingerprint(auth.key.publicKeySpki);
    expect(fp).toMatch(/^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/);
    expect(await keyFingerprint(auth.key.publicKeySpki)).toBe(fp);
  });
});

describe("subjects", () => {
  it("subject covers env", async () => {
    const exec = { command: "make", cwd: "/w", env: { PATH: "/bin" }, timeoutMs: 60_000 };
    const a = await outsideSandboxSubject(exec);
    const b = await outsideSandboxSubject({ ...exec, env: { PATH: "/usr/bin" } });
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(await outsideSandboxSubject({ ...exec })).toBe(a);
  });

  it("subject binds the timeout and a background start's output path and retention", async () => {
    const exec = { command: "make", cwd: "/w", env: { PATH: "/bin" }, timeoutMs: 60_000 };
    const a = await outsideSandboxSubject(exec);
    expect(await outsideSandboxSubject({ ...exec, timeoutMs: 3_600_000 })).not.toBe(a);
    const background = { outputPath: "/w/.out/task.log", retainUntilMs: 1_800_000_000_000 };
    const bg = await outsideSandboxSubject({ ...exec, background });
    expect(bg).not.toBe(a);
    // a compromised kernel redirecting the output (outside the sandbox the artifact root is /)
    expect(
      await outsideSandboxSubject({
        ...exec,
        background: { ...background, outputPath: "/Users/ann/.zshrc" },
      }),
    ).not.toBe(bg);
    expect(
      await outsideSandboxSubject({ ...exec, background: { ...background, retainUntilMs: 1 } }),
    ).not.toBe(bg);
    // every exec field is classified; the bound ones are the effect fields
    expect(Object.entries(OUTSIDE_SANDBOX_EXEC_FIELDS).filter(([, v]) => v === "bound")).toEqual([
      ["command", "bound"],
      ["cwd", "bound"],
      ["env", "bound"],
      ["timeoutMs", "bound"],
      ["background", "bound"],
    ]);
    expect(OUTSIDE_SANDBOX_BACKGROUND_FIELDS).toEqual({
      outputPath: "bound",
      retainUntilMs: "bound",
      taskId: "unbound",
    });
  });

  it("machine-consent subjects are canonical", () => {
    const shapes = [
      { switch: "outside-sandbox" },
      {
        switch: "host-services",
        service: "local-agents.cli",
        digest: `sha256:${"a".repeat(64)}`,
        entry: "main.js",
        argsDigest: NO_ARGS_DIGEST,
      },
      {
        service: "local-agents.cli",
        digest: `sha256:${"b".repeat(64)}`,
        entry: "main.js",
        argsDigest: NO_ARGS_DIGEST,
      },
    ] as const;
    for (const s of shapes) {
      const subject = machineConsentSubject(s);
      expect(parseMachineConsentSubject(subject)).toEqual(s);
    }
    expect(() => machineConsentSubject({ switch: "outside-sandbox", extra: 1 } as never)).toThrow(
      TypeError,
    );
    expect(() => parseMachineConsentSubject('{"switch":"outside-sandbox","x":1}')).toThrow(
      TypeError,
    );
    // not canonical: keys out of order
    expect(() =>
      parseMachineConsentSubject(
        `{"service":"local-agents.cli","digest":"sha256:${"b".repeat(64)}","entry":"main.js"}`,
      ),
    ).toThrow(TypeError);
  });
});

describe("delegations", () => {
  const body: DelegationBody = {
    deviceId: "dev-1",
    kinds: ["directory", "private-host", "host-service"],
    directories: ["/a/b"],
    hosts: ["nas.local"],
    services: ["local-agents.cli"],
    conversationId: "conv-1",
    notBefore: 1000,
    expiresAt: 5000,
  };

  it("rejects noncanonical IPv6 in a delegation before signing", () => {
    expect(() => delegationSubject({ ...body, hosts: ["[FD00::A]:5432"] })).toThrow();
    expect(() => delegationSubject({ ...body, hosts: ["[fd00::a]:5432"] })).not.toThrow();
  });

  it("a list needs its kind", () => {
    expect(() => delegationSubject(body)).not.toThrow();
    for (const [kind, list] of [
      ["directory", "directories"],
      ["private-host", "hosts"],
      ["host-service", "services"],
    ] as const) {
      const without = { ...body, kinds: body.kinds.filter((k) => k !== kind) };
      expect(() => delegationSubject(without), list).toThrow(new RegExp(list));
    }
  });

  it("delegationAdmits refuses /a/bc for root /a/b", () => {
    expect(delegationAdmits(body, { kind: "directory", path: "/a/b" }, 2000)).toBe(true);
    expect(delegationAdmits(body, { kind: "directory", path: "/a/b/c" }, 2000)).toBe(true);
    expect(delegationAdmits(body, { kind: "directory", path: "/a/bc" }, 2000)).toBe(false);
    expect(delegationAdmits(body, { kind: "directory", path: "/a/b/../bc" }, 2000)).toBe(false);
    expect(delegationAdmits(body, { kind: "directory", path: "/a/b/./c//d" }, 2000)).toBe(true);
    expect(delegationAdmits(body, { kind: "directory", path: "a/b" }, 2000)).toBe(false);
    expect(delegationAdmits(body, { kind: "directory" }, 2000)).toBe(false);
  });

  it("checks kinds, hosts, services and time", () => {
    expect(delegationAdmits(body, { kind: "private-host", host: "nas.local" }, 2000)).toBe(true);
    expect(delegationAdmits(body, { kind: "private-host", host: "db.local" }, 2000)).toBe(false);
    expect(
      delegationAdmits(body, { kind: "host-service", service: "local-agents.cli" }, 2000),
    ).toBe(true);
    expect(delegationAdmits(body, { kind: "host-service", service: "browser.chrome" }, 2000)).toBe(
      false,
    );
    expect(delegationAdmits(body, { kind: "outside-sandbox" }, 2000)).toBe(false);
    expect(delegationAdmits(body, { kind: "directory", path: "/a/b" }, 999)).toBe(false);
    expect(delegationAdmits(body, { kind: "directory", path: "/a/b" }, 5000)).toBe(false);
  });
});

describe("refusal head", () => {
  it("refusal head round-trips and a foreign head is ignored", () => {
    const message = signedApprovalRefusalMessage(
      { reason: "expired", kind: "outside-sandbox" },
      "The approval expired.",
    );
    expect(message).toBe(
      "approval_signature_invalid[expired kind=outside-sandbox]: The approval expired.",
    );
    expect(signedApprovalRefusalOf(new SandboxScopeDeniedError(message))).toEqual({
      reason: "expired",
      kind: "outside-sandbox",
    });
    expect(
      signedApprovalRefusalOf(
        new SandboxScopeDeniedError(
          signedApprovalRefusalMessage({ reason: "missing", kind: "directory" }, "x"),
        ),
      ),
    ).toEqual({ reason: "missing", kind: "directory" });
    // not a scope denial, an unknown reason or kind, the outside-sandbox consent head
    expect(signedApprovalRefusalOf(new Error(message))).toBeUndefined();
    for (const m of [
      "approval_signature_invalid[stale kind=directory]: x",
      "approval_signature_invalid[expired kind=everything]: x",
      "approval_signature_invalid[expired]: x",
      "consent_needed[timeout]: x",
      `x ${message}`,
    ])
      expect(signedApprovalRefusalOf(new SandboxScopeDeniedError(m)), m).toBeUndefined();
  });
});

interface Vector {
  name: string;
  origin: string;
  rpId: string;
  deviceId: string;
  now: number;
  key: PinnedKey;
  approval: SignedApproval;
  canonical: string;
  digest: string;
}

const VECTORS = new URL("./fixtures/signed-approval-vectors.json", import.meta.url);

/** Makes the vectors file: `CAPYBARA_WRITE_SIGNED_APPROVAL_VECTORS=1 pnpm exec vitest run <this>`. */
async function makeVectors(): Promise<Vector[]> {
  const origin = "https://capy.example.com";
  const rpId = "capy.example.com";
  const now = statement.issuedAt + 60_000;
  const out: Vector[] = [];
  const { conversationId: _, ...deviceWide } = statement;
  const statements: [string, SignedStatement][] = [
    ["directory", statement],
    [
      "machine-consent",
      {
        ...deviceWide,
        kind: "machine-consent",
        subject: machineConsentSubject({
          switch: "host-services",
          service: "local-agents.cli",
          digest: `sha256:${"c".repeat(64)}`,
          entry: "main.js",
          argsDigest: NO_ARGS_DIGEST,
        }),
        lifetime: "device",
        expiresAt: statement.issuedAt + 900_000,
        nonce: "AQEBAQEBAQEBAQEBAQEBAQ",
      },
    ],
  ];
  const signers = [
    ["es256", await createFakePasskey({ rpId, origin, alg: -7, keyId: "k-es256" })],
    ["rs256", await createFakePasskey({ rpId, origin, alg: -257, keyId: "k-rs256" })],
    ["eddsa", await createFakePasskey({ rpId, origin, alg: -8, keyId: "k-eddsa" })],
    ["app", await createFakeAppKey({ keyId: "k-app" })],
  ] as const;
  for (const [sName, s] of statements)
    for (const [kName, auth] of signers) {
      const clean = JSON.parse(JSON.stringify(s)) as SignedStatement;
      out.push({
        name: `${sName}/${kName}`,
        origin,
        rpId,
        deviceId: s.deviceId,
        now,
        key: auth.key,
        approval: await auth.sign(clean),
        canonical: canonicalStatement(clean),
        digest: Buffer.from(await statementDigest(clean)).toString("base64url"),
      });
    }
  return out;
}

describe("vectors", () => {
  it("vectors file round-trips", async () => {
    if (process.env.CAPYBARA_WRITE_SIGNED_APPROVAL_VECTORS === "1")
      writeFileSync(VECTORS, `${JSON.stringify(await makeVectors(), null, 2)}\n`);
    const vectors = JSON.parse(readFileSync(VECTORS, "utf8")) as Vector[];
    expect(vectors.length).toBe(8);
    for (const v of vectors) {
      expect(canonicalStatement(v.approval.statement), v.name).toBe(v.canonical);
      expect(Buffer.from(await statementDigest(v.approval.statement)).toString("base64url")).toBe(
        v.digest,
      );
      const st = v.approval.statement;
      const r = await verifySignedApproval(v.approval, {
        keys: [v.key],
        origin: v.origin,
        rpId: v.rpId,
        orgId: st.orgId,
        deviceId: v.deviceId,
        keysEpoch: st.keysEpoch,
        now: v.now,
        expect: { kind: st.kind as "directory", subject: st.subject, lifetime: st.lifetime },
      });
      expect(r.valid, v.name).toBe(true);
    }
  });
});

it.each([false, true])("service consent requires argsDigest (combined %s)", (combined) => {
  const subject = JSON.stringify({
    digest: NO_ARGS_DIGEST,
    entry: "main.js",
    service: "ext.agents",
    ...(combined && { switch: "host-services" }),
  });
  expect(() => parseMachineConsentSubject(subject)).toThrow(/argsDigest/);
});
