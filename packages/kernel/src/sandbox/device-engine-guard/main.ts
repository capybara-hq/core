import { isAbsolute } from "node:path";
import { startDeviceEngineGuard } from "./guard.js";

/**
 * The device-engine guard process (spec 2026-12-19-docker-production-transport-design.md §2.2):
 * one replica, non-root, in the Engine socket's group, on no network. Its settings come from the
 * environment; the Compose wiring is a later step.
 */
const {
  DEVICE_ENGINE_GUARD_SOCKET: listen,
  DEVICE_ENGINE_SOCKET: engineSocket = "/var/run/docker.sock",
  DEVICE_ENGINE_SOCKET_GID: socketGroup,
  DEVICE_ENGINE_KEY: keyPath,
  DEVICE_ENGINE_SANDBOX_IMAGE: sandboxImage,
  DEVICE_ENGINE_EGRESS_IMAGE: egressImage,
  // Set: paired mode (every attest compares D with the isolation Engine). Unset: device-only.
  DEVICE_ENGINE_PROBE_SOCKET: probeSocket,
  CAPYBARA_DEPLOYMENT_ID: deploymentId,
} = process.env;

const gid = Number(socketGroup);
if (
  !/^[1-9][0-9]*$/.test(socketGroup ?? "") ||
  !Number.isSafeInteger(gid) ||
  !process.getgroups?.().includes(gid) ||
  process.getuid?.() === 0
) {
  throw new Error("The device Engine guard requires a non-root identity in the socket's group");
}
const paths = [listen, engineSocket, keyPath, ...(probeSocket === undefined ? [] : [probeSocket])];
if (paths.some((path) => !path || !isAbsolute(path)) || !sandboxImage || !egressImage) {
  throw new Error(
    "The device Engine guard requires absolute socket and key paths and both pinned images",
  );
}
if (!deploymentId) throw new Error("The device Engine guard requires CAPYBARA_DEPLOYMENT_ID");

// Node's default SIGTERM exit is the shutdown, as for the isolation guard: in-flight dispatches
// become unknown outcomes for the kernel (spec §4).
await startDeviceEngineGuard({
  listen: listen as string,
  engineSocket,
  engineGid: gid,
  keyPath: keyPath as string,
  deploymentId,
  images: { sandbox: sandboxImage, egress: egressImage },
  ...(probeSocket !== undefined && { probeSocket }),
  // Only the fixed reason code is logged: never an Engine ID, K, a tag or a request body.
  onRefusal: (reason) =>
    process.stderr.write(`${JSON.stringify({ level: "warn", msg: "refused", reason })}\n`),
});
