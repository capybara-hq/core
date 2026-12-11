import { networkInterfaces } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  startTestKernel,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
  type TestKernel,
  testKernelConfig,
} from "../src/index.js";

/**
 * Test kernels listen on loopback only (`http.host` 127.0.0.1): a run on a shared or CI host
 * never exposes a kernel with a fixed test master key on the network. A test that reaches the
 * kernel from elsewhere sets `http.host` itself.
 */

/** An address of this machine that is not loopback, if it has one. */
const external = Object.values(networkInterfaces())
  .flat()
  .find((a) => a?.family === "IPv4" && !a.internal)?.address;

const reachable = (host: string, port: number) =>
  fetch(`http://${host}:${port}/healthz`).then(
    (r) => r.status === 200,
    () => false,
  );

describe("test kernels listen on loopback", () => {
  let pgc: TestContainer;
  let rd: TestContainer;
  const kernels: TestKernel[] = [];

  beforeAll(async () => {
    [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(kernels.map((k) => k.close()));
    await Promise.all([pgc?.stop(), rd?.stop()]);
  });

  const start = async (http?: Record<string, unknown>) => {
    const k = await startTestKernel(
      testKernelConfig({ pg: pgc.url, redis: rd.url }, { extensions: [], ...(http && { http }) }),
    );
    kernels.push(k);
    return k.port as number;
  };

  it("binds 127.0.0.1 by default and follows http.host when a test widens it", async () => {
    const loopback = await start();
    expect(await reachable("127.0.0.1", loopback)).toBe(true);
    if (external !== undefined) expect(await reachable(external, loopback)).toBe(false);

    // the kernel listens where http.host says (a test reaching it from a container)
    const wide = await start({ host: "0.0.0.0" });
    expect(await reachable("127.0.0.1", wide)).toBe(true);
    if (external !== undefined) expect(await reachable(external, wide)).toBe(true);
  });
});
