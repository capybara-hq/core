import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { SANDBOX_SECCOMP_OPT } from "../../src/sandbox/device-engine-guard/seccomp-profile.js";
import captures from "../fixtures/plugins/isolated-device-provider/expected/docker.json" with {
  type: "json",
};

const proxy =
  "haproxy:3.2-alpine@sha256:254e6370f01cd654e0744edf607c67f33777c1b6a9dc0d4b28bcba7171460122";
const client =
  "node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205";
const cfg = fileURLToPath(new URL("../../../../docker/sandbox-proxy/haproxy.cfg", import.meta.url));
function docker(args: string[], input = "") {
  return new Promise<string>((resolve, reject) => {
    const child = execFile("docker", args, { timeout: 120000 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout.trim()),
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  });
}

// The client and the recording backend share only HAProxy's isolated network namespace
// and an empty socket volume. There is no daemon socket and no published port.
const replay = `
import {once} from "node:events";
import {request,createServer} from "node:http";
import {chmod} from "node:fs/promises";
import {text} from "node:stream/consumers";
import assert from "node:assert/strict";
const path="/run/capybara-device-engine-guard/guard.sock";
let forwarded=0;
const server=createServer(async(req,res)=>{
 forwarded++;
 const body=await text(req);
 res.writeHead(200,{"Connection":"close"});
 res.end(JSON.stringify([req.method,req.url,body,req.headers["x-capybara-src"]]));
});
server.listen(path);
await once(server,"listening");
await chmod(path,0o666);
try {
 for(const [name,wire,expected] of JSON.parse(await text(process.stdin))){
  const {method,query,headers}=wire;
  const body=wire.body?JSON.stringify(wire.body):"";
  const qs=new URLSearchParams(query).toString();
  const url=wire.path+(qs?"?"+qs:"");
  const before=forwarded;
  const req=request({host:"127.0.0.1",port:2375,path:url,method,agent:false,headers:{...headers,...(body&&{"Content-Length":Buffer.byteLength(body)})}});
  req.end(body);
  const [response]=await once(req,"response");
  const result=await text(response);
  assert.equal(response.statusCode,expected,name);
  assert.equal(forwarded-before,expected===200?1:0,name);
  if(expected===200)assert.deepEqual(JSON.parse(result),[method,url,body,"127.0.0.1"],name);
 }
 console.log(forwarded);
}finally{server.close()}
`;

it("T8 and T11 replay every Docker capture and reject foreign networks and routes before forwarding", async () => {
  const requests: [string, unknown, number][] = Object.entries(captures).map(
    ([name, { request }]) => [name, "attach" in request ? request.attach : request, 200],
  );
  const total = requests.length;
  for (const [method, path] of [
    ["GET", "/info"],
    ["GET", "/v1.44/info"],
    ["GET", "/v1.45/version"],
    ["GET", "/version"],
    ["HEAD", "/v1.44/version"],
  ]) {
    requests.push([`${method} ${path}`, { method, path }, 403]);
  }
  for (const network of ["capybara_default", "capybara_sandbox", "unlabelled"]) {
    const create = structuredClone(captures.create.request);
    create.body.HostConfig.NetworkMode = network;
    requests.push([network, create, 403]);
  }
  for (const key of ["device", "o", "type", "unexpected"]) {
    const volume = captures.volumeCreateWorkspace.request;
    requests.push([
      key,
      { ...volume, body: { ...volume.body, DriverOpts: { [key]: "invalid" } } },
      403,
    ]);
  }
  const payload = JSON.stringify(requests, (_, v) =>
    v?.$secret === "seccompOpt" ? SANDBOX_SECCOMP_OPT : v?.$secret === "registryAuth" ? "e30=" : v,
  );
  const id = `cap-c7-${randomUUID()}`;
  const volume = `${id}:/run/capybara-device-engine-guard`;
  await docker(["volume", "create", id]);
  try {
    await docker([
      "run",
      "-d",
      "--name",
      id,
      "--network",
      "none",
      "-v",
      volume,
      "-v",
      `${cfg}:/usr/local/etc/haproxy/haproxy.cfg:ro`,
      proxy,
    ]);
    try {
      expect(
        await docker(
          [
            "run",
            "--rm",
            "-i",
            "--network",
            `container:${id}`,
            "-v",
            volume,
            client,
            "node",
            "--input-type=module",
            "-e",
            replay,
          ],
          payload,
        ),
      ).toBe(String(total));
    } finally {
      await docker(["rm", "-f", id]);
    }
  } finally {
    await docker(["volume", "rm", id]);
  }
});
