import { lstat, realpath } from "node:fs/promises";
import { createEngineProxy } from "./engine-proxy.js";

const {
  EXTENSION_ENGINE_SOCKET: socket,
  EXTENSION_ENGINE_SOCKET_GID: socketGroup,
  EXTENSION_RUNTIME_IMAGE_ID: image,
  EXTENSION_ENGINE_STATE_DIRECTORY: stateDirectory,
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
(await createEngineProxy({ socket, image, stateDirectory })).listen(2376);
