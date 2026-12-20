import { chmod, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deriveEngineKeys,
  engineTag,
} from "../../src/sandbox/device-engine-guard/engine-identity.js";
import { ByteReader, readResponseHead } from "../../src/sandbox/device-engine-guard/engine-wire.js";
import {
  type DeviceEngineGuardOptions,
  startDeviceEngineGuard,
} from "../../src/sandbox/device-engine-guard/guard.js";
import { hasKernelProfile } from "../../src/sandbox/device-engine-guard/networks.js";
import {
  dockerEgressNetworkBody,
  dockerInternalNetworkBody,
} from "../../src/sandbox/provider-transports/docker.js";
import {
  ATTEST_LINE,
  CONTAINER_CREATE,
  callerProof,
  connectRaw,
  DEFAULT_IPAM,
  DEVICE_ID,
  DEVICE_NETWORK,
  defaultInfo,
  EGRESS_CREATE,
  EGRESS_IMAGE,
  type FakeEngine,
  jsonReply,
  profileCreate,
  SANDBOX_IMAGE,
  shortTmp,
  startFakeEngine,
  TEST_CALLER_SECRET,
} from "./device-engine-fakes.js";

const ID_D = "0d0d0d0d-1111-4222-8333-444455556666";
const DEPLOYMENT = "7e57e57e-aaaa-4bbb-8ccc-dddddddddddd";
const KERNEL_LABELS = { "dev.capybara.owner": "kernel" };
/** The per-instance network as spec §2.6 creates it: internal, no IPv6, no host-side gateway. */
const INSTANCE_NETWORK = {
  Driver: "bridge",
  Internal: true,
  EnableIPv6: false,
  Options: { "com.docker.network.bridge.inhibit_ipv4": "true" },
  Labels: KERNEL_LABELS,
};
/** The shared egress network `cap-sandbox`: a bridge with inter-container traffic off. */
const EGRESS_NETWORK = {
  Driver: "bridge",
  Internal: false,
  EnableIPv6: false,
  Options: { "com.docker.network.bridge.enable_icc": "false" },
  Labels: KERNEL_LABELS,
};

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(overrides: Partial<DeviceEngineGuardOptions> = {}) {
  const tmp = await shortTmp();
  cleanups.push(tmp.remove);
  const engine = await startFakeEngine(tmp.dir, "d", ID_D);
  cleanups.push(engine.close);
  const clock = { now: 1_000_000 };
  const refusals: string[] = [];
  const options: DeviceEngineGuardOptions = {
    listen: join(tmp.dir, "g"),
    engineSocket: engine.path,
    engineGid: process.getgid?.() ?? 0,
    engineOwnerUid: process.getuid?.() ?? 0,
    keyPath: join(tmp.dir, "k"),
    deploymentId: DEPLOYMENT,
    callerSecret: TEST_CALLER_SECRET,
    images: { sandbox: SANDBOX_IMAGE, egress: EGRESS_IMAGE },
    now: () => clock.now,
    onRefusal: (reason) => refusals.push(reason),
    // Most tests send no x-capybara-src; the source tests below drop this opt-out.
    allowMissingSourceForTests: true,
    ...overrides,
  };
  const guard = await startDeviceEngineGuard(options);
  cleanups.push(guard.close);
  return {
    tmp,
    engine,
    guard,
    clock,
    refusals,
    options,
    connect: () => connectRaw(options.listen),
  };
}

async function attested(env: Awaited<ReturnType<typeof setup>>) {
  const client = await env.connect();
  cleanups.push(async () => client.destroy());
  const answer = await client.attest();
  expect(answer.status).toBe(200);
  return client;
}

/** The profile body (`profileCreate`) with these HostConfig and top-level fields. */
function createBody(hostConfig: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return JSON.stringify(profileCreate(hostConfig, extra));
}

