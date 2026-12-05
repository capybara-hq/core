import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createSocket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ExtensionSandboxCapacityError,
  ExtensionSandboxUnconfirmedCleanupError,
  probeExtensionSandboxChecks,
  startExtensionSandbox,
  sweepExtensionSandboxOrphans,
} from "../../src/extensions/isolated/sandbox.js";

const IMAGE = `sha256:${"a".repeat(64)}`;
const ID = "b".repeat(64);
const SANDBOX_ID = "11111111-1111-4111-8111-111111111111";
const NAME = `capybara-extension-${SANDBOX_ID}`;

let root: string;
let daemon: Server;
let postgres: ReturnType<typeof createSocket>;
let engineUrl: string;
let packageRoot: string;
let postgresSocket: string;
let attached: Duplex | undefined;
let received: Buffer[];
let requests: string[];
let options: Record<string, unknown>;
let securityOptions: string[];
let imageVolumes: Record<string, object> | null;
let createWarning: string[];
let atCapacity: boolean;
let unsuccessfulRemovals: number;
let loseStart: boolean;
let containers: object[];
let sweepConflict: boolean;

function dockerFrame(type: number, value: string): Buffer {
  const bytes = Buffer.from(value);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(bytes.length, 4);
  return Buffer.concat([header, bytes]);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp("/tmp/cap-isolated-"));
  packageRoot = join(root, "package");
  await mkdir(packageRoot);
  postgresSocket = join(root, `.pg-${SANDBOX_ID}.5432`);
  requests = [];
  received = [];
  options = {};
  attached = undefined;
  securityOptions = ["name=userns", "name=seccomp,profile=builtin", "name=cgroupns"];
  imageVolumes = null;
  createWarning = [];
  atCapacity = false;
  unsuccessfulRemovals = 0;
  loseStart = false;
  containers = [];
  sweepConflict = false;
  postgres = createSocket();
  postgres.listen(postgresSocket);
  daemon = createServer(async (req, res) => {
    const path = req.url?.replace(/^\/v\d+\.\d+/, "") ?? "";
    requests.push(`${req.method} ${path}`);
    if (path === "/info") {
      res.end(
        JSON.stringify({
          OSType: "linux",
          CgroupDriver: "systemd",
          CgroupVersion: "2",
          MemoryLimit: true,
          SwapLimit: true,
          CpuCfsPeriod: true,
          CpuCfsQuota: true,
          PidsLimit: true,
          SecurityOptions: securityOptions,
        }),
      );
    } else if (path.startsWith("/images/")) {
      res.end(JSON.stringify({ Id: IMAGE, Os: "linux", Config: { Volumes: imageVolumes } }));
    } else if (path.startsWith("/containers/json?")) {
      res.end(JSON.stringify(containers));
    } else if (path.startsWith("/containers/create?")) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      options = JSON.parse(Buffer.concat(chunks).toString());
      if (loseStart) res.destroy();
      else if (atCapacity) {
        res.writeHead(503, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            code: "extension_sandbox_capacity",
            limit: 256,
            kind: "vaults",
          }),
        );
      } else if (createWarning.length) res.writeHead(502).end();
      else res.writeHead(201).end(JSON.stringify({ Id: ID }));
    } else if (req.method === "DELETE") {
      if (unsuccessfulRemovals > 0) {
        unsuccessfulRemovals--;
        res.writeHead(500).end();
      } else if (!path.includes("force=true") && sweepConflict) {
        sweepConflict = false;
        res.writeHead(409).end();
      } else {
        attached?.end();
        res.writeHead(204).end();
      }
    } else {
      res.writeHead(404).end();
    }
  });
  daemon.on("upgrade", (req, socket, head) => {
    requests.push(`ATTACH ${req.url ?? ""}`);
    attached = socket;
    if (head.length) received.push(head);
    socket.on("data", (bytes: Buffer) => received.push(bytes));
    const stdout = dockerFrame(1, "hello");
    socket.write("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    socket.write(stdout.subarray(0, 4));
    socket.write(Buffer.concat([stdout.subarray(4), dockerFrame(2, "diagnostic")]));
  });
  daemon.listen(0, "127.0.0.1");
  await Promise.all([once(postgres, "listening"), once(daemon, "listening")]);
  const address = daemon.address();
  if (!address || typeof address === "string") throw new Error("Missing test daemon listener");
  engineUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  attached?.destroy();
  await Promise.all([
    new Promise<void>((resolve) => daemon.close(() => resolve())),
    new Promise<void>((resolve) => postgres.close(() => resolve())),
  ]);
  await rm(root, { recursive: true, force: true });
});

const start = (db = true) =>
  startExtensionSandbox({
    engineUrl,
    image: IMAGE,
    packageRoot,
    stagingDir: root,
    sandboxId: SANDBOX_ID,
    ...(db && { postgresSocket }),
  });

describe("supervisor readiness checks (plan task 1.4j)", () => {
  const probe = (over: Partial<Parameters<typeof probeExtensionSandboxChecks>[0]> = {}) =>
    probeExtensionSandboxChecks({
      engineUrl,
      image: IMAGE,
      socketDir: root,
      postgresSocket,
      ...over,
    });

  it("passes every check on a ready supervisor", async () => {
    expect(await probe()).toEqual({ ok: true });
  });

  it("names the first check that fails", async () => {
    expect(await probe({ engineUrl: "http://127.0.0.1:1" })).toMatchObject({
      ok: false,
      check: "guard_reachability",
    });
    securityOptions = ["name=seccomp,profile=builtin"];
    expect(await probe()).toMatchObject({
      ok: false,
      check: "engine_runtime",
      message: "The Docker daemon does not provide mandatory extension isolation",
    });
    securityOptions = ["name=userns", "name=seccomp,profile=builtin"];
    imageVolumes = { "/data": {} };
    expect(await probe()).toMatchObject({ ok: false, check: "image" });
    imageVolumes = null;
    expect(await probe({ postgresSocket: join(root, "missing.sock") })).toMatchObject({
      ok: false,
      check: "postgres_socket",
      message: "The isolated runtime requires a real local socket",
    });
  });
});

