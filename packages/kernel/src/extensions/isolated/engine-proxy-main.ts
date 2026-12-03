import { lstat, realpath } from "node:fs/promises";
import { createEngineProxy } from "./engine-proxy.js";

const {
  EXTENSION_ENGINE_SOCKET: socket,
  EXTENSION_RUNTIME_IMAGE_ID: image,
  EXTENSION_ENGINE_STATE_DIRECTORY: stateDirectory,
} = process.env;

if (
  !socket ||
  !(await lstat(socket)).isSocket() ||
  !image ||
  !stateDirectory ||
  (await realpath(stateDirectory)) !== stateDirectory
) {
  throw new Error(
    "The extension Engine guard requires a socket, immutable image ID and a real staging and bind directory",
  );
}
createEngineProxy({ socket, image, stateDirectory }).listen(2376);
