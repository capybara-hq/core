import {
  decodeLocalRestartHint,
  decodeLocalRestartMachineFrame,
  LOCAL_RESTART_MAX_FRAME_BYTES,
  type LocalRestartHint,
} from "@capybara-hq/plugin-sdk";
import { publishRestartTransport } from "../restart-transport.js";
import { withinDeviceLimit } from "./protocol.js";
import type { ConnectionContext } from "./types.js";

// A response can cause the next challenge to be sent before the previous
// transaction's promise settles. Keep this small FIFO private to one socket.
const maxPending = 4;

export function routeRestartReply(
  conn: ConnectionContext,
  text: string,
): Promise<void> | undefined {
  const channel = conn.restart;
  const cap = Math.min(conn.effectiveCap ?? 0, LOCAL_RESTART_MAX_FRAME_BYTES);
  if (!channel?.live() || text.length > cap || Buffer.byteLength(text) > cap) return;
  const wire = Buffer.from(text);
  let hint: LocalRestartHint | undefined;
  let prepare = false;
  try {
    // Validate the original envelope, including duplicate keys and numeric
    // tokens. Never reconstruct a proof from an event or provider body.
    const frame = decodeLocalRestartMachineFrame(wire, cap);
    if (frame.type === "restart.refused") return Promise.resolve();
    prepare = frame.phase === "prepare";
  } catch {
    try {
      hint = decodeLocalRestartHint(wire, cap);
    } catch {
      return;
    }
  }
  conn.restartIngress ??= { pending: 0, tail: Promise.resolve() };
  const lane = conn.restartIngress;
  if (lane.pending >= maxPending) return Promise.resolve();
  lane.pending++;
  const current = () => conn.restart === channel && channel.live();
  lane.tail = lane.tail.then(async () => {
    try {
      if (!current() || !(await withinDeviceLimit(conn.gw.redis, "restart", conn.deviceId, 60)))
        return;
      if (!current()) return;
      if (hint) {
        if (!(await channel.link.current()) || !current() || !channel.offer(hint)) return;
        await publishRestartTransport(conn).catch(() => {});
        if (current()) conn.gw.resumeRestart(channel);
      } else if ((await conn.gw.receiveRestart(channel, wire)) && prepare && current()) {
        // Only the committed signed preparation can advance to observation.
        conn.gw.resumeRestart(channel);
      }
    } catch {
      // No acknowledgement on failure. Do not expose private reply fields.
      conn.gw.log.warn("Restart response unavailable");
    } finally {
      lane.pending--;
    }
  });
  return lane.tail;
}
