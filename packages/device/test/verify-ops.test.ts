import {
  outsideSandboxSubject,
  SandboxScopeDeniedError,
  type SignedApproval,
  signedApprovalRefusalOf,
  statementDigestId,
} from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { REPLAY_MAX } from "../src/keys/replay-store.js";
import {
  createFakePasskey,
  delegation,
  type Machine,
  machine,
  ORIGIN,
  RP_ID,
  rules,
  startSubject,
  statement,
  T0,
  WORKSPACE,
} from "./helpers/signing.js";

let m: Machine;
afterEach(() => m?.cleanup());

const exec = { command: "make deploy", cwd: "/srv/me/src/app", timeoutMs: 60_000 };

describe("the machine admits widening parts only by signatures", () => {
  it("requires canonical IPv6 hosts in both the delegation and the admitted rules", async () => {
    m = await machine();
    const host = "[fd00::a]:5432";
    const upper = "[FD00::A]:5432";
    const subject = delegation({ kinds: ["private-host"], hosts: [host] }, T0);
    const wrong = await m.passkey.sign({
      ...subject,
      subject: subject.subject.replace(host, upper),
    });
    const signed = await m.passkey.sign(subject);
    const admit = (address: string, approval: SignedApproval) =>
      m.signatures.admitWidening({}, rules({ privateHosts: [address], approvals: [approval] }));
    expect((await admit(upper, wrong)).ok).toBe(false);
    expect((await admit(upper, signed)).ok).toBe(false);
    expect((await admit(host, signed)).ok).toBe(true);
  });

  it("orders a delegated command before a newer pending verification without a duplicate proof", async () => {
    m = await machine();
    const host = "db.lan:5432";
    const first = await m.passkey.sign(delegation({ kinds: ["private-host"], hosts: [host] }, T0));
    const later = await m.passkey.sign(delegation({ kinds: ["outside-sandbox"] }, T0));
    const approvals = [first, { ...later, rememberOnly: true as const }];
    expect(
      await m.signatures.admitWidening({}, rules({ privateHosts: [host], approvals })),
    ).toMatchObject({ ok: true, admitted: [{ via: "delegation" }] });
    expect(
      (await m.signatures.admitWidening({ exec }, rules({ outsideSandbox: true, approvals }))).ok,
    ).toBe(false);
  });

  it("acknowledges ordered redelivery after a bundle already stored the earlier proof", async () => {
    m = await machine();
    const earlier = await m.passkey.sign(delegation({ kinds: ["outside-sandbox"] }, T0));
    const direct = await m.passkey.sign(
      statement("outside-sandbox", await outsideSandboxSubject(exec), "call", T0),
    );
    expect(
      (
        await m.signatures.admitWidening(
          { exec },
          rules({ outsideSandbox: true, approvals: [direct, { ...earlier, rememberOnly: true }] }),
        )
      ).ok,
    ).toBe(true);
    const digest = await statementDigestId(earlier.statement);
    const stored = m.signatures.signed.verified(digest, earlier.keyId);
    expect(stored?.signCount).toBe(1);
    expect(await m.signatures.applySigned({ type: "remember", approval: earlier })).toEqual({
      applied: true,
    });
    expect(m.signatures.signed.verified(digest, earlier.keyId)).toEqual(stored);
    expect(m.signatures.keys.keys()[0]?.signCount).toBe(2);
  });

  it.each(["dedicated", "bundle"])(
    "accepts duplicate D10 when %s delivery pauses until count 11 commits",
    async (paused) => {
      let interleave: (() => Promise<void>) | undefined;
      m = await machine({
        beforeApply: async () => {
          const next = interleave;
          interleave = undefined;
          await next?.();
        },
      });
      const s = delegation({ kinds: ["directory"], directories: ["/srv/me/src"] }, T0);
      for (let i = 0; i < 9; i++) await m.passkey.sign(s);
      const d = await m.passkey.sign(s);
      const command = await m.passkey.sign(
        statement("outside-sandbox", await outsideSandboxSubject(exec), "call", T0),
      );
      const dedicated = async () => {
        expect(await m.signatures.applySigned({ type: "remember", approval: d })).toEqual({
          applied: true,
        });
      };
      const run = async (bundle: boolean) => {
        const approvals: SignedApproval[] = [command];
        if (bundle) approvals.push({ ...d, rememberOnly: true });
        expect(
          await m.signatures.admitWidening({ exec }, rules({ outsideSandbox: true, approvals })),
        ).toMatchObject({ ok: true, admitted: [{ kind: "outside-sandbox" }] });
      };
      if (paused === "dedicated") {
        interleave = () => run(true);
        await dedicated();
      } else {
        interleave = async () => {
          await dedicated();
          await run(false);
        };
        expect(await m.signatures.rememberPending([command, { ...d, rememberOnly: true }])).toEqual(
          { ok: true, approvals: [command] },
        );
      }
      expect(m.signatures.signed.verified(await statementDigestId(s), d.keyId)?.signCount).toBe(10);
      expect(m.signatures.keys.keys()[0]?.signCount).toBe(11);
    },
  );

  it("rejects a fresh count 10 when count 11 commits between verification and storage", async () => {
    let interleave: (() => Promise<void>) | undefined;
    m = await machine({
      beforeApply: async () => {
        const next = interleave;
        interleave = undefined;
        await next?.();
      },
    });
    const s = delegation({ kinds: ["outside-sandbox"] }, T0);
    for (let i = 0; i < 9; i++) await m.passkey.sign(s);
    const older = await m.passkey.sign(s);
    const newer = await m.passkey.sign(
      delegation({ kinds: ["directory"], directories: ["/srv/me/src"] }, T0),
    );
    interleave = async () => {
      expect(await m.signatures.applySigned({ type: "remember", approval: newer })).toEqual({
        applied: true,
      });
    };
    expect(await m.signatures.applySigned({ type: "remember", approval: older })).toEqual({
      applied: false,
      reason: "bad_signature",
    });
    expect(m.signatures.keys.keys()[0]?.signCount).toBe(11);
    expect(
      m.signatures.signed.verified(await statementDigestId(older.statement), older.keyId),
    ).toBeUndefined();
  });

  it("remembers a delegation at count 10 before first use after count 11", async () => {
    m = await machine();
    const command = statement("outside-sandbox", await outsideSandboxSubject(exec), "call", T0);
    for (let i = 0; i < 9; i++) await m.passkey.sign(command);
    const d = await m.passkey.sign(
      delegation({ kinds: ["directory"], directories: ["/srv/me/src/app"] }, T0),
    );
    const digest = await statementDigestId(d.statement);
    const remember = { type: "remember" as const, approval: d };
    const forged = { ...d, statement: { ...d.statement, nonce: command.nonce } };
    expect(await m.signatures.applySigned({ ...remember, approval: forged })).toMatchObject({
      applied: false,
      reason: "bad_signature",
    });
    expect(await m.signatures.applySigned(remember)).toEqual({ applied: true });
    expect(m.signatures.signed.verified(digest, d.keyId)?.signCount).toBe(10);
    const a = await m.passkey.sign(command);
    expect(
      (
        await m.signatures.admitWidening(
          { operationId: "later", exec },
          rules({ outsideSandbox: true, approvals: [a] }),
        )
      ).ok,
    ).toBe(true);
    expect(m.signatures.keys.keys()[0]?.signCount).toBe(11);
    expect(await m.signatures.applySigned(remember)).toEqual({ applied: true });
    const use = () =>
      m.signatures.admitWidening(
        {},
        rules({ writeRoots: [WORKSPACE, "/srv/me/src/app"], approvals: [d] }),
      );
    expect((await use()).ok).toBe(true);
    const invalid = { ...d, signature: a.signature };
    expect(
      await m.signatures.admitWidening(
        {},
        rules({ writeRoots: [WORKSPACE, "/srv/me/src/app"], approvals: [invalid] }),
      ),
    ).toMatchObject({ ok: false, reason: "bad_signature" });
    await m.signatures.applySigned({ type: "revocations", digests: [digest] });
    expect(m.signatures.signed.verified(digest, d.keyId)).toBeUndefined();
    expect((await use()).ok).toBe(false);
    expect((await m.signatures.applySigned(remember)).applied).toBe(false);
  });

  it("remembers pending counts in order before a direct command without granting bundled scope", async () => {
    m = await machine();
    const command = statement("outside-sandbox", await outsideSandboxSubject(exec), "call", T0);
    for (let i = 0; i < 8; i++) await m.passkey.sign(command);
    const older = await m.passkey.sign(delegation({ kinds: ["outside-sandbox"] }, T0));
    const d = await m.passkey.sign(
      delegation({ kinds: ["directory"], directories: ["/srv/me/src/app"] }, T0),
    );
    const direct = await m.passkey.sign(command);
    const pending = [d, older].map((a) => ({ ...a, rememberOnly: true as const }));
    const run = (approvals: SignedApproval[]) =>
      m.signatures.admitWidening(
        { operationId: "direct", exec },
        rules({ outsideSandbox: true, approvals }),
      );
    expect(
      await run([direct, { ...d, rememberOnly: true, signature: direct.signature }]),
    ).toMatchObject({
      ok: false,
      reason: "bad_signature",
    });
    expect((await run([direct, ...pending])).ok).toBe(true);
    expect(m.signatures.keys.keys()[0]?.signCount).toBe(11);
    expect(
      (
        await m.signatures.admitWidening(
          {},
          rules({ writeRoots: [WORKSPACE, "/srv/me/src/app"], approvals: [d] }),
        )
      ).ok,
    ).toBe(true);
    for (const approval of [d, older])
      expect(await m.signatures.applySigned({ type: "remember", approval })).toEqual({
        applied: true,
      });
    expect(
      (
        await m.signatures.admitWidening(
          { exec },
          rules({ outsideSandbox: true, approvals: pending }),
        )
      ).ok,
    ).toBe(false);
  });

  it("call nonce is spent once", async () => {
    m = await machine();
    const subject = await outsideSandboxSubject(exec);
    const a = await m.passkey.sign(statement("outside-sandbox", subject, "call", T0));
    const r = rules({ outsideSandbox: true, approvals: [a] });
    expect(await m.signatures.admitWidening({ operationId: "op-1", exec }, r)).toMatchObject({
      ok: true,
      admitted: [{ kind: "outside-sandbox", via: "approval" }],
    });
    // the same operation sent again (its answer lost) is the same use
    expect((await m.signatures.admitWidening({ operationId: "op-1", exec }, r)).ok).toBe(true);
    // another operation with the captured statement is a replay
    expect(await m.signatures.admitWidening({ operationId: "op-2", exec }, r)).toMatchObject({
      ok: false,
      reason: "replayed",
      kind: "outside-sandbox",
    });
  });

  it("delegation roots enforced", async () => {
    m = await machine();
    const d = await m.passkey.sign(
      delegation({ kinds: ["directory"], directories: ["/srv/me/src/app"] }, T0),
    );
    const inside = rules({ writeRoots: [WORKSPACE, "/srv/me/src/app/web"], approvals: [d] });
    expect(await m.signatures.admitWidening({}, inside)).toMatchObject({
      ok: true,
      admitted: [{ kind: "directory", via: "delegation" }],
    });
    for (const outside of ["/srv/me/src/other", "/srv/me/src/app-2", "/srv/me/src"])
      expect(
        await m.signatures.admitWidening(
          {},
          rules({ writeRoots: [WORKSPACE, outside], approvals: [d] }),
        ),
      ).toMatchObject({ ok: false, reason: "missing", kind: "directory" });
  });

  it("unsigned approved directory refused", async () => {
    m = await machine();
    const r = await m.signatures.admitWidening({}, rules({ writeRoots: [WORKSPACE, "/srv/data"] }));
    expect(r).toMatchObject({ ok: false, reason: "missing", kind: "directory" });
    // the scope denial carries the SDK head the kernel reads
    const message = (r as { message: string }).message;
    expect(signedApprovalRefusalOf(new SandboxScopeDeniedError(message))).toEqual({
      reason: "missing",
      kind: "directory",
    });
    // a forged approval (signed by a key the machine never pinned) is refused as such
    const other = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN });
    const forged = await other.sign(statement("directory", "/srv/data", "conversation", T0));
    expect(
      await m.signatures.admitWidening(
        {},
        rules({ writeRoots: [WORKSPACE, "/srv/data"], approvals: [forged] }),
      ),
    ).toMatchObject({ ok: false, reason: "unknown_key" });
    // signed for the right key and path: admitted
    const signed = await m.passkey.sign(statement("directory", "/srv/data", "conversation", T0));
    expect(
      (
        await m.signatures.admitWidening(
          {},
          rules({ writeRoots: [WORKSPACE, "/srv/data"], approvals: [signed] }),
        )
      ).ok,
    ).toBe(true);
  });

  it("free-mode home needs no signature", async () => {
    m = await machine();
    expect(await m.signatures.admitWidening({}, rules({ writeRoots: [WORKSPACE] }))).toEqual({
      ok: true,
      admitted: [],
    });
    expect(
      (
        await m.signatures.admitWidening(
          {},
          rules({ writeRoots: [`${WORKSPACE}/proj`, `${WORKSPACE}/x`] }),
        )
      ).ok,
    ).toBe(true);
    // even without any pinned key
    m.cleanup();
    m = await machine({ keys: [] });
    expect((await m.signatures.admitWidening({}, rules({ writeRoots: [WORKSPACE] }))).ok).toBe(
      true,
    );
    const r = await m.signatures.admitWidening({}, rules({ privateHosts: ["db.lan:5432"] }));
    expect(r).toMatchObject({ ok: false, reason: "missing", kind: "private-host" });
    expect((r as { message: string }).message).toContain("capybara-device keys add");
  });

  it("outside-sandbox with changed env refused", async () => {
    m = await machine();
    const signedExec = { ...exec, env: { PATH: "/usr/bin" } };
    const a = await m.passkey.sign(
      statement("outside-sandbox", await outsideSandboxSubject(signedExec), "call", T0),
    );
    const r = rules({ outsideSandbox: true, approvals: [a] });
    for (const env of [
      { PATH: "/tmp/evil:/usr/bin" },
      { PATH: "/usr/bin", LD_PRELOAD: "/tmp/x.so" },
      { PATH: "/usr/bin", NODE_OPTIONS: "--require /tmp/x.js" },
    ])
      expect(
        await m.signatures.admitWidening({ operationId: "o", exec: { ...exec, env } }, r),
      ).toMatchObject({ ok: false, reason: "missing", kind: "outside-sandbox" });
    // a longer timeout is another exec too
    expect(
      (
        await m.signatures.admitWidening(
          { operationId: "o", exec: { ...signedExec, timeoutMs: 600_000 } },
          r,
        )
      ).ok,
    ).toBe(false);
    expect((await m.signatures.admitWidening({ operationId: "o", exec: signedExec }, r)).ok).toBe(
      true,
    );
  });

  it("a remembered approval keeps verifying after the key signed newer ones", async () => {
    m = await machine();
    const host = await m.passkey.sign(statement("private-host", "db.lan:5432", "device", T0));
    const r = rules({ privateHosts: ["db.lan:5432"], approvals: [host] });
    expect((await m.signatures.admitWidening({}, r)).ok).toBe(true);
    // a newer signature raises the key's count past the remembered one's
    for (let i = 0; i < 3; i++) {
      const a = await m.passkey.sign(statement("directory", `/srv/d${i}`, "conversation", T0));
      expect(
        (
          await m.signatures.admitWidening(
            {},
            rules({ writeRoots: [`/srv/d${i}`], approvals: [a] }),
          )
        ).ok,
      ).toBe(true);
    }
    expect((await m.signatures.admitWidening({}, r)).ok).toBe(true);
  });

  it("a host start needs a host-service approval of exactly this service, files and args", async () => {
    m = await machine();
    const digest = `sha256:${"a".repeat(64)}`;
    const a = await m.passkey.sign(
      statement("host-service", await startSubject(digest, ["--serve"]), "call", T0, {
        service: "agents.claude",
      }),
    );
    const r = rules({ approvals: [a] });
    const start = (o: Partial<{ service: string; digest: string; args: string[] }>) =>
      m?.signatures.admitWidening(
        {
          operationId: "h",
          hostStart: {
            service: "agents.claude",
            digest,
            entry: "main.js",
            args: ["--serve"],
            ...o,
          },
        },
        r,
      );
    expect(await start({ digest: `sha256:${"b".repeat(64)}` })).toMatchObject({
      ok: false,
      reason: "missing",
      kind: "host-service",
    });
    expect(await start({ service: "agents.codex" })).toMatchObject({
      ok: false,
      reason: "missing",
    });
    // other arguments are another start
    expect(await start({ args: ["--serve", "--yolo"] })).toMatchObject({
      ok: false,
      reason: "missing",
    });
    expect((await start({}))?.ok).toBe(true);
  });

  it("replay store full refuses rather than forgets", async () => {
    m = await machine();
    // a full store of live nonces
    const nonces = Array.from({ length: REPLAY_MAX }, (_, i) => ({
      nonce: `${String(i).padStart(21, "0")}A`,
      expiresAt: T0 + 600_000,
    }));
    expect(m.signatures.replay.spend(nonces, T0)).toBe(true);
    const subject = await outsideSandboxSubject(exec);
    const a = await m.passkey.sign(statement("outside-sandbox", subject, "call", T0));
    const r = rules({ outsideSandbox: true, approvals: [a] });
    expect(await m.signatures.admitWidening({ operationId: "x", exec }, r)).toMatchObject({
      ok: false,
      reason: "replayed",
    });
    // nothing live was forgotten
    expect(m.signatures.replay.seen(nonces[0]?.nonce as string)).toBe(true);
    // once they expired, the store takes new ones again
    m.clock.now = T0 + 600_001;
    const b = await m.passkey.sign(statement("outside-sandbox", subject, "call", m.clock.now));
    expect(
      (
        await m.signatures.admitWidening(
          { operationId: "y", exec },
          rules({ outsideSandbox: true, approvals: [b] }),
        )
      ).ok,
    ).toBe(true);
  });

  it("an approval of another device or deployment is refused", async () => {
    m = await machine();
    const other = await m.passkey.sign(
      statement("directory", "/srv/x", "conversation", T0, { deviceId: "dev-2" }),
    );
    expect(
      await m.signatures.admitWidening({}, rules({ writeRoots: ["/srv/x"], approvals: [other] })),
    ).toMatchObject({ ok: false, reason: "wrong_device" });
    // signed for an earlier enrollment of the keys: refused, exactly, whatever its time
    const earlier = await m.passkey.sign(
      statement("directory", "/srv/x", "conversation", T0, { keysEpoch: "earlier-epoch" }),
    );
    expect(
      await m.signatures.admitWidening({}, rules({ writeRoots: ["/srv/x"], approvals: [earlier] })),
    ).toMatchObject({ ok: false, reason: "revoked" });
  });
});
