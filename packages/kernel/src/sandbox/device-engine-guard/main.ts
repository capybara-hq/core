import { readFileSync } from "node:fs";
import { startDeviceEngineGuard } from "./guard.js";
import { guardSettingsFromEnv, guardStartupWarnings } from "./settings.js";

/**
 * The device-engine guard process (spec 2026-12-19-docker-production-transport-design.md §2.2):
 * one replica, non-root, in the Engine socket's group, on no network. Its settings come from the
 * environment (`settings.ts`); the Compose wiring is a later step.
 */
const { gid, options } = guardSettingsFromEnv(process.env, (path) => readFileSync(path, "utf8"));
if (!process.getgroups?.().includes(gid) || process.getuid?.() === 0) {
  throw new Error("The device Engine guard requires a non-root identity in the socket's group");
}

for (const line of guardStartupWarnings(options)) process.stderr.write(`${line}\n`);

// Node's default SIGTERM exit is the shutdown, as for the isolation guard: in-flight dispatches
// become unknown outcomes for the kernel (spec §4).
await startDeviceEngineGuard({
  ...options,
  // Only the fixed reason code is logged: never an Engine ID, K, a tag or a request body.
  onRefusal: (reason) =>
    process.stderr.write(`${JSON.stringify({ level: "warn", msg: "refused", reason })}\n`),
});
