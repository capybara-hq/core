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
import { noWidening } from "./helpers/no-widening.js";
import { predicate } from "./helpers/private-host-predicate.js";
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

  it.each([false, true])(
    "drops only the invalid remembered host before dispatch (outside %s)",
    async (outside) => {
      m = await machine();
      const { backend, operation, asked } = gatedBackend();
      const host = "db.lan:5432";
      const good = "other.lan:1234";
      const original = await m.passkey.sign(statement("private-host", host, "device", T0));
      const other = await m.passkey.sign(statement("private-host", good, "device", T0));
      const bad = { ...original, signature: other.signature };
      const approvals = [bad, other];
      if (outside)
        approvals.push(
          await m.passkey.sign(
            statement("outside-sandbox", await outsideSandboxSubject(execArgs), "call", T0),
          ),
        );
      const events: unknown[] = [];
      const result = await serveOperationV3(
        backend,
        { id: DEVICE },
        req(
          scopeWith(
            rules({
              privateHosts: [host, good],
              approvals,
              ...(outside && { outsideSandbox: true }),
            }),
          ),
        ),
        signal,
        undefined,
        { log: m.log, signatures: m.signatures },
        (e) => events.push(e),
      );
      expect(result).toMatchObject({ ok: true });
      expect(asked).toEqual(outside ? [{ kind: "outside-sandbox" }] : []);
      const passed = operation.mock.calls[0]?.[1].rules;
      expect(passed?.privateHosts).toEqual([good]);
      expect(passed?.approvals).toEqual(approvals.slice(1));
      if (!outside) {
        const { allow, recorded } = predicate(passed?.privateHosts ?? []);
        expect(allow("db.lan", "10.0.0.5", 5432)).toBe(false);
        expect(allow("other.lan", "10.0.0.6", 1234)).toBe(true);
        expect(recorded).toEqual({ asks: [host], privateAccess: [good] });
      }
      expect(events).toEqual([
        {
          type: "signature.refused",
          kind: "private-host",
          reason: "bad_signature",
          digest: await statementDigestId(original.statement),
        },
      ]);
      const detail = m.logged().find((e) => e.op === "signature.refused")?.detail;
      expect(detail).toContain(host);
      expect(detail).toContain("remove and re-approve it on the device page");
    },
  );

  it.each([
    "bad conversation",
    "bad delegation",
    "bad unrelated delegation",
    "valid delegation",
  ] as const)("checks a rejected remembered host alongside a %s", async (alternative) => {
    m = await machine();
    const { backend, operation } = gatedBackend();
    const host = "db.lan:5432";
    const saved = await m.passkey.sign(statement("private-host", host, "device", T0));
    const other = await m.passkey.sign(
      alternative === "bad conversation"
        ? statement("private-host", host, "conversation", T0)
        : delegation(
            {
              kinds: ["private-host"],
              hosts: [alternative === "bad unrelated delegation" ? "other.lan:5432" : host],
            },
            T0,
          ),
    );
    const valid = alternative === "valid delegation";
    const events: unknown[] = [];
    const result = await serveOperationV3(
      backend,
      { id: DEVICE },
      req(
        scopeWith(
          rules({
            privateHosts: [host],
            approvals: [
              { ...saved, signature: other.signature },
              valid ? other : { ...other, signature: saved.signature },
            ],
          }),
        ),
      ),
      signal,
      undefined,
      { log: m.log, signatures: m.signatures },
      (e) => events.push(e),
    );
    if (alternative === "bad unrelated delegation") {
      expect(result).toMatchObject({ ok: true });
      expect(operation.mock.calls[0]?.[1].rules?.privateHosts).toEqual([]);
      return;
    }
    if (!valid) {
      expect(result).toMatchObject({ ok: false });
      expect(operation).not.toHaveBeenCalled();
      return;
    }
    expect(result).toMatchObject({ ok: true });
    expect(operation.mock.calls[0]?.[1].rules).toMatchObject({
      privateHosts: [host],
      approvals: [other],
    });
    expect(events).toEqual([
      {
        type: "signature.refused",
        kind: "private-host",
        reason: "bad_signature",
        digest: await statementDigestId(saved.statement),
      },
    ]);
    expect(m.logged().find((e) => e.op === "signature.refused")?.detail).toContain(host);
  });

  it("commands.log records the admitting signatures", async () => {
    m = await machine();
    const { backend } = gatedBackend();
    const host = await m.passkey.sign(statement("private-host", "db.lan:5432", "device", T0));
    const d = await m.passkey.sign(
      delegation({ kinds: ["directory"], directories: ["/srv/me/src"] }, T0),
    );
    const res = await serveOperationV3(
      backend,
      { id: DEVICE },
      req(
        scopeWith(
          rules({
            writeRoots: [WORKSPACE, "/srv/me/src/app"],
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

describe("no operation is served unchecked", () => {
  const scopeOf = (r: OperationRules) => ({
    operationId: "op-u",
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

  it("every scoped operation passes the owner's signature checks before the backend", async () => {
    const operation = vi.fn();
    const start = vi.fn();
    const backend = {
      operation,
      background: { start },
    } as unknown as MacOperationBackend;
    const checked: string[] = [];
    const signatures = noWidening();
    const owner = {
      signatures: {
        ...signatures,
        admitWidening: async (...a: Parameters<typeof signatures.admitWidening>) => {
          checked.push(a[0].exec ? "exec" : "file");
          return signatures.admitWidening(...a);
        },
      },
    };
    const widening = scopeOf(rules({ writeRoots: ["/srv/data"], privateHosts: ["db.lan:5432"] }));
    for (const [op, args] of [
      ["exec", { scope: widening, command: "x", timeoutMs: 100, maxOutputBytes: 100 }],
      [
        "backgroundStart",
        {
          scope: widening,
          command: "x",
          timeoutMs: 100,
          maxOutputBytes: 100,
          taskId: "t1",
          outputPath: "/srv/data/out",
          retainUntilMs: T0 + 120_000,
        },
      ],
      ["writeFile", { scope: widening, path: "/srv/data/f", dataB64: "QQ==" }],
      ["stat", { scope: widening, path: "/srv/data/f" }],
    ] as const) {
      const res = await serveOperationV3(
        backend,
        { id: DEVICE },
        { type: "req", id: op, op, args, deadlineMs: 1000 } as KernelRequest,
        signal,
        undefined,
        owner,
      );
      expect([op, res]).toMatchObject([op, { ok: false, error: { kind: "denied" } }]);
    }
    expect(checked).toEqual(["exec", "exec", "file", "file"]);
    expect(operation).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("the owner and its signature checks are required by the types", () => {
    const backend = {} as MacOperationBackend;
    const req = { type: "req", id: "x", op: "stat", args: {}, deadlineMs: 1 } as KernelRequest;
    // @ts-expect-error: no owner, so no signature checks: refused at compile time
    void (() => serveOperationV3(backend, { id: DEVICE }, req, signal));
    // @ts-expect-error: an owner without signature checks is not an owner
    void (() => serveOperationV3(backend, { id: DEVICE }, req, signal, undefined, {}));
  });
});
