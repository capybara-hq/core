import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SANDBOX_SECCOMP_OPT } from "@capybara-hq/kernel";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_VALKEY_IMAGE } from "../src/containers.js";
import {
  type DeviceEngineGuardHarness,
  type GuardClient,
  type GuardResponse,
  startDeviceEngineGuardHarness,
} from "../src/device-engine-guard.js";
import { writeReadableFile } from "../src/isolation/readiness.js";
import {
  ENGINE_PROXY_IMAGE,
  freeLoopbackPort,
  ListeningOrExited,
  loopbackEngineProxyConfig,
} from "../src/isolation/stack.js";
import { waitFor } from "../src/kernel-helpers.js";

// The C2b replay (core#2312): device-docker's real request lines, recorded from plugins#554's
// docker-api.ts (fixtures/device-docker-requests.json; core imports no plugin), through the real
// pinned HAProxy with docker/sandbox-proxy/haproxy.cfg and the real device-engine guard, against a
// real Docker Engine. Each line has its expected outcome: forwarded with the Engine's status, or
// refused by HAProxy or the guard. The retired container and network create bodies do not
// pass the guard's allowlist (#2315; C4 replaces them): those lines are expected refusals, and the
// replay then creates the same names through the guard so the lines after them run on real
// containers.
//
// Linux only. The guard refuses an Engine socket in group 0, and Docker Desktop's is root:root;
// Desktop also reports no AppArmor (the attest refuses `facts_missing`) and cannot bind-mount a
// host Unix socket into a container (HAProxy could not reach the guard). The guard is not weakened
// for this: on Linux (CI) the socket is root:docker and the guard checks it as in production. On a
// Linux CI runner a missing Docker socket fails the file instead of skipping it.

const run = promisify(execFile);
const DOCKER_SOCKET = "/var/run/docker.sock";
const linux = process.platform === "linux";
if (linux && process.env.CI && !existsSync(DOCKER_SOCKET))
  throw new Error(`The replay needs ${DOCKER_SOCKET} on Linux CI`);
const skip = linux && existsSync(DOCKER_SOCKET) ? null : "Linux with a Docker Engine socket only";

/** Both fixtures run sleep in the pinned HAProxy image. The guard requires distinct image roles. */
const PINNED = `haproxy@${ENGINE_PROXY_IMAGE.slice(ENGINE_PROXY_IMAGE.indexOf("@") + 1)}`;
const EGRESS = TEST_VALKEY_IMAGE.replace(/:[^@]+@/, "@");
/** The guard socket's group, which only HAProxy joins (docker/compose.yaml's 10005). */
const SOCKET_GROUP = 10005;
const SANDBOX_PROXY_CONFIG = fileURLToPath(
  new URL("../../../docker/sandbox-proxy/haproxy.cfg", import.meta.url),
);

interface Recorded {
  op: string;
  method: string;
  target: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
}
const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/device-docker-requests.json", import.meta.url), "utf8"),
) as { requests: Recorded[] };

const DEVICE = randomUUID();
/** The plugin's file system and instance names, device-shaped as the guard's mount rule needs. */
const FS = `cap-device-${DEVICE}`;
const NAME = `${FS}-g1`;
const fill = (text: string, exec = "") =>
  text
    .replaceAll("{fs}", FS)
    .replaceAll("{name}", NAME)
    .replaceAll("{sandboxImage}", PINNED)
    .replaceAll("{egressImage}", EGRESS)
    .replaceAll("{exec}", exec);

/** A create body that passes the guard's allowlist (spec §2.6, the profile #2315 admits). */
function profileCreate() {
  return {
    Image: PINNED,
    User: "0",
    WorkingDir: "/",
    Cmd: ["sleep", "300"],
    Labels: { "dev.capybara.owner": "kernel" },
    HostConfig: {
      Privileged: false,
      CapDrop: ["ALL"],
      CapAdd: ["CHOWN", "KILL", "SETGID", "SETUID"],
      NetworkMode: "none",
      IpcMode: "private",
      SecurityOpt: ["no-new-privileges", SANDBOX_SECCOMP_OPT],
      NanoCpus: 500_000_000,
      ReadonlyRootfs: true,
      Tmpfs: { "/tmp": "size=16m,mode=1777,nosuid,nodev,noexec" },
      Runtime: "runc",
      Init: true,
      Memory: 64 * 1024 * 1024,
      MemorySwap: 64 * 1024 * 1024,
      PidsLimit: 1024,
    },
  };
}

