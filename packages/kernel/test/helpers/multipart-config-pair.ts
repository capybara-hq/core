import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "kysely";
import type { Client } from "pg";
import { vi } from "vitest";
import type { MultipartOwner } from "../../src/extensions/isolated/multipart-owner.js";
import type { PluginDeploymentConfigLock } from "../../src/extensions/locks.js";

type Label = "known" | "pending";
type Ticket = { pid: number };
type Guard = { revision: number; verified: number; signal: AbortSignal; proof?: () => number };

function live(owner: MultipartOwner) {
  const { guard, bound } = owner as unknown as { guard: Guard; bound: boolean };
  const { proof, revision } = guard;
  if (!bound || guard.signal.aborted || !proof || proof() <= 0 || guard.verified !== revision)
    throw Error("Expected a bound owner with accepted evidence");
  return { proof, revision };
}

// Evidence lasts 100 ms, so one slow turn on a busy host ends a guard for good.
// Hold the clocks its horizons read. Timers stay real and refreshes keep running.
export function heldClock() {
  const spies = [
    vi.spyOn(performance, "now").mockReturnValue(performance.now()),
    vi.spyOn(Date, "now").mockReturnValue(Date.now()),
  ];
  return {
    [Symbol.dispose]() {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

// Sample only the two tagged DELETE transactions. A queued waiter may
// name the other waiter as well as the holder in pg_blocking_pids().
async function paired(holder: Client, a: Ticket, b: Ticket) {
  if (a.pid === b.pid) return false;
  const { rows } = await holder.query<{ paired: boolean }>(
    `
    with locks as materialized (
      select pid,mode,granted,objid,classid,hashtext('capybara.plugin-install:object-store-s3')::bigint as i,
        hashtext('capybara.plugin-deployment-config:object-store-s3')::bigint as c
      from pg_locks where locktype='advisory' and objsubid=1 and
        database=(select oid from pg_database where datname=current_database())
    ), config as (
      select pid, granted from locks where mode='ExclusiveLock' and
        classid=((c >> 32) & 4294967295)::oid and objid=(c & 4294967295)::oid
    ), waits as materialized (
      select pid,pg_blocking_pids(pid) as blockers from config
      where not granted and pid in ($1,$2)
    )
    select exists(select 1 from config where granted and pid=pg_backend_pid())
      and (select count(*)=2 from waits w where
        (pg_backend_pid()=any(w.blockers) or exists (
          select 1 from waits d where d.pid<>w.pid and d.pid=any(w.blockers)
            and pg_backend_pid()=any(d.blockers)))
        and exists(select 1 from locks l where l.pid=w.pid and l.granted
          and mode='ShareLock' and classid=((i >> 32) & 4294967295)::oid and objid=(i & 4294967295)::oid)
      ) as paired`,
    [a.pid, b.pid],
  );
  return rows[0]?.paired === true;
}

export function pairedCaptures(lock: PluginDeploymentConfigLock) {
  const context = new AsyncLocalStorage<Label>();
  const active = new Map<Label, Ticket>();
  const original = lock.lock.bind(lock);
  const spy = vi.spyOn(lock, "lock").mockImplementation(async (name) => {
    const label = context.getStore();
    if (!label || name !== "object-store-s3") return original(name);
    const tx = lock.txHost.current();
    if (!tx) throw Error("Missing capture transaction");
    const { rows } = await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(tx);
    const ticket = rows[0];
    if (!ticket || active.has(label)) throw Error("Ambiguous credential capture");
    active.set(label, ticket);
    try {
      await original(name);
    } finally {
      active.delete(label);
    }
  });
  return {
    run(label: Label, fn: () => Promise<void>) {
      return context.run(label, fn);
    },
    async observe(holder: Client, known: MultipartOwner, pending: MultipartOwner) {
      const owners = [known, pending] as const;
      const entry = owners.map(live);
      let first: { a: Ticket; b: Ticket; proofs: Set<() => number>[] } | undefined;
      await vi.waitFor(
        async () => {
          const a = active.get("known"),
            b = active.get("pending");
          if (
            !a ||
            !b ||
            !(await paired(holder, a, b)) ||
            active.get("known") !== a ||
            active.get("pending") !== b
          )
            throw Error("No simultaneous configuration wait");
          const now = owners.map(live);
          if (now.some((state, i) => state.revision !== entry[i]?.revision))
            throw Error("Authority changed while waiting");
          first ??= { a, b, proofs: owners.map(() => new Set()) };
          for (const [i, state] of now.entries()) first.proofs[i]?.add(state.proof);
          // The first new proof may answer a read from before the wait. The one
          // after it was read while both captures were already waiting.
          if (first.a !== a || first.b !== b || first.proofs.some((seen) => seen.size < 3))
            throw Error("Both guards must accept fresh evidence during the same wait");
        },
        { interval: 2, timeout: 15_000 },
      );
      // The guard will not resurrect a failed proof. Check both again
      // synchronously before the caller unlocks the configuration mutex.
      owners.forEach(live);
    },
    [Symbol.dispose]() {
      spy.mockRestore();
      context.disable();
      active.clear();
    },
  };
}
