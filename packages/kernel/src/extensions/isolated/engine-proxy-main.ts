import { lstat, realpath } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { startEnginePeerProbe } from "./engine-peer-probe.js";
import { createEngineProxy } from "./engine-proxy.js";

const {
  EXTENSION_ENGINE_RUNTIME: runtime = "userns",
  EXTENSION_ENGINE_STATE_VOLUME: stateVolume,
  EXTENSION_ENGINE_SOCKET: socket,
  EXTENSION_ENGINE_SOCKET_GID: socketGroup,
  EXTENSION_RUNTIME_IMAGE_ID: image,
  EXTENSION_ENGINE_STATE_DIRECTORY: stateDirectory,
  // Optional listen address; unset keeps every interface, as the Compose service relies on.
  EXTENSION_ENGINE_GUARD_HOST: listenHost,
  // Optional: the device-engine guard's peer probe (its socket, and K, mounted read-only).
  EXTENSION_ENGINE_PROBE_SOCKET: probeSocket,
  EXTENSION_ENGINE_PROBE_KEY: probeKey,
} = process.env;

const gid = Number(socketGroup);
if (
  !/^[1-9][0-9]*$/.test(socketGroup ?? "") ||
  !Number.isSafeInteger(gid) ||
  !process.getgroups?.().includes(gid) ||
  process.getuid?.() === 0
) {
  throw new Error(
    "The extension Engine guard requires a non-root identity and a non-zero socket group",
  );
}

const engineSocket = socket ? await lstat(socket) : undefined;
if (
  !socket ||
  !engineSocket?.isSocket() ||
  engineSocket.gid !== gid ||
  !image ||
  !stateDirectory ||
  (await realpath(stateDirectory)) !== stateDirectory
) {
  throw new Error(
    "The extension Engine guard requires a socket, immutable image ID and a real staging and bind directory",
  );
}
if (listenHost !== undefined && isIP(listenHost) === 0) {
  throw new Error("EXTENSION_ENGINE_GUARD_HOST must be an IP address");
}
// The peer probe for the device-engine guard's paired attest: both settings or neither.
if (
  (probeSocket === undefined) !== (probeKey === undefined) ||
  [probeSocket, probeKey].some((path) => path !== undefined && !isAbsolute(path))
) {
  throw new Error(
    "EXTENSION_ENGINE_PROBE_SOCKET and EXTENSION_ENGINE_PROBE_KEY must both be absolute paths, or both unset",
  );
}
// The node capacity settings (EXTENSION_ENGINE_SANDBOX_BUDGET and the others in
// engine-admission.ts) are read from the environment; unset ones are computed from the node.
if (runtime !== "userns" && runtime !== "runsc")
  throw new Error("Invalid EXTENSION_ENGINE_RUNTIME");
const proxy = await createEngineProxy({
  runtime,
  stateVolume,
  socket,
  image,
  stateDirectory,
  env: process.env,
});
if (listenHost === undefined) proxy.listen(2376);
else proxy.listen(2376, listenHost);
// A server of its own on its own socket: it shares no route with the forwarding proxy above.
if (probeSocket !== undefined && probeKey !== undefined) {
  await startEnginePeerProbe({
    listen: probeSocket,
    runtime,
    engineSocket: socket,
    engineGid: gid,
    keyPath: probeKey,
  });
}
