import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEVICE_SERVICE_EVENT_SOCKET_ENV,
  deviceServiceFilesDigest,
  encodeServiceMessage,
  encodeServiceVerifyFrame,
  hostCallSubject,
  type JsonValue,
  machineConsentSubject,
  parseServiceFrameFromMachine,
  SandboxScopeDeniedError,
  ServiceMessageDecoder,
  type ServiceVerifiedFrame,
  type SignedApproval,
  signedApprovalRefusalOf,
} from "@capybara-hq/plugin-sdk";
import type { DeviceSignatureRefused } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { Dialog } from "../src/consent/dialog.js";
import { PromptsQueue } from "../src/consent/prompts-queue.js";
import type { DialogQuestion } from "../src/consent/texts.js";
import { HostConsent } from "../src/services/host-consent.js";
import { HostServiceEvents } from "../src/services/host-events.js";
import { parseServiceOpBody, serveServiceOp } from "../src/services/ops.js";
import { ServiceSupervisor } from "../src/services/supervisor.js";
import {
  createFakePasskey,
  delegation,
  type Machine,
  machine,
  ORIGIN,
  RP_ID,
  statement,
  T0,
} from "./helpers/signing.js";
import { echoLauncher } from "./service-fixture.js";

// Task 9 (core#1556 phase 2, spec §6.10): a running host service has signed statements verified
// by the machine on its event socket, and a host start on a machine with enrolled keys needs a
// signature. Each test models a compromised deployment sending what it likes.

const SERVICE = "ext.agents";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const signal = () => AbortSignal.timeout(20_000);