/** The frames of a non-TTY exec stream: 8-byte header (stream, 0, 0, 0, big-endian length). */
function demux(raw: Buffer) {
  const out: { stream: number; text: string }[] = [];
  for (let at = 0; at + 8 <= raw.length; ) {
    const size = raw.readUInt32BE(at + 4);
    out.push({ stream: raw[at] ?? 0, text: raw.subarray(at + 8, at + 8 + size).toString() });
    at += 8 + size;
  }
  return out;
}

async function readToEnd(socket: Socket): Promise<Buffer> {
  const parts: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => parts.push(chunk));
  await new Promise<void>((resolve) => {
    socket.once("close", () => resolve());
    socket.once("end", () => resolve());
  });
  return Buffer.concat(parts);
}

const reasonOf = (answer: GuardResponse) =>
  answer.headers["content-type"]?.startsWith("application/json")
    ? (answer.json() as { code?: string; reason?: string })
    : {};

describe.skipIf(skip !== null)(
  "device-docker's request lines through HAProxy and the guard",
  () => {
    let guard: DeviceEngineGuardHarness;
    let proxy: StartedTestContainer | undefined;
    let port = 0;
    let configDir = "";

    /** A new connection through HAProxy that attested; the answer is checked by the caller. */
    async function attested(): Promise<{ client: GuardClient; answer: GuardResponse }> {
      const client = await guard.connect({ host: "127.0.0.1", port });
      return { client, answer: await client.attest() };
    }

    beforeAll(async () => {
      // As compose.yaml's one-shot does: the listen directory setgid in the socket group, so the
      // guard's socket (0660) is in 10005, a group the runner's user is not in and HAProxy joins.
      const socketDir = await mkdtemp("/tmp/cap-device-guard-");
      await run("docker", [
        "run",
        "--rm",
        "--user",
        "0",
        "--network",
        "none",
        "--entrypoint",
        "sh",
        "-v",
        `${socketDir}:/d`,
        ENGINE_PROXY_IMAGE,
        "-c",
        `chgrp ${SOCKET_GROUP} /d && chmod 2710 /d`,
      ]);
      await run("docker", ["pull", EGRESS]);
      guard = await startDeviceEngineGuardHarness({
        engineSocket: DOCKER_SOCKET,
        images: { sandbox: PINNED, egress: EGRESS },
        socketDir,
      });
      port = await freeLoopbackPort();
      configDir = await mkdtemp("/tmp/cap-sandbox-proxy-");
      await chmod(configDir, 0o755);
      const config = join(configDir, "haproxy.cfg");
      await writeReadableFile(
        config,
        loopbackEngineProxyConfig(await readFile(SANDBOX_PROXY_CONFIG, "utf8"), port),
      );
      proxy = await new SandboxProxyContainer(ENGINE_PROXY_IMAGE)
        .joining(SOCKET_GROUP)
        .withBindMounts([
          { source: config, target: "/usr/local/etc/haproxy/haproxy.cfg", mode: "ro" },
          { source: guard.dir, target: "/run/capybara-device-engine-guard", mode: "rw" },
        ])
        // HAProxy's own uid, in the guard socket's group, as in docker/compose.yaml.
        .withUser("99:99")
        .withNetworkMode("host")
        .withWaitStrategy(new ListeningOrExited(port, false))
        .start();
    });

    afterAll(async () => {
      await proxy?.stop();
      await guard?.close();
      if (configDir) await rm(configDir, { recursive: true, force: true });
      // Whatever a failed run left behind: only this run's device names.
      const names = [NAME, `${NAME}-egress`];
      await run("docker", ["rm", "-f", ...names]).catch(() => undefined);
      const volumes = ["workspace", "skills", "services", "bg"].map((v) => `${FS}-${v}`);
      await run("docker", ["volume", "rm", "-f", ...volumes, `${NAME}-egress-conf`]).catch(
        () => undefined,
      );
    });

    it("attests through HAProxy and reports this Engine's facts and the pinned images", async () => {
      const { client, answer } = await attested();
      expect(answer.status).toBe(200);
      expect(answer.json()).toMatchObject({
        deploymentId: guard.deploymentId,
        mode: "device-only",
        seccomp: true,
        apparmor: true,
        cgroupV2: true,
        images: { sandbox: true, egress: true },
      });
      client.destroy();
    });

    it("puts the guard socket in the socket group only HAProxy joins", async () => {
      const socket = await lstat(guard.socket);
      expect(socket.gid).toBe(SOCKET_GROUP);
      expect(socket.mode & 0o777).toBe(0o660);
      expect(process.getgroups?.() ?? []).not.toContain(SOCKET_GROUP);
    });

    it("replaces a forged x-capybara-src: HAProxy deletes the client's copy, then sets its own", async () => {
      // A value the guard refuses (a "/" is outside its source pattern): only HAProxy's own
      // value lets the challenge and the attest through.
      const forged = { "x-capybara-src": "forged/source" };
      const direct = await guard.connect();
      const refused = await direct.challenge(forged);
      expect(reasonOf(refused.response)).toEqual({
        code: "device_engine_guard",
        reason: "source_invalid",
      });
      direct.destroy();

      const client = await guard.connect({ host: "127.0.0.1", port });
      const challenge = await client.challenge(forged);
      expect(challenge.response.status, challenge.response.text).toBe(200);
      const attest = await client.attest(undefined, forged);
      expect(attest.status, attest.text).toBe(200);
      expect((await client.request("GET", "/v1.44/version", { headers: forged })).status).toBe(200);
      client.destroy();
    });

    it("refuses before the attest, with another secret, and off the allowlist", async () => {
      const early = await guard.connect({ host: "127.0.0.1", port });
      const refused = await early.request("GET", "/v1.44/version");
      expect(refused.status).toBe(403);
      expect(reasonOf(refused)).toEqual({ code: "device_engine_guard", reason: "not_attested" });
      early.destroy();

      const wrong = await guard.connect({ host: "127.0.0.1", port });
      const proof = await wrong.attest(Buffer.alloc(32, 9).toString("base64"));
      expect(reasonOf(proof)).toEqual({
        code: "device_engine_guard",
        reason: "caller_unauthenticated",
      });
      wrong.destroy();

      // HAProxy's own 403 (no guard body): a listing and /info never reach the guard.
      const { client } = await attested();
      for (const path of ["/v1.44/containers/json", "/v1.44/info", "/containers/json"]) {
        const answer = await client.request("GET", path);
        expect(answer.status, path).toBe(403);
        expect(answer.text, path).not.toContain("device_engine_guard");
      }
      client.destroy();
    });

    it("replays every recorded line with its expected outcome", async () => {
      let { client, answer } = await attested();
      expect(answer.status).toBe(200);
      let attestedAt = Date.now();
      let exec = "";
      const outcomes: string[] = [];

      /** Sends a recorded line on the attested connection, attesting again before 30 s pass. */
      async function send(line: Recorded, body?: unknown): Promise<GuardResponse> {
        if (Date.now() - attestedAt > 20_000) {
          expect((await client.attest()).status).toBe(200);
          attestedAt = Date.now();
        }
        const payload =
          body ?? (line.body ? JSON.parse(fill(JSON.stringify(line.body))) : undefined);
        const contentType = line.headers["content-type"];
        return client.request(line.method, fill(line.target, exec), {
          headers: contentType ? { "Content-Type": contentType } : {},
          ...(payload !== undefined
            ? { body: JSON.stringify(payload) }
            : line.method === "POST" && { body: "" }),
        });
      }

      // The pinned ACL already requires inline seccomp. Check its refusal, then
      // exercise the guard's independent policy on the same recorded body.
      async function legacyCreate(line: Recorded, reason: string) {
        const denied = await send(line);
        expect(denied.status, denied.text).toBe(403);
        expect(denied.text).not.toContain("device_engine_guard");
        client.destroy();
        ({ client, answer } = await attested());
        expect(answer.status).toBe(200);
        attestedAt = Date.now();

        const headers = { "x-capybara-src": "replay", "Content-Type": "application/json" };
        async function throughGuard(body: unknown) {
          const direct = await guard.connect();
          try {
            expect((await direct.attest(undefined, headers)).status).toBe(200);
            const response = await direct.request(line.method, fill(line.target), {
              headers,
              body: JSON.stringify(body),
            });
            if (response.status === 403) {
              // Hard refusals close the attested connection.
              await expect(direct.request("GET", "/v1.44/version", { headers })).rejects.toThrow();
            }
            return response;
          } finally {
            direct.destroy();
          }
        }
        const rejected = await throughGuard(JSON.parse(fill(JSON.stringify(line.body))));
        expect(rejected.status).toBe(403);
        expect(reasonOf(rejected)).toEqual({ code: "device_engine_guard", reason });
        const created = await send(line, profileCreate());
        expect(created.status, created.text).toBe(201);
      }

      // The fixture image has no /opt/cap agent. Seed only inert exec IDs on
      // this test's container for the separate start, stream and inspect replay.
      async function fixtureExec(command: "true" | "echo") {
        const { stdout } = await run("curl", [
          "--fail",
          "--silent",
          "--show-error",
          "--unix-socket",
          DOCKER_SOCKET,
          "-H",
          "Content-Type: application/json",
          "--data",
          JSON.stringify({
            AttachStdout: true,
            AttachStderr: true,
            Tty: false,
            Cmd: command === "true" ? ["true"] : ["echo", "replayed"],
          }),
          `http://localhost/v1.44/containers/${NAME}-egress/exec`,
        ]);
        const id = (JSON.parse(stdout) as { Id: string }).Id;
        expect(id).toMatch(/^[0-9a-f]{64}$/);
        return id;
      }

      async function upgrade(line: Recorded) {
        const started = await client.upgrade(fill(line.target, exec), JSON.stringify(line.body));
        expect(started.status).toBe(101);
        const frames = demux(await readToEnd(started.socket));
        // The upgrade is terminal for its connection: the next lines run on a new one.
        ({ client, answer } = await attested());
        attestedAt = Date.now();
        return frames;
      }

      /**
       * The exec's state once it exited: the Engine records the exit a moment after the stream
       * ends, so this waits on the recorded inspect line until it reports Running false.
       */
      async function exited(line: Recorded) {
        return waitFor(
          async () => {
            const got = await send(line);
            expect(got.status, got.text).toBe(200);
            const state = got.json<{ Running: boolean; ExitCode: number }>();
            return !state.Running && { Running: state.Running, ExitCode: state.ExitCode };
          },
          10_000,
          "the exec's exit in the Engine",
        );
      }

      const lines = fixture.requests;
      for (const [index, line] of lines.entries()) {
        const key = `${line.method} ${line.target}`;
        const where = `${index} ${line.op}: ${key}`;
        outcomes.push(where);
        const status = async (expected: number) => {
          const got = await send(line);
          expect(got.status, `${where}: ${got.text}`).toBe(expected);
          return got;
        };
        const refused = async (reason: string) => {
          const got = await send(line);
          expect(got.status, where).toBe(403);
          expect(reasonOf(got), where).toEqual({ code: "device_engine_guard", reason });
        };

        switch (key) {
          case "GET /v1.44/version":
            expect((await status(200)).json<{ ApiVersion?: string }>().ApiVersion).toBeDefined();
            break;
          case "POST /v1.44/volumes/create":
            await status(201);
            break;
          case "GET /v1.44/volumes/{fs}-workspace":
          case "DELETE /v1.44/volumes/{fs}-services":
          case "GET /v1.44/containers/{name}/json":
          case "GET /v1.44/containers/{name}-egress/json":
          case "DELETE /v1.44/containers/{name}?force=true":
          case "DELETE /v1.44/containers/{name}-egress?force=true":
          case "DELETE /v1.44/containers/{fs}?force=true":
          case "DELETE /v1.44/containers/{fs}-egress?force=true":
          case "DELETE /v1.44/networks/{name}-net":
          case "GET /v1.44/networks/cap-sandbox":
            // Forwarded: the Engine's own 404 (nothing of that name exists yet, or ever).
            expect(reasonOf(await status(404)).code).toBeUndefined();
            break;
          case "POST /v1.44/networks/create":
            // The plugin's networks carry its own labels, not the kernel's (`dev.capybara.owner`):
            // the guard refuses every network a kernel did not make (C4 makes them).
            await refused("network_refused");
            break;
          case "POST /v1.44/containers/create?name={name}-egress":
            await legacyCreate(line, "runtime_refused");
            break;
          case "POST /v1.44/containers/create?name={name}":
            await legacyCreate(line, "create_refused");
            break;
          case "POST /v1.44/containers/{name}-egress/start":
          case "POST /v1.44/containers/{name}/start":
          case "POST /v1.44/containers/{name}/stop?t=5":
          case "POST /v1.44/containers/{name}-egress/stop?t=5":
            await status(204);
            break;
          case "POST /v1.44/containers/{name}-egress/exec": {
            await refused("create_refused");
            client.destroy();
            ({ client, answer } = await attested());
            expect(answer.status).toBe(200);
            attestedAt = Date.now();
            const accepted = await send(line, {
              AttachStdout: true,
              AttachStderr: true,
              User: "0",
              Cmd: ["/opt/cap/supervisor", "version"],
            });
            expect(accepted.status, accepted.text).toBe(201);
            exec = await fixtureExec("true");
            break;
          }
          case "POST /v1.44/exec/{exec}/start": {
            await upgrade(line);
            const probe = await exited(lines[index + 1] as Recorded);
            expect(probe.ExitCode).toBe(0);
            exec = await fixtureExec("echo");
            expect(await upgrade(line)).toEqual([{ stream: 1, text: "replayed\n" }]);
            break;
          }
          case "GET /v1.44/exec/{exec}/json":
            expect(await exited(line)).toEqual({ Running: false, ExitCode: 0 });
            break;
          case "POST /v1.44/images/create?fromImage={sandboxImage}": {
            const pulled = await status(200);
            expect(pulled.text).not.toMatch(/"error"/);
            break;
          }
          case "GET /v1.44/images/{egressImage}/json":
            expect((await status(200)).json<{ RepoDigests: string[] }>().RepoDigests).toContain(
              EGRESS,
            );
            break;
          case "POST /v1.44/containers/{name}-egress/unpause": {
            // Not recorded: start and pause it first, so the unpause has something to do.
            const pause = { ...line, target: "/v1.44/containers/{name}-egress/pause" };
            expect(
              (await send({ ...line, target: "/v1.44/containers/{name}-egress/start" })).status,
            ).toBe(204);
            expect((await send(pause)).status).toBe(204);
            await status(204);
            break;
          }
          default:
            throw new Error(`No expected outcome for recorded line ${where}`);
        }
      }

      // The teardown lines, through the guard too: the recorded deletes on what now exists.
      const remove = lines.find(
        (l) => l.target === "/v1.44/containers/{name}?force=true",
      ) as Recorded;
      for (const target of [remove.target, "/v1.44/containers/{name}-egress?force=true"])
        expect((await send({ ...remove, target })).status, target).toBe(204);
      const volume = lines.find((l) => l.target === "/v1.44/volumes/{fs}-services") as Recorded;
      for (const name of [
        "{fs}-workspace",
        "{fs}-skills",
        "{fs}-services",
        "{fs}-bg",
        "{name}-egress-conf",
      ])
        expect((await send({ ...volume, target: `/v1.44/volumes/${name}` })).status, name).toBe(
          204,
        );

      // Every operation the transport uses was replayed.
      const replayed = outcomes.join("\n");
      for (const op of [
        "images/create",
        "images/{egressImage}/json",
        "/version",
        "containers/create",
        "/start",
        "/unpause",
        "/stop",
        "DELETE /v1.44/containers",
        "/exec",
        "volumes",
        "networks",
      ])
        expect(replayed, op).toContain(op);
      client.destroy();
    });
  },
);

/** A container that joins extra groups (HAProxy's uid 99 in the guard socket's group). */
class SandboxProxyContainer extends GenericContainer {
  joining(gid: number): this {
    this.hostConfig.GroupAdd = [String(gid)];
    this.hostConfig.ReadonlyRootfs = true;
    return this.withDroppedCapabilities("ALL").withSecurityOpt("no-new-privileges:true");
  }
}
