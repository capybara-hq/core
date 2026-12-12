import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outsideSandboxSubject } from "@capybara-hq/plugin-sdk";
import type { KernelRequest } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DialogBudget } from "../src/consent/dialog-budget.js";
import { outsideSandboxGate } from "../src/consent/outside-sandbox.js";
import {
  createMacOperationBackend,
  type MacOperationBackend,
} from "../src/exec/mac-operation-backend.js";
import { startMacOperationWorker } from "../src/exec/operation-worker.js";
import { serveOperationV3 } from "../src/server-ops.js";
import {
  createFakePasskey,
  DEVICE,
  type Machine,
  machine,
  ORIGIN,
  RP_ID,
  rules,
  statement,
  T0,
} from "./helpers/signing.js";
import { removeTempParent } from "./mac-temp-parent.js";
import { sealWorkspaceRuntime } from "./runtime-seal.js";

// A real command on this machine (the program's backend and operation worker, no fakes): a signed
// outside-sandbox call runs outside the sandbox and writes where the sandbox never lets it; the
// same call with a forged signature is refused before anything runs.

const unix = process.platform === "darwin" || process.platform === "linux";
let m: Machine;
let root: string;
let backend: MacOperationBackend;
let seal: { runtimeHash: string; cleanup: () => Promise<void> } | undefined;

beforeAll(async () => {
  if (!unix) return;
  m = await machine();
  // the owner allowed running outside the sandbox on this machine (the switch, not a signature)
  m.consent.set("outsideSandbox", "on");
  root = await realpath(await mkdtemp(join(tmpdir(), "cap-signed-outside-")));
  seal = await sealWorkspaceRuntime();
  const gate = outsideSandboxGate({
    consent: m.consent,
    dialog: () => ({
      ask: async () => {
        throw new Error("no dialog: the switch is on");
      },
    }),
    budget: new DialogBudget(),
  });
  backend = await createMacOperationBackend(
    {
      deviceId: DEVICE,
      instanceGeneration: "g",
      stateDir: m.dir,
      roots: { workspace: join(root, "w"), skills: join(root, "s"), tmp: join(root, "t") },
      fixed: () => ({ denyRead: [], protectedWrite: [], home: root, stateDir: m.dir }),
      outsideSandbox: (scope) => gate(scope),
      runtimeHash: seal.runtimeHash,
    },
    { startWorker: startMacOperationWorker },
  );
});
afterAll(async () => {
  if (!unix) return;
  await removeTempParent(DEVICE);
  await seal?.cleanup();
  await rm(root, { recursive: true, force: true });
  m.cleanup();
});

const signal = () => AbortSignal.timeout(50_000);

function request(operationId: string, command: string, approval: unknown): KernelRequest {
  return {
    type: "req",
    id: operationId,
    op: "exec",
    deadlineMs: 50_000,
    args: {
      scope: {
        operationId,
        admitBeforeMs: Date.now() + 50_000,
        deviceId: DEVICE,
        rootConversationId: "r",
        profileRevision: 0,
        ceilingRevision: "c",
        profile: "approve-for-me",
        actor: { accountId: "a", conversationId: "r" },
        tag: "t",
        rules: rules({ outsideSandbox: true, approvals: [approval as never] }),
      },
      command,
      cwd: root,
      timeoutMs: 30_000,
      maxOutputBytes: 4096,
    },
  };
}

describe.skipIf(!unix)("signed outside-sandbox calls on a real machine", () => {
  it("signed outside-sandbox runs, forged refused", async () => {
    const marker = join(root, "signed-marker");
    const command = `printf signed > ${marker}`;
    const subject = await outsideSandboxSubject({ command, cwd: root, timeoutMs: 30_000 });
    const signed = await m.passkey.sign(statement("outside-sandbox", subject, "call", T0));
    const owner = { log: m.log, signatures: m.signatures };
    const ok = await serveOperationV3(
      backend,
      { id: DEVICE },
      request("op-signed", command, signed),
      signal(),
      undefined,
      owner,
    );
    expect(ok).toMatchObject({ ok: true, result: { exitCode: 0 } });
    expect(await readFile(marker, "utf8")).toBe("signed");

    const forgedMarker = join(root, "forged-marker");
    const forgedCommand = `printf forged > ${forgedMarker}`;
    const stranger = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN });
    const forged = await stranger.sign(
      statement(
        "outside-sandbox",
        await outsideSandboxSubject({ command: forgedCommand, cwd: root, timeoutMs: 30_000 }),
        "call",
        T0,
      ),
    );
    const refused = await serveOperationV3(
      backend,
      { id: DEVICE },
      request("op-forged", forgedCommand, forged),
      signal(),
      undefined,
      owner,
    );
    expect(refused).toMatchObject({ ok: false, error: { kind: "denied" } });
    expect((refused as { error: { message: string } }).error.message).toMatch(
      /^approval_signature_invalid\[unknown_key kind=outside-sandbox\]: /,
    );
    expect(existsSync(forgedMarker)).toBe(false);
    // the signed statement is spent: replayed for another operation, it is refused too
    const replayed = await serveOperationV3(
      backend,
      { id: DEVICE },
      request("op-replayed", command, signed),
      signal(),
      undefined,
      owner,
    );
    expect((replayed as { error: { message: string } }).error.message).toMatch(
      /^approval_signature_invalid\[replayed kind=outside-sandbox\]: /,
    );
  });
});