async function scratch(prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function aMachine(o: Parameters<typeof machine>[0] = {}) {
  const m = await machine(o);
  cleanups.push(() => m.cleanup());
  return m;
}

/** A host-call for `service` with `scope`, signed by `m`'s passkey at the tests' time. */
async function hostCall(m: Machine, scope: JsonValue, service = SERVICE) {
  return m.passkey.sign(
    statement("host-call", await hostCallSubject(scope), "call", T0, { service, scope }),
  );
}

/** The event socket of `service`, served by `events`, and a client of it. */
async function verifySocket(events: HostServiceEvents, service = SERVICE) {
  const dir = await scratch("cap-hv-");
  const path = join(dir, "e");
  const server = await events.listen(service, path);
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  const conn = createConnection(path);
  cleanups.push(() => {
    conn.destroy();
  });
  await new Promise<void>((resolve) => conn.once("connect", () => resolve()));
  const decoder = new ServiceMessageDecoder();
  const answers: ServiceVerifiedFrame[] = [];
  const waiters: (() => void)[] = [];
  conn.on("data", (chunk: Buffer) => {
    for (const m of decoder.push(chunk)) {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(m.byteLength);
      const parsed = parseServiceFrameFromMachine(new Uint8Array(Buffer.concat([head, m])));
      if (parsed) answers.push(parsed);
      for (const w of waiters.splice(0)) w();
    }
  });
  const answerOf = async (id: string) => {
    for (;;) {
      const a = answers.find((x) => x.id === id);
      if (a) return a.result;
      await new Promise<void>((r) => waiters.push(r));
    }
  };
  return {
    conn,
    answers,
    verify: async (id: string, approval: SignedApproval) => {
      conn.write(encodeServiceVerifyFrame({ op: "verify", id, approval }));
      return answerOf(id);
    },
    answerOf,
  };
}

async function eventsFor(m: Machine, o: { now?: () => number } = {}) {
  const events = new HostServiceEvents(await scratch("cap-hve-"), undefined, {
    verify: (service, approval) => m.signatures.verifyForService(service, approval),
    ...(o.now && { now: o.now }),
  });
  return events;
}

describe("verify on the host service's event socket", () => {
  it("verify returns scope for a valid host-call", async () => {
    const m = await aMachine();
    const s = await verifySocket(await eventsFor(m));
    const scope = { modes: ["ask"], roots: ["/srv/app"] };
    const a = await hostCall(m, scope);
    const result = await s.verify("v1", a);
    expect(result).toMatchObject({
      valid: true,
      kind: "host-call",
      service: SERVICE,
      scope,
      lifetime: "call",
      keyId: m.passkey.key.keyId,
      clientName: "Laptop",
      issuedAt: T0,
    });
    // the verdict names the statement it is about
    const { statementDigestId } = await import("@capybara-hq/plugin-sdk");
    expect(result.digest).toBe(await statementDigestId(a.statement));
  });

  it("verify refuses another service's statement", async () => {
    const m = await aMachine();
    const s = await verifySocket(await eventsFor(m));
    // the deployment hands this service a decision signed for another one
    const other = await hostCall(m, { modes: ["ask"] }, "ext.other");
    expect(await s.verify("v1", other)).toMatchObject({ valid: false, reason: "wrong_service" });
    // a start statement is not a running service's call either
    const start = await m.passkey.sign(
      statement("host-service", `sha256:${"a".repeat(64)}`, "call", T0, { service: SERVICE }),
    );
    expect(await s.verify("v2", start)).toMatchObject({ valid: false, reason: "wrong_service" });
  });

  it("second verify of a call statement is replayed", async () => {
    const m = await aMachine();
    const s = await verifySocket(await eventsFor(m));
    const a = await hostCall(m, { modes: ["ask"] });
    expect((await s.verify("v1", a)).valid).toBe(true);
    expect(await s.verify("v2", a)).toMatchObject({ valid: false, reason: "replayed" });
  });

  it("delegation scope for this service returned", async () => {
    const m = await aMachine();
    const s = await verifySocket(await eventsFor(m));
    const d = await m.passkey.sign(
      delegation(
        {
          kinds: ["host-service"],
          services: [SERVICE, "ext.other"],
          serviceScopes: { [SERVICE]: { modes: ["auto"] }, "ext.other": { modes: ["plan"] } },
          conversationId: "conv-1",
        },
        T0,
      ),
    );
    expect(await s.verify("v1", d)).toMatchObject({
      valid: true,
      kind: "delegation",
      service: SERVICE,
      scope: { modes: ["auto"] },
      conversationId: "conv-1",
    });
    // a delegation is not spent: it verifies again
    expect((await s.verify("v2", d)).valid).toBe(true);
    // one not listing the service is refused
    const elsewhere = await m.passkey.sign(
      delegation({ kinds: ["host-service"], services: ["ext.other"] }, T0),
    );
    expect(await s.verify("v3", elsewhere)).toMatchObject({
      valid: false,
      reason: "wrong_service",
    });
  });

  it("a revoked statement is refused", async () => {
    const m = await aMachine();
    const s = await verifySocket(await eventsFor(m));
    const d = await m.passkey.sign(
      delegation({ kinds: ["host-service"], services: [SERVICE] }, T0),
    );
    expect((await s.verify("v1", d)).valid).toBe(true);
    const { statementDigestId } = await import("@capybara-hq/plugin-sdk");
    await m.signatures.applySigned({
      type: "revocations",
      digests: [await statementDigestId(d.statement)],
    });
    expect(await s.verify("v2", d)).toMatchObject({ valid: false, reason: "revoked" });
  });

  it("more than 20 verifies per second answer malformed", async () => {
    const m = await aMachine();
    let now = T0;
    const s = await verifySocket(await eventsFor(m, { now: () => now }));
    const stranger = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN });
    const forged = await stranger.sign(
      statement("host-call", await hostCallSubject({ a: 1 }), "call", T0, {
        service: SERVICE,
        scope: { a: 1 },
      }),
    );
    for (let i = 0; i < 20; i++)
      expect(await s.verify(`a${i}`, forged)).toMatchObject({ reason: "unknown_key" });
    // the 21st within the same second is not verified at all
    expect(await s.verify("a20", forged)).toEqual({ valid: false, reason: "malformed" });
    // a second later the service may ask again
    now += 1001;
    expect(await s.verify("a21", forged)).toMatchObject({ reason: "unknown_key" });
  });

  it("a malformed verify request is answered malformed and the socket stays open", async () => {
    const m = await aMachine();
    const s = await verifySocket(await eventsFor(m));
    s.conn.write(
      encodeServiceMessage(
        new TextEncoder().encode(JSON.stringify({ op: "verify", id: "bad1", approval: { x: 1 } })),
      ),
    );
    expect(await s.answerOf("bad1")).toEqual({ valid: false, reason: "malformed" });
    const a = await hostCall(m, { modes: ["ask"] });
    expect((await s.verify("ok1", a)).valid).toBe(true);
  });

  it("a refusal is logged and reported for the kernel's audit", async () => {
    const m = await aMachine();
    const reported: DeviceSignatureRefused[] = [];
    m.signatures.onRefusal((e) => reported.push(e));
    const s = await verifySocket(await eventsFor(m));
    const other = await hostCall(m, { modes: ["ask"] }, "ext.other");
    await s.verify("v1", other);
    expect(reported).toMatchObject([
      { type: "signature.refused", kind: "host-call", reason: "wrong_service" },
    ]);
    expect(m.logged().find((e) => e.op === "signature.refused")).toMatchObject({
      detail: "refused host-call: wrong_service",
    });
  });

  it("without a verifier every request is refused", async () => {
    const m = await aMachine();
    const events = new HostServiceEvents(await scratch("cap-hve-"));
    const s = await verifySocket(events);
    expect(await s.verify("v1", await hostCall(m, { modes: ["ask"] }))).toMatchObject({
      valid: false,
    });
  });
});

