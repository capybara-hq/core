import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SandboxOperationOutcomeUnknownError,
  SandboxPermissionUnsupportedError,
  SandboxScopeDeniedError,
  SandboxScopeValidationError,
  SandboxWorkUnsettledError,
} from "@capybara-hq/plugin-sdk";
import type { KernelRequest } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandLog } from "../src/command-log.js";
import type { MacOperationBackend } from "../src/exec/mac-operation-backend.js";
import { serveOperationV3 } from "../src/server-ops.js";
import { testOwner } from "./helpers/no-widening.js";

/** The widening parts these tests treat as signed (the signatures have their own tests). */
const SIGNED = { roots: ["/work"], hosts: ["db.lan:5432"], outside: true };

const scope = {
  operationId: "op",
  admitBeforeMs: 1000,
  deviceId: "d",
  rootConversationId: "r",
  profileRevision: 0,
  ceilingRevision: "c",
  profile: "approve-for-me",
  actor: { accountId: "a", conversationId: "r" },
  tag: "op",
  rules: { writeRoots: ["/work"], privateHosts: ["db.lan:5432"], publicNetwork: "open" },
};
const handle = { id: "d" };
const request = (op: string, args: unknown) =>
  ({ type: "req", id: "request", op, args, deadlineMs: 1000 }) as KernelRequest;
const signal = new AbortController().signal;
describe("dormant v3 dispatch", () => {
  it("validates before any factory and runs an exec under its scope's rules", async () => {
    const exec = vi.fn(async () => ({
        stdout: "",
        stderr: "",
        exitCode: 0,
        truncated: false,
        timedOut: false,
      })),
      operation = vi.fn(async () => ({ exec }));
    const backend = { operation } as unknown as MacOperationBackend;
    expect(
      await serveOperationV3(
        backend,
        handle,
        request("exec", { command: "true", timeoutMs: 100, maxOutputBytes: 100 }),
        signal,
        undefined,
        testOwner(SIGNED),
      ),
    ).toMatchObject({ ok: false });
    expect(operation).not.toHaveBeenCalled();
    // the old per-exec limits and grants are unknown fields now
    expect(
      await serveOperationV3(
        backend,
        handle,
        request("exec", {
          scope,
          command: "true",
          timeoutMs: 100,
          maxOutputBytes: 100,
          limits: {},
        }),
        signal,
        undefined,
        testOwner(SIGNED),
      ),
    ).toMatchObject({ ok: false });
    expect(operation).not.toHaveBeenCalled();
    expect(
      await serveOperationV3(
        backend,
        handle,
        request("exec", { scope, command: "true", timeoutMs: 100, maxOutputBytes: 100 }),
        signal,
        undefined,
        testOwner(SIGNED),
      ),
    ).toMatchObject({ ok: true });
    expect(operation).toHaveBeenCalledWith(
      handle,
      expect.objectContaining({ rules: scope.rules }),
      signal,
    );
    expect(exec).toHaveBeenCalledWith({
      command: "true",
      timeoutMs: 100,
      maxOutputBytes: 100,
      signal,
    });
  });

  it("preserves denial, unsupported and unknown outcomes without native fallback", async () => {
    for (const [error, kind] of [
      [new SandboxScopeDeniedError("denied"), "denied"],
      [new SandboxPermissionUnsupportedError("unsupported"), "unsupported"],
      [new SandboxWorkUnsettledError("unsettled"), "unsettled"],
      [new SandboxOperationOutcomeUnknownError("unknown"), "unknown"],
      [new SandboxScopeValidationError("invalid"), "invalid"],
    ] as const) {
      const raw = vi.fn();
      const backend = {
        operation: async () => {
          throw error;
        },
        stat: raw,
      } as unknown as MacOperationBackend;
      expect(
        await serveOperationV3(
          backend,
          handle,
          request("stat", { scope, path: "/work/file" }),
          signal,
          undefined,
          testOwner(SIGNED),
        ),
      ).toMatchObject({ ok: false, error: { kind } });
      expect(raw).not.toHaveBeenCalled();
    }
  });
  it("refuses a scope without the operation's rules with the typed invalid kind, before any factory", async () => {
    const operation = vi.fn();
    const backend = { operation } as unknown as MacOperationBackend;
    const { rules: _rules, ...bare } = scope;
    for (const bad of [
      {
        ...bare,
        filesystem: { kind: "scoped", projectRoot: "/work", writeRoots: ["/work"] },
        network: { kind: "none" },
      },
      { ...scope, rules: { ...scope.rules, writeRoots: "instance" } },
    ]) {
      const response = await serveOperationV3(
        backend,
        handle,
        request("stat", { scope: bad, path: "/work/f" }),
        signal,
        undefined,
        testOwner(SIGNED),
      );
      expect(response).toMatchObject({ ok: false });
    }
    expect(operation).not.toHaveBeenCalled();
  });
  it("preparation exposes its own narrow factory and encodes native bytes", async () => {
    const readFile = vi.fn(async () => ({ data: new Uint8Array([65]), truncated: false })),
      prepare = vi.fn(async () => ({ readFile }));
    const backend = { prepare } as unknown as MacOperationBackend;
    const prep = {
      operationId: "prep",
      deviceId: "d",
      purpose: "skills",
      writeRoots: ["/skills"],
      tag: "prep",
    };
    expect(
      await serveOperationV3(
        backend,
        handle,
        request("prepareReadFile", { scope: prep, path: "/skills/marker", maxBytes: 10 }),
        signal,
        undefined,
        testOwner(SIGNED),
      ),
    ).toMatchObject({ ok: true, result: { dataB64: "QQ==", truncated: false } });
    expect(prepare).toHaveBeenCalledWith(handle, prep, signal);
    expect(readFile).toHaveBeenCalledWith("/skills/marker", { maxBytes: 10, signal });
  });
});

