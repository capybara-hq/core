import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:net";
import { type FakeKubernetes, startFakeKubernetes } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { KubernetesClient } from "../../src/kubernetes/client.js";
import { KubernetesError } from "../../src/kubernetes/errors.js";
import { EXEC_PROTOCOL, openExec, runExec } from "../../src/kubernetes/exec.js";
import { clientFor, podManifest } from "./helpers.js";

const NS = "capybara-devices";
let fake: FakeKubernetes;
let client: KubernetesClient;

beforeAll(async () => {
  fake = await startFakeKubernetes();
  client = await clientFor(fake);
  await client.pods.create(NS, podManifest("device"));
});
afterAll(async () => {
  await client.close();
  await fake.close();
});

async function caught(promise: Promise<unknown>): Promise<KubernetesError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(KubernetesError);
  return error as KubernetesError;
}

it("splits stdin at the frame limit and joins stdout across frames", async () => {
  let frames: number[] = [];
  fake.onExec(async (session) => {
    expect(session.command).toEqual(["/opt/agent", "exec"]);
    expect(session.container).toBe("main");
    frames = session.stdinFrames;
    const chunks: Buffer[] = [];
    for await (const chunk of session.stdin) chunks.push(chunk);
    const all = Buffer.concat(chunks);
    // Echo back in uneven frames.
    for (let i = 0; i < all.length; i += 700) session.stdout(all.subarray(i, i + 700));
    session.stderr("done");
    session.exit(0);
  });
  const input = randomBytes(5000);
  const result = await runExec(client.connection, {
    namespace: NS,
    pod: "device",
    container: "main",
    command: ["/opt/agent", "exec"],
    input,
    maxOutgoingFrameBytes: 1024,
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.equals(input)).toBe(true);
  expect(result.stderr.toString()).toBe("done");
  // 1 channel byte + at most 1023 payload bytes per frame.
  expect(Math.max(...frames)).toBeLessThanOrEqual(1024);
  expect(frames).toHaveLength(Math.ceil(5000 / 1023));
  expect(frames.reduce((a, b) => a + b - 1, 0)).toBe(5000);
  expect(fake.requests.at(-1)?.serverName).toBe("kubernetes.default.svc");
});

it("refuses an incoming frame over the limit", async () => {
  fake.onExec((session) => {
    session.stdout(Buffer.alloc(2000, 1));
  });
  const refused = await caught(
    runExec(client.connection, {
      namespace: NS,
      pod: "device",
      command: ["cat"],
      maxIncomingFrameBytes: 1024,
    }),
  );
  expect(refused.kind).toBe("too_large");
});

it("bounds the buffered output", async () => {
  fake.onExec((session) => {
    for (let i = 0; i < 8; i += 1) session.stdout(Buffer.alloc(1000, 2));
  });
  const refused = await caught(
    runExec(client.connection, {
      namespace: NS,
      pod: "device",
      command: ["cat"],
      maxOutputBytes: 4096,
    }),
  );
  expect(refused.kind).toBe("too_large");
});

it("reads the exit code from the error channel's Status", async () => {
  fake.onExec((session) => {
    session.stderr("boom");
    session.exit(3);
  });
  const result = await runExec(client.connection, {
    namespace: NS,
    pod: "device",
    command: ["false"],
  });
  expect(result).toMatchObject({ exitCode: 3 });
  expect(result.stderr.toString()).toBe("boom");

  fake.onExec((session) => {
    session.fail({
      metadata: {},
      status: "Failure",
      reason: "InternalError",
      message: 'container not found ("main")',
    });
  });
  const failed = await caught(
    runExec(client.connection, { namespace: NS, pod: "device", command: ["true"] }),
  );
  expect(failed.kind).toBe("status");
  expect(failed.reason).toBe("InternalError");
});

it("streams through openExec and resizes", async () => {
  let resizes: Array<{ Width: number; Height: number }> = [];
  fake.onExec(async (session) => {
    const parts: string[] = [];
    for await (const chunk of session.stdin) parts.push(chunk.toString());
    resizes = session.resizes;
    session.stdout(parts.join("").toUpperCase());
    session.exit(0);
  });
  const exec = await openExec(client.connection, {
    namespace: NS,
    pod: "device",
    command: ["tr"],
    stdin: true,
  });
  const out: Buffer[] = [];
  exec.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  exec.resize(80, 24);
  await exec.write(Buffer.from("hello "));
  await exec.write(Buffer.from("world"));
  exec.endStdin();
  expect(await exec.result).toEqual({ exitCode: 0 });
  expect(Buffer.concat(out).toString()).toBe("HELLO WORLD");
  expect(resizes).toEqual([{ Width: 80, Height: 24 }]);
});

it("offers only v5.channel.k8s.io and refuses another protocol", async () => {
  const other = await startFakeKubernetes({ execProtocol: "v4.channel.k8s.io" });
  const otherClient = await clientFor(other);
  try {
    await otherClient.pods.create(NS, podManifest("device"));
    other.onExec((session) => session.exit(0));
    const refused = await caught(
      runExec(otherClient.connection, { namespace: NS, pod: "device", command: ["true"] }),
    );
    expect(refused.kind).toBe("protocol");
    expect(EXEC_PROTOCOL).toBe("v5.channel.k8s.io");
  } finally {
    await otherClient.close();
    await other.close();
  }
});

it("maps a refused upgrade to a typed error and re-reads the token after a 401", async () => {
  const missing = await caught(
    runExec(client.connection, { namespace: NS, pod: "no-such-pod", command: ["true"] }),
  );
  expect(missing.kind).toBe("not_found");

  const own = await startFakeKubernetes();
  const ownClient = await clientFor(own);
  try {
    await ownClient.pods.create(NS, podManifest("device"));
    own.onExec((session) => session.exit(0));
    await own.rotateToken();
    expect(
      await runExec(ownClient.connection, { namespace: NS, pod: "device", command: ["true"] }),
    ).toMatchObject({ exitCode: 0 });
  } finally {
    await ownClient.close();
    await own.close();
  }
});

it("aborts on signal", async () => {
  fake.onExec(async (session) => {
    for await (const _ of session.stdin) {
      // Wait for the client to go away.
    }
  });
  const stop = new AbortController();
  const running = runExec(client.connection, {
    namespace: NS,
    pod: "device",
    command: ["sleep"],
    signal: stop.signal,
  });
  stop.abort();
  expect((await caught(running)).kind).toBe("aborted");
});

it("ignores HTTP(S)_PROXY", async () => {
  let proxied = 0;
  const proxy: Server = createServer((socket) => {
    proxied += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  const saved = { https: process.env.HTTPS_PROXY, http: process.env.HTTP_PROXY };
  process.env.HTTPS_PROXY = url;
  process.env.HTTP_PROXY = url;
  try {
    fake.onExec((session) => session.exit(0));
    await runExec(client.connection, { namespace: NS, pod: "device", command: ["true"] });
    expect(proxied).toBe(0);
  } finally {
    if (saved.https === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = saved.https;
    if (saved.http === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = saved.http;
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});