// ---------------------------------------------------------------------------------------------
// host starts and requests

const files = (main = "// agents v1") => ({ "main.js": main });
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const digestOf = (f: Record<string, string>) =>
  deviceServiceFilesDigest(
    Object.fromEntries(Object.entries(f).map(([k, v]) => [k, new Uint8Array(Buffer.from(v))])),
  );
const hostEnsure = (approvals?: SignedApproval[], f: Record<string, string> = files()) => ({
  op: "service.ensure",
  host: true,
  spec: {
    name: SERVICE,
    entry: Object.keys(f)[0],
    args: [],
    files: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, b64(v)])),
  },
  ...(approvals && { approvals }),
});

async function hostFixture(o: { keys?: boolean; answers?: ("allow" | "not-now")[] } = {}) {
  const m = await aMachine(o.keys === false ? { keys: [] } : {});
  const root = await scratch("cap-hs-");
  const deviceDir = join(root, "d");
  const workspace = join(deviceDir, "workspace");
  await mkdir(workspace, { recursive: true });
  const host = echoLauncher();
  const asked: DialogQuestion[] = [];
  const answers = [...(o.answers ?? ["allow"])];
  const dialog: Dialog = {
    ask: async (q) => {
      asked.push(q);
      return { answer: answers.shift() ?? "not-now" };
    },
  };
  const supervisor = new ServiceSupervisor({
    deviceDir,
    workspace,
    launcher: () => echoLauncher().launcher,
    hostLauncher: () => host.launcher,
    hostConsent: new HostConsent(m.consent, {
      dialog: () => dialog,
      queue: new PromptsQueue(m.dir),
    }),
    hostSignatures: m.signatures,
    hostConsentWatch: false,
    socketAliasRoot: join(root, "a"),
  });
  cleanups.push(() => supervisor.stopAll({ includeHost: true, signal: signal() }));
  return { m, supervisor, host, asked };
}

const startStatement = (m: Machine, f = files()) =>
  m.passkey.sign(statement("host-service", digestOf(f), "call", T0, { service: SERVICE }));

