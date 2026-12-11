import { lstat, realpath } from "node:fs/promises";
import { isIP } from "node:net";
import { createEngineProxy } from "./engine-proxy.js";

const {
  EXTENSION_ENGINE_SOCKET: socket,
  EXTENSION_ENGINE_SOCKET_GID: socketGroup,
  EXTENSION_RUNTIME_IMAGE_ID: image,
  EXTENSION_ENGINE_STATE_DIRECTORY: stateDirectory,
  // Optional listen address; unset keeps every interface, as the Compose service relies on.
  EXTENSION_ENGINE_GUARD_HOST: listenHost,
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
// The node capacity settings (EXTENSION_ENGINE_SANDBOX_BUDGET and the others in
// engine-admission.ts) are read from the environment; unset ones are computed from the node.
const proxy = await createEngineProxy({ socket, image, stateDirectory, env: process.env });
if (listenHost === undefined) proxy.listen(2376);
else proxy.listen(2376, listenHost);
