import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createConnection, createServer, isIPv4 } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  login,
  waitFor,
} from "@capybara-hq/testing";
import { expect } from "vitest";
import {
  expectIsolated,
  packPluginArchive,
  startIsolationStack,
} from "../../../testing/src/isolation/index.js";
import {
  isolatedPostgresOf,
  prepareIsolatedKernel,
} from "../../../testing/src/isolation/kernel.js";
import { closeKernelApp, kernelAppHttp, kernelAppPort, startKernelApp } from "../../src/app.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_ISOLATION_TEST_SEAMS } from "../../src/lifecycle/tokens.js";
import type { TestKernel } from "../helpers/runs.js";

const docker = async (...args: string[]) =>
  (await promisify(execFile)("docker", args, { timeout: 120000 })).stdout.trim();
/** Only the instance created by this T1 run, addressed by the recorded Docker ID. */
export async function restartTierInstance(id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Missing C7 container id");
  await docker("restart", "--time", "1", id);
}
type Cleanup = (() => Promise<unknown>)[];

// Expose only the guard socket to the shipped proxy. The upstream selector lets
// the tests change the placement behind a stable origin without publishing a port.
export async function liveProxy(dir: string, cleanup: Cleanup, backend: () => string) {
  const mount = join(dir, "proxy");
  await mkdir(mount);
  const server = createServer((socket) => {
    const upstream = createConnection(backend());
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  server.listen(join(mount, "guard.sock"));
  await once(server, "listening");
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const name = `cap-c7-${randomUUID()}`;
  await docker("network", "create", "--internal", name);
  cleanup.push(() => docker("network", "rm", name));
  const cfg = fileURLToPath(
    new URL("../../../../docker/sandbox-proxy/haproxy.cfg", import.meta.url),
  );
  const id = await docker(
    "run",
    "-d",
    "--network",
    name,
    "--network-alias",
    "sandbox-proxy",
    "--user",
    `${process.getuid?.()}:${process.getgid?.()}`,
    "-v",
    `${mount}:/run/capybara-device-engine-guard:ro`,
    "-v",
    `${cfg}:/usr/local/etc/haproxy/haproxy.cfg:ro`,
    "haproxy:3.2-alpine@sha256:254e6370f01cd654e0744edf607c67f33777c1b6a9dc0d4b28bcba7171460122",
  );
  cleanup.push(() => docker("rm", "-f", id));
  const host = await docker(
    "inspect",
    "--format",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    id,
  );
  expect(isIPv4(host)).toBe(true);
  await waitFor(
    async () => {
      const s = createConnection({ host, port: 2375 });
      try {
        await once(s, "connect");
        return true;
      } catch {
        return false;
      } finally {
        s.destroy();
      }
    },
    10000,
    "C7 HAProxy listener",
  );
  return `http://${host}:2375`;
}

export async function liveKernels(
  engineSocket: string,
  dir: string,
  cleanup: Cleanup,
  config: Record<string, unknown>,
  images: Record<string, string>,
) {
  const image = process.env.CAPYBARA_TEST_C7_RUNTIME_IMAGE;
  const stateDir = process.env.CAPYBARA_TEST_C7_STATE_DIR;
  if (!image || !stateDir)
    throw Error("C7 needs the dedicated runtime image and guard state directory");
  for (const ref of Object.values(images)) {
    if (ref === process.env.CAPYBARA_TEST_C7_SANDBOX_IMAGE) {
      await docker("image", "inspect", ref);
    } else {
      await docker("pull", ref);
    }
  }
  const stack = await startIsolationStack({ engineSocket, stateDir, image });
  cleanup.push(() => stack.stop());
  const plugin = "device-docker";
  const archive = await packPluginArchive(
    fileURLToPath(new URL("../fixtures/plugins/c7-docker", import.meta.url)),
    dir,
  );
  const input = {
    stack,
    extensions: [archive.file],
    // Substitute only for archive provenance. Placement and the broker use production rules.
    admission: { [plugin]: { deviceProviderFixture: true as const } },
    config: { ...config, marketplaces: { official: { enabled: false } }, roles: ["api", "worker"] },
  };
  const prepared = await prepareIsolatedKernel(input, isolatedPostgresOf(input), cleanup);
  expect(prepared.refusal).toBe("");
  if (!prepared.seams) throw Error("Missing Docker fixture provenance");
  const options = {
    env: {},
    logger: prepared.logger,
    [KERNEL_ISOLATION_TEST_SEAMS]: prepared.seams,
  };
  const kernels: TestKernel[] = [];
  async function startReplica() {
    const app = await startKernelApp(prepared.config, options, { signals: new EventEmitter() });
    let closed: Promise<void> | undefined;
    const kernel = {
      app,
      http: kernelAppHttp(app),
      port: kernelAppPort(app),
      close: () => (closed ??= closeKernelApp(app)),
    };
    cleanup.push(kernel.close);
    await expectIsolated(kernel, plugin);
    return kernel;
  }
  for (let i = 0; i < 2; i++) kernels.push(await startReplica());
  const db = createDb(prepared.adminUrl, 1);
  const accountId = await createLocalAccount(kernelDb(db), "c7-admin").finally(() => db.destroy());
  const [first] = kernels;
  if (!first) throw Error("No kernel");
  const req = await login(first, "c7-admin");
  const orgId = await createOrg(req, "C7");
  await enableOrgExtension(req, orgId, plugin);
  return { kernels, startReplica, adminUrl: prepared.adminUrl, orgId, accountId };
}