describe("a host start needs a signature on a machine with enrolled keys", () => {
  it("a forged start approval is refused before any dialog", async () => {
    const { supervisor, host, asked } = await hostFixture();
    const stranger = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN });
    const forged = await stranger.sign(
      statement("host-service", digestOf(files()), "call", T0, { service: SERVICE }),
    );
    for (const approvals of [undefined, [forged]]) {
      const r = await serveServiceOp(supervisor, hostEnsure(approvals), signal());
      expect(r).toMatchObject({ ok: false, error: { kind: "denied" } });
      const head = signedApprovalRefusalOf(
        new SandboxScopeDeniedError((r as { error: { message: string } }).error.message),
      );
      expect(head).toEqual({
        reason: approvals ? "unknown_key" : "missing",
        kind: "host-service",
      });
    }
    expect(asked).toEqual([]);
    expect(host.calls).toEqual([]);
  });

  it("a signed start reaches the owner's consent and launches; its statement is spent", async () => {
    const { m, supervisor, host, asked } = await hostFixture();
    const a = await startStatement(m);
    expect(await serveServiceOp(supervisor, hostEnsure([a]), signal())).toMatchObject({
      ok: true,
    });
    expect(asked).toHaveLength(1);
    expect(host.calls).toHaveLength(1);
    // the running service with the same files needs nothing more
    expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({ ok: true });
    // other files need a new signature: the spent one does not start them
    const next = files("// agents v2");
    const r = await serveServiceOp(supervisor, hostEnsure([a], next), signal());
    expect(r).toMatchObject({ ok: false, error: { kind: "denied" } });
    expect(host.calls).toHaveLength(1);
    // a statement for exactly the start of other files, used once
    await supervisor.stop(SERVICE, signal());
    const forNext = await startStatement(m, next);
    m.consent.allowService(SERVICE, digestOf(next), "main.js");
    expect(await serveServiceOp(supervisor, hostEnsure([forNext], next), signal())).toMatchObject({
      ok: true,
    });
    await supervisor.stop(SERVICE, signal());
    expect(await serveServiceOp(supervisor, hostEnsure([forNext], next), signal())).toMatchObject({
      ok: false,
      error: { kind: "denied" },
    });
  });

  it("a start refused for consent keeps its signature for the retry; a started one spends it", async () => {
    const { m, supervisor, host, asked } = await hostFixture({ answers: ["not-now"] });
    const a = await startStatement(m);
    // the owner is away: the dialog is answered Not now, the start refused for consent
    expect(await serveServiceOp(supervisor, hostEnsure([a]), signal())).toMatchObject({
      ok: false,
      error: { kind: "consent_needed", reason: "not-now" },
    });
    expect(asked).toHaveLength(1);
    expect(host.calls).toEqual([]);
    // the person answers from the phone: the kernel delivers the signed machine consent …
    const consent = await m.passkey.sign(
      statement(
        "machine-consent",
        machineConsentSubject({
          switch: "host-services",
          service: SERVICE,
          digest: digestOf(files()),
          entry: "main.js",
        }),
        "device",
        T0,
      ),
    );
    expect(await m.signatures.applySigned({ type: "record", approval: consent })).toEqual({
      applied: true,
    });
    // … and retries the start with the same start approval: it was not spent by the refusal
    const retried = await serveServiceOp(supervisor, hostEnsure([a]), signal());
    expect(retried, JSON.stringify(retried)).toMatchObject({ ok: true });
    expect(host.calls).toHaveLength(1);
    // spent by the start: the same approval starts nothing again
    await supervisor.stop(SERVICE, signal());
    const again = await serveServiceOp(supervisor, hostEnsure([a]), signal());
    expect(again).toMatchObject({ ok: false, error: { kind: "denied" } });
    expect(
      signedApprovalRefusalOf(
        new SandboxScopeDeniedError((again as { error: { message: string } }).error.message),
      ),
    ).toEqual({ reason: "replayed", kind: "host-service" });
    expect(host.calls).toHaveLength(1);
  });

  it("the combined machine consent signed for the first start admits it", async () => {
    const { m, supervisor, host, asked } = await hostFixture();
    const combined = await m.passkey.sign(
      statement(
        "machine-consent",
        machineConsentSubject({
          switch: "host-services",
          service: SERVICE,
          digest: digestOf(files()),
          entry: "main.js",
        }),
        "device",
        T0,
      ),
    );
    // delivered as a recorded statement first (it turns host services on and approves it) …
    expect(await m.signatures.applySigned({ type: "record", approval: combined })).toEqual({
      applied: true,
    });
    // … and the kernel retries the start with it: no dialog, no other signature
    expect(await serveServiceOp(supervisor, hostEnsure([combined]), signal())).toMatchObject({
      ok: true,
    });
    expect(asked).toEqual([]);
    expect(host.calls).toHaveLength(1);
  });

  it("without enrolled keys a host start keeps the phase 1 behaviour", async () => {
    const { supervisor, host, asked } = await hostFixture({ keys: false });
    expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({ ok: true });
    expect(asked).toHaveLength(1);
    expect(host.calls).toHaveLength(1);
  });

  it("a supervisor with host consent but no signature checks starts no host service", async () => {
    const m = await aMachine({ keys: [] });
    const root = await scratch("cap-hs-");
    const host = echoLauncher();
    const supervisor = new ServiceSupervisor({
      deviceDir: join(root, "d"),
      workspace: join(root, "w"),
      launcher: () => undefined,
      hostLauncher: () => host.launcher,
      hostConsent: new HostConsent(m.consent, { queue: new PromptsQueue(m.dir) }),
      hostConsentWatch: false,
      socketAliasRoot: join(root, "a"),
    });
    cleanups.push(() => supervisor.stopAll({ includeHost: true, signal: signal() }));
    expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
      ok: false,
      error: { kind: "denied" },
    });
    expect(host.calls).toEqual([]);
  });

  it("approvals reach the service envelope unchanged", async () => {
    const { m, supervisor, host } = await hostFixture();
    await serveServiceOp(supervisor, hostEnsure([await startStatement(m)]), signal());
    const call = await hostCall(m, { modes: ["ask"] });
    const r = await serveServiceOp(
      supervisor,
      {
        op: "service.request",
        name: SERVICE,
        body: b64("ping"),
        timeoutMs: 5000,
        approvals: [call],
      },
      signal(),
    );
    expect(r).toMatchObject({ ok: true, result: { body: b64("echo:ping") } });
    // the service reads them first, unread by the machine, then the body
    expect(JSON.parse(host.envelopes.at(-1) as string)).toEqual({
      kind: "request",
      approvals: [call],
    });
    // and nothing when none was sent
    await serveServiceOp(
      supervisor,
      { op: "service.request", name: SERVICE, body: b64("ping"), timeoutMs: 5000 },
      signal(),
    );
    expect(JSON.parse(host.envelopes.at(-1) as string)).toEqual({ kind: "request" });
  });

  it("service ops take at most 32 well-formed approvals", async () => {
    const m = await aMachine();
    const a = await hostCall(m, { modes: ["ask"] });
    expect(parseServiceOpBody(hostEnsure([a]))).toMatchObject({ approvals: [a] });
    expect(() => parseServiceOpBody(hostEnsure(Array(33).fill(a)))).toThrow(/approvals/);
    expect(() =>
      parseServiceOpBody({
        op: "service.request",
        name: SERVICE,
        body: b64("x"),
        timeoutMs: 1,
        approvals: [{ statement: {} }],
      }),
    ).toThrow(/approvals/);
  });

  it("the event socket is the start's: a host service gets verified answers there", async () => {
    const { m, supervisor, host } = await hostFixture();
    await serveServiceOp(supervisor, hostEnsure([await startStatement(m)]), signal());
    const path = host.calls[0]?.env[DEVICE_SERVICE_EVENT_SOCKET_ENV] as string;
    const conn: Socket = createConnection(path);
    cleanups.push(() => {
      conn.destroy();
    });
    await new Promise<void>((resolve) => conn.once("connect", () => resolve()));
    const got = new Promise<ServiceVerifiedFrame | null>((resolve) => {
      const decoder = new ServiceMessageDecoder();
      conn.on("data", (chunk: Buffer) => {
        for (const msg of decoder.push(chunk)) {
          const head = Buffer.alloc(4);
          head.writeUInt32BE(msg.byteLength);
          resolve(parseServiceFrameFromMachine(new Uint8Array(Buffer.concat([head, msg]))));
        }
      });
    });
    conn.write(
      encodeServiceVerifyFrame({ op: "verify", id: "x1", approval: await hostCall(m, { a: 1 }) }),
    );
    expect((await got)?.result).toMatchObject({ valid: true, kind: "host-call", scope: { a: 1 } });
  });
});
