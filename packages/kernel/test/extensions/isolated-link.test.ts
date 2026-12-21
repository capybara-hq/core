import { once } from "node:events";
import { Socket } from "node:net";
import { connect, TLSSocket } from "node:tls";
import { afterEach, expect, it, vi } from "vitest";
import { listenLink } from "../../src/extensions/isolated/link/listener.js";
import { createLane } from "../../src/extensions/isolated/link/streams.js";
import { readSandboxCheck } from "../../src/extensions/isolated/sandbox-diagnostic.js";
import type { KubernetesClient } from "../../src/kubernetes/client.js";

const audience = "capybara-sandbox";
const host = "127.0.0.1";
const identity = { lane: "lane", podName: "pod", podUid: "uid" };
function review(name = "pod", uid = "uid", sa = audience, aud = audience) {
  return {
    authenticated: true,
    audiences: [aud],
    user: {
      username: `system:serviceaccount:ns:${sa}`,
      extra: {
        "authentication.kubernetes.io/pod-name": [name],
        "authentication.kubernetes.io/pod-uid": [uid],
      },
    },
  };
}
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function setup(
  createTokenReview: KubernetesClient["createTokenReview"] = async () => review(),
  authMs = 5000,
) {
  const server = await listenLink({
    host,
    port: 0,
    namespace: "ns",
    client: { createTokenReview },
    authMs,
  });
  cleanup.push(server.close);
  const accept = vi.fn();
  const lane = server.register({
    ...identity,
    archive: Buffer.from("archive"),
    postgres: { port: 5432, accept },
  });
  async function dial(
    stream: string,
    credential = { token: "projected" } as Record<string, string>,
  ) {
    const socket = connect({ host, port: server.port, rejectUnauthorized: false });
    await once(socket, "secureConnect");
    expect(socket.getProtocol()).toBe("TLSv1.3");
    expect(socket.getPeerX509Certificate()?.fingerprint256).toBe(server.fingerprint);
    socket.write(`${JSON.stringify({ lane: "lane", stream, ...credential })}\n`);
    return socket;
  }
  async function fetchPackage() {
    const socket = await dial("package");
    expect(await read(socket)).toBe("archive");
  }
  async function entry() {
    await fetchPackage();
    const rpc = await dial("rpc");
    const secret = JSON.parse(await read(rpc)).secret;
    expect(typeof secret === "string" && secret.length === 64).toBe(true);
    return { rpc, secret };
  }
  return { server, lane, accept, dial, entry, fetchPackage };
}
async function read(socket: TLSSocket) {
  return String((await once(socket, "data"))[0]);
}
async function refused(socket: TLSSocket) {
  const data = vi.fn();
  socket.on("data", data);
  await once(socket, "close");
  expect(data).not.toHaveBeenCalled();
}
it.each([
  review("other"),
  review("pod", "other"),
  review("pod", "uid", "other"),
  review("pod", "uid", audience, "other"),
  { ...review(), authenticated: false },
])("rejects mismatched identity %#", async (status) => {
  const { dial } = await setup(async () => status);
  await refused(await dial("package"));
});
it("bounds a slow review and aborts it", async () => {
  let abort!: () => void;
  const aborted = new Promise<void>((resolve) => {
    abort = resolve;
  });
  const { dial } = await setup(
    (_, opts) => new Promise(() => opts?.signal?.addEventListener("abort", () => abort())),
    100,
  );
  await refused(await dial("package"));
  await aborted;
});
it("consumes package then rpc once, binds pg and diag to the secret and tears down together", async () => {
  const check = vi.fn(async (_spec: unknown) => review());
  const { dial, lane, entry, accept } = await setup(check);
  await refused(await dial("rpc"));
  const { rpc, secret } = await entry();
  await refused(await dial("package"));
  await refused(await dial("rpc"));
  await refused(await dial("pg", { secret: "0".repeat(64) }));
  expect(accept).not.toHaveBeenCalled();
  const diag = await dial("diag", { secret });
  expect(await read(diag)).toBe("OK\n");
  const pg = await dial("pg", { secret });
  expect(await read(pg)).toBe("OK\n");
  expect(accept).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledTimes(2);
  expect(check.mock.calls[0]?.[0]).toEqual({ token: "projected", audiences: [audience] });
  const ready = await lane.ready;
  if (!ready) throw Error("lane lost");
  const data = once(ready.rpc, "data");
  rpc.write("request");
  expect(String((await data)[0])).toBe("request");
  const closed = [rpc, diag, pg].map((s) => once(s, "close"));
  lane.destroy();
  expect(ready.rpc.destroyed).toBe(true);
  await Promise.all([...closed, lane.exited]);
  await refused(await dial("rpc"));
});
it("ends the lane on RPC loss before diagnostics", async () => {
  const { entry, lane } = await setup();
  const { rpc } = await entry();
  rpc.destroy();
  await lane.exited;
  expect(await lane.ready).toBeNull();
});

