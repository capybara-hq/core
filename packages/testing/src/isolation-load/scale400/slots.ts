import { referenceClass } from "../host.js";
import type { Ready } from "../scale.js";
import { type Peer, privateServiceAddress, scalePorts } from "../scale-agent.js";
import type { ServiceTicket } from "../scale-services.js";
import type { CleanupState } from "./checkpoint.js";
import { bounded, digest, kinds } from "./common.js";

export interface Slot {
  index: number;
  peer: Peer;
  stage: string;
  barriers: string[];
  pending?: Promise<unknown>;
}

export const sequence = [
  ...kinds.flatMap((kind) => [
    "database",
    "orgs",
    `ready-${kind}`,
    `steady-${kind}`,
    `drained-${kind}`,
    "workers-closed",
  ]),
  "measured",
];

function privateAddress(value: unknown) {
  try {
    privateServiceAddress(value);
    return true;
  } catch {
    return false;
  }
}

export function validTicket(ticket: ServiceTicket | undefined): ticket is ServiceTicket {
  return (
    !!ticket &&
    Object.keys(ticket).length === 7 &&
    privateAddress(ticket.address) &&
    ticket.pgPort === scalePorts.postgres &&
    ticket.redisPort === scalePorts.valkey &&
    digest(ticket.nonce) &&
    digest(ticket.password) &&
    digest(ticket.redisPassword) &&
    typeof ticket.ca === "string" &&
    !!ticket.ca.trim()
  );
}

export function validReady(
  ready: Ready,
  index: number,
  ticket: ServiceTicket | undefined,
  expectedIdentity: string | undefined,
): boolean {
  return !(
    !validTicket(ticket) ||
    (index !== 0 && ready.ticket !== undefined) ||
    ready.identity !== expectedIdentity ||
    ready.host.referenceClass !== true ||
    !Number.isSafeInteger(ready.host.cpus) ||
    !Number.isSafeInteger(ready.host.memoryBytes) ||
    !referenceClass(ready.host) ||
    !Number.isFinite(ready.pgRttMs) ||
    ready.pgRttMs < 0
  );
}

export function release(peer: Peer, state: CleanupState) {
  try {
    peer.close();
    state.released = true;
  } catch {
    state.errors.push("transport close failed");
  }
}

export async function closeSlots(
  slots: Slot[],
  cleanup: CleanupState[],
  progress: (state: CleanupState, stopping?: boolean) => void,
) {
  const deadline = performance.now() + 300000;
  const remaining = () => Math.max(0, deadline - performance.now());
  const ready = new Set<Slot>();
  for (const slot of slots) {
    const state = cleanup[slot.index];
    if (!state) continue;
    if (slot.stage === "ready" || slot.stage === "measured") ready.add(slot);
    else {
      state.errors.push("disconnected before command loop");
      release(slot.peer, state);
      progress(state);
    }
  }
  // All blocked transports have been disconnected before waiting for their readers.
  const pending = slots.flatMap((s) => (s.pending ? [s.pending] : []));
  if (pending.length) {
    await bounded(Promise.allSettled(pending), Math.min(5000, remaining())).catch(() => {
      for (const slot of slots) if (slot.pending) cleanup[slot.index]?.errors.push("drain timeout");
    });
  }
  for (const slot of [...ready].reverse()) {
    const state = cleanup[slot.index];
    if (!state) continue;
    try {
      if (slot.pending || !remaining()) {
        state.errors.push("stop unavailable");
        continue;
      }
      slot.stage = "stopping";
      progress(state, true);
      if (!remaining()) throw new Error("Shutdown deadline");
      await bounded(slot.peer.write({ task: "stop" }), Math.min(30000, remaining()));
      if (!remaining()) throw new Error("Shutdown deadline");
      const timeout = Math.min(120000, remaining());
      const reading = slot.peer.read(timeout);
      slot.pending = reading;
      const reply = await bounded(reading, timeout);
      delete slot.pending;
      if (reply !== "closed") throw new Error("Wrong cleanup reply");
      state.acknowledged = true;
      slot.stage = "closed";
    } catch {
      state.errors.push("stop unconfirmed");
    } finally {
      release(slot.peer, state);
      progress(state);
    }
  }
}
