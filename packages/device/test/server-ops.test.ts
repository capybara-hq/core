import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type OperationRules,
  outsideSandboxSubject,
  type SandboxOperationScope,
  statementDigestId,
} from "@capybara-hq/plugin-sdk";
import type { KernelRequest } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandLog } from "../src/command-log.js";
import type { Dialog } from "../src/consent/dialog.js";
import { DialogBudget } from "../src/consent/dialog-budget.js";
import { outsideSandboxGate } from "../src/consent/outside-sandbox.js";
import type { MacOperationBackend } from "../src/exec/mac-operation-backend.js";
import { serveOperationV3 } from "../src/server-ops.js";
import {
  createFakePasskey,
  DEVICE,
  delegation,
  type Machine,
  machine,
  ORIGIN,
  RP_ID,
  rules,
  statement,
  T0,
  WORKSPACE,
} from "./helpers/signing.js";

const signal = new AbortController().signal;

describe("CommandLog", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("rotates at the size limit", () => {
    dir = mkdtempSync(join(tmpdir(), "device-log-"));
    writeFileSync(join(dir, "commands.log"), "x".repeat(100));
    const log = new CommandLog(dir, 100);
    log.append({ time: "t", op: "exec", tag: "a", actor: null, exitCode: 0 });
    expect(readFileSync(join(dir, "commands.log.1"), "utf8")).toBe("x".repeat(100));
    expect(readFileSync(join(dir, "commands.log"), "utf8")).toContain('"op":"exec"');
  });
});

describe("signatures before anything runs", () => {
  let m: Machine;
  afterEach(() => m.cleanup());

  /** A backend whose exec passes the real outside-sandbox gate with a recording dialog. */
  function gatedBackend() {
    const asked: unknown[] = [];
    const dialog: Dialog = {
      ask: async (q) => {
        asked.push(q);
        return { answer: "allow" };
      },
    };
    const gate = outsideSandboxGate({
      consent: m.consent,
      dialog: () => dialog,
      budget: new DialogBudget(),
    });
    const operation = vi.fn(async (_h: unknown, scope: SandboxOperationScope) => ({
      exec: async () => {
        if (scope.rules?.outsideSandbox) await gate({ admitBeforeMs: Date.now() + 60_000 });
        return { stdout: "", stderr: "", exitCode: 0, truncated: false, timedOut: false };
      },
    }));
    return { backend: { operation } as unknown as MacOperationBackend, operation, asked };
  }

  const scopeWith = (r: OperationRules, operationId = "op-s") => ({
    operationId,
    admitBeforeMs: T0 + 60_000,
    deviceId: DEVICE,
    rootConversationId: "r",
    profileRevision: 0,
    ceilingRevision: "c",
    profile: "approve-for-me",
    actor: { accountId: "a", conversationId: "r" },
    tag: "t",
    rules: r,
  });
  const execArgs = { command: "make", timeoutMs: 1000 };
  const req = (scope: unknown) =>
    ({
      type: "req",
      id: "q",
      op: "exec",
      args: { scope, ...execArgs, maxOutputBytes: 100 },
      deadlineMs: 1000,
    }) as KernelRequest;

  it("forged approval shows no dialog", async () => {
    m = await machine();
    const { backend, operation, asked } = gatedBackend();
    const stranger = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN });
    const subject = await outsideSandboxSubject(execArgs);
    const forged = await stranger.sign(statement("outside-sandbox", subject, "call", T0));
    const events: unknown[] = [];
    const res = await serveOperationV3(
      backend,
      { id: DEVICE },
      req(scopeWith(rules({ outsideSandbox: true, approvals: [forged] }))),
      signal,
      undefined,
      { log: m.log, signatures: m.signatures },
      (e) => events.push(e),
    );
    expect(res).toMatchObject({ ok: false, error: { kind: "denied" } });
    expect((res as { error: { message: string } }).error.message).toMatch(
      /^approval_signature_invalid\[unknown_key kind=outside-sandbox\]: /,
    );
    // nothing reached the backend, so no dialog and no worker
    expect(operation).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
    expect(events).toEqual([
      {
        type: "signature.refused",
        kind: "outside-sandbox",
        reason: "unknown_key",
        digest: await statementDigestId(forged.statement),
      },
    ]);
    expect(m.logged().find((e) => e.op === "signature.refused")).toBeDefined();
    // the person's own signature reaches the dialog (the machine switch is still off)
    const signed = await m.passkey.sign(statement("outside-sandbox", subject, "call", T0));
    const ok = await serveOperationV3(
      backend,
      { id: DEVICE },
      req(scopeWith(rules({ outsideSandbox: true, approvals: [signed] }), "op-t")),
      signal,
      undefined,
      { log: m.log, signatures: m.signatures },
    );
    expect(ok).toMatchObject({ ok: true });
    expect(asked).toEqual([{ kind: "outside-sandbox" }]);
  });

  it("commands.log records the admitting signatures", async () => {
    m = await machine();
    const { backend } = gatedBackend();
    const host = await m.passkey.sign(statement("private-host", "db.lan:5432", "device", T0));
    const d = await m.passkey.sign(
      delegation({ kinds: ["directory"], directories: ["/home/me/src"] }, T0),
    );
    const res = await serveOperationV3(
      backend,
      { id: DEVICE },
      req(
        scopeWith(
          rules({
            writeRoots: [WORKSPACE, "/home/me/src/app"],
            privateHosts: ["db.lan:5432"],
            approvals: [host, d],
          }),
        ),
      ),
      signal,
      undefined,
      { log: m.log, signatures: m.signatures },
    );
    expect(res).toMatchObject({ ok: true });
    const entry = m.logged().find((e) => e.op === "exec");
    expect(entry?.signatures).toEqual([
      {
        keyId: m.passkey.key.keyId,
        kind: "directory",
        digest: await statementDigestId(d.statement),
        via: "delegation",
      },
      {
        keyId: m.passkey.key.keyId,
        kind: "private-host",
        digest: await statementDigestId(host.statement),
        via: "approval",
      },
    ]);
  });
});
