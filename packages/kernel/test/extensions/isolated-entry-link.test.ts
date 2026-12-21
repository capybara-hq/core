import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createServer } from "node:tls";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import { afterEach, expect, it, vi } from "vitest";
import { linkCertificate } from "../../src/extensions/isolated/link/certificate.js";
import {
  fetchPackage,
  probeNetwork,
  startLinked,
} from "../../src/extensions/isolated/link/entry.js";
import { listenLink } from "../../src/extensions/isolated/link/listener.js";
import {
  readSandboxCheck,
  SANDBOX_CHECK_RECEIVED,
} from "../../src/extensions/isolated/sandbox-diagnostic.js";
import { packPackageTgz, streamPackageTgz } from "../../src/packages/tgz.js";

const host = "127.0.0.1";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function setup(bytes?: Uint8Array) {
  const root = await mkdtemp("/tmp/k1b-");
  const paths = { root: join(root, "package"), run: root, token: join(root, "token") };
  await mkdir(paths.root);
  await writeFile(paths.token, "projected");
  cleanup.push(async () => {
    await chmod(join(paths.root, "dir"), 0o755).catch(() => {});
    await rm(root, { force: true, recursive: true });
  });
  const archive = Buffer.from(
    bytes ?? (await packPackageTgz(new Map([["dir/data", Buffer.from("payload")]]))),
  );
  const lane = randomUUID();
  const server = await listenLink({
    host,
    port: 0,
    namespace: "ns",
    client: {
      createTokenReview: async ({ token }) => ({
        authenticated: token === "projected",
        audiences: ["capybara-sandbox"],
        user: {
          username: "system:serviceaccount:ns:capybara-sandbox",
          extra: {
            "authentication.kubernetes.io/pod-name": ["pod"],
            "authentication.kubernetes.io/pod-uid": ["uid"],
          },
        },
      }),
    },
  });
  cleanup.push(server.close);
  const link = server.register({
    lane,
    podName: "pod",
    podUid: "uid",
    archive,
    postgres: {
      port: 5432,
      accept: (s) => {
        s.pipe(s);
      },
    },
  });
  const args = [
    host,
    String(server.port),
    server.fingerprint,
    lane,
    createHash("sha256").update(archive).digest("hex"),
  ];
  return { link, args, paths };
}

it("checks the certificate pin before sending a hello", async () => {
  const { args, paths } = await setup();
  const sent = vi.fn();
  const other = createServer(linkCertificate(), (s) => s.on("data", sent));
  other.listen(0, host);
  await once(other, "listening");
  const addr = other.address();
  if (!addr || typeof addr === "string") throw Error();
  args[1] = String(addr.port);
  try {
    await expect(fetchPackage(args, paths)).rejects.toThrow(/pin/);
  } finally {
    await new Promise<void>((resolve) => other.close(() => resolve()));
  }
  expect(sent).not.toHaveBeenCalled();
});

it("rejects digest mismatch before unpacking", async () => {
  const { args, paths } = await setup();
  args[4] = "0".repeat(64);
  await expect(fetchPackage(args, paths)).rejects.toThrow(/digest/);
  expect(await readdir(paths.root)).toEqual([]);
});
it.each(["symlink", "link", "fifo"] as const)("rejects %s with a matching digest", async (type) => {
  const tar = pack();
  tar.entry({ name: "package/other", type, linkname: "data" });
  tar.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of tar) chunks.push(chunk as Buffer);
  const { args, paths } = await setup(gzipSync(Buffer.concat(chunks)));
  await expect(fetchPackage(args, paths)).rejects.toThrow(/only regular files/);
  expect(await readdir(paths.root)).toEqual([]);
});

it("stages read-only files, authenticates the worker, bridges RPC and PG and kills on link loss", async () => {
  const { args, paths, link } = await setup();
  await fetchPackage(args, paths);
  const dir = join(paths.root, "dir");
  expect((await stat(dir)).mode & 0o777).toBe(0o555);
  expect((await stat(join(dir, "data"))).mode & 0o777).toBe(0o444);
  expect(await readFile(join(dir, "data"), "utf8")).toBe("payload");
  const exit = vi.fn();
  let died!: Promise<unknown[]>;
  const bridge = await startLinked(
    [...args, "5432"],
    () => {
      const child = spawn(
        process.execPath,
        [
          "-e",
          `
const s=require("node:net").createConnection(process.argv[1]);
process.stdin.once("data",data=>{s.write(Buffer.concat([data,Buffer.from("ready")]));s.pipe(s)});
`,
          join(paths.run, "extension-rpc.sock"),
        ],
        { stdio: ["pipe", "pipe", "ignore"] },
      );
      cleanup.push(async () => {
        child.kill("SIGKILL");
      });
      died = once(child, "exit");
      return child;
    },
    exit,
    paths,
  );
  const ready = await link.ready;
  if (!ready) throw Error("link lost");
  expect(String((await once(ready.rpc, "data"))[0])).toBe("ready");
  ready.rpc.write("request");
  expect(String((await once(ready.rpc, "data"))[0])).toBe("request");
  const diag = once(ready.stderr, "data");
  if (!bridge) throw Error("missing worker");
  bridge.diagnostic("cpu\n");
  expect(String((await diag)[0])).toBe("cpu\n");
  const pg = createConnection(join(paths.run, "extension-postgres/.s.PGSQL.5432"));
  pg.write("startup");
  expect(String((await once(pg, "data"))[0])).toBe("startup");
  pg.destroy();
  link.destroy();
  expect((await died)[1]).toBe("SIGKILL");
  expect(exit).toHaveBeenCalledOnce();
});

