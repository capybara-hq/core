import { randomBytes } from "node:crypto";
import tls from "node:tls";
import { type FakeKubernetes, startFakeKubernetes } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { KubernetesClient } from "../../src/kubernetes/client.js";
import { KubernetesError } from "../../src/kubernetes/errors.js";
import { EXEC_PROTOCOL, openExec, runExec } from "../../src/kubernetes/exec.js";
import { loadInClusterConnection } from "../../src/kubernetes/in-cluster.js";
import { clientFor, installRecordingProxy, podManifest } from "./helpers.js";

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

it("accepts an incoming frame at the limit and refuses one byte more", async () => {
  // 1 channel byte + 1023 payload bytes = exactly 1024.
  fake.onExec((session) => {
    session.stdout(Buffer.alloc(1023, 1));
  });
  const atLimit = await runExec(client.connection, {
    namespace: NS,
    pod: "device",
    command: ["cat"],
    maxIncomingFrameBytes: 1024,
  });
  expect(atLimit.stdout.length).toBe(1023);

  fake.onExec((session) => {
    session.stdout(Buffer.alloc(1024, 1));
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

it("aborts mid-session: the socket closes and the result rejects as aborted", async () => {
  let serverSawEnd!: () => void;
  const ended = new Promise<void>((resolve) => {
    serverSawEnd = resolve;
  });
  fake.onExec(async (session) => {
    session.stdout("started");
    for await (const _ of session.stdin) {
      // Held open until the client goes away.
    }
    serverSawEnd();
  });
  const stop = new AbortController();
  const exec = await openExec(client.connection, {
    namespace: NS,
    pod: "device",
    command: ["sleep"],
    stdin: true,
    signal: stop.signal,
  });
  await new Promise((resolve) => exec.stdout.once("data", resolve));
  stop.abort();
  expect((await caught(exec.result)).kind).toBe("aborted");
  await ended;
});

it("ends an idle session with a timeout when asked to", async () => {
  fake.onExec(async (session) => {
    for await (const _ of session.stdin) {
      // Sends nothing at all.
    }
  });
  const refused = await caught(
    runExec(client.connection, {
      namespace: NS,
      pod: "device",
      command: ["sleep"],
      idleTimeoutMs: 50,
    }),
  );
  expect(refused.kind).toBe("timeout");
});

it("pins the cluster CA on the exec path too, whatever the process trusts", async () => {
  const other = await startFakeKubernetes();
  const defaults = tls.getCACertificates("default");
  // As NODE_EXTRA_CA_CERTS would at startup: the default store also trusts the other server.
  tls.setDefaultCACertificates([...defaults, other.caPem]);
  try {
    const connection = await loadInClusterConnection({
      serviceAccountDir: fake.serviceAccountDir,
      env: other.env,
    });
    const refused = await caught(
      runExec(connection, { namespace: NS, pod: "device", command: ["true"] }),
    );
    expect(refused.kind).toBe("transport");
    expect(other.requests).toHaveLength(0);
  } finally {
    tls.setDefaultCACertificates(defaults);
    await other.close();
  }
});

it("ignores HTTP(S)_PROXY and the global agents", async () => {
  const proxy = await installRecordingProxy();
  try {
    fake.onExec((session) => session.exit(0));
    await runExec(client.connection, { namespace: NS, pod: "device", command: ["true"] });
    expect(proxy.connections()).toBe(0);
  } finally {
    await proxy.restore();
  }
});