describe("the attest", () => {
  it("answers the measured facts with a keyed tag, never the raw ID, and never forwards /info", async () => {
    const env = await setup();
    const client = await env.connect();
    cleanups.push(async () => client.destroy());
    const answer = await client.attest();
    expect(answer.status).toBe(200);
    const keys = deriveEngineKeys(await readFile(env.options.keyPath));
    expect(answer.json()).toEqual({
      engineTag: engineTag(keys.cmp, ID_D).toString("hex"),
      deploymentId: DEPLOYMENT,
      mode: "device-only",
      seccomp: true,
      apparmor: true,
      cgroupV2: true,
      runsc: true,
      userns: false,
      images: { sandbox: true, egress: true },
      allowMissingSourceForTests: true,
    });
    expect(answer.text).not.toContain(ID_D);
    expect(answer.text).not.toContain(ID_D.replaceAll("-", ""));
    // The guard measured on the held connection; nothing reached the Engine as business.
    expect(env.engine.requests.map((r) => r.path)).toEqual([
      "/v1.44/info",
      `/v1.44/images/${SANDBOX_IMAGE}/json`,
      `/v1.44/images/${EGRESS_IMAGE}/json`,
    ]);
    expect(env.engine.business()).toEqual([]);

    const info = await client.send("GET", "/v1.44/info");
    expect(info.status).toBe(403);
    expect(info.text).not.toContain(ID_D);
    expect(env.engine.requests.filter((r) => r.path === "/v1.44/info")).toHaveLength(1);
  });

  it("reports whether it runs with the test-only source opt-out, so the kernel can refuse it", async () => {
    for (const allowMissingSourceForTests of [true, false]) {
      const env = await setup({ allowMissingSourceForTests });
      const client = await env.connect();
      cleanups.push(async () => client.destroy());
      const answer = await client.attest(
        allowMissingSourceForTests ? {} : { "x-capybara-src": "10.0.0.2" },
      );
      expect(answer.status).toBe(200);
      expect(answer.json().allowMissingSourceForTests).toBe(allowMissingSourceForTests);
    }
  });

  it("reports a missing pinned image as a false fact", async () => {
    const env = await setup();
    env.engine.images.delete(EGRESS_IMAGE);
    const client = await env.connect();
    cleanups.push(async () => client.destroy());
    const answer = await client.attest();
    expect(answer.status).toBe(200);
    expect(answer.json().images).toEqual({ sandbox: true, egress: false });
  });

  it("listens with mode 0660", async () => {
    const env = await setup();
    expect((await stat(env.options.listen)).mode & 0o777).toBe(0o660);
  });

  it.each([
    [
      "seccomp is not on its builtin profile",
      { SecurityOptions: ["name=apparmor", "name=seccomp,profile=unconfined"] },
    ],
    ["AppArmor is off", { SecurityOptions: ["name=seccomp,profile=builtin"] }],
    ["cgroup v1", { CgroupVersion: "1" }],
  ])(
    "refuses the attest when %s: a missing daemon default never reads as ok",
    async (_name, change) => {
      const env = await setup();
      env.engine.info = { ...(env.engine.info as Record<string, unknown>), ...change };
      const client = await env.connect();
      const answer = await client.attest();
      expect(answer.status).toBe(403);
      expect(answer.json()).toEqual({ code: "device_engine_guard", reason: "facts_missing" });
      await client.closed;
    },
  );

  it("creates K once and never regenerates it while it exists", async () => {
    const env = await setup();
    const first = await readFile(env.options.keyPath);
    expect(first).toHaveLength(32);
    expect((await stat(env.options.keyPath)).mode & 0o777).toBe(0o440);
    await env.guard.close();
    const again = await startDeviceEngineGuard(env.options);
    cleanups.push(again.close);
    expect((await readFile(env.options.keyPath)).equals(first)).toBe(true);
  });

  it("refuses to start on a key file of the wrong size instead of replacing it", async () => {
    const tmp = await shortTmp();
    cleanups.push(tmp.remove);
    const engine = await startFakeEngine(tmp.dir, "d", ID_D);
    cleanups.push(engine.close);
    await writeFile(join(tmp.dir, "k"), Buffer.alloc(16));
    await expect(
      startDeviceEngineGuard({
        listen: join(tmp.dir, "g"),
        engineSocket: engine.path,
        engineGid: process.getgid?.() ?? 0,
        engineOwnerUid: process.getuid?.() ?? 0,
        keyPath: join(tmp.dir, "k"),
        deploymentId: DEPLOYMENT,
        callerSecret: TEST_CALLER_SECRET,
        images: { sandbox: SANDBOX_IMAGE, egress: EGRESS_IMAGE },
      }),
    ).rejects.toThrow("key_missing");
    expect(await readFile(join(tmp.dir, "k"))).toHaveLength(16);
  });

  it("refuses while K is missing", async () => {
    const env = await setup();
    await rm(env.options.keyPath);
    const client = await env.connect();
    const answer = await client.attest();
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("key_missing");
    await client.closed;
  });

  it.each([
    ["a malformed /info", () => jsonReply(200, '{"ID":"x","ID":"x"}')],
    ["a non-200 /info", () => jsonReply(500, { message: "boom" })],
    ["bytes after /info", () => `${jsonReply(200, { ID: ID_D })}HTTP/1.1 200 OK\r\n`],
  ])("moves to refused on %s: 403, then close, nothing forwarded", async (_name, reply) => {
    const env = await setup();
    env.engine.reply = (r) => (r.path === "/v1.44/info" ? reply() : undefined);
    const client = await env.connect();
    const answer = await client.attest();
    expect(answer.status).toBe(403);
    expect(answer.headers.get("connection")).toBe("close");
    await client.closed;
    expect(env.engine.business()).toEqual([]);
  });

  // moby/moby#47589 (26.0.0, CVE-2024-29018): older Engines forward an internal-only
  // container's DNS queries to external servers, past the egress proxy.
  it.each([
    ["25.0.5", "25.0.5"],
    ["24.0.9", "24.0.9"],
    ["a missing version", undefined],
    ["a version with leading zeros", "026.0.0"],
    ["a version with no patch", "26.0"],
    ["a version with spaces", " 29.1.2"],
  ])("refuses an Engine below 26.0.0: %s", async (_name, version) => {
    const env = await setup();
    env.engine.info = { ...defaultInfo(ID_D), ServerVersion: version };
    const client = await env.connect();
    const answer = await client.attest();
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("engine_too_old");
    await client.closed;
  });

  it.each(["26.0.0", "26.1.5+dfsg1", "27.0.3-ce", "29.1.2"])(
    "pairs with Engine %s",
    async (version) => {
      const env = await setup();
      env.engine.info = { ...defaultInfo(ID_D), ServerVersion: version };
      await attested(env);
    },
  );

  it("answers 403 to a request pipelined behind a failed attest and closes", async () => {
    const env = await setup();
    env.engine.info = '{"Id":"no canonical ID"}';
    const client = await env.connect();
    const { nonce } = await client.challenge();
    const proof = callerProof(TEST_CALLER_SECRET, nonce as Buffer, ATTEST_LINE);
    client.socket.write(
      `GET /_capybara/attest HTTP/1.1\r\nHost: g\r\nx-capybara-caller: ${proof}\r\n\r\nGET /v1.44/version HTTP/1.1\r\nHost: g\r\n\r\n`,
    );
    const head = await readResponseHead(new ByteReader(client.socket));
    expect(head.status).toBe(403);
    await client.closed;
    expect(env.engine.business()).toEqual([]);
  });
});

describe("caller authentication", () => {
  /** A refusal that leaks nothing: a fixed reason, no attest fact, no Engine contact, closed. */
  async function refusedCaller(
    env: Awaited<ReturnType<typeof setup>>,
    client: Awaited<ReturnType<typeof connectRaw>>,
    proof: string | undefined,
  ) {
    const answer = await client.send("GET", "/_capybara/attest", {
      headers: proof === undefined ? {} : { "x-capybara-caller": proof },
    });
    expect(answer.status).toBe(403);
    expect(answer.json()).toEqual({
      code: "device_engine_guard",
      reason: "caller_unauthenticated",
    });
    expect(answer.text).not.toContain(DEPLOYMENT);
    await client.closed;
    expect(env.engine.connections).toBe(0);
    expect(env.engine.requests).toEqual([]);
  }

  it("answers the challenge with a fresh 32-byte nonce and nothing else", async () => {
    const env = await setup();
    const client = await env.connect();
    cleanups.push(async () => client.destroy());
    const first = await client.challenge();
    expect(Object.keys(first.answer.json())).toEqual(["nonce"]);
    expect(first.nonce).toHaveLength(32);
    const second = await client.challenge();
    expect(second.nonce?.equals(first.nonce as Buffer)).toBe(false);
    expect(env.engine.connections).toBe(0);
  });

  it("refuses an attest with no proof", async () => {
    const env = await setup();
    const client = await env.connect();
    await client.challenge();
    await refusedCaller(env, client, undefined);
  });

  it("refuses an attest with no challenge on the connection", async () => {
    const env = await setup();
    const client = await env.connect();
    await refusedCaller(
      env,
      client,
      callerProof(TEST_CALLER_SECRET, Buffer.alloc(32), ATTEST_LINE),
    );
  });

  it("refuses a proof made with another secret", async () => {
    const env = await setup();
    const client = await env.connect();
    const { nonce } = await client.challenge();
    await refusedCaller(
      env,
      client,
      callerProof("another-secret-0123456789abcdef-xyz", nonce as Buffer, ATTEST_LINE),
    );
  });

  it("refuses a proof over another request line", async () => {
    const env = await setup();
    const client = await env.connect();
    const { nonce } = await client.challenge();
    await refusedCaller(
      env,
      client,
      callerProof(TEST_CALLER_SECRET, nonce as Buffer, "GET /v1.44/version HTTP/1.1"),
    );
  });

  it("refuses a replayed nonce: each one serves a single attest", async () => {
    const env = await setup();
    const client = await env.connect();
    const { nonce } = await client.challenge();
    const proof = callerProof(TEST_CALLER_SECRET, nonce as Buffer, ATTEST_LINE);
    const first = await client.send("GET", "/_capybara/attest", {
      headers: { "x-capybara-caller": proof },
    });
    expect(first.status).toBe(200);
    const replay = await client.send("GET", "/_capybara/attest", {
      headers: { "x-capybara-caller": proof },
    });
    expect(replay.status).toBe(403);
    expect(replay.json()).toEqual({
      code: "device_engine_guard",
      reason: "caller_unauthenticated",
    });
    await client.closed;
  });

  it("refuses an expired nonce", async () => {
    const env = await setup();
    const client = await env.connect();
    const { nonce } = await client.challenge();
    env.clock.now += 10_001;
    await refusedCaller(env, client, callerProof(TEST_CALLER_SECRET, nonce as Buffer, ATTEST_LINE));
  });

  it("refuses a nonce issued to another connection", async () => {
    const env = await setup();
    const other = await env.connect();
    cleanups.push(async () => other.destroy());
    const { nonce } = await other.challenge();
    const client = await env.connect();
    await client.challenge();
    await refusedCaller(env, client, callerProof(TEST_CALLER_SECRET, nonce as Buffer, ATTEST_LINE));
  });

  it("refuses to start without a caller secret of at least 32 bytes", async () => {
    const env = await setup();
    await env.guard.close();
    await expect(startDeviceEngineGuard({ ...env.options, callerSecret: "short" })).rejects.toThrow(
      "caller secret",
    );
  });
});