it("refuses concurrent reviews and fences late completion after revocation", async () => {
  let start!: () => void;
  const reviewing = new Promise<void>((resolve) => {
    start = resolve;
  });
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { lane, dial } = await setup(async () => {
    start();
    await waiting;
    return review();
  });
  const first = refused(await dial("package"));
  await reviewing;
  await refused(await dial("package"));
  lane.destroy();
  finish();
  await first;
  expect(await lane.ready).toBeNull();
});

it("caps PG clients and refuses oversized hellos", async () => {
  const { entry, dial, accept } = await setup();
  await refused(await dial("package", { token: "x".repeat(16384) }));
  const { secret } = await entry();
  for (let i = 0; i < 64; i++) {
    const pg = await dial("pg", { secret });
    expect(await read(pg)).toBe("OK\n");
  }
  await refused(await dial("pg", { secret }));
  expect(accept).toHaveBeenCalledTimes(64);
});

it("decodes fragmented diagnostic frames and ends the lane on diagnostic loss", async () => {
  const { lane, entry, dial } = await setup();
  const { secret, rpc } = await entry();
  const diag = await dial("diag", { secret });
  expect(await read(diag)).toBe("OK\n");
  await refused(await dial("diag", { secret }));
  const ready = await lane.ready;
  if (!ready) throw Error("lane lost");
  const data = once(ready.stderr, "data");
  diag.write(Buffer.from([0, 0, 0]));
  diag.write(Buffer.from([3, 65, 66, 67]));
  expect(String((await data)[0])).toBe("ABC");
  const closed = once(rpc, "close");
  diag.destroy();
  await Promise.all([lane.exited, closed]);
});

it.each([
  { part: "header", bytes: [0] },
  { part: "body", bytes: [0, 3, 65, 66] },
])("isolates a truncated diagnostic $part at EOF", async ({ bytes }) => {
  const { lane, server, entry, dial } = await setup(async ({ token }) =>
    token === "other" ? review("other", "second") : review(),
  );
  server.register({
    lane: "other",
    podName: "other",
    podUid: "second",
    archive: Buffer.from("second"),
  });
  const { secret, rpc } = await entry();
  const diag = await dial("diag", { secret });
  expect(await read(diag)).toBe("OK\n");
  const pg = await dial("pg", { secret });
  expect(await read(pg)).toBe("OK\n");
  const ready = await lane.ready;
  if (!ready) throw Error("lane lost");
  const output = vi.fn();
  ready.stderr.on("data", output);
  const closed = [rpc, diag, pg].map((socket) => once(socket, "close"));
  diag.end(Buffer.from(bytes));
  await Promise.all([...closed, lane.exited]);
  expect(output).not.toHaveBeenCalled();
  expect(ready.stderr.destroyed).toBe(true);
  expect(await read(await dial("package", { lane: "other", token: "other" }))).toBe("second");
});

it("fences RPC when the package write fails before socket close", async () => {
  const removed = vi.fn();
  const lane = createLane(
    { namespace: "ns", client: { createTokenReview: async () => review() } },
    { ...identity, archive: Buffer.from("archive") },
    removed,
  );
  const socket = new TLSSocket(new Socket());
  const rpc = new TLSSocket(new Socket());
  const hello = { lane: "lane", token: "projected" };
  const signal = new AbortController().signal;
  try {
    // Node can call the end callback with an error before emitting close.
    vi.spyOn(socket, "end").mockImplementation((_data, callback) => {
      if (typeof callback === "function") Reflect.apply(callback, socket, [Error("write failed")]);
      return socket;
    });
    await lane.accept(socket, { ...hello, stream: "package" }, signal);
    expect(await lane.accept(rpc, { ...hello, stream: "rpc" }, signal)).toBe(false);
    expect(removed).toHaveBeenCalledOnce();
    expect(await lane.ready).toBeNull();
    await lane.exited;
  } finally {
    lane.destroy();
    rpc.destroy();
    socket.destroy();
  }
});

it("delivers a buffered maximum diagnostic frame to the sandbox check reader", async () => {
  const { lane, entry, dial } = await setup();
  const { secret } = await entry();
  const diag = await dial("diag", { secret });
  expect(await read(diag)).toBe("OK\n");
  const ready = await lane.ready;
  if (!ready) throw Error("lane lost");
  const line =
    "The extension sandbox failed its mandatory Linux isolation check: startup_check (unavailable).\n";
  const body = Buffer.alloc(65535, 10);
  body.write(line, body.length - line.length);
  const buffered = once(ready.stderr, "readable");
  diag.write(Buffer.concat([Buffer.from([255, 255]), body]));
  await buffered;
  const check = readSandboxCheck(ready.stderr);
  let received = 0;
  await new Promise<void>((resolve) =>
    ready.stderr.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (received >= body.length) resolve();
    }),
  );
  expect(check()).toEqual({ name: "startup_check", observed: "unavailable" });
});
