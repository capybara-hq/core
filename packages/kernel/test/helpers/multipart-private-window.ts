import { expect, vi } from "vitest";
import type { PersonalStorageAdmission } from "../../src/extensions/isolated/storage-admission.js";
import type { CleanupReservation } from "../../src/extensions/storage-cleanup-policy.js";
import { heldClock } from "./multipart-config-pair.js";
import { gate } from "./multipart-loopback.js";
import { privateLock, type Services } from "./multipart-private-lock.js";

export const privateWindows = [
  "progress-grant-private",
  "progress-policy-private",
  "delivery-expire-private",
] as const;
export type PrivateWindow = Services & { mode: (typeof privateWindows)[number] };

type Proof = () => number;
type Guard = {
  reservation: CleanupReservation;
  signal: AbortSignal;
  done: Promise<void>;
  proof?: Proof;
  verified: number;
  revision: number;
  checking?: Promise<void>;
  settling: boolean;
  expired: boolean;
  claimed: boolean;
  arm(): void;
  shutdown(ms: number): void;
};

// Installed after the private POST and before the real revocation. No owner
// cancellation, timer, notification or renewal is synthesized by the driver.
export function privateWindow(
  options: PrivateWindow,
  admission: PersonalStorageAdmission,
  connected: () => boolean,
) {
  const { mode } = options;
  const registry = admission.owners as unknown as { active: Set<Guard> };
  const [g] = registry.active;
  if (!g || registry.active.size !== 1 || g.signal.aborted || g.checking || g.proof)
    throw Error("Missing sole private owner");
  const done = g.done;
  const r = g.reservation;
  const credential = r.revalidate;
  if (!credential || !r.alias) throw Error("Expected a private reservation");
  const lock =
    mode === "delivery-expire-private"
      ? undefined
      : privateLock(options, mode === "progress-policy-private");
  // A slow turn on a busy host may not end the 100 ms proof before the window under test is set up,
  // so its clocks are held. They run again where the proof has to expire: once both transactions
  // have returned (delivery), or once the refresh is seen waiting on its own capture (progress).
  let clock: ReturnType<typeof heldClock> | undefined = heldClock();
  const release = () => {
    clock?.[Symbol.dispose]();
    clock = undefined;
  };
  let blocker: "grant" | "policy" | undefined;
  let renewed = false;
  const first = gate();
  const aborted = gate();
  const delivered = gate();
  const captured = gate();
  const stopping = gate();
  const forwardRead = gate();
  const forwardCapture = gate();
  const work: Promise<unknown>[] = [];
  const track = <T>(p: Promise<T>) => {
    work.push(p.catch(() => {}));
    return p;
  };
  let revision = -1;
  let provisional: Proof | undefined;
  let proof: Proof | undefined;
  let initialCycle: Promise<void> | undefined;
  let cycle: Promise<void> | undefined;
  let installed = false;
  let armExpired = false;
  let inShutdown = false;
  let shutdowns = 0;
  let reads = 0;
  let readOK = false;
  let captureOK = false;
  let firstOK = false;
  let acceptedFirst = false;
  let validSecond = false;
  let waiting = false;
  let lostEvidence = false;
  let closing = false;
  const arm = g.arm.bind(g);
  const shutdown = g.shutdown.bind(g);
  const onAbort = () => {
    // finish() also aborts. Only the synchronous arm witness proves expiry.
    aborted.open();
  };
  g.signal.addEventListener("abort", onAbort, { once: true });
  const stop = vi.spyOn(g, "shutdown").mockImplementation((ms) => {
    shutdowns++;
    inShutdown = true;
    try {
      shutdown(ms);
    } finally {
      inShutdown = false;
      stopping.open();
    }
  });
  const timer = vi.spyOn(g, "arm").mockImplementation(() => {
    const previous = g.proof;
    const live = !g.signal.aborted && !g.settling;
    arm();
    if (!live || !previous || g.revision !== revision || g.verified !== revision) return;
    if (g.signal.aborted) {
      armExpired =
        !inShutdown &&
        waiting &&
        shutdowns === 1 &&
        !g.expired &&
        connected() &&
        previous === proof &&
        previous() <= 0 &&
        !!cycle &&
        g.checking === cycle;
    } else if (reads === 1 && firstOK && previous !== provisional && !proof && g.checking) {
      proof = previous;
      initialCycle = g.checking;
      acceptedFirst = previous() > 0;
      first.open();
    } else if (reads === 2 && readOK && cycle && cycle === g.checking && previous !== proof) {
      installed = previous() > 0;
    }
  });
  const active = () =>
    !!proof &&
    acceptedFirst &&
    g.proof === proof &&
    g.verified === revision &&
    g.revision === revision &&
    !g.settling &&
    !g.signal.aborted &&
    connected() &&
    proof() > 0;
  const check = r.check.bind(r);
  const reader = vi.spyOn(r, "check").mockImplementation(() => {
    const n = ++reads;
    if (n === 1) {
      provisional = g.proof;
      revision = g.revision;
      const p = track(check());
      work.push(
        p.then(
          () => {
            firstOK = true;
          },
          () => {},
        ),
      );
      return p;
    }
    if (n !== 2) return track(check());
    const live = !!provisional && active() && !g.checking;
    const read = async () => {
      if (lock) await Promise.race([lock.holding, aborted.promise]);
      validSecond = live && active() && (!lock || lock.held());
      await (lock ? lock.context.run("reader", check) : check());
    };
    const result = read();
    return track(
      (async () => {
        await result;
        if (!lock) await Promise.race([captured.promise, aborted.promise]);
        readOK = true;
        if (!lock) {
          delivered.open();
          await forwardRead.promise;
        }
      })(),
    );
  });
  const capture = vi
    .spyOn(r as { revalidate: NonNullable<CleanupReservation["revalidate"]> }, "revalidate")
    .mockImplementation((method) =>
      track(
        (async () => {
          if (method !== "DELETE") throw Error("Unexpected revalidation");
          await Promise.race([first.promise, aborted.promise]);
          await initialCycle;
          if (closing || !active() || reads !== 1 || g.checking) throw Error("Missing first proof");
          if (lock) await lock.context.run("capture", () => credential(method));
          else await credential(method);
          captureOK = true;
          captured.open();
          if (!lock) await forwardCapture.promise;
        })(),
      ),
    );
  const realClaim = r.claim.bind(r);
  const realFinish = r.finish.bind(r);
  // untilAborted can settle before the underlying transaction returns.
  const claim = vi.spyOn(r, "claim").mockImplementation(() => track(realClaim()));
  const finish = vi.spyOn(r, "finish").mockImplementation(() => track(realFinish()));
  const open = () => {
    lock?.open();
    forwardRead.open();
    forwardCapture.open();
  };
  // Race against the real signal, never the outer DELETE/drain race. A
  // post-abort sample uses only the underlying transaction tickets.
  const drive = async () => {
    try {
      await Promise.race([lock ? lock.issued : delivered.promise, aborted.promise]);
      await Promise.race([stopping.promise, aborted.promise]);
      cycle = g.checking;
      if (!validSecond || !cycle || cycle === initialCycle || !active() || shutdowns !== 1)
        throw Error("No live next read under shutdown");
      if (!lock) {
        if (!captureOK || !readOK || reads !== 2) throw Error("Missing completed transactions");
        waiting = true;
        release();
        await aborted.promise;
        if (!armExpired) throw Error("No proof timer witness");
        return;
      }
      if (!proof || !lock.held()) throw Error("Missing held capture");
      waiting = true;
      let firstWait: Awaited<ReturnType<typeof lock.sample>>;
      for (let i = 0; i < 32 && active() && !readOK; i++) {
        const sample = await lock.sample();
        if (!sample) continue;
        if (!active() || g.checking !== cycle || reads !== 2) throw Error("Late lock sample");
        firstWait = sample;
        release();
        break;
      }
      await cycle;
      if (!lock.held() || reads !== 2 || g.revision !== revision)
        throw Error("Changed renewal window");
      if (
        installed &&
        readOK &&
        !firstWait &&
        g.proof &&
        g.proof !== proof &&
        g.proof() > 0 &&
        g.verified === revision &&
        !g.signal.aborted &&
        !g.settling &&
        connected()
      ) {
        renewed = true;
        return;
      }
      if (!armExpired || !firstWait || readOK || installed) throw Error("Missing expiry witness");
      const lastWait = await lock.sample();
      if (!lastWait || lastWait.edge !== firstWait.edge || lastWait.ms <= firstWait.ms)
        throw Error("Lost direct wait");
      blocker = firstWait.edge;
    } catch {
      lostEvidence = true;
      release();
    } finally {
      open();
    }
  };
  const driver = drive();
  async function join() {
    // Wait for all producers first. A late capture/check or settlement can
    // register more work after cancellation or after the driver's release.
    await Promise.all([done, driver]);
    let joined = 0;
    while (joined < work.length) {
      const batch = work.slice(joined);
      joined += batch.length;
      await Promise.all(batch);
    }
  }
  return {
    unblock() {
      closing = true;
      release();
      open();
      first.open();
      aborted.open();
    },
    async summary() {
      await join();
      expect(lostEvidence).toBe(false);
      expect(firstOK && acceptedFirst && validSecond && captureOK).toBe(true);
      expect(shutdowns).toBe(1);
      expect(capture).toHaveBeenCalledTimes(1);
      const expire = !lock || !!blocker;
      expect(claim).toHaveBeenCalledTimes(expire ? 0 : 1);
      expect(g.claimed).toBe(!expire);
      expect(armExpired).toBe(expire);
      if (lock) expect(lock.crossed()).toBe(true);
      if (expire) {
        expect(reads).toBe(2);
        expect(installed).toBe(false);
        expect(g.proof).toBeUndefined();
        expect(g.revision).toBe(revision);
        expect(readOK).toBe(!lock);
      }
      if (!expire) {
        expect(renewed && installed && readOK).toBe(true);
        expect(g.revision).toBe(revision);
      }
      return blocker;
    },
    async close() {
      release();
      try {
        await join();
      } finally {
        g.signal.removeEventListener("abort", onAbort);
        finish.mockRestore();
        claim.mockRestore();
        capture.mockRestore();
        reader.mockRestore();
        timer.mockRestore();
        stop.mockRestore();
        lock?.restore();
      }
    },
  };
}
