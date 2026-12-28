import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { type Init, measureTogether, type Ready } from "../scale.js";
import { type Peer, remoteAgent } from "../scale-agent.js";
import type { ServiceTicket } from "../scale-services.js";
import type { Measurement } from "../scale-worker.js";
import { prepareScale400 } from "./admission.js";
import { capture, type Scale400Row } from "./capture.js";
import {
  buildScale400Record,
  type ControllerEvent,
  candidateFile,
  cleanupState,
  commitment,
  type Failure,
  publish,
  type Scale400Snapshot,
  syncDirectory,
} from "./checkpoint.js";
import { bounded, type Scale400Reservation, scale400DeadlineMs } from "./common.js";
import { closeSlots, release, type Slot, sequence, validReady } from "./slots.js";

function resolveInterruptSlot(
  phase: ControllerEvent["phase"],
  slots: Slot[],
  activeSlot: number | undefined,
): number | undefined {
  if (phase !== "measurement") return activeSlot;
  const pending = slots.filter((slot) => slot.pending);
  return pending.length === 1 ? pending[0]?.index : undefined;
}

/** Separate local controller. Input approval and host reconciliation belong to the reservation. */
export async function measureScale400(
  argv: string[],
  reservation: Scale400Reservation,
  options: Parameters<typeof prepareScale400>[2] = {},
  {
    signal,
    checkpoint,
  }: {
    signal?: AbortSignal;
    checkpoint?: (snapshot: Scale400Snapshot) => Promise<void>;
  } = {},
) {
  const slots: Slot[] = [];
  const rows = new Map<number, Scale400Row>();
  let failure: Failure | undefined;
  const controllerEvents: ControllerEvent[] = [];
  const admission = new AbortController();
  let phase: ControllerEvent["phase"] = "admission";
  let stopping = false;
  let sealed = false;
  let activeSlot: number | undefined;
  let interrupt!: () => void;
  const interrupted = new Promise<void>((resolve) => {
    interrupt = resolve;
  });
  const latch = (event: Failure) => {
    failure ??= event;
    if (event.source === "controller") controllerEvents.push(event);
    stopping = true;
    interrupt();
  };
  const controllerFailure = (reason: string, slot?: number) => {
    latch({
      source: "controller",
      phase,
      reason,
      ...(slot !== undefined && { slot, stage: slots[slot]?.stage ?? "bootstrap" }),
    });
  };
  const interruptRun = (reason: string) => {
    const slot = resolveInterruptSlot(phase, slots, activeSlot);
    controllerFailure(reason, slot);
    if (phase === "admission")
      admission.abort(
        new Error(
          `Scale400 admission ${reason === "cancelled" ? "cancelled" : "timeout"}. Reconcile any pending reservation.`,
        ),
      );
  };
  const workerFailure = (slot: number, reason: string) => {
    latch({ source: "worker", slot, stage: slots[slot]?.stage ?? "bootstrap", reason });
  };
  const fail = (slot: number, reason: string): never => {
    if (reason === "checkpoint failure") controllerFailure(reason, slot);
    else workerFailure(slot, reason);
    throw new Error("Incomplete scale400 measurement");
  };
  const active = () => {
    if (stopping) throw new Error("Scale400 stopped");
  };
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    interruptRun("cancelled");
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const name of signals) process.on(name, cancel);
  signal?.addEventListener("abort", cancel);
  if (signal?.aborted) cancel();
  const timer = setTimeout(() => interruptRun("measurement timeout"), scale400DeadlineMs());
  try {
    const plan = await prepareScale400(argv, reservation, options, admission.signal);
    phase = "bootstrap";
    const size = plan.hosts.length;
    const cleanup = plan.hosts.map((_, i) => cleanupState(i));
    const snapshot = (): Scale400Snapshot => ({
      rows: [...rows.values()].sort((a, b) => a.slot - b.slot),
      stages: slots.map(({ index, stage, barriers }) => ({
        slot: index,
        stage,
        barriers: [...barriers],
      })),
      ...(failure && { failure }),
      controllerEvents: [...controllerEvents],
    });
    let outputFailed = false;
    const record = (final = false) =>
      buildScale400Record(
        {
          size,
          revision: plan.revision,
          manifestSha256: plan.manifestSha256,
          baselineSha256: plan.baseline.sha256,
          controlSha256: plan.control.sha256,
          cancelled,
          outputFailed,
          state: snapshot(),
          cleanup,
        },
        final,
      );
    const save = (slot: number) => {
      if (sealed) return;
      try {
        publish(plan.out, record());
      } catch {
        outputFailed = true;
        fail(slot, "checkpoint failure");
      }
    };
    try {
      syncDirectory(dirname(resolve(plan.out)));
      publish(plan.out, record());
    } catch {
      throw new Error("Initial scale400 checkpoint failed");
    }

    // Racing the interrupt also releases the write timer if a transport never drains.
    const send = (peer: Peer, value: unknown) =>
      bounded(Promise.race([peer.write(value), interrupted]), 30000);
    let saving = Promise.resolve();
    const observe = (slot: Slot) => {
      let next = 0;
      const read = async () => {
        const frame = await slot.peer.read<{ stage: string; value: Measurement }>();
        if (sealed) throw new Error("Late frame");
        if (!frame || next >= sequence.length || frame.stage !== sequence[next++])
          return fail(slot.index, "barrier mismatch");
        slot.stage = frame.stage;
        if (frame.stage !== "measured") {
          slot.barriers.push(frame.stage);
          save(slot.index);
        } else {
          if (rows.has(slot.index)) return fail(slot.index, "duplicate slot");
          rows.set(slot.index, capture(slot.index, frame.value, plan.image));
          save(slot.index);
          const state = snapshot();
          saving = saving.then(async () => {
            if (!sealed && checkpoint) await checkpoint(structuredClone(state));
          });
          await saving.catch(() => {
            outputFailed = true;
            fail(slot.index, "checkpoint failure");
          });
        }
        return frame;
      };
      // Forward the leader's barrier data only to measureTogether.
      return {
        async write(value: unknown) {
          active();
          if (slot.stage === "ready") slot.stage = "command";
          await send(slot.peer, value).catch(() => fail(slot.index, "worker failure"));
        },
        async read() {
          active();
          if (slot.pending) return fail(slot.index, "concurrent read");
          slot.pending = read();
          try {
            return await slot.pending;
          } catch (error) {
            if (stopping) throw error;
            return fail(slot.index, "worker failure");
          } finally {
            delete slot.pending;
          }
        },
      } as Peer;
    };
    const execute = async () => {
      for (const [index, host] of plan.hosts.entries()) {
        active();
        activeSlot = index;
        const peer = await remoteAgent(host.alias, index === 0);
        if (slots.some((slot) => slot.peer === peer)) fail(index, "duplicate transport");
        if (stopping) {
          const state = cleanup[index];
          if (state) release(peer, state);
          return;
        }
        slots.push({ index, peer, stage: "bootstrap", barriers: [] });
        save(index);
      }
      phase = "initialization";
      let ticket: ServiceTicket | undefined;
      for (const slot of slots) {
        active();
        const index = slot.index;
        activeSlot = index;
        slot.stage = "init";
        await send(slot.peer, {
          index,
          count: size,
          revision: plan.revision,
          ...(ticket && { ticket }),
        } satisfies Init);
        active();
        const reading = slot.peer.read<Ready>(300000);
        slot.pending = reading;
        const ready = await reading.finally(() => {
          delete slot.pending;
        });
        active();
        if (index === 0) ticket = ready.ticket;
        if (!validReady(ready, index, ticket, plan.hosts[index]?.identity))
          fail(index, "invalid ready");
        slot.stage = "ready";
        save(index);
      }
      active();
      phase = "measurement";
      activeSlot = undefined;
      await measureTogether(slots.map(observe), {
        task: "ramp",
        members: 400,
        evidence: "scale400-v1",
      });
    };
    let closing: Promise<void> | undefined;
    const shutdown = () => {
      stopping = true;
      closing ??= closeSlots(slots, cleanup, (state, stoppingSlot) => {
        activeSlot = stoppingSlot ? state.slot : undefined;
        try {
          publish(plan.out, record());
        } catch {
          outputFailed = true;
          controllerFailure("cleanup checkpoint failed", state.slot);
          state.errors.push("cleanup checkpoint failed");
        }
      });
      return closing;
    };
    try {
      await Promise.race([execute(), interrupted]);
    } catch {
      if (!failure) {
        if (activeSlot !== undefined) workerFailure(activeSlot, "worker failure");
        else controllerFailure("measurement failure");
      }
    } finally {
      clearTimeout(timer);
      phase = "cleanup";
      activeSlot = undefined;
      await shutdown();
      sealed = true;
    }
    phase = "publication";
    let durable = false;
    try {
      const bytes = publish(plan.out, record());
      durable = true;
      const result = record(true);
      if (result.status !== "complete") return { ...result, confirmation: undefined };
      const confirmation = randomBytes(32).toString("hex");
      publish(
        plan.out,
        { kind: "scale400-candidate", commitment: commitment(bytes, confirmation) },
        candidateFile,
      );
      if (cancelled) return { ...record(), confirmation: undefined };
      return { ...result, confirmation };
    } catch {
      outputFailed = true;
      controllerFailure("checkpoint failure");
      const incomplete = record();
      try {
        publish(plan.out, incomplete);
      } catch {
        if (!durable) throw new Error("Scale400 checkpoint failed; reconcile independently");
      }
      return { ...incomplete, confirmation: undefined };
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    for (const name of signals) process.off(name, cancel);
  }
}
