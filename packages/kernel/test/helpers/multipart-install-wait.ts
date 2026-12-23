import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "kysely";
import type { Client } from "pg";
import { vi } from "vitest";
import type { MultipartOwner } from "../../src/extensions/isolated/multipart-owner.js";
import type { PluginInstallLock } from "../../src/extensions/locks.js";

type Label = "known" | "pending";
type Role = "reader" | "capture";
type Slot = `${Label}:${Role}`;
type Wait = { pid: number; mode: string };
type View = {
  proof?: () => number;
  signal: AbortSignal;
  verified: number;
  revision: number;
  expired: boolean;
};

// Only the three install contention controls use this probe. Never export a backend identity or pass
// the in-flight map to an assertion. A reused pool session gets a new ticket.
export function installWaiters(install: PluginInstallLock) {
  const context = new AsyncLocalStorage<Slot>();
  const initial = new Map<Label, { proof: () => number; revision: number }>();
  const active = new Map<Slot, Wait>();
  const observe = (method: "shared" | "lock") => {
    const original = install[method].bind(install);
    return vi.spyOn(install, method).mockImplementation(async (name) => {
      const slot = context.getStore();
      if (!slot || name !== "object-store-s3") return original(name);
      const tx = install.txHost.current();
      if (!tx) throw Error("Missing install transaction");
      const { rows } = await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(tx);
      const pid = rows[0]?.pid;
      if (!pid || active.has(slot)) throw Error("Ambiguous install waiter");
      const wait = { pid, mode: method === "shared" ? "ShareLock" : "ExclusiveLock" };
      active.set(slot, wait);
      try {
        await original(name);
      } finally {
        active.delete(slot);
      }
    });
  };
  const shared = observe("shared");
  const exclusive = observe("lock");
  const witnesses: Array<() => boolean> = [];
  const remove: Array<() => void> = [];
  return {
    // Snapshot both initial windows on the cancellation turn before permitting
    // the pending Create response. Neither owner has consumed its first check.
    freezeInitial(known: MultipartOwner, pending: MultipartOwner) {
      const owners = [
        ["known", known],
        ["pending", pending],
      ] as const;
      for (const [label, owner] of owners) {
        const { guard, bound } = owner as unknown as { guard: View; bound: boolean };
        if (
          bound !== (label === "known") ||
          guard.signal.aborted ||
          !guard.proof ||
          guard.proof() <= 0 ||
          guard.verified !== -1 ||
          guard.revision < 0
        )
          throw Error("Invalid initial proof state");
        initial.set(label, { proof: guard.proof, revision: guard.revision });
      }
    },
    run(label: Label, role: Role, fn: () => Promise<void>) {
      return context.run(`${label}:${role}`, fn);
    },
    async witness(holder: Client, owners: Array<[Label, MultipartOwner]>) {
      await vi.waitFor(
        async () => {
          const samples = owners.map(([label, owner]) => {
            const { guard, bound } = owner as unknown as { guard: View; bound: boolean };
            const { proof, revision } = guard;
            const reader = active.get(`${label}:reader`);
            const capture = active.get(`${label}:capture`);
            const first = initial.get(label);
            const needsCapture = !first || label === "known";
            const verified = first ? -1 : revision;
            if (
              bound !== needsCapture ||
              !proof ||
              reader?.mode !== "ShareLock" ||
              (needsCapture ? !capture : capture !== undefined) ||
              (first &&
                (proof !== first.proof ||
                  revision !== first.revision ||
                  guard.verified !== verified ||
                  (capture && capture.mode !== "ShareLock")))
            )
              throw Error("Incomplete install wait");
            return { label, guard, proof, revision, verified, reader, capture };
          });
          const { rows } = await holder.query<{ pid: number; mode: string }>(`
          with locks as materialized (
            select pid, mode, granted from pg_locks
            where locktype = 'advisory' and objsubid = 1
              and database = (select oid from pg_database where datname = current_database())
              and classid = ((hashtext('capybara.plugin-install:object-store-s3')::bigint >> 32) & 4294967295)::oid
              and objid = hashtext('capybara.plugin-install:object-store-s3')::oid
          )
          select w.pid, w.mode from locks w join locks h
            on h.pid = pg_backend_pid() and h.granted and h.mode = 'ExclusiveLock'
          where not w.granted and h.pid = any(pg_blocking_pids(w.pid))`);
          const tickets = samples.flatMap((s) => (s.capture ? [s.reader, s.capture] : [s.reader]));
          if (
            rows.length !== tickets.length ||
            new Set(tickets.map((t) => t.pid)).size !== tickets.length ||
            tickets.some((t) => !rows.some((r) => r.pid === t.pid && r.mode === t.mode))
          )
            throw Error("Missing install blocker");
          for (const { label, guard, proof, revision, verified, reader, capture } of samples) {
            if (
              active.get(`${label}:reader`) !== reader ||
              active.get(`${label}:capture`) !== capture ||
              guard.signal.aborted ||
              guard.proof !== proof ||
              guard.verified !== verified ||
              guard.revision !== revision ||
              proof() <= 0
            )
              throw Error("Install wait not witnessed on a live proof");
          }
          for (const { label, guard, proof, revision, verified, reader, capture } of samples) {
            let expired = false;
            const abort = () => {
              expired =
                guard.proof === proof &&
                proof() <= 0 &&
                !guard.expired &&
                guard.revision === revision &&
                guard.verified === verified &&
                active.get(`${label}:reader`) === reader &&
                active.get(`${label}:capture`) === capture;
            };
            guard.signal.addEventListener("abort", abort, { once: true });
            remove.push(() => guard.signal.removeEventListener("abort", abort));
            witnesses.push(() => expired);
          }
        },
        { interval: 2 },
      );
    },
    expired(count: number) {
      return witnesses.length === count && witnesses.every((read) => read());
    },
    [Symbol.dispose]() {
      for (const off of remove) off();
      exclusive.mockRestore();
      shared.mockRestore();
      context.disable();
      active.clear();
    },
  };
}
