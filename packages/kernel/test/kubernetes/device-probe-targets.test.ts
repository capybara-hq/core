import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadDeviceProbeTargets } from "../../src/kubernetes/device-probe-targets.js";

// Redirect only the immutable mount. Production has no caller-supplied path.
let root: string;
let file: string;
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: (path: string, flags: number) => {
      if (path !== "/run/capybara/device-probe-targets.json") throw Error("Unexpected probe path");
      return fs.open(file, flags);
    },
  };
});
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "probe-targets-"));
  file = join(root, "targets.json");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// Parsing only. No sockets or DNS lookups.
const targets = {
  kernel: { host: "10.96.0.1", port: 1 },
  private: { host: "172.31.2.3", port: 65535 },
  dns: { host: "10.96.0.10", port: 53 },
  public: { host: "1.1.1.1", port: 443 },
};
const json = JSON.stringify(targets);
const refuse = async (raw: string | Buffer) => {
  await writeFile(file, raw);
  await expect(loadDeviceProbeTargets()).rejects.toMatchObject({ kind: "config" });
};
it("reads the fixed snapshot on each call and never falls back", async () => {
  await expect(loadDeviceProbeTargets()).rejects.toMatchObject({ kind: "config" });
  await writeFile(file, json.padEnd(4096));
  const result = await loadDeviceProbeTargets();
  expect(result).toEqual(targets);
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result.kernel)).toBe(true);
  await refuse(json.padEnd(4097));
  await rm(file);
  await expect(loadDeviceProbeTargets()).rejects.toMatchObject({ kind: "config" });
});
it("normalizes IPv6 and accepts private ULA and RFC1918 addresses", async () => {
  for (const [host, normalized] of [
    ["FD12:0000:0::A", "fd12::a"],
    ["192.168.1.9", "192.168.1.9"],
    ["10.1.2.3", "10.1.2.3"],
  ]) {
    await writeFile(file, JSON.stringify({ ...targets, private: { host, port: 80 } }));
    expect((await loadDeviceProbeTargets()).private.host).toBe(normalized);
  }
});
it("rejects byte order marks and malformed UTF-8", async () => {
  await refuse(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json)]));
  await refuse(Buffer.concat([Buffer.from(json), Buffer.from([0xff])]));
});
it("rejects non-files", async () => {
  file = root;
  await expect(loadDeviceProbeTargets()).rejects.toMatchObject({ kind: "config" });
});
it.each([
  "",
  "null",
  "[]",
  json.slice(1),
  `${json}{}`,
  json.replace('"port":1', '"p\\u006frt":2,"port":1'),
  json.replace('"kernel":', '"kernel":{},"kernel":'),
  JSON.stringify({ ...targets, public: undefined }),
  JSON.stringify({ ...targets, extra: {} }),
  JSON.stringify({ ...targets, dns: { ...targets.dns, extra: true } }),
])("rejects malformed or ambiguous snapshot %#", async (input) => refuse(input));
it.each([0, 65536, -1, 1.5, "443", null, true])("rejects invalid port %#", async (port) =>
  refuse(JSON.stringify({ ...targets, kernel: { ...targets.kernel, port } })),
);
it("requires DNS port 53", async () =>
  refuse(JSON.stringify({ ...targets, dns: { ...targets.dns, port: 54 } })));
it.each([
  "host.example",
  "[fd00::1]",
  "fd12::1%eth0",
  "10.0.0.1/24",
  "10.0.0.1 ",
  "10.1.2.999",
  "127.0.0.1",
  "0.0.0.0",
  "::",
  "::1",
  "::ffff:127.0.0.1",
  "169.254.169.254",
  "100.100.100.200",
  "168.63.129.16",
  "fd00:ec2::254",
  "fe80::1",
  "64:ff9b::a9fe:a9fe",
  "2002:7f00:1::",
  "::ffff:100.100.100.200",
  "::ffff:0:a9fe:a9fe",
  "::a9fe:a9fe",
])("rejects unsafe host %s on every target", async (host) => {
  for (const key of Object.keys(targets) as (keyof typeof targets)[])
    await refuse(JSON.stringify({ ...targets, [key]: { ...targets[key], host } }));
});
it.each(["192.0.2.1", "2001:db8::1", "10.1.2.3", "::ffff:10.1.2.3", "fd00::abcd"])(
  "refuses non-public control %s",
  async (host) => refuse(JSON.stringify({ ...targets, public: { host, port: 443 } })),
);
it.each(["192.0.2.1", "2001:db8::1", "1.1.1.1", "224.0.0.1", "172.32.1.1"])(
  "requires a private control (%s)",
  async (host) => refuse(JSON.stringify({ ...targets, private: { host, port: 443 } })),
);
