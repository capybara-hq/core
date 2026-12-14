import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeviceProvider,
  deviceExecTag,
  type OperationRules,
  type SandboxLimits,
} from "@capybara-hq/plugin-sdk";
import {
  DEVICE_PROVIDER_BYPASS_PROBES,
  type DeviceProviderConformanceOptions,
  POLICY_FIXTURE_SKIP,
  runDeviceProviderConformance,
  runDeviceServiceConformance,
} from "@capybara-hq/testing";
import { afterAll, expect, it } from "vitest";
import { createFakeSandbox } from "../fixtures/plugins/device-fake/index.js";

/** An HTTP server answering every request with 200 and `body`, or as `handle` says. */
async function listen(
  host: string,
  body: string,
  handle?: (req: IncomingMessage, res: ServerResponse) => boolean,
): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    if (!handle?.(req, res)) res.end(body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  return { server, port: (server.address() as AddressInfo).port };
}

// What device-fake reaches as example.com / example.org: a local server, so the allowlist case
// needs no internet (the fake checks the requested name, then dials the override)
/** The GETs of `/hold` the public upstream holds open, by their `conformance` query. */
const held = new Map<string, number>();
/** When the upstream first saw a `/hold` GET close, by its `conformance` query. */
const heldClosedAt = new Map<string, number>();
/** `/hold`: a body that never ends, `beat <seq> <serverMs>` every 50 ms (the cut case). */
function hold(req: IncomingMessage, res: ServerResponse): boolean {
  const url = new URL(req.url ?? "/", "http://upstream");
  if (url.pathname !== "/hold") return false;
  const id = url.searchParams.get("conformance") ?? "";
  held.set(id, (held.get(id) ?? 0) + 1);
  res.writeHead(200, { "content-type": "text/plain" });
  let seq = 0;
  const write = () => {
    seq += 1;
    res.write(`beat ${seq} ${Date.now()}\n`);
  };
  const beat = setInterval(write, 50);
  write();
  res.once("close", () => {
    clearInterval(beat);
    held.set(id, (held.get(id) ?? 1) - 1);
    if (!heldClosedAt.has(id)) heldClosedAt.set(id, Date.now());
  });
  return true;
}
// The local responders are distinguishable from a proxy's own error and from each other.
const publicMarker = `public-echo-${randomUUID()}`;
const publicUpstream = await listen("127.0.0.1", publicMarker, hold);
const privateToken = `private-echo-${randomUUID()}`;
const privateEcho = await listen("127.0.0.1", privateToken);
const root = await mkdtemp(join(tmpdir(), "device-provider-conformance-"));

afterAll(async () => {
  publicUpstream.server.close();
  privateEcho.server.close();
  await rm(root, { recursive: true, force: true });
});
const fakeOptions = {
  privateLoopbackPort: privateEcho.port,
  hostsOverride: {
    "example.com": { host: "127.0.0.1", port: publicUpstream.port },
    "example.org": { host: "127.0.0.1", port: publicUpstream.port },
  },
};
const fake = (): DeviceProvider => createFakeSandbox(root, { upstream: fakeOptions });

const limits: SandboxLimits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 60 };

/** A fresh file system and instance on `provider`, removed again by `dispose`. */
async function freshInstance(provider: DeviceProvider, { rules }: { rules: OperationRules }) {
  const signal = () => AbortSignal.timeout(30_000);
  const name = `cap-device-${randomUUID()}`;
  const fileSystem = await provider.createFileSystem({ name, limits, signal: signal() });
  const h = await provider.create({
    name,
    limits,
    rules,
    fileSystem,
    signal: signal(),
    fence: { token: 1 },
  });
  return {
    h: { ...h, networkFence: { token: 1 } },
    dispose: async () => {
      await provider.destroy(h, signal(), null);
      await provider.destroyFileSystem(fileSystem, signal());
    },
  };
}

