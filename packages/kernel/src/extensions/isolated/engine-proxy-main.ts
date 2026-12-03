import { lstat, realpath } from "node:fs/promises";
import { createEngineProxy } from "./engine-proxy.js";

const {
  EXTENSION_ENGINE_SOCKET: socket,
  EXTENSION_RUNTIME_IMAGE_ID: image,
  EXTENSION_PACKAGE_DIRECTORY: packageDirectory,
  EXTENSION_LANE_DIRECTORY: laneDirectory,
} = process.env;

if (
  !socket ||
  !(await lstat(socket)).isSocket() ||
  !image ||
  !packageDirectory ||
  !laneDirectory ||
  (await realpath(packageDirectory)) !== packageDirectory ||
  (await realpath(laneDirectory)) !== laneDirectory
) {
  throw new Error(
    "The extension Engine guard requires a socket, immutable image ID and real bind roots",
  );
}
createEngineProxy({ socket, image, packageDirectory, laneDirectory }).listen(2376);
