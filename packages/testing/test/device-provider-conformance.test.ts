import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyAddress,
  type DeviceProvider,
  type OperationRules,
  type SandboxLimits,
} from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDeviceFakeV2 } from "../../kernel/test/fixtures/plugins/device-fake/v2.js";
import {
  type ConformanceOutcome,
  collectFailures,
  type DeviceProviderConformanceOptions,
  runDeviceProviderConformance,
} from "../src/device-provider-conformance.js";

/**
 * The `device-provider@2` conformance suite itself: it passes the device-fake `@2` fixture (which
 * enforces the rules by policy) and fails a provider that ignores `rules.writeRoots` in exactly
 * the case that checks them.
 */

/** An HTTP server answering every request with 200 and `body`. */
async function listen(host: string, body: string): Promise<{ server: Server; port: number }> {
  const server = createServer((_req, res) => res.end(body));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  return { server, port: (server.address() as AddressInfo).port };
}

/**
 * A private-range IPv4 address of this machine (a LAN or VPN interface), which device-fake treats
 * as private because its address class is private; none on a machine without one.
 */
function privateInterfaceAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      if (classifyAddress(a.address) === "private") return a.address;
    }
  }
  return undefined;
}

// What device-fake reaches as example.com / example.org: a local server, so the allowlist case
// needs no internet (the fake checks the requested name, then dials the override)
const publicUpstream = await listen("127.0.0.1", "public upstream");
const privateHost = privateInterfaceAddress();
const privateEcho = privateHost === undefined ? undefined : await listen(privateHost, "private");
const root = await mkdtemp(join(tmpdir(), "device-provider-conformance-"));

afterAll(async () => {
  publicUpstream.server.close();
  privateEcho?.server.close();
  await rm(root, { recursive: true, force: true });
});

const fake = (): DeviceProvider =>
  createDeviceFakeV2({
    root,
    hostsOverride: {
      "example.com": { host: "127.0.0.1", port: publicUpstream.port },
      "example.org": { host: "127.0.0.1", port: publicUpstream.port },
    },
  });

const limits: SandboxLimits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 60 };
const baseline: OperationRules = {
  writeRoots: "instance",
  privateHosts: [],
  publicNetwork: "open",
};

/** A fresh file system and instance on `provider`, removed again by `dispose`. */
async function freshInstance(provider: DeviceProvider) {
  const signal = () => AbortSignal.timeout(30_000);
  const name = `cap-device-${randomUUID().slice(0, 8)}`;
  const fileSystem = await provider.createFileSystem({ name, limits, signal: signal() });
  const h = await provider.create({
    name,
    limits,
    rules: baseline,
    fileSystem,
    signal: signal(),
    fence: { token: 1 },
  });
  return {
    h,
    dispose: async () => {
      await provider.destroy(h, signal(), null);
      await provider.destroyFileSystem(fileSystem, signal());
    },
  };
}

/** device-fake with every rule except `writeRoots` honoured: it writes anywhere in the instance. */
function ignoresWriteRoots(p: DeviceProvider): DeviceProvider {
  const wide = (r: OperationRules): OperationRules => ({ ...r, writeRoots: "instance" });
  return {
    ...p,
    exec: (h, req, signal) => p.exec(h, { ...req, rules: wide(req.rules) }, signal),
    startBackground: (h, req, signal) =>
      p.startBackground(h, { ...req, rules: wide(req.rules) }, signal),
    writeFile: (h, args, signal) => p.writeFile(h, { ...args, rules: wide(args.rules) }, signal),
  };
}

const options: DeviceProviderConformanceOptions = {
  name: "device-fake v2",
  provider: fake,
  handle: freshInstance,
  // device-fake declares no owner, so the suite would send "instance"; scoped roots drive its
  // policy write checks
  writeRoots: "scoped",
  ...(privateEcho !== undefined &&
    privateHost !== undefined && { privateTarget: { host: privateHost, port: privateEcho.port } }),
};

runDeviceProviderConformance(options);

describe("a provider that ignores rules.writeRoots", () => {
  let outcome: ConformanceOutcome;
  beforeAll(async () => {
    outcome = await collectFailures({ ...options, provider: () => ignoresWriteRoots(fake()) });
  });

  it("fails exactly the writeRoots case", () => {
    expect(outcome.failed.map((f) => f.name)).toEqual(["writes are refused outside writeRoots"]);
    expect(String(outcome.failed[0]?.error)).toMatch(/SandboxScopeDeniedError/);
  });

  it("runs the other cases (none fails, none is silently dropped)", () => {
    const ran = [...outcome.passed, ...outcome.skipped.map((s) => s.name)];
    expect(ran).toEqual(
      expect.arrayContaining([
        "metadata is refused",
        "a private host is refused, then admitted",
        "a loopback listener is reached from a second exec",
        "abort kills",
        "gone",
        "the allowlist holds",
      ]),
    );
    expect(outcome.todo).toEqual([]);
  });
});
