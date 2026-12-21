import { once } from "node:events";
import { connect, type TLSSocket } from "node:tls";
import { afterEach, expect, it, vi } from "vitest";
import { listenLink } from "../../src/extensions/isolated/link/listener.js";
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
