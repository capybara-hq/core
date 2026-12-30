import type { ChildProcess } from "node:child_process";
import { Socket } from "node:net";
import { DEVICE_SERVICE_PLACEMENT_ENV } from "@capybara-hq/plugin-sdk";
import type { ServiceLaunch } from "./supervisor.js";

// host-intents creates UUIDv4 placements. Only the supervisor can opt its own
// launch into a private channel. Never inspect the owner's login environment.
const PLACEMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function enabled(req: ServiceLaunch, id: string | undefined): boolean {
  return (
    typeof id === "string" &&
    PLACEMENT.test(id) &&
    req.name === "local-agents.agents" &&
    !!req.hostLifecycle &&
    !!req.verifyBeforeSpawn &&
    req.argv[0] === process.execPath &&
    req.env[DEVICE_SERVICE_PLACEMENT_ENV] === id
  );
}

/** Node claims its IPC descriptor before any --import guard can run. */
export function nodeEnv(
  login: Record<string, string>,
  req: ServiceLaunch,
  privateChannel: boolean,
) {
  return {
    ...login,
    ...req.env,
    NODE_OPTIONS: undefined,
    ...(privateChannel && {
      NODE_CHANNEL_FD: undefined,
      NODE_CHANNEL_SERIALIZATION_MODE: undefined,
    }),
  };
}

// The lifeline guard runs this only after the launch has been committed.
// A daemon on an older host must never wrap an arbitrary descriptor.
export const MARKER =
  'Object.defineProperty(globalThis,Symbol.for("capybara.localObservationV1"),{value:4});';

export const READ_MARKER =
  'Object.defineProperty(globalThis,Symbol.for("capybara.localSessionReadV1"),{value:5});';

/** Optional state transport only. No wait for a reader, a drain or a reply on shutdown. */
export function pipe(child: ChildProcess, fd: number) {
  const socket = child.stdio[fd];
  if (!(socket instanceof Socket)) return undefined;
  socket.unref();
  socket.on("error", () => socket.destroy());
  child.once("exit", () => socket.destroy());
  return socket;
}

// Keep fd 3 for the lifeline and never shift the read channel into fd 4.
export function stdio(observe: boolean, read: boolean): ("ignore" | "pipe")[] {
  const descriptors: ("ignore" | "pipe")[] = ["ignore", "pipe", "pipe", "pipe"];
  if (observe || read) descriptors.push(observe ? "pipe" : "ignore");
  if (read) descriptors.push("pipe");
  return descriptors;
}
