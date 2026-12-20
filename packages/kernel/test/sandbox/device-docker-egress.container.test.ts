import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  dockerEgressNetworkBody,
  dockerInternalNetworkBody,
  dockerNames,
} from "../../src/sandbox/provider-transports/docker.js";

/**
 * The Docker property the C4b egress rests on, on a real dockerd (#2312 C4b): an instance on its
 * device's internal network alone (the transport's own network bodies) has no egress path while
 * the device's proxy is absent, the gap between a republication's delete and its start. It reaches
 * no address outside and cannot resolve an external name (an Engine from 26.0.0 on no
 * longer forwards such a container's DNS to external servers: moby/moby#47589, CVE-2024-29018);
 * with a stand-in proxy on both networks it reaches the proxy alone, so the refusals are not
 * vacuous. It runs under runc, and under runsc too where the Engine has that runtime (gVisor runs
 * its own network stack). Only containers and networks this file names are touched, and all are
 * removed at the end.
 */
const IMAGE = "alpine:3.23";
const socketPath = process.env.DOCKER_HOST?.startsWith("unix://")
  ? process.env.DOCKER_HOST.slice("unix://".length)
  : "/var/run/docker.sock";

function docker(method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(
      {
        socketPath,
        method,
        path: `/v1.44${path}`,
        headers: data ? { "Content-Type": "application/json", "Content-Length": data.length } : {},
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString() }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}
async function ok(method: string, path: string, body?: unknown) {
  const res = await docker(method, path, body);
  if (res.status < 200 || res.status > 299) throw new Error(`${method} ${path}: ${res.text}`);
  return res.text ? JSON.parse(res.text) : null;
}

const device = randomUUID();
const names = dockerNames(device, "1");
const shared = `cap-test-${device.slice(0, 8)}-egress`;
const info = await ok("GET", "/info");
/** runc always; runsc where this Engine has it (local Macs and CI's runners have none). */
const runtimes = ["runc", ...("runsc" in (info.Runtimes ?? {}) ? ["runsc"] : [])];
const containers = {
  proxy: names.egress,
  outside: `cap-test-${device.slice(0, 8)}-outside`,
};
/** One instance per runtime, on the device's internal network alone. */
const instances: Record<string, string> = Object.fromEntries(
  runtimes.map((runtime) => [runtime, `${names.container}-${runtime}`] as const),
);

async function run(
  name: string,
  network: string,
  cmd: string[],
  endpoints: string[] = [],
  runtime = "runc",
) {
  await ok("POST", `/containers/create?name=${name}`, {
    Image: IMAGE,
    Cmd: cmd,
    HostConfig: { NetworkMode: network, CapDrop: ["ALL"], Init: true, Runtime: runtime },
    NetworkingConfig: {
      EndpointsConfig: Object.fromEntries([network, ...endpoints].map((n) => [n, {}])),
    },
  });
  await ok("POST", `/containers/${name}/start`);
}
/** A command in an instance: its exit code and output (Docker's multiplexed stream). */
async function inInstance(instance: string, cmd: string[]) {
  const exec = await ok("POST", `/containers/${instance}/exec`, {
    Cmd: cmd,
    AttachStdout: true,
    AttachStderr: true,
  });
  const out = await docker("POST", `/exec/${exec.Id}/start`, { Detach: false, Tty: false });
  const info = await ok("GET", `/exec/${exec.Id}/json`);
  return { code: info.ExitCode as number, out: out.text };
}
/**
 * The test image, pulled when missing. A pull answers 200 with a stream of JSON lines and reports
 * a failure inside it (`error` / `errorDetail`), so each line is read, and the image is inspected
 * again afterwards.
 */
async function ensureImage() {
  if ((await docker("GET", `/images/${IMAGE}/json`)).status === 200) return;
  const [repo, tag] = IMAGE.split(":") as [string, string];
  const pull = await docker("POST", `/images/create?fromImage=${repo}&tag=${tag}`);
  if (pull.status !== 200) throw new Error(`pull ${IMAGE}: ${pull.status} ${pull.text}`);
  for (const line of pull.text.split("\n")) {
    if (line.trim() === "") continue;
    const event = JSON.parse(line) as { error?: unknown; errorDetail?: unknown };
    if (event.error !== undefined || event.errorDetail !== undefined)
      throw new Error(`pull ${IMAGE}: ${line}`);
  }
  const after = await docker("GET", `/images/${IMAGE}/json`);
  if (after.status !== 200) throw new Error(`pull ${IMAGE}: still missing (${after.status})`);
}
/**
 * A tiny HTTP server on port 3128: busybox nc runs the reply script per connection, which reads
 * the request head first (a close with unread input resets the connection).
 */
const serve = [
  "sh",
  "-c",
  "printf '#!/bin/sh\\nwhile read -r l; do [ ${#l} -le 1 ] && break; done\\nprintf \"HTTP/1.0 200 OK\\\\r\\\\n\\\\r\\\\nok\\\\n\"\\n' > /tmp/r && chmod +x /tmp/r && exec nc -lk -p 3128 -e /tmp/r",
];
let outsideIp = "";

beforeAll(async () => {
  await ensureImage();
  await ok("POST", "/networks/create", dockerInternalNetworkBody(device));
  await ok("POST", "/networks/create", dockerEgressNetworkBody(shared));
  // Something outside the instance's network that answers: on the egress network only.
  await run(containers.outside, shared, serve);
  const info = await ok("GET", `/containers/${containers.outside}/json`);
  outsideIp = info.NetworkSettings.Networks[shared].IPAddress;
  for (const runtime of runtimes)
    await run(instances[runtime] as string, names.network, ["sleep", "600"], [], runtime);
});

afterAll(async () => {
  for (const name of [...Object.values(containers), ...Object.values(instances)])
    await docker("DELETE", `/containers/${name}?force=true`);
  for (const network of [names.network, shared]) await docker("DELETE", `/networks/${network}`);
});

if (!runtimes.includes("runsc")) {
  it("T13 proxy by IP and DNS isolation (not run: no runsc)", ({ skip }) => {
    console.info("T13 not run: no runsc");
    skip("not run: no runsc");
  });
}
it.each(runtimes)(
  "gives an instance under %s on its internal network alone no egress path while its proxy is absent",
  async (runtime) => {
    const instanceName = instances[runtime] as string;
    const fetch = (target: string) =>
      inInstance(instanceName, ["wget", "-q", "-T", "3", "-O", "-", target]);
    // An external name: the Engine's resolver must not forward it (review M2).
    const lookup = (name = "example.com") =>
      inInstance(instanceName, ["nslookup", "-timeout=2", "-retry=1", name]);
    const network = await ok("GET", `/networks/${names.network}`);
    expect(network).toMatchObject({ Internal: true, EnableIPv6: false });
    expect(network.Options["com.docker.network.bridge.inhibit_ipv4"]).toBe("true");
    const instance = await ok("GET", `/containers/${instanceName}/json`);
    expect(Object.keys(instance.NetworkSettings.Networks)).toEqual([names.network]);

    // The gap: no proxy. Nothing outside by address.
    expect((await fetch(`http://${outsideIp}:3128/`)).code).not.toBe(0);
    expect((await fetch("http://1.1.1.1/")).code).not.toBe(0);
    expect((await lookup()).code).not.toBe(0);

    // A stand-in proxy on both networks: the instance reaches it, and still nothing else.
    await run(containers.proxy, shared, serve, [names.network]);
    const proxy = await ok("GET", `/containers/${containers.proxy}/json`);
    const url = `http://${proxy.NetworkSettings.Networks[names.network].IPAddress}:3128/`;
    // Until its server listens (the transport waits for the real proxy's probe instead).
    let reached = await fetch(url);
    for (let n = 0; reached.code !== 0 && n < 10; n++) reached = await fetch(url);
    expect(reached).toMatchObject({ code: 0 });
    expect(reached.out).toContain("ok");
    // T13. An unresolvable destination requires the HTTP proxy. A direct request to
    // the proxy itself would not exercise proxy selection in the sandbox.
    const viaProxy = await inInstance(instanceName, [
      "env",
      `HTTP_PROXY=${url}`,
      `HTTPS_PROXY=${url}`,
      `http_proxy=${url}`,
      "wget",
      "-Y",
      "on",
      "-T",
      "3",
      "-qO-",
      "http://unresolved.invalid/c7",
    ]);
    expect(viaProxy.code).toBe(0);
    expect(viaProxy.out).toContain("ok");
    expect((await fetch(`http://${outsideIp}:3128/`)).code).not.toBe(0);
    // runsc cannot reach the embedded resolver even for a network member.
    if (runtime === "runsc") expect((await lookup(names.egress)).code).not.toBe(0);
    expect((await lookup()).code).not.toBe(0);

    // Deleted again (a republication's delete): the path is gone with it.
    await ok("DELETE", `/containers/${containers.proxy}?force=true`);
    expect((await fetch(url)).code).not.toBe(0);
    expect((await fetch(`http://${outsideIp}:3128/`)).code).not.toBe(0);
  },
);
