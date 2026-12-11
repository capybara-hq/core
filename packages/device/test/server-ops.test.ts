import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type KernelRequest, parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { CommandLog } from "../src/command-log.js";
import type { MacOperationBackend } from "../src/exec/mac-operation-backend.js";
import { DeviceProjectRefusedError } from "../src/exec/types.js";
import { serveOperationV3 } from "../src/server-ops.js";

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

describe("project refusals", () => {
  it("answers a project refusal as project_refused with its code", async () => {
    const message = "The path is another connection's";
    const backend = {
      browse: async () => ({
        list: async () => {
          throw new DeviceProjectRefusedError("other-connection", message);
        },
      }),
    } as unknown as MacOperationBackend;
    const scope = {
      operationId: "browse",
      admitBeforeMs: 1000,
      deviceId: "d",
      accountId: "a",
      ceilingRevision: "c",
      readRoots: ["/elsewhere"],
      tag: "browse",
    };
    const response = await serveOperationV3(
      backend,
      { id: "d" },
      {
        type: "req",
        id: "request",
        op: "browseList",
        args: { scope, path: "/elsewhere", limit: 10 },
        deadlineMs: 1000,
      } as KernelRequest,
      new AbortController().signal,
    );
    expect(response).toEqual({
      type: "res",
      id: "request",
      ok: false,
      error: { kind: "project_refused", refusal: "other-connection", message },
    });
    if (response.ok) throw new Error("expected a refusal");
    expect(parseDeviceFrame({ ok: response.ok, error: response.error }, "res")).toEqual({
      ok: false,
      error: { kind: "project_refused", refusal: "other-connection", message },
    });
  });
});
