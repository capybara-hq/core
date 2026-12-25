import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "kysely";
import { vi } from "vitest";
import type { StorageCleanupConsent } from "../../src/extensions/storage-cleanup-consent.js";
import type { StorageCleanupPolicy } from "../../src/extensions/storage-cleanup-policy.js";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";
import { gate } from "./multipart-loopback.js";

export type Services = {
  consent: StorageCleanupConsent;
  policy: StorageCleanupPolicy;
  observer: KernelDb;
};

type Ticket = { tx: object; pid: number };

// Restrict the additional PID reads to the two marked transactions. A query
// still in progress on the physical connection can outlive guard.checking.
export function privateLock({ consent, policy, observer }: Services, afterPolicy: boolean) {
  const context = new AsyncLocalStorage<"capture" | "reader">();
  const release = gate();
  const issued = gate();
  const holding = gate();
  let holder: Ticket | undefined;
  let waiter: Ticket | undefined;
  let held = false;
  let entered = false;
  let released = false;
  let ticket: string | undefined;
  let edge: "grant" | "policy" | undefined;
  const locks = consent as unknown as {
    lockAfterInstalls(names: readonly string[]): Promise<void>;
  };
  const admission = policy as unknown as {
    admitted(binding: unknown, create: boolean): Promise<void>;
  };
  const original = locks.lockAfterInstalls.bind(locks);
  const admitted = admission.admitted.bind(admission);
  const hold = async () => {
    const tx = consent.txHost.current();
    if (!tx || !holder || holder.tx !== tx || released || held)
      throw Error("Missing live DELETE boundary");
    held = true;
    holding.open();
    try {
      await release.promise;
    } finally {
      held = false;
    }
  };
  const acquire = vi.spyOn(locks, "lockAfterInstalls").mockImplementation(async (...args) => {
    if (context.getStore() !== "capture") return original(...args);
    const tx = consent.txHost.current();
    if (!tx || entered) throw Error("Missing unique DELETE transaction");
    entered = true;
    await original(...args);
    const pid = (await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(tx)).rows[0]?.pid;
    if (!pid || tx !== consent.txHost.current()) throw Error("Missing capture ticket");
    holder = { tx, pid };
    if (!afterPolicy) await hold();
  });
  const capture = policy.lockCapture.bind(policy);
  let policyEntered = false;
  const boundary = vi.spyOn(policy, "lockCapture").mockImplementation(async (...args) => {
    if (context.getStore() !== "capture") return capture(...args);
    const tx = policy.txHost.current();
    if (
      policyEntered ||
      (afterPolicy ? released : !released) ||
      !holder ||
      holder.tx !== tx ||
      args[1] !== false
    )
      throw Error("Wrong DELETE transaction");
    policyEntered = true;
    await capture(...args);
    if (afterPolicy) await hold();
  });
  const read = vi.spyOn(admission, "admitted").mockImplementation(async (...args) => {
    if (context.getStore() !== "reader") return admitted(...args);
    const tx = policy.txHost.current();
    if (!tx || !held || released || !holder || waiter || tx === holder.tx || args[1] !== false)
      throw Error("No live capture before refresh");
    const pid = (await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(tx)).rows[0]?.pid;
    if (!pid || pid === holder.pid || tx !== policy.txHost.current() || !held || released)
      throw Error("No distinct refresh ticket");
    waiter = { tx, pid };
    try {
      const result = admitted(...args);
      issued.open();
      await result;
    } finally {
      waiter = undefined;
    }
  });
  return {
    context,
    issued: issued.promise,
    holding: holding.promise,
    held: () => held && !released,
    crossed: () => policyEntered,
    open() {
      released = true;
      release.open();
    },
    // The later barrier also holds the grant. Name the wait from the reader's
    // active statement, never from the position of the capture barrier.
    async sample() {
      const w = waiter;
      const h = holder;
      if (!w || !h || !held || released || policyEntered !== afterPolicy) return;
      const result = await sql<{ direct: boolean; ms: number; ticket: string; edge: string }>`
        select pg_blocking_pids(a.pid) = array[${h.pid}::int]
          and cardinality(pg_blocking_pids(b.pid)) = 0
          and a.state='active' and a.wait_event_type='Lock' and a.wait_event='transactionid'
          and b.state='idle in transaction'
          and exists(select 1 from pg_locks g where g.pid=b.pid and g.granted
            and g.relation=case when a.query ilike '%extension_revision_grants%for share%'
              then 'capybara.extension_revision_grants'::regclass
              else 'capybara.extension_storage_cleanup_policy'::regclass end
            and g.mode='RowShareLock') as direct,
          case when a.query ilike '%extension_revision_grants%for share%' then 'grant'
            when a.query ilike '%extension_storage_cleanup_policy%for update%' then 'policy'
          end as edge,
          l.waitstart::text || '/' || l.transactionid::text as ticket,
          extract(epoch from clock_timestamp()-l.waitstart)::float8 * 1000 as ms
        from pg_stat_activity a
        join pg_locks l on l.pid=a.pid and l.locktype='transactionid'
          and not l.granted and l.mode='ShareLock'
        join pg_locks x on x.transactionid=l.transactionid and x.locktype='transactionid'
          and x.granted and x.mode='ExclusiveLock'
        join pg_stat_activity b on b.pid=x.pid
        where a.datname=current_database() and b.datname=a.datname
          and a.pid=${w.pid} and b.pid=${h.pid} and l.waitstart is not null
      `.execute(observer.pool);
      if (!held || released || policyEntered !== afterPolicy || waiter !== w || holder !== h)
        return;
      const row = result.rows[0];
      if (result.rows.length !== 1 || !row?.direct || !Number.isFinite(row.ms) || row.ms < 0)
        return undefined;
      if (row.edge !== "grant" && !(afterPolicy && row.edge === "policy")) return;
      ticket ??= row.ticket;
      edge ??= row.edge;
      if (edge !== row.edge) throw Error("Changed blocking relation");
      if (ticket !== row.ticket) throw Error("Changed lock wait");
      return { edge: row.edge as "grant" | "policy", ms: row.ms };
    },
    restore() {
      boundary.mockRestore();
      read.mockRestore();
      acquire.mockRestore();
      context.disable();
    },
  };
}
