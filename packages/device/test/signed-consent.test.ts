import { keyFingerprint, machineConsentSubject } from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { DialogService } from "../src/consent/texts.js";
import { type Machine, machine, statement, T0 } from "./helpers/signing.js";

/** The arguments digest of a start without arguments (`hostServiceArgsDigest([])`). */
const NO_ARGS_DIGEST = "sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";

let m: Machine;
afterEach(() => m?.cleanup());

const D1 = `sha256:${"1".repeat(64)}`;
const D2 = `sha256:${"2".repeat(64)}`;
const service = (digest: string): DialogService => ({
  id: "agents.claude",
  plugin: "agents",
  name: "claude",
  program: "/srv/me/.capybara/devices/dev-1/svc-host/agents.claude/main.js",
  entry: "main.js",
  digest,
});
const outside = machineConsentSubject({ switch: "outside-sandbox" });

describe("machine consent from a signed statement", () => {
  it("signed machine consent turns the switch on", async () => {
    m = await machine();
    const a = await m.passkey.sign(statement("machine-consent", outside, "device", T0));
    expect(await m.signatures.applySigned({ type: "record", approval: a })).toEqual({
      applied: true,
    });
    const f = m.consent.readFile();
    expect(f.outsideSandbox).toBe("on");
    // recorded with the key's name and fingerprint
    expect(f.signedBy?.outsideSandbox).toEqual({
      keyId: m.passkey.key.keyId,
      clientName: "Laptop",
      fingerprint: await keyFingerprint(m.passkey.key.publicKeySpki),
    });
    // and in the command log with its signer
    expect(m.logged().find((e) => e.op === "signed.record")).toMatchObject({
      signedBy: { keyId: m.passkey.key.keyId, clientName: "Laptop" },
      signatures: [{ keyId: m.passkey.key.keyId, kind: "machine-consent" }],
    });
    // set again on the machine, the switch carries no signer
    m.consent.set("outsideSandbox", "on");
    expect(m.consent.readFile().signedBy).toBeUndefined();
  });

  it("signed machine consent does not override never", async () => {
    m = await machine();
    m.consent.set("outsideSandbox", "never");
    m.consent.set("hostServices", "never");
    // issued after the never (the never alone refuses it, not its revocation time)
    m.clock.now = Date.now() + 1000;
    const a = await m.passkey.sign(statement("machine-consent", outside, "device", m.clock.now));
    expect(await m.signatures.applySigned({ type: "record", approval: a })).toEqual({
      applied: false,
      reason: "never",
    });
    const b = await m.passkey.sign(
      statement(
        "machine-consent",
        machineConsentSubject({
          switch: "host-services",
          service: "agents.claude",
          digest: D1,
          entry: "main.js",
          argsDigest: NO_ARGS_DIGEST,
        }),
        "device",
        m.clock.now,
      ),
    );
    expect(await m.signatures.applySigned({ type: "record", approval: b })).toEqual({
      applied: false,
      reason: "never",
    });
    const f = m.consent.readFile();
    expect([f.outsideSandbox, f.hostServices, f.services]).toEqual(["never", "never", []]);
  });

  it("machine consent for an old digest does not approve the new one", async () => {
    m = await machine();
    m.consent.set("hostServices", "on");
    const a = await m.passkey.sign(
      statement(
        "machine-consent",
        machineConsentSubject({
          service: "agents.claude",
          digest: D1,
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
    expect(m.consent.holds("agents.claude", D1, "main.js")).toBe(true);
    // the plugin was updated: its new files are not approved by the old statement
    expect(m.consent.holds("agents.claude", D2, "main.js")).toBe(false);
    expect(m.consent.holds("agents.claude", D1, "other.js")).toBe(false);
  });

  it("combined host-services consent turns the switch on and approves the service", async () => {
    m = await machine();
    expect(m.consent.readFile().hostServices).toBe("off");
    const a = await m.passkey.sign(
      statement(
        "machine-consent",
        machineConsentSubject({
          switch: "host-services",
          service: "agents.claude",
          digest: D1,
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
    expect(f.hostServices).toBe("on");
    expect(f.signedBy?.hostServices?.keyId).toBe(m.passkey.key.keyId);
    expect(f.services).toMatchObject([
      { id: "agents.claude", digest: D1, entry: "main.js", signedBy: { clientName: "Laptop" } },
    ]);
    expect(m.consent.holds("agents.claude", D1, "main.js")).toBe(true);
  });

  it("signed consent drops the queued prompt", async () => {
    m = await machine();
    m.prompts.enqueue({ kind: "outside-sandbox" });
    m.prompts.enqueue({ kind: "host-services", service: service(D1) });
    const a = await m.passkey.sign(statement("machine-consent", outside, "device", T0));
    await m.signatures.applySigned({ type: "record", approval: a });
    expect(m.prompts.list().map((p) => p.kind)).toEqual(["host-services"]);
    // a consent for other files leaves the question about these files waiting
    const other = await m.passkey.sign(
      statement(
        "machine-consent",
        machineConsentSubject({
          switch: "host-services",
          service: "agents.claude",
          digest: D2,
          entry: "main.js",
          argsDigest: NO_ARGS_DIGEST,
        }),
        "device",
        T0,
      ),
    );
    await m.signatures.applySigned({ type: "record", approval: other });
    expect(m.prompts.list()).toHaveLength(1);
    const same = await m.passkey.sign(
      statement(
        "machine-consent",
        machineConsentSubject({
          switch: "host-services",
          service: "agents.claude",
          digest: D1,
          entry: "main.js",
          argsDigest: NO_ARGS_DIGEST,
        }),
        "device",
        T0,
      ),
    );
    await m.signatures.applySigned({ type: "record", approval: same });
    expect(m.prompts.list()).toEqual([]);
  });

  it("a signed removal takes the consent back and refuses older consents", async () => {
    m = await machine();
    const a = await m.passkey.sign(statement("machine-consent", outside, "device", T0));
    const captured = await m.passkey.sign(statement("machine-consent", outside, "device", T0));
    await m.signatures.applySigned({ type: "record", approval: a });
    m.clock.now = T0 + 1000;
    const remove = await m.passkey.sign(
      statement("machine-consent-remove", outside, "device", m.clock.now),
    );
    expect(await m.signatures.applySigned({ type: "record", approval: remove })).toEqual({
      applied: true,
    });
    expect(m.consent.readFile().outsideSandbox).toBe("off");
    // refused: its sign count lies below the removal's, and it was issued before the removal
    expect(await m.signatures.applySigned({ type: "record", approval: captured })).toMatchObject({
      applied: false,
    });
    expect(m.signatures.revocations.revokedBefore(captured.statement, "other")).toBeGreaterThan(
      captured.statement.issuedAt,
    );
  });

  it("a forged machine consent changes nothing", async () => {
    m = await machine();
    const a = await m.passkey.sign(statement("machine-consent", outside, "device", T0), {
      origin: "https://evil.example.com",
    });
    expect(await m.signatures.applySigned({ type: "record", approval: a })).toEqual({
      applied: false,
      reason: "bad_signature",
    });
    expect(m.consent.readFile().outsideSandbox).toBe("off");
    expect(m.logged().find((e) => e.op === "signature.refused")).toMatchObject({
      detail: "refused machine-consent: bad_signature",
    });
  });
});