describe("the command log", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const entries = () =>
    readFileSync(join(dir, "commands.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  it("rules logged per operation", async () => {
    dir = mkdtempSync(join(tmpdir(), "device-rules-log-"));
    const log = new CommandLog(dir);
    const result = { stdout: "", stderr: "", exitCode: 0, truncated: false, timedOut: false };
    const backend = {
      operation: async () => ({ exec: async () => result }),
    } as unknown as MacOperationBackend;
    const outside = {
      ...scope,
      operationId: "op2",
      rules: { ...scope.rules, outsideSandbox: true },
    };
    for (const s of [scope, outside])
      await serveOperationV3(
        backend,
        handle,
        request("exec", { scope: s, command: "echo hi", timeoutMs: 100, maxOutputBytes: 100 }),
        signal,
        undefined,
        testOwner(SIGNED, { log }),
      );
    const [first, second] = entries();
    expect(first).toMatchObject({
      op: "exec",
      isolation: "restricted",
      actor: { accountId: "a", conversationId: "r" },
      detail: "rules: write /work; private db.lan:5432",
    });
    expect(second).toMatchObject({
      isolation: "full",
      grantSource: "call approval",
      detail: "rules: write /work; private db.lan:5432; outside the sandbox",
    });
    // never the command
    expect(readFileSync(join(dir, "commands.log"), "utf8")).not.toContain("echo hi");
  });

  it("carries dropped and conflicting paths and a merge error to the deployment and logs them", async () => {
    dir = mkdtempSync(join(tmpdir(), "device-dropped-log-"));
    const log = new CommandLog(dir);
    const result = {
      stdout: "",
      stderr: "",
      exitCode: 0,
      truncated: false,
      timedOut: false,
      dropped: ["/work/.git", "/work/sub/.envrc"],
      droppedCount: 3,
      conflicts: ["/work/a.txt"],
      conflictCount: 1,
      mergeError: "the overlay is over its size limit; kept in its overlay directory",
    };
    const backend = {
      operation: async () => ({ exec: async () => result }),
    } as unknown as MacOperationBackend;
    const res = await serveOperationV3(
      backend,
      handle,
      request("exec", { scope, command: "x", timeoutMs: 100, maxOutputBytes: 100 }),
      signal,
      undefined,
      testOwner(SIGNED, { log }),
    );
    expect(res).toMatchObject({
      ok: true,
      result: {
        dropped: ["/work/.git", "/work/sub/.envrc"],
        droppedCount: 3,
        conflicts: ["/work/a.txt"],
        conflictCount: 1,
        mergeError: expect.stringContaining("size limit"),
      },
    });
    expect(entries()[0]).toMatchObject({
      dropped: ["/work/.git", "/work/sub/.envrc"],
      conflicts: ["/work/a.txt"],
      detail: expect.stringMatching(/dropped 3 path\(s\).*kept 1 path\(s\).*nothing merged/),
    });
  });
});