describe("per-connection gating", () => {
  it("answers 403 to business bytes before any attest and forwards nothing", async () => {
    const env = await setup();
    const client = await env.connect();
    cleanups.push(async () => client.destroy());
    const early = await client.send("GET", "/v1.44/version");
    expect(early.status).toBe(403);
    expect(early.json().reason).toBe("not_attested");
    expect(env.engine.requests).toEqual([]);
    // The connection stays usable: it attests and then forwards.
    expect((await client.attest()).status).toBe(200);
    const later = await client.send("GET", "/v1.44/version");
    expect(later.status).toBe(200);
    expect(env.engine.business().map((r) => r.path)).toEqual(["/v1.44/version"]);
  });

  it("answers 403 once the last attest is more than 30 s old, and accepts a re-attest", async () => {
    const env = await setup();
    const client = await attested(env);
    env.clock.now += 30_000;
    expect((await client.send("GET", "/v1.44/version")).status).toBe(200);
    env.clock.now += 1;
    const stale = await client.send("GET", "/v1.44/version");
    expect(stale.status).toBe(403);
    expect(stale.json().reason).toBe("attest_stale");
    expect(env.engine.business()).toHaveLength(1);
    expect((await client.attest()).status).toBe(200);
    expect((await client.send("GET", "/v1.44/version")).status).toBe(200);
    expect(env.engine.business()).toHaveLength(2);
  });

  it("holds one Engine connection per guard connection and never reconnects", async () => {
    const env = await setup();
    const client = await attested(env);
    await client.send("GET", "/v1.44/version");
    await client.attest();
    await client.send("GET", "/v1.44/version");
    expect(env.engine.connections).toBe(1);
    expect(new Set(env.engine.requests.map((r) => r.connection))).toEqual(new Set([1]));
    const other = await attested(env);
    await other.send("GET", "/v1.44/version");
    expect(env.engine.connections).toBe(2);

    // The Engine drops every connection: the guard closes its clients and never redials.
    const before = env.engine.connections;
    await env.engine.close();
    await client.closed;
    expect(env.engine.connections).toBe(before);
  });

  it("relays a chunked stream and a close-delimited body whole, then ends the connection", async () => {
    const env = await setup();
    const client = await attested(env);
    const stream = '{"status":"pulling"}\n{"status":"done"}\n';
    env.engine.reply = (r) =>
      r.path.startsWith("/v1.44/images/create")
        ? jsonReply(200, stream, "chunked")
        : r.path === "/v1.44/containers/cap-a/json"
          ? `HTTP/1.1 200 OK\r\nContent-Type: application/vnd.docker.raw-stream\r\n\r\n${"x".repeat(100_000)}`
          : undefined;
    const pulled = await client.send("POST", `/v1.44/images/create?fromImage=${SANDBOX_IMAGE}`);
    expect(pulled.text).toBe(stream);
    const socket = client.socket;
    const logs = client.send("GET", "/v1.44/containers/cap-a/json");
    // The fake writes the close-delimited body and then the Engine connection ends.
    await env.engine.waitForRequest("/v1.44/containers/cap-a/json");
    env.engine.dropConnections();
    expect((await logs).text).toHaveLength(100_000);
    await client.closed;
    expect(socket.destroyed).toBe(true);
  });

  it("makes a 101 upgrade a terminal tunnel", async () => {
    const env = await setup();
    const client = await attested(env);
    client.socket.write(
      'POST /v1.44/exec/abc123/start HTTP/1.1\r\nHost: g\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/json\r\nContent-Length: 15\r\n\r\n{"Detach":true}',
    );
    const reader = new ByteReader(client.socket);
    const head = await readResponseHead(reader);
    expect(head.status).toBe(101);
    client.socket.write("ping");
    expect((await reader.readExact(4)).toString()).toBe("ping");
    // Bytes that look like HTTP are tunnel bytes now: the guard parses nothing more.
    client.socket.write("GET /v1.44/info HTTP/1.1\r\n\r\n");
    expect((await reader.readExact(28)).toString()).toBe("GET /v1.44/info HTTP/1.1\r\n\r\n");
    expect(env.engine.requests.filter((r) => r.path === "/v1.44/info")).toHaveLength(1);
    await env.engine.close();
    await client.closed;
  });

  it("refuses an upgrade before an attest and an upgrade on a non-attach path", async () => {
    const env = await setup();
    const early = await env.connect();
    early.socket.write(
      "POST /v1.44/exec/abc/start HTTP/1.1\r\nHost: g\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n",
    );
    expect((await readResponseHead(new ByteReader(early.socket))).status).toBe(403);
    await early.closed;
    const client = await attested(env);
    const body = createBody({ NetworkMode: "capybara_default" });
    client.socket.write(
      `POST /v1.44/containers/create HTTP/1.1\r\nHost: g\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    );
    expect((await readResponseHead(new ByteReader(client.socket))).status).toBe(403);
    await client.closed;
    expect(env.engine.business()).toEqual([]);
  });

  it("refuses a container attach upgrade on an attested connection and forwards nothing", async () => {
    const env = await setup();
    const client = await attested(env);
    client.socket.write(
      "POST /v1.44/containers/cap-device-1-g1/attach?stream=1&stdin=1 HTTP/1.1\r\nHost: g\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n",
    );
    expect((await readResponseHead(new ByteReader(client.socket))).status).toBe(403);
    await client.closed;
    expect(env.engine.business()).toEqual([]);
  });

  it.each([
    ["another API version", "GET", "/v1.45/version"],
    ["an unversioned path", "GET", "/version"],
    ["a dot segment", "GET", "/v1.44/containers/../info"],
    ["a method other than GET, POST and DELETE", "PUT", "/v1.44/containers/cap-a/archive"],
    ["another /_capybara path", "GET", "/_capybara/attest?x=1"],
  ])("refuses %s without forwarding it", async (_name, method, path) => {
    const env = await setup();
    const client = await attested(env);
    const answer = await client.send(method, path);
    expect(answer.status).toBe(403);
    expect(env.engine.business()).toEqual([]);
  });
});

it("refuses HEAD without forwarding it", async () => {
  const env = await setup();
  const client = await attested(env);
  client.socket.write("HEAD /v1.44/version HTTP/1.1\r\nHost: g\r\n\r\n");
  expect((await readResponseHead(new ByteReader(client.socket))).status).toBe(403);
  expect(env.engine.business()).toEqual([]);
});

describe("the Engine socket checks", () => {
  async function refusedOnOpen(
    prepare: (engine: FakeEngine) => Promise<Partial<DeviceEngineGuardOptions>>,
  ) {
    const tmp = await shortTmp();
    cleanups.push(tmp.remove);
    const engine = await startFakeEngine(tmp.dir, "d", ID_D);
    cleanups.push(engine.close);
    const overrides = await prepare(engine);
    const refusals: string[] = [];
    const guard = await startDeviceEngineGuard({
      listen: join(tmp.dir, "g"),
      engineSocket: engine.path,
      engineGid: process.getgid?.() ?? 0,
      engineOwnerUid: process.getuid?.() ?? 0,
      keyPath: join(tmp.dir, "k"),
      deploymentId: DEPLOYMENT,
      callerSecret: TEST_CALLER_SECRET,
      images: { sandbox: SANDBOX_IMAGE, egress: EGRESS_IMAGE },
      allowMissingSourceForTests: true,
      onRefusal: (reason) => refusals.push(reason),
      ...overrides,
    });
    cleanups.push(guard.close);
    const client = await connectRaw(join(tmp.dir, "g"));
    const answer = await client.attest();
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("engine_socket_unsafe");
    await client.closed;
    expect(engine.connections).toBe(0);
    expect(refusals).toContain("engine_socket_unsafe");
  }

  it("refuses a path that is a regular file", async () => {
    await refusedOnOpen(async (engine) => {
      const file = `${engine.path}f`;
      await writeFile(file, "");
      return { engineSocket: file };
    });
  });

  it("refuses a socket writable by others", async () => {
    await refusedOnOpen(async (engine) => {
      await chmod(engine.path, 0o777);
      return {};
    });
  });

  it("refuses a socket with the wrong owner", async () => {
    await refusedOnOpen(async () => ({ engineOwnerUid: (process.getuid?.() ?? 0) + 1 }));
  });

  it("refuses a socket with the wrong group", async () => {
    await refusedOnOpen(async () => ({ engineGid: (process.getgid?.() ?? 0) + 1 }));
  });
});

describe("Docker 29.1.3 default IPAM", () => {
  // GET /v1.44/networks/cap-sandbox on load1, before the first proxy joined.
  const pool = { Subnet: "10.214.3.0/24", Gateway: "10.214.3.1" };
  const network = {
    ...EGRESS_NETWORK,
    Name: "cap-sandbox",
    Id: "6162aeded1807580d11c137fb850178f3beabe3458eabce0848b60307a644283",
    Created: "2026-12-20T20:19:31.584739234+08:00",
    Scope: "local",
    EnableIPv4: true,
    IPAM: { Driver: "default", Options: null, Config: [{ ...pool, IPRange: "" }] },
    Attachable: false,
    Ingress: false,
    ConfigFrom: { Network: "" },
    ConfigOnly: false,
    Containers: {},
  };
  const inspect = (value: unknown) =>
    hasKernelProfile(value, network.Name, network.Name, "inspect");

  it("accepts the empty IPRange exactly like an absent range on inspect", () => {
    expect(inspect(network)).toBe(true);
    expect(inspect({ ...network, IPAM: { ...network.IPAM, Config: [pool] } })).toBe(true);
  });

  it.each(["10.214.3.0/28", " ", null, false, 0, {}, []].map((IPRange) => ({ IPRange })))(
    "refuses IPRange $IPRange on inspect",
    ({ IPRange }) => {
      expect(
        inspect({ ...network, IPAM: { ...network.IPAM, Config: [{ ...pool, IPRange }] } }),
      ).toBe(false);
    },
  );

  it("keeps unexpected pool fields out of the default profile", () => {
    const IPAM = { ...network.IPAM, Config: [{ ...pool, AuxiliaryAddresses: {} }] };
    expect(inspect({ ...network, IPAM })).toBe(false);
  });

  it("omits IPAM on both creates and refuses even the inspected default IPAM", () => {
    for (const body of [
      dockerEgressNetworkBody(network.Name),
      dockerInternalNetworkBody(DEVICE_ID),
    ]) {
      expect(body).not.toHaveProperty("IPAM");
      expect(
        hasKernelProfile({ ...body, IPAM: network.IPAM }, body.Name, network.Name, "create"),
      ).toBe(false);
    }
  });
});

describe("container create networks", () => {
  async function create(
    body: string,
    networks: Record<string, Record<string, unknown>> = {},
    target = CONTAINER_CREATE,
    reply?: FakeEngine["reply"],
  ) {
    const env = await setup();
    for (const [name, value] of Object.entries(networks)) env.engine.networks.set(name, value);
    env.engine.reply = reply;
    const client = await attested(env);
    const answer = await client.send("POST", target, {
      body,
    });
    const creates = env.engine.requests.filter((r) =>
      r.path.startsWith("/v1.44/containers/create"),
    );
    return { answer, creates, env };
  }

  it("forwards a sandbox on its instance network", async () => {
    const { answer, creates } = await create(createBody({ NetworkMode: DEVICE_NETWORK }), {
      [DEVICE_NETWORK]: INSTANCE_NETWORK,
    });
    expect(answer.status).toBe(201);
    expect(creates).toHaveLength(1);
    expect(creates[0]?.body.toString()).toContain(DEVICE_NETWORK);
  });

  const onEgress = (image: string, hostConfig: Record<string, unknown> = {}) =>
    createBody(hostConfig, {
      Image: image,
      NetworkingConfig: { EndpointsConfig: { [DEVICE_NETWORK]: {}, "cap-sandbox": {} } },
    });
  const egressNetworks = { [DEVICE_NETWORK]: INSTANCE_NETWORK, "cap-sandbox": EGRESS_NETWORK };

  it("forwards the pinned egress image onto the egress network and its device's network", async () => {
    const { answer, creates } = await create(onEgress(EGRESS_IMAGE), egressNetworks, EGRESS_CREATE);
    expect(answer.status).toBe(201);
    expect(creates).toHaveLength(1);
  });

  it.each([
    ["the sandbox image", SANDBOX_IMAGE, "network_refused"],
    [
      "a tag of the egress image",
      "ghcr.io/capybara-hq/capybara-sandbox-egress:latest",
      "image_refused",
    ],
    [
      "another digest",
      `ghcr.io/capybara-hq/capybara-sandbox-egress@sha256:${"f".repeat(64)}`,
      "image_refused",
    ],
  ])(
    "refuses %s on the egress network: it would skip the egress proxy",
    async (_name, image, reason) => {
      const { answer, creates } = await create(
        onEgress(image, { NetworkMode: DEVICE_NETWORK }),
        egressNetworks,
      );
      expect(answer.status).toBe(403);
      expect(answer.json().reason).toBe(reason);
      expect(creates).toEqual([]);
    },
  );

  // C4b: networks are scoped by the create's name, as mounts are.
  const OTHER_NETWORK = "cap-device-0f0f0f0f-1111-4222-8333-444455556666-net";
  const scoped = { ...egressNetworks, [OTHER_NETWORK]: INSTANCE_NETWORK };
  it.each([
    [
      "an instance on another device's network",
      createBody({ NetworkMode: OTHER_NETWORK }),
      CONTAINER_CREATE,
    ],
    [
      "an instance with another device's endpoint",
      createBody(
        { NetworkMode: DEVICE_NETWORK },
        { NetworkingConfig: { EndpointsConfig: { [OTHER_NETWORK]: {} } } },
      ),
      CONTAINER_CREATE,
    ],
    [
      "the egress proxy on another device's network",
      createBody(
        {},
        {
          Image: EGRESS_IMAGE,
          NetworkingConfig: { EndpointsConfig: { [OTHER_NETWORK]: {}, "cap-sandbox": {} } },
        },
      ),
      EGRESS_CREATE,
    ],
    [
      "the egress proxy with its device's network as its mode",
      onEgress(EGRESS_IMAGE, { NetworkMode: DEVICE_NETWORK }),
      EGRESS_CREATE,
    ],
    [
      "a create of no device on a network",
      createBody({ NetworkMode: DEVICE_NETWORK, Mounts: undefined }),
      "/v1.44/containers/create?name=cap-other-1",
    ],
  ])("refuses %s", async (_name, body, target) => {
    const { answer, creates } = await create(body, scoped, target);
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("network_refused");
    expect(creates).toEqual([]);
  });

  it("refuses the egress network named as NetworkMode by a non-egress image", async () => {
    const { answer, creates } = await create(
      createBody({ NetworkMode: "cap-sandbox" }),
      egressNetworks,
    );
    expect(answer.status).toBe(403);
    expect(creates).toEqual([]);
  });

  it("forwards a create with NetworkMode none", async () => {
    const { answer, creates } = await create(createBody({ NetworkMode: "none" }));
    expect(answer.status).toBe(201);
    expect(creates).toHaveLength(1);
  });

  const composeLabels = { ...KERNEL_LABELS, "com.docker.compose.project": "capybara" };
  // Each variant sits under the device's own network name, so the scoping by name admits it and
  // only the network profile can refuse it (a variant under another name would be refused by the
  // scoping alone, and its test would pass without the rule it names).
  it.each([
    ["a Compose-labelled network", { ...INSTANCE_NETWORK, Labels: composeLabels }],
    ["an unlabelled network", { ...INSTANCE_NETWORK, Labels: {} }],
    // The label alone is forgeable: this carries it without the profile's properties.
    [
      "a forged-label network with no profile properties",
      { Driver: "bridge", Internal: true, EnableIPv6: false, Labels: KERNEL_LABELS },
    ],
    ["an internal network with a host-side gateway", { ...INSTANCE_NETWORK, Options: {} }],
    ["an internal network with IPv6", { ...INSTANCE_NETWORK, EnableIPv6: true }],
    ["a network that is not internal", { ...INSTANCE_NETWORK, Internal: false }],
    ["a network of another driver", { ...INSTANCE_NETWORK, Driver: "overlay" }],
    ["an attachable network", { ...INSTANCE_NETWORK, Attachable: true }],
    // Answered 404 with an otherwise valid body: only the status refuses it.
    ["a missing network", undefined],
    // C4b review: options and IPAM off the profile.
    [
      "an option off the profile",
      {
        ...INSTANCE_NETWORK,
        Options: {
          ...INSTANCE_NETWORK.Options,
          "com.docker.network.bridge.enable_ip_masquerade": "false",
        },
      },
    ],
    [
      "an Engine option at another value",
      {
        ...INSTANCE_NETWORK,
        Options: { ...INSTANCE_NETWORK.Options, "com.docker.network.enable_ipv6": "true" },
      },
    ],
    ["IPAM options", { ...INSTANCE_NETWORK, IPAM: { Driver: "default", Options: { x: "y" } } }],
    [
      "an IPAM pool with more than a subnet and gateway",
      {
        ...INSTANCE_NETWORK,
        IPAM: {
          Driver: "default",
          Options: null,
          Config: [{ Subnet: "10.9.0.0/16", IPRange: "10.9.1.0/24" }],
        },
      },
    ],
    ["another IPAM driver", { ...INSTANCE_NETWORK, IPAM: { Driver: "dhcp", Options: null } }],
  ] as [string, Record<string, unknown> | undefined][])(
    "refuses the device's network as %s",
    async (_name, variant) => {
      const missing = (r: { method: string; path: string }) =>
        r.method === "GET" && r.path === `/v1.44/networks/${DEVICE_NETWORK}`
          ? jsonReply(404, { Name: DEVICE_NETWORK, ...INSTANCE_NETWORK, IPAM: DEFAULT_IPAM })
          : undefined;
      const { answer, creates } = await create(
        createBody({ NetworkMode: DEVICE_NETWORK }),
        variant ? { [DEVICE_NETWORK]: variant } : {},
        CONTAINER_CREATE,
        variant ? undefined : missing,
      );
      expect(answer.status).toBe(403);
      expect(answer.json().reason).toBe("network_refused");
      expect(creates).toEqual([]);
    },
  );

  // Refused by the name alone: each name holds a valid profile, so only the name rules refuse.
  it.each([
    ["a Compose network by its own name", { NetworkMode: "capybara_default" }],
    ["the bridge network", { NetworkMode: "bridge" }],
    ["a container network mode", { NetworkMode: "container:abc" }],
    ["no NetworkMode (the default network)", { NetworkMode: undefined }],
  ])("refuses %s", async (_name, hostConfig) => {
    const { answer, creates } = await create(createBody(hostConfig), {
      [DEVICE_NETWORK]: INSTANCE_NETWORK,
      capybara_default: INSTANCE_NETWORK,
      bridge: INSTANCE_NETWORK,
      "container:abc": INSTANCE_NETWORK,
    });
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("network_refused");
    expect(creates).toEqual([]);
  });

  // The device's egress proxy as it is created (on the egress network, endpoint on its device's
  // network), with one of its two networks off the profile.
  it.each([
    [
      "the egress network with inter-container traffic on",
      "cap-sandbox",
      { ...EGRESS_NETWORK, Options: { "com.docker.network.bridge.enable_icc": "true" } },
    ],
    [
      "its device's network forged",
      DEVICE_NETWORK,
      { Driver: "bridge", Internal: true, EnableIPv6: false, Labels: KERNEL_LABELS },
    ],
  ])("refuses the egress proxy on %s", async (_name, name, variant) => {
    const { answer, creates } = await create(
      onEgress(EGRESS_IMAGE),
      { ...egressNetworks, [name]: variant },
      EGRESS_CREATE,
    );
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("network_refused");
    expect(creates).toEqual([]);
  });

  it.each([
    // A valid instance profile under another name: only the scoping by name refuses it.
    ["a kernel network of no device", "cap-other-net"],
    // Refused by name twice: no cap- name, and no network of this device.
    ["a Compose network", "capybara_sandbox"],
  ])("refuses an EndpointsConfig naming %s", async (_name, network) => {
    const { answer, creates } = await create(
      createBody(
        {},
        {
          Image: EGRESS_IMAGE,
          NetworkingConfig: {
            EndpointsConfig: { [DEVICE_NETWORK]: {}, "cap-sandbox": {}, [network]: {} },
          },
        },
      ),
      { ...egressNetworks, [network]: INSTANCE_NETWORK },
      EGRESS_CREATE,
    );
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("network_refused");
    expect(creates).toEqual([]);
  });

  it.each([
    [
      "a lower-case networkmode Docker reads all the same",
      createBody({})
        .replace('"HostConfig"', '"hostconfig"')
        .replace('"NetworkMode":"none"', '"networkmode":"cap-forged"'),
      "network_refused",
    ],
    [
      "a duplicate key",
      `{"HostConfig":{"NetworkMode":"none","NetworkMode":"cap-forged"}}`,
      "body_invalid",
    ],
    [
      "a case-conflicting key",
      `{"HostConfig":{"NetworkMode":"none","networkMode":"cap-forged"}}`,
      "body_invalid",
    ],
    ["trailing bytes", `${createBody({ NetworkMode: "none" })}{}`, "body_invalid"],
  ])("refuses %s", async (_name, body, reason) => {
    const { answer, creates } = await create(body, { [DEVICE_NETWORK]: INSTANCE_NETWORK });
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe(reason);
    expect(creates).toEqual([]);
  });
});

describe("network creates", () => {
  const internal = {
    Name: DEVICE_NETWORK,
    Driver: "bridge",
    Internal: true,
    EnableIPv6: false,
    Options: { "com.docker.network.bridge.inhibit_ipv4": "true" },
    Labels: KERNEL_LABELS,
  };
  const egress = {
    Name: "cap-sandbox",
    Driver: "bridge",
    Options: { "com.docker.network.bridge.enable_icc": "false" },
    Labels: KERNEL_LABELS,
  };

  async function createNetwork(body: unknown) {
    const env = await setup();
    const client = await attested(env);
    const answer = await client.send("POST", "/v1.44/networks/create", {
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return { answer, forwarded: env.engine.business() };
  }

  it.each([
    ["the internal instance network", internal],
    ["the egress network", egress],
  ])("forwards %s", async (_name, body) => {
    const { answer, forwarded } = await createNetwork(body);
    expect(answer.status).toBe(200);
    expect(forwarded.map((r) => r.path)).toEqual(["/v1.44/networks/create"]);
  });

  it.each([
    ["a forged label with no properties", { Name: "cap-forged", Labels: KERNEL_LABELS }],
    ["no kernel label", { ...internal, Labels: {} }],
    [
      "a Compose label",
      { ...internal, Labels: { ...KERNEL_LABELS, "com.docker.compose.project": "x" } },
    ],
    ["a host-side gateway", { ...internal, Options: {} }],
    ["IPv6", { ...internal, EnableIPv6: true }],
    ["a network that is not internal", { ...internal, Internal: false }],
    ["another driver", { ...internal, Driver: "macvlan" }],
    ["a name outside cap-", { ...internal, Name: "capybara_default" }],
    ["egress properties under another name", { ...egress, Name: "cap-other" }],
    // C4b: only a device's internal network or the egress network.
    ["an internal network under no device's name", { ...internal, Name: "cap-other-net" }],
    ["a near miss of a device's network name", { ...internal, Name: `${DEVICE_NETWORK}x` }],
    ["the egress network with inter-container traffic on", { ...egress, Options: {} }],
    ["a config-only network", { ...internal, ConfigOnly: true }],
    ["a network built from another's config", { ...internal, ConfigFrom: { Network: "x" } }],
    ["an ingress network", { ...internal, Ingress: true }],
    ["a duplicate key", '{"Name":"cap-a","Name":"cap-b"}'],
    // C4b review: the profile's one option and no IPAM, on either network.
    [
      "the egress network with its own gateway mode",
      {
        ...egress,
        Options: { ...egress.Options, "com.docker.network.bridge.gateway_mode_ipv4": "routed" },
      },
    ],
    [
      "the egress network without masquerading",
      {
        ...egress,
        Options: { ...egress.Options, "com.docker.network.bridge.enable_ip_masquerade": "false" },
      },
    ],
    [
      "an internal network with a host binding",
      {
        ...internal,
        Options: { ...internal.Options, "com.docker.network.bridge.host_binding_ipv4": "0.0.0.0" },
      },
    ],
    [
      "an Engine-reported option in a create",
      { ...internal, Options: { ...internal.Options, "com.docker.network.enable_ipv4": "true" } },
    ],
    [
      "an IPAM in a create",
      { ...egress, IPAM: { Driver: "default", Config: [{ Subnet: "10.0.0.0/8" }] } },
    ],
  ])("refuses %s", async (_name, body) => {
    const { answer, forwarded } = await createNetwork(body);
    expect(answer.status).toBe(403);
    expect(forwarded).toEqual([]);
  });
});

describe("the route allowlist", () => {
  async function plain(method: string, target: string, body?: string) {
    const env = await setup();
    env.engine.networks.set("cap-x", INSTANCE_NETWORK);
    const client = await attested(env);
    // Everything the Engine sees after the attest: the request itself, if forwarded.
    const before = env.engine.requests.length;
    const answer = await client.send(method, target, body === undefined ? {} : { body });
    return { answer, forwarded: env.engine.requests.slice(before) };
  }

  it.each([
    ["GET", "/v1.44/version", undefined],
    ["GET", "/v1.44/containers/cap-a/json", undefined],
    ["POST", "/v1.44/containers/cap-a/start", undefined],
    ["POST", "/v1.44/containers/cap-a/pause", undefined],
    ["POST", "/v1.44/containers/cap-a/stop?t=10", undefined],
    ["POST", "/v1.44/containers/cap-a/kill?signal=KILL", undefined],
    ["DELETE", "/v1.44/containers/cap-a?force=true&v=true", undefined],
    [
      "POST",
      "/v1.44/containers/cap-a/exec",
      '{"Cmd":["/opt/cap/supervisor","version"],"User":"0","AttachStdin":true}',
    ],
    ["POST", "/v1.44/exec/abc123/start", '{"Detach":true}'],
    ["GET", "/v1.44/exec/abc123/json", undefined],
    ["POST", "/v1.44/volumes/create", '{"Name":"cap-device-1-ws","Labels":{}}'],
    ["GET", "/v1.44/volumes/cap-device-1-ws", undefined],
    ["DELETE", "/v1.44/volumes/cap-device-1-ws?force=true", undefined],
    ["GET", "/v1.44/networks/cap-x", undefined],
    ["DELETE", "/v1.44/networks/cap-x", undefined],
    ["GET", `/v1.44/images/${SANDBOX_IMAGE}/json`, undefined],
    ["POST", `/v1.44/images/create?fromImage=${SANDBOX_IMAGE}`, undefined],
  ])("forwards %s %s", async (method, target, body) => {
    const { answer, forwarded } = await plain(method, target, body);
    expect(answer.status).toBe(200);
    expect(forwarded.map((r) => `${r.method} ${r.path}`)).toEqual([`${method} ${target}`]);
  });

  it.each([
    [
      "a plain container attach",
      "POST",
      "/v1.44/containers/cap-a/attach?stream=1&stdin=1",
      undefined,
    ],
    ["a websocket attach", "GET", "/v1.44/containers/cap-a/attach/ws?stream=1", undefined],
    ["an exec start with Detach false", "POST", "/v1.44/exec/abc123/start", '{"Detach":false}'],
    ["an exec start with no Detach", "POST", "/v1.44/exec/abc123/start", '{"Tty":false}'],
    ["an exec start with no body", "POST", "/v1.44/exec/abc123/start", undefined],
    ["a container listing", "GET", "/v1.44/containers/json?all=1", undefined],
    ["a container outside cap-", "GET", "/v1.44/containers/postgres/json", undefined],
    ["container logs", "GET", "/v1.44/containers/cap-a/logs", undefined],
    ["a network connect", "POST", "/v1.44/networks/cap-x/connect", '{"Container":"cap-a"}'],
    ["a network outside cap-", "GET", "/v1.44/networks/capybara_default", undefined],
    ["_ping", "GET", "/v1.44/_ping", undefined],
    ["a volume outside cap-", "DELETE", "/v1.44/volumes/pgdata", undefined],
    ["an image import", "POST", "/v1.44/images/create?fromImage=x&fromSrc=y", undefined],
    [
      "a create with no name",
      "POST",
      "/v1.44/containers/create",
      '{"HostConfig":{"NetworkMode":"none"}}',
    ],
    [
      "a create outside cap-",
      "POST",
      "/v1.44/containers/create?name=evil",
      '{"HostConfig":{"NetworkMode":"none"}}',
    ],
    ["an unknown query key", "DELETE", "/v1.44/containers/cap-a?force=true&link=true", undefined],
    ["a constructor key", "DELETE", "/v1.44/containers/cap-a?constructor=x", undefined],
    ["a __proto__ key", "DELETE", "/v1.44/containers/cap-a?__proto__=x", undefined],
    ["a toString key", "GET", "/v1.44/version?toString=x", undefined],
  ])("refuses %s", async (_name, method, target, body) => {
    const { answer, forwarded } = await plain(method, target, body);
    expect(answer.status).toBe(403);
    expect(forwarded).toEqual([]);
  });

  it.each([
    ["a percent-encoded key", "/v1.44/containers/create?%6Eame=evil&name=cap-y"],
    ["a duplicate key", "/v1.44/containers/create?name=cap-x&name=cap-y"],
    ["a semicolon separator", "/v1.44/containers/create?name=cap-x;name=evil"],
    ["a percent-encoded value", "/v1.44/containers/create?name=cap-%78"],
    ["a key outside [A-Za-z0-9_]", "/v1.44/containers/create?name=cap-x&n.ame=y"],
    ["an empty pair", "/v1.44/containers/create?name=cap-x&"],
    ["a constructor key", "/v1.44/containers/create?name=cap-x&constructor=x"],
    ["a __proto__ key", "/v1.44/containers/create?name=cap-x&__proto__=x"],
  ])("refuses a query with %s", async (_name, target) => {
    const { answer, forwarded } = await plain(
      "POST",
      target,
      '{"HostConfig":{"NetworkMode":"none"}}',
    );
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("request_refused");
    expect(forwarded).toEqual([]);
  });
});

describe("the stop path without the pinned images", () => {
  // The guard gates nothing on images: the route's image gate (C3) admits the stop path of the
  // dispatch's own device while they are missing, so the guard must forward it, and its name
  // rule still refuses anything outside cap-.
  const own = `cap-device-${DEVICE_ID}-g01941f29-7c00-4000-8000-000000000001`;
  async function withoutImages(method: string, target: string) {
    const env = await setup();
    env.engine.images.clear();
    const client = await attested(env);
    const before = env.engine.requests.length;
    const answer = await client.send(method, target, {});
    return { answer, forwarded: env.engine.requests.slice(before) };
  }

  it.each([
    ["GET", `/v1.44/containers/${own}/json`],
    ["POST", `/v1.44/containers/${own}/unpause`],
    ["POST", `/v1.44/containers/${own}/stop?t=5`],
    ["POST", `/v1.44/containers/${own}/kill`],
    ["DELETE", `/v1.44/containers/${own}?v=false`],
  ])("forwards %s %s", async (method, target) => {
    const { answer, forwarded } = await withoutImages(method, target);
    expect(answer.status).toBe(200);
    expect(forwarded.map((r) => `${r.method} ${r.path}`)).toEqual([`${method} ${target}`]);
  });

  it.each([
    ["POST", "/v1.44/containers/postgres/stop?t=5"],
    ["POST", "/v1.44/containers/capybara-kernel-1/kill"],
    ["DELETE", "/v1.44/containers/docker-sandbox-proxy-1?v=false"],
  ])("refuses a foreign %s %s", async (method, target) => {
    const { answer, forwarded } = await withoutImages(method, target);
    expect(answer.status).toBe(403);
    expect(forwarded).toEqual([]);
  });
});

describe("an egress proxy removed by its Id (C4b, review M1)", () => {
  const ID = "e9".repeat(32);
  const target = `/v1.44/containers/${ID}?force=true&v=false`;
  const proxy = {
    Id: ID,
    Name: `/cap-device-${DEVICE_ID}-egress`,
    Config: { Image: EGRESS_IMAGE },
  };
  async function remove(inspected: Record<string, unknown> | undefined, path = target) {
    const env = await setup();
    env.engine.reply = (r) =>
      r.method === "GET" && r.path === `/v1.44/containers/${ID}/json`
        ? inspected
          ? jsonReply(200, inspected)
          : jsonReply(404, { message: "No such container" })
        : undefined;
    const client = await attested(env);
    const answer = await client.send("DELETE", path, {});
    return { answer, sent: env.engine.business().map((r) => `${r.method} ${r.path}`) };
  }

  it("forwards the removal of a device's egress proxy after inspecting that exact Id", async () => {
    const { answer, sent } = await remove(proxy);
    expect(answer.status).toBe(200);
    expect(sent).toEqual([`GET /v1.44/containers/${ID}/json`, `DELETE ${target}`]);
  });

  it("forwards an Id that is already gone: the Engine's 404 is the answer", async () => {
    const { sent } = await remove(undefined);
    expect(sent.at(-1)).toBe(`DELETE ${target}`);
  });

  it.each([
    ["an instance", { ...proxy, Name: `/cap-device-${DEVICE_ID}-g1` }],
    ["a foreign container", { ...proxy, Name: "/postgres" }],
    ["another image under the proxy's name", { ...proxy, Config: { Image: SANDBOX_IMAGE } }],
    ["another Id", { ...proxy, Id: "e8".repeat(32) }],
  ])("refuses %s and sends no removal", async (_, inspected) => {
    const { answer, sent } = await remove(inspected);
    expect(answer.status).toBe(403);
    expect(sent.filter((r) => r.startsWith("DELETE"))).toEqual([]);
  });

  it.each([
    ["an Id prefix", `/v1.44/containers/${"e9".repeat(6)}`],
    ["an extra query key", `${target}&link=true`],
  ])("refuses %s before any inspect", async (_, path) => {
    const { answer, sent } = await remove(proxy, path);
    expect(answer.status).toBe(403);
    expect(sent).toEqual([]);
  });
});

describe("upgrade deadlines", () => {
  /** Fakes only the guard's timers; sockets keep running on real I/O. */
  async function fakeTimersOnceScheduled() {
    while (vi.getTimerCount() === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const upgradeHead = (length: number) =>
    `POST /v1.44/exec/abc123/start HTTP/1.1\r\nHost: g\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`;

  it("refuses an upgrade whose body does not arrive within 10 s and forwards nothing", async () => {
    const env = await setup();
    const client = await attested(env);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    client.socket.write(upgradeHead(15));
    await fakeTimersOnceScheduled();
    vi.advanceTimersByTime(9_999);
    expect(client.socket.destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    expect((await readResponseHead(new ByteReader(client.socket))).status).toBe(403);
    await client.closed;
    expect(env.engine.business()).toEqual([]);
  });

  it("ends a tunnel after 120 s", async () => {
    const env = await setup();
    const client = await attested(env);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    client.socket.write(`${upgradeHead(16)}{"Detach":false}`);
    const reader = new ByteReader(client.socket);
    expect((await readResponseHead(reader)).status).toBe(101);
    client.socket.write("ping");
    expect((await reader.readExact(4)).toString()).toBe("ping");
    await fakeTimersOnceScheduled();
    vi.advanceTimersByTime(119_999);
    client.socket.write("pong");
    expect((await reader.readExact(4)).toString()).toBe("pong");
    vi.advanceTimersByTime(1);
    await client.closed;
  });
});

describe("sources and attest floods", () => {
  it("refuses a request without the source header by default", async () => {
    // The default: no opt-out, so the header is required.
    const env = await setup({ allowMissingSourceForTests: false });
    const bare = await env.connect();
    const answer = await bare.challenge();
    expect(answer.answer.status).toBe(403);
    expect(answer.answer.json().reason).toBe("source_invalid");
    await bare.closed;
    const named = await env.connect();
    cleanups.push(async () => named.destroy());
    const headers = { "x-capybara-src": "replica-1" };
    expect((await named.attest(headers)).status).toBe(200);
    expect((await named.send("GET", "/v1.44/version", { headers })).status).toBe(200);
    expect(env.engine.connections).toBe(1);
  });

  it("refuses an attest past the concurrent attest cap", async () => {
    const env = await setup({ limits: { attests: 2 } });
    env.engine.holdInfo = true;
    const first = await env.connect();
    const second = await env.connect();
    cleanups.push(
      async () => first.destroy(),
      async () => second.destroy(),
    );
    const pending = [first.attest(), second.attest()];
    await env.engine.waitForRequest("/v1.44/info", 2);
    const third = await env.connect();
    const busy = await third.attest();
    expect(busy.status).toBe(403);
    expect(busy.json().reason).toBe("attest_busy");
    await third.closed;
    env.engine.releaseInfo();
    expect((await Promise.all(pending)).map((a) => a.status)).toEqual([200, 200]);
    expect(env.engine.connections).toBe(2);
  });

  it("rate-limits attests per source and refills over time", async () => {
    const env = await setup({ limits: { attestBurst: 2, attestPerSecond: 1 } });
    const headers = { "x-capybara-src": "replica-1" };
    const client = await env.connect();
    expect((await client.attest(headers)).status).toBe(200);
    expect((await client.attest(headers)).status).toBe(200);
    const limited = await client.attest(headers);
    expect(limited.status).toBe(403);
    expect(limited.json().reason).toBe("attest_rate");
    await client.closed;
    // Another source has its own bucket.
    const other = await env.connect();
    cleanups.push(async () => other.destroy());
    expect((await other.attest({ "x-capybara-src": "replica-2" })).status).toBe(200);
    // One second refills one attest for the first source.
    env.clock.now += 1_000;
    const later = await env.connect();
    cleanups.push(async () => later.destroy());
    expect((await later.attest(headers)).status).toBe(200);
    expect((await later.attest(headers)).status).toBe(403);
  });
});

describe("connections that have not attested", () => {
  it("caps unattested connections per source and frees a slot on attest", async () => {
    const env = await setup({
      limits: { unattestedPerSource: 2 },
      allowMissingSourceForTests: false,
    });
    const headers = { "x-capybara-src": "replica-1" };
    const a = await env.connect();
    const b = await env.connect();
    cleanups.push(
      async () => a.destroy(),
      async () => b.destroy(),
    );
    expect((await a.challenge(headers)).answer.status).toBe(200);
    expect((await b.challenge(headers)).answer.status).toBe(200);
    const over = await env.connect();
    const refused = await over.challenge(headers);
    expect(refused.answer.status).toBe(403);
    expect(refused.answer.json().reason).toBe("unattested_cap");
    await over.closed;
    // Another source is not affected.
    const other = await env.connect();
    cleanups.push(async () => other.destroy());
    expect((await other.challenge({ "x-capybara-src": "replica-2" })).answer.status).toBe(200);
    // An attest moves a connection out of the unattested count.
    expect((await a.attest(headers)).status).toBe(200);
    const next = await env.connect();
    cleanups.push(async () => next.destroy());
    expect((await next.challenge(headers)).answer.status).toBe(200);
    expect(env.engine.connections).toBe(1);
  });

  async function timersOnceScheduled() {
    while (vi.getTimerCount() === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  it("closes a connection that has not attested within 5 s, even while it asks challenges", async () => {
    const env = await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = await env.connect();
    expect((await client.challenge()).answer.status).toBe(200);
    await timersOnceScheduled();
    vi.advanceTimersByTime(4_999);
    expect((await client.challenge()).answer.status).toBe(200);
    vi.advanceTimersByTime(1);
    await client.closed;
    expect(env.engine.connections).toBe(0);
    expect(env.refusals).toContain("unattested_timeout");
  });

  it("keeps an attested connection open past 5 s", async () => {
    const env = await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = await attested(env);
    vi.advanceTimersByTime(5_000);
    expect((await client.send("GET", "/v1.44/version")).status).toBe(200);
    expect(client.socket.destroyed).toBe(false);
  });
});

describe("connection limits", () => {
  it("refuses a connection over the total cap without queueing it", async () => {
    const env = await setup({ limits: { connections: 2, perSource: 2 } });
    const a = await attested(env);
    const b = await attested(env);
    const c = await env.connect();
    await c.closed;
    expect(env.engine.connections).toBe(2);
    a.destroy();
    await a.closed;
    // A freed slot admits a new connection.
    await env.guard.waitForConnections(1);
    await attested(env);
    b.destroy();
  });

  it("caps connections per x-capybara-src and strips the header before forwarding", async () => {
    const env = await setup({ limits: { connections: 8, perSource: 1 } });
    const headers = { "x-capybara-src": "replica-1" };
    const first = await env.connect();
    cleanups.push(async () => first.destroy());
    expect((await first.attest(headers)).status).toBe(200);
    expect((await first.send("GET", "/v1.44/version", { headers })).status).toBe(200);
    expect(env.engine.business()[0]?.head.toLowerCase()).not.toContain("x-capybara-src");

    const second = await env.connect();
    const over = await second.attest(headers);
    expect(over.status).toBe(403);
    expect(over.json().reason).toBe("source_cap");
    await second.closed;

    const other = await env.connect();
    cleanups.push(async () => other.destroy());
    const ok = await other.attest({ "x-capybara-src": "replica-2" });
    expect(ok.status).toBe(200);
    // A connection cannot change its source.
    const switched = await other.send("GET", "/v1.44/version", { headers });
    expect(switched.status).toBe(403);
    await other.closed;
  });
});