describe("isolated extension OCI runner", () => {
  it("reports when the extension sandbox vault capacity is reached", async () => {
    atCapacity = true;
    await expect(start()).rejects.toMatchObject({
      name: ExtensionSandboxCapacityError.name,
      message: "Extension sandbox capacity reached (256)",
    });
    expect(requests.some((entry) => entry.startsWith("ATTACH"))).toBe(false);
  });

  it("refuses a daemon without a user namespace before creating any container", async () => {
    securityOptions = ["name=seccomp,profile=builtin", "name=cgroupns"];
    await expect(start()).rejects.toThrow(/isolation/);
    expect(requests).toEqual(["GET /info"]);
  });

  it("reports unconfirmed removal after a lost start response", async () => {
    loseStart = true;
    unsuccessfulRemovals = 1;
    await expect(start()).rejects.toBeInstanceOf(ExtensionSandboxUnconfirmedCleanupError);
    expect(requests.some((request) => request.startsWith("DELETE "))).toBe(true);
  });

  it("refuses a runtime image that declares an unbounded writable volume", async () => {
    imageVolumes = { "/data": {} };
    await expect(start()).rejects.toThrow(/runtime image/);
    expect(requests).toHaveLength(2);
  });

  it("uses only private bounded mounts and attach streams, and removes the sandbox once", async () => {
    const running = await start();
    const [[stdout], [stderr]] = await Promise.all([
      once(running.output, "data"),
      once(running.stderr, "data"),
    ]);
    expect(Buffer.from(stdout).toString()).toBe("hello");
    expect(Buffer.from(stderr).toString()).toBe("diagnostic");
    running.input.write("request");
    await expect.poll(() => Buffer.concat(received).toString()).toBe("request");
    expect(options).toEqual({
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      incarnation: expect.stringMatching(/^[a-f0-9-]{36}$/),
      postgresPort: "5432",
    });
    expect(requests.findIndex((r) => r.includes("/create?"))).toBeLessThan(
      requests.findIndex((r) => r.startsWith("ATTACH")),
    );
    await Promise.all([running.close(), running.close(), running.exited]);
    expect(requests.filter((r) => r.startsWith("DELETE"))).toEqual([
      `DELETE /containers/${NAME}?force=true&v=true`,
    ]);
  });

  it("rejects package trees that contain an unreviewed service socket", async () => {
    const service = createSocket().listen(join(packageRoot, "service.sock"));
    try {
      await once(service, "listening");
      await expect(start()).rejects.toThrow(/package tree/);
      expect(requests).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => service.close(() => resolve()));
    }
  });

  it("gives a disposable registration lane no database socket", async () => {
    const running = await start(false);
    expect(options).not.toHaveProperty("postgresPort");
    await running.close();
  });

  it("retries failed removal without reopening the private transport", async () => {
    const running = await start();
    unsuccessfulRemovals = 1;
    await expect(running.close()).rejects.toThrow();
    await running.exited;
    await Promise.all([running.close(), running.close()]);
    expect(requests.filter((r) => r.startsWith("DELETE"))).toHaveLength(2);
    expect(requests.filter((r) => r.startsWith("ATTACH"))).toHaveLength(1);
  });

  it("removes a stopped container when the daemon warns about resource limits", async () => {
    createWarning = ["The CPU quota is unavailable"];
    await expect(start()).rejects.toThrow(/refused/);
    expect(requests.some((r) => r.endsWith("/start"))).toBe(false);
    expect(requests.filter((r) => r.startsWith("DELETE"))).toHaveLength(1);
  });

  it("sweeps only labelled dead or exited sandboxes without force on a shared engine", async () => {
    const label = "com.capybara.extension-sandbox";
    const owner = "47d33b40-d10c-4ca5-96dd-add3b97ac8b8";
    const sandbox = (id: string, State: string) => ({
      Id: id.repeat(64),
      State,
      Labels: { [label]: "1", [`${label}.owner`]: owner },
    });
    containers = [
      sandbox("a", "running"),
      sandbox("b", "created"),
      sandbox("c", "paused"),
      sandbox("d", "exited"),
      sandbox("e", "dead"),
      { ...sandbox("f", "exited"), Labels: { [label]: "1" } },
      { ...sandbox("0", "dead"), Labels: { other: "workload" } },
      { ...sandbox("1", "exited"), Id: "../unrelated" },
    ];
    sweepConflict = true;
    await sweepExtensionSandboxOrphans(engineUrl);
    const list = new URL(requests[0]?.slice(4) ?? "", "http://docker");
    expect(list.pathname).toBe("/containers/json");
    expect(list.searchParams.get("all")).toBe("true");
    expect(JSON.parse(list.searchParams.get("filters") ?? "")).toEqual({
      label: [`${label}=1`],
      status: ["exited", "dead"],
    });
    expect(requests.slice(1)).toEqual([
      `DELETE /containers/${"d".repeat(64)}?v=true`,
      `DELETE /containers/${"e".repeat(64)}?v=true`,
    ]);
  });
});
