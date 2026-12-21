import { PRIVATE_ENDPOINT_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import { Agent } from "undici";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { kernelE2bEndpoint } from "../../src/extensions/e2b-endpoint-host.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import {
  type GrantSurface,
  type LeaseState,
  leaseStateOf,
  NO_GRANT,
  RevisionLeases,
} from "../../src/extensions/revocation-leases.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import type { LookupFn } from "../../src/net/public-address.js";
import { e2bEndpointDigest } from "../../src/sandbox/provider-transports/e2b.js";

// The host glue of the kernel E2B endpoint (#2343 review item 3): the factory ExtensionHost
// calls, with real revision leases, the real decision and the real kernel net. Only DNS and the
// grant rows are fakes; no decision is injected. A checked request is pinned and then fails to
// connect, so nothing leaves the host.

const key = `${PRIVATE_ENDPOINT_KEY_PREFIX}e2b`;
const approved: GrantSurface = {
  generation: 1,
  keys: [key],
  disabledKeys: [],
  retiredKeys: [],
  realms: {},
  retiredForcing: {},
  state: "approved",
};
const revokedGrant: GrantSurface = { ...approved, state: "partially_revoked", disabledKeys: [key] };
const lookup: LookupFn = async (host) => {
  if (host === "49983-sb7.e2b.internal") return [{ address: "10.9.0.6", family: 4 }];
  if (host !== "e2b.internal") throw new Error(`no such host ${host}`);
  return [{ address: "10.9.0.5", family: 4 }];
};
const config = { apiUrl: "https://e2b.internal", domain: "e2b.internal" };
const pin = e2bEndpointDigest(config.apiUrl, config.domain);
const wire = JSON.stringify({
  origin: "https://e2b.internal",
  method: "GET",
  path: "/v2/sandboxes",
  headers: { "X-API-Key": "k" },
  query: {},
});
const signal = new AbortController().signal;

let pinned: string[][];
let leaseGrant: LeaseState;
let deployed: GrantSurface | undefined;
let epoch: string | undefined;

function setup() {
  const leases = new RevisionLeases({
    epochs: { start: () => {}, fresh: () => epoch, ensureFresh: async () => epoch },
    read: async (sha256s) => new Map(sha256s.map((sha256) => [sha256, leaseGrant])),
    onUnload: () => {},
    onRestored: () => {},
    now: () => 0,
  });
  const cfg = {
    net: {
      allowInsecureLoopback: false,
      noProxy: [],
      maxConnectionsPerOrigin: 4,
      privateEndpoints: {
        e2b: {
          origin: "https://e2b.internal",
          pathPrefix: "/",
          plugins: ["device-e2b"],
          allowLoopback: false,
        },
      },
    },
  };
  const endpoint = kernelE2bEndpoint({
    services: {
      config: { get: () => cfg } as unknown as KernelConfigService,
      allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
      seams: {
        lookup,
        dispatcherFor: (ips: string[]) => {
          pinned.push(ips);
          return new Agent({ connect: { timeout: 1 }, connections: 1 });
        },
      },
    },
    log: { warn: () => {} },
    config: async () => config,
    epochs: { ensureFresh: async () => epoch },
    leases,
    deployed: async () => deployed,
    signal,
  });
  const send = () =>
    endpoint.request(pin, wire, signal).then(
      () => "sent",
      (e: Error) => e.name,
    );
  return { leases, send, endpoint, cfg };
}

beforeEach(() => {
  pinned = [];
  leaseGrant = leaseStateOf(approved);
  deployed = undefined;
  epoch = "1";
});

describe("the kernel E2B endpoint's private decision", () => {
  it("refuses with no lease on the replica and no deployed grant", async () => {
    expect(await setup().send()).toBe("NetDeniedError");
    expect(pinned).toEqual([]);
  });

  it("refuses when this replica's device-e2b lease is revoked", async () => {
    const { leases, send } = setup();
    leases.open({ plugin: "device-e2b", sha256: "e".repeat(64), inProcess: false });
    leaseGrant = leaseStateOf(revokedGrant);
    deployed = approved; // a stale deployed read never overrides a local refusal
    await leases.fence("device-e2b");
    expect(await send()).toBe("NetDeniedError");
    expect(pinned).toEqual([]);
  });

  it("refuses a revoked deployed grant, and any decision past the grant epoch", async () => {
    deployed = revokedGrant;
    expect(await setup().send()).toBe("NetDeniedError");
    deployed = approved;
    epoch = undefined;
    expect(await setup().send()).toBe("NetDeniedError");
    expect(pinned).toEqual([]);
  });

  it("reaches the private alias from a lease here, or from the deployed grant on a worker without one", async () => {
    const { leases, send } = setup();
    leases.open({ plugin: "device-e2b", sha256: "e".repeat(64), inProcess: false });
    await send();
    expect(pinned).toEqual([["10.9.0.5"]]);
    leaseGrant = NO_GRANT;
    deployed = approved;
    await setup().send();
    expect(pinned).toEqual([["10.9.0.5"], ["10.9.0.5"]]);
  });
});

it("keeps only recorded private cleanup after uninstall and still pins API and envd separately", async () => {
  deployed = approved;
  const { endpoint, cfg, send } = setup();
  const record = await endpoint.cleanupPolicy(pin);
  expect(record).toBeTruthy();
  deployed = undefined;
  expect(await send()).toBe("NetDeniedError");
  const list = (record: string | null) =>
    endpoint
      .cleanup(pin, record)
      .requestFor(pin, () => wire, signal)
      .catch(() => {});
  await list(null);
  expect(pinned).toEqual([]);
  await list(record);
  expect(pinned).toEqual([["10.9.0.5"]]);
  const cleanup = endpoint.cleanup(pin, record, "sb7");
  await cleanup
    .runAgent(pin, "sb7", ["version"], Buffer.alloc(0), async () => "synthetic", signal)
    .catch(() => {});
  expect(pinned).toEqual([["10.9.0.5"], ["10.9.0.6"]]);
  await expect(
    cleanup.runAgent(pin, "sb7", ["exec"], Buffer.alloc(0), async () => "synthetic", signal),
  ).rejects.toThrow();
  await expect(
    cleanup.runAgent(pin, "sb8", ["version"], Buffer.alloc(0), async () => "synthetic", signal),
  ).rejects.toThrow();
  await expect(
    cleanup.requestFor(pin, () => JSON.stringify({ ...JSON.parse(wire), method: "POST" }), signal),
  ).rejects.toThrow();
  expect(await send()).toBe("NetDeniedError");
  cfg.net.privateEndpoints.e2b.allowLoopback = true;
  await list(record);
  expect(pinned).toHaveLength(2);
});

it("refuses a public file field before reading the raw E2B route", async () => {
  const host = Object.create(ExtensionHost.prototype) as ExtensionHost;
  const rawConfigOf = vi.fn(async () => config);
  Object.assign(host, {
    deps: {
      net: { config: { get: () => ({ net: { noProxy: [], maxConnectionsPerOrigin: 4 } }) } },
    },
    kernelDbHandle: { db: {} },
    kernelOwned: new AbortController(),
    config: { extensionFiles: ["device-e2b.apiUrl"] },
    rawConfigOf,
  });
  await expect(host.e2bEndpoint().resolve(pin)).rejects.toThrow(
    new Error(
      "extensionConfig.device-e2b.apiUrl is supplied from a file but is not a secret field. Set it in configuration instead.",
    ),
  );
  expect(rawConfigOf).not.toHaveBeenCalled();
});