it.each(["wrong", "absent"])("stops a worker with %s local RPC credentials", async (mode) => {
  const { args, paths, link } = await setup();
  await fetchPackage(args, paths);
  const exit = vi.fn();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const bridge = await startLinked(
      [...args, "0"],
      () => {
        const child = spawn(process.execPath, ["-e", 'process.on("message",()=>{})'], {
          stdio: ["pipe", "pipe", "ignore", "ipc"],
        });
        cleanup.push(async () => {
          child.kill("SIGKILL");
        });
        return child;
      },
      exit,
      paths,
    );
    try {
      const ready = await link.ready;
      if (!ready) throw Error("link lost");
      const data = vi.fn();
      ready.rpc.on("data", data);
      if (mode === "wrong") {
        const local = createConnection(join(paths.run, "extension-rpc.sock"));
        const closed = once(local, "close");
        local.write(Buffer.alloc(32));
        await closed;
      } else {
        vi.advanceTimersByTime(5000);
      }
      expect(exit).toHaveBeenCalledOnce();
      await link.exited;
      expect(data).not.toHaveBeenCalled();
    } finally {
      bridge?.stop();
    }
  } finally {
    vi.useRealTimers();
  }
});

const failure =
  "The extension sandbox failed its mandatory Linux isolation check: network (external interfaces=2).\n";

it("acknowledges only the first complete validated startup check", () => {
  const stderr = new PassThrough();
  const ack = vi.fn();
  stderr.on(SANDBOX_CHECK_RECEIVED, ack);
  const check = readSandboxCheck(stderr);
  stderr.write("capybara-cpu-v2 123 0 0 1 2\n");
  stderr.write(failure.replace("interfaces=2", "interfaces=private"));
  stderr.write(failure.trimEnd());
  expect(ack).not.toHaveBeenCalled();
  stderr.write("\n");
  stderr.write(failure);
  expect(ack).toHaveBeenCalledOnce();
  expect(check()).toEqual({ name: "network", observed: "external interfaces=2" });
});

it.each(["read", "no reader", "disconnect"])(
  "never starts the worker after a failed check (%s)",
  async (mode) => {
    const { args, paths, link } = await setup();
    await fetchPackage(args, paths);
    const spawnWorker = vi.fn(() => {
      throw Error("unexpected worker");
    });
    const exit = vi.fn();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = startLinked([...args, "0"], spawnWorker, exit, paths, failure);
      const ready = await link.ready;
      if (!ready) throw Error("link lost");
      await once(ready.stderr, "readable");
      expect(exit).not.toHaveBeenCalled();
      if (mode === "read") {
        const check = readSandboxCheck(ready.stderr);
        await result;
        expect(check()).toEqual({ name: "network", observed: "external interfaces=2" });
      } else {
        if (mode === "disconnect") link.destroy();
        else vi.advanceTimersByTime(5000);
        await result;
      }
      expect(spawnWorker).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(78);
      await link.exited;
    } finally {
      vi.useRealTimers();
    }
  },
);

it("streams files in bounded chunks and enforces entry and inflated byte limits", async () => {
  const bytes = Buffer.from(
    await packPackageTgz(
      new Map([
        ["one", Buffer.alloc(1024 * 1024)],
        ["two", Buffer.from("two")],
      ]),
    ),
  );
  let count = 0;
  const consume = async (_path: string, chunks: AsyncIterable<unknown>) => {
    for await (const chunk of chunks) {
      if (!Buffer.isBuffer(chunk)) throw Error();
      expect(chunk.length).toBeLessThanOrEqual(65536);
      count += chunk.length;
    }
  };
  const maxBytes = bytes.length;
  await streamPackageTgz(bytes, { maxBytes }, consume);
  expect(count).toBe(1024 * 1024 + 3);
  await expect(streamPackageTgz(bytes, { maxBytes, maxEntries: 1 }, consume)).rejects.toThrow(
    /entries/,
  );
  await expect(
    streamPackageTgz(bytes, { maxBytes, maxUnpackedBytes: 65536 }, consume),
  ).rejects.toThrow();
  await expect(
    streamPackageTgz(bytes.subarray(0, bytes.length - 3), { maxBytes }, consume),
  ).rejects.toThrow();
});

it("pins the probe link and refuses a reachable forbidden port without authenticating a lane", async () => {
  const { args } = await setup();
  const [ip, port, pin] = args as [string, string, string];
  const probe = [ip, port, pin, port, ip, port];
  await expect(probeNetwork(probe)).rejects.toThrow(/forbidden/);
  probe[2] = `${"00:".repeat(31)}00`;
  await expect(probeNetwork(probe)).rejects.toThrow(/pin/);
});