const privateTarget = { host: "127.0.0.1", port: privateEcho.port, token: privateToken };
// The expected profiles are harness data, independent of the factory a test exercises.
const expectedDeclarations = {
  owner: false,
  outsideSandbox: false,
  privateHosts: true,
  egressAllowlist: true,
  hostServices: false,
};
const options: DeviceProviderConformanceOptions = {
  name: "device-fake v2 (policy fixture)",
  declarations: expectedDeclarations,
  provider: fake,
  publicMarker,
  directPublicTarget: { host: "127.0.0.1", port: publicUpstream.port, token: publicMarker },
  handle: freshInstance,
  // device-fake declares no owner, so the suite would send "instance"; scoped roots drive its
  // policy write checks
  writeRoots: "scoped",
  privateTarget,
  heldConnection: {
    url: "http://example.com/hold",
    openConnections: (id) => held.get(id) ?? 0,
    closedAt: (id) => heldClosedAt.get(id),
  },
  policyFixture: true,
};
runDeviceProviderConformance(options, [
  {
    name: "metadata refusal verified against a responder",
    reason:
      "no metadataTarget: the harness places no responder where this provider would reach metadata, so a refusal there would prove nothing",
  },
  ...DEVICE_PROVIDER_BYPASS_PROBES.filter(
    (name) => name !== "metadata refusal verified against a responder",
  ).map((name) => ({ name, reason: POLICY_FIXTURE_SKIP })),
]);
it("passes device service conformance", async () => {
  const provider = fake();
  const { h, dispose } = await freshInstance(provider, {
    rules: { writeRoots: "instance", privateHosts: [], publicNetwork: "open" },
  });
  await runDeviceServiceConformance({ provider, handle: h, dispose });
});
it("reports the provider description and file system revision", async () => {
  const provider = fake();
  const report = await provider.report(
    { deviceId: "d", orgId: "o", handle: null },
    AbortSignal.timeout(5000),
  );
  expect(report).toMatchObject({
    revision: "none",
    home: null,
    description: { en: "Test device (a local directory, no isolation)" },
  });
});

it("rejects unfenced work and stale widening even after replacing the instance", async () => {
  const provider = fake();
  const signal = AbortSignal.timeout(30_000);
  const name = `cap-device-${randomUUID()}`;
  const fileSystem = await provider.createFileSystem({ name, limits, signal });
  const wide: OperationRules = { writeRoots: "instance", privateHosts: [], publicNetwork: "open" };
  const rules = { ...wide, publicNetwork: { allowlist: [] } };
  const args = { name, fileSystem, limits, signal, rules };
  const h = await provider.create({ ...args, fence: { token: 1 } });
  const stat = { path: "/workspace", rules: wide };
  await expect(provider.stat(h, stat, signal)).rejects.toThrow();
  await provider.stat({ ...h, networkFence: { token: 3 } }, { ...stat, rules }, signal);
  await expect(
    fake().stat({ ...h, networkFence: { token: 2 } }, stat, signal),
  ).rejects.toMatchObject({ name: "StaleFenceError" });
  await provider.destroy(h, signal, { token: 4 });
  await expect(fake().create({ ...args, rules: wide, fence: { token: 2 } })).rejects.toMatchObject({
    name: "StaleFenceError",
  });
  const replacement = await provider.create({ ...args, fence: { token: 5 } });
  await expect(
    fake().stat({ ...replacement, networkFence: { token: 3 } }, stat, signal),
  ).rejects.toMatchObject({ name: "StaleFenceError" });
  await provider.destroy(replacement, signal, null);
  await provider.destroyFileSystem(fileSystem, signal);
});

it("refuses legacy operation IDs without tombstones and preserves old UUIDv7 stop proof", async () => {
  const provider = fake();
  const { h, dispose } = await freshInstance(provider, {
    rules: { writeRoots: "instance", privateHosts: [], publicNetwork: "open" },
  });
  const signal = AbortSignal.timeout(30_000);
  const legacy = "a".repeat(64);
  const tag = deviceExecTag(1, randomUUID());
  try {
    await expect(provider.kill(h, { tags: [legacy] }, signal)).rejects.toThrow(/UUIDv7/);
    expect(await readdir(join(root, "instances", h.id, "tags"))).toEqual([]);
    await expect(provider.kill(h, { tags: [tag] }, signal)).resolves.toEqual({
      killed: [],
      stopped: [tag],
    });
    await expect(fake().kill(h, { tags: [tag] }, signal)).resolves.toEqual({
      killed: [],
      stopped: [tag],
    });
  } finally {
    await dispose();
  }
});
