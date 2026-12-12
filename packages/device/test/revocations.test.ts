import { CLOCK_SKEW_MS, machineConsentSubject, statementDigestId } from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { outsideSandboxCommand } from "../src/commands/outside-sandbox.js";
import { servicesCommand } from "../src/commands/services.js";
import { type Machine, machine, rules, statement, T0 } from "./helpers/signing.js";

/** The arguments digest of a start without arguments (`hostServiceArgsDigest([])`). */
const NO_ARGS_DIGEST = "sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";

let m: Machine;
afterEach(() => m?.cleanup());

const quiet = { out: () => {}, err: () => {} };
const outside = machineConsentSubject({ switch: "outside-sandbox" });

describe("revocations on the machine", () => {
  it("revoked private host refused at the next exec", async () => {
    m = await machine();
    const host = await m.passkey.sign(statement("private-host", "db.lan:5432", "device", T0));
    const r = rules({ privateHosts: ["db.lan:5432"], approvals: [host] });
    expect((await m.signatures.admitWidening({ operationId: "a" }, r)).ok).toBe(true);
    // the person removes the remembered host on the device page: the kernel owes a revocation
    const digest = await statementDigestId(host.statement);
    expect(
      await m.signatures.applySigned({ type: "revocations", digests: [digest] }, T0 + 1000),
    ).toEqual({ applied: true });
    expect(await m.signatures.admitWidening({ operationId: "b" }, r)).toMatchObject({
      ok: false,
      reason: "revoked",
      kind: "private-host",
      digest,
    });
    // a device-lifetime revocation is kept until logout
    expect(m.signatures.revocations.read().digests).toEqual([{ digest, until: null }]);
  });

  it("machine consent replayed after off is refused", async () => {
    m = await machine();
    const consent = await m.passkey.sign(statement("machine-consent", outside, "device", T0));
    // a second statement signed at the same time but held back (a captured one)
    const held = await m.passkey.sign(statement("machine-consent", outside, "device", T0));
    expect(await m.signatures.applySigned({ type: "record", approval: consent })).toEqual({
      applied: true,
    });
    expect(m.consent.readFile().outsideSandbox).toBe("on");
    // the owner turns it off on the machine
    m.clock.now = T0 + 60_000;
    await outsideSandboxCommand({ command: "outside-sandbox", action: "off" }, {
      stateDir: m.dir,
      ...quiet,
    } as never);
    expect(m.consent.readFile().outsideSandbox).toBe("off");
    for (const replayed of [consent, held])
      expect(await m.signatures.applySigned({ type: "record", approval: replayed })).toEqual({
        applied: false,
        reason: "revoked",
      });
    expect(m.consent.readFile().outsideSandbox).toBe("off");
    // a statement signed after the revocation (recorded at the real time) is answered again
    m.clock.now = Date.now() + CLOCK_SKEW_MS + 1000;
    const fresh = await m.passkey.sign(
      statement("machine-consent", outside, "device", m.clock.now),
    );
    expect(await m.signatures.applySigned({ type: "record", approval: fresh })).toEqual({
      applied: true,
    });
  });

  it("a redelivered record is applied again, another use of its nonce is a replay", async () => {
    m = await machine();
    const consent = await m.passkey.sign(statement("machine-consent", outside, "device", T0));
    expect(await m.signatures.applySigned({ type: "record", approval: consent })).toEqual({
      applied: true,
    });
    // the kernel did not hear the answer and delivers the same record again
    expect(await m.signatures.applySigned({ type: "record", approval: consent })).toEqual({
      applied: true,
    });
    // the nonce stays spent for anything else: another statement reusing it is a replay
    expect(m.signatures.replay.seen(consent.statement.nonce)).toBe(true);
    const reuse = await m.passkey.sign(
      statement(
        "machine-consent",
        machineConsentSubject({
          switch: "host-services",
          service: "agents.claude",
          digest: `sha256:${"d".repeat(64)}`,
          entry: "main.js",
          argsDigest: NO_ARGS_DIGEST,
        }),
        "device",
        T0,
        { nonce: consent.statement.nonce },
      ),
    );
    expect(await m.signatures.applySigned({ type: "record", approval: reuse })).toEqual({
      applied: false,
      reason: "replayed",
    });
    expect(m.consent.readFile().hostServices).toBe("off");
  });

  it("services revoke refuses an older consent for the service", async () => {
    m = await machine();
    const subject = machineConsentSubject({
      service: "agents.claude",
      digest: `sha256:${"c".repeat(64)}`,
      entry: "main.js",
      argsDigest: NO_ARGS_DIGEST,
    });
    const captured = await m.passkey.sign(statement("machine-consent", subject, "device", T0));
    m.clock.now = T0 + 1000;
    await servicesCommand(
      { command: "services", action: "revoke", key: "agents.claude" },
      { stateDir: m.dir, ...quiet },
    );
    expect(await m.signatures.applySigned({ type: "record", approval: captured })).toEqual({
      applied: false,
      reason: "revoked",
    });
  });

  it("a recorded statement outside its delivery window is refused", async () => {
    m = await machine();
    const consent = await m.passkey.sign(statement("machine-consent", outside, "device", T0));
    expect(
      await m.signatures.applySigned({ type: "record", approval: consent }, T0 + 900_001),
    ).toEqual({ applied: false, reason: "expired" });
  });
});
