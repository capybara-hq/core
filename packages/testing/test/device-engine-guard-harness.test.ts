import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type DeviceEngineGuardHarness,
  GUARD_TEST_IMAGES,
  startDeviceEngineGuardHarness,
} from "../src/index.js";

const ENGINE_ID = "0d0d0d0d-1111-4222-8333-444455556666";

/** A minimal Engine on a Unix socket: `/info` with the facts every placement needs, nothing else. */
async function startEngine(dir: string) {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const send = (status: number, value: unknown) => {
      const body = JSON.stringify(value);
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
      });
      res.end(body);
    };
    if (req.url === "/v1.44/info")
      return send(200, {
        ID: ENGINE_ID,
        ServerVersion: "29.1.0",
        SecurityOptions: ["name=apparmor", "name=seccomp,profile=builtin"],
        CgroupVersion: "2",
        Runtimes: { runc: { path: "runc" } },
      });
    if (req.url === "/v1.44/version") return send(200, { Version: "29.1.0" });
    send(404, { message: "no such image" });
  });
  const path = join(dir, "engine.sock");
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("the device-engine guard harness", () => {
  const stops: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop();
  });

  async function start(
    extra: { socketDir?: string } = {},
  ): Promise<{ guard: DeviceEngineGuardHarness; seen: string[] }> {
    const dir = await mkdtemp("/tmp/cap-harness-");
    stops.push(() => rm(dir, { recursive: true, force: true }));
    const engine = await startEngine(dir);
    stops.push(engine.close);
    const guard = await startDeviceEngineGuardHarness({
      engineSocket: engine.path,
      engineOwnerUid: process.getuid?.() ?? 0,
      allowMissingSourceForTests: true,
      ...extra,
    });
    stops.push(() => guard.close());
    return { guard, seen: engine.seen };
  }

  it("starts the real guard with fresh secrets and K, and attests through challenge and proof", async () => {
    const { guard, seen } = await start();
    expect(Buffer.from(guard.callerSecret, "base64")).toHaveLength(32);
    expect(guard.deploymentId).toMatch(/^[0-9a-f-]{36}$/);
    expect(guard.images).toEqual(GUARD_TEST_IMAGES);
    const key = await lstat(guard.keyPath);
    expect(key.mode & 0o777).toBe(0o440);
    expect((await lstat(guard.socket)).mode & 0o777).toBe(0o660);
    expect((await lstat(guard.dir)).mode & 0o777).toBe(0o710);

    const client = await guard.connect();
    const answer = await client.attest();
    expect(answer.status).toBe(200);
    expect(answer.json()).toMatchObject({
      deploymentId: guard.deploymentId,
      mode: "device-only",
      seccomp: true,
      apparmor: true,
      cgroupV2: true,
      images: { sandbox: false, egress: false },
    });
    // The same connection carries the business request the attest unlocked.
    expect((await client.request("GET", "/v1.44/version")).json()).toEqual({ Version: "29.1.0" });
    expect(client.closed).toBe(false);
    expect(seen).toContain("GET /v1.44/version");
    expect(seen).not.toContain("GET /_capybara/attest");
  });

  it("refuses a business request before the attest and an attest with another secret", async () => {
    const { guard } = await start();
    const early = await guard.connect();
    const refused = await early.request("GET", "/v1.44/version");
    expect(refused.status).toBe(403);
    expect(refused.json()).toEqual({ code: "device_engine_guard", reason: "not_attested" });

    const wrong = await guard.connect();
    const answer = await wrong.attest(Buffer.alloc(32, 7).toString("base64"));
    expect(answer.status).toBe(403);
    expect(answer.json()).toEqual({
      code: "device_engine_guard",
      reason: "caller_unauthenticated",
    });
    expect(guard.refusals).toEqual(["not_attested", "caller_unauthenticated"]);
  });

  it("listens in a directory the caller prepared, whose group the socket inherits", async () => {
    // Production's one-shot makes the directory setgid in the socket group; the guard's socket
    // inherits it with no chown (here the process's own group: a test cannot chgrp to another,
    // and macOS drops the setgid bit outside the user's groups, inheriting the group anyway).
    const socketDir = await mkdtemp("/tmp/cap-harness-sock-");
    await chmod(socketDir, 0o2710);
    const { guard } = await start({ socketDir });
    expect(guard.dir).toBe(socketDir);
    expect((await lstat(guard.socket)).gid).toBe((await lstat(socketDir)).gid);
    expect((await (await guard.connect()).attest()).status).toBe(200);
    await guard.close();
    await expect(lstat(socketDir)).rejects.toThrow(/ENOENT/);
    await expect(
      startDeviceEngineGuardHarness({ engineSocket: "/nonexistent", socketDir, socketGid: 1 }),
    ).rejects.toThrow(/socketDir or socketGid/);
  });
});
