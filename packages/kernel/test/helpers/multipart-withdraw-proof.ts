import type { MultipartOwner } from "../../src/extensions/isolated/multipart-owner.js";
import type { CleanupReservation } from "../../src/extensions/storage-cleanup-policy.js";
import { untilAborted } from "../../src/until-aborted.js";
import { gate } from "./multipart-loopback.js";

type Guard = {
  reservation: CleanupReservation;
  signal: AbortSignal;
  done: Promise<void>;
  checking?: Promise<void>;
  proof?: () => number;
  settling: boolean;
  revision: number;
  verified: number;
};

// Keep real periodic reads running until the last preparation barrier. Never
// create a refresh, change the clock, or treat a resolved checking as approval.
export function withdrawalProof(
  owner: MultipartOwner,
  reservation: CleanupReservation,
  lost: () => boolean,
) {
  const guard = (owner as unknown as { guard: Guard }).guard;
  const check = reservation.check.bind(reservation);
  const prepared = gate();
  const permit = gate();
  const blocked = gate();
  let ordinal = 0;
  let forwarded = 0;
  let completed = 0;
  let stopping = false;
  let ticket: { ordinal: number; entry: ReturnType<typeof gate>; last: boolean } | undefined;
  let selected: { proof: () => number; revision: number } | undefined;

  function accepted(revision: number) {
    const proof = guard.proof;
    if (
      stopping ||
      guard.reservation !== reservation ||
      guard.signal.aborted ||
      lost() ||
      guard.settling ||
      guard.revision !== revision ||
      guard.verified !== revision ||
      !proof ||
      proof() <= 0
    )
      throw Error("Missing continuous withdrawal proof");
    return proof;
  }

  async function next(revision: number, last: boolean) {
    const previous = accepted(revision);
    if (guard.checking || completed !== ordinal) throw Error("Unsettled prior check");
    const turn = { ordinal: ordinal + 1, entry: gate(), last };
    ticket = turn;
    await untilAborted(turn.entry.promise, guard.signal);
    // run() enters check synchronously before assigning checking. Capture once
    // from the driver after that stack unwinds, while this read is pending.
    const checking = guard.checking;
    if (
      !checking ||
      ticket !== turn ||
      ordinal !== turn.ordinal ||
      forwarded !== turn.ordinal ||
      completed !== turn.ordinal - 1 ||
      accepted(revision) !== previous
    )
      throw Error("Unmatched withdrawal refresh");
    await untilAborted(checking, guard.signal);
    const current = accepted(revision);
    if (
      guard.checking ||
      ticket !== turn ||
      forwarded !== turn.ordinal ||
      completed !== turn.ordinal ||
      current === previous
    )
      throw Error("Withdrawal refresh was not accepted");
    return current;
  }

  return {
    done: guard.done,
    async read() {
      const id = ++ordinal;
      if (ticket?.last && id > ticket.ordinal) {
        await blocked.promise;
        throw Error("Withdrawal observation closed");
      }
      if (stopping || completed !== id - 1) throw Error("Unexpected withdrawal read");
      forwarded = id;
      if (ticket?.ordinal === id) ticket.entry.open();
      await check();
      completed = id;
    },
    async holdDelete() {
      prepared.open();
      await permit.promise;
      if (stopping || !selected) throw Error("Withdrawal preparation stopped");
    },
    async align(crossPeriod: boolean) {
      await untilAborted(prepared.promise, guard.signal);
      const before = ordinal;
      const revision = guard.revision;
      const prior = guard.checking;
      if (prior) await untilAborted(prior, guard.signal);
      const first = accepted(revision);
      if (before < 1 || ordinal !== before || completed !== before)
        throw Error("Unmatched initial withdrawal read");
      if (crossPeriod) {
        // A superseded closure must actually expire under continuous refresh.
        do {
          await next(revision, false);
        } while (first() > 0);
      }
      const proof = await next(revision, true);
      selected = { proof, revision };
      permit.open();
    },
    current() {
      return (
        !stopping &&
        !!selected &&
        !guard.signal.aborted &&
        !guard.settling &&
        !lost() &&
        guard.revision === selected.revision &&
        guard.verified === selected.revision &&
        guard.proof === selected.proof &&
        selected.proof() > 0
      );
    },
    stop() {
      stopping = true;
      prepared.open();
      permit.open();
      blocked.open();
      ticket?.entry.open();
    },
  };
}
