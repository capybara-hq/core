import { Client, type Pool, type PoolClient } from "pg";
import type { Control } from "./proof-control.ts";
import type { ProofTrace } from "./proof-trace.ts";

type Phase = Parameters<ProofTrace["start"]>[0];
type Active = { trace: ProofTrace; phase: Phase };
export type Lock = {
  pid: number;
  kind: "install" | "config" | "row" | "transaction" | "other";
  mode: string;
  granted: boolean;
  blockers: readonly number[];
};

// The SQL classifies the complete bigint advisory key, including the
// namespace, in this database. Never join edges from different polls.
export function classify(graph: Lock[], pid: number, captures: Set<number>, holder?: number) {
  const waiting = graph.filter((r) => r.pid === pid && !r.granted);
  const w = waiting[0];
  if (!w || waiting.length !== 1)
    return { wait: w ? ("other" as const) : ("none_seen" as const), chain: false };
  if (w.kind !== "install") return { wait: w.kind, chain: false };
  if (w.mode !== "ShareLock")
    return {
      wait: w.mode === "ExclusiveLock" ? ("install_exclusive" as const) : ("other" as const),
      chain: false,
    };
  const held = (p: number, key: Lock["kind"]) =>
    graph.some((r) => r.pid === p && r.granted && r.kind === key && r.mode === "ExclusiveLock");
  const middle = w.blockers.filter((p) => p !== pid && captures.has(p) && held(p, "install"));
  const next = graph.filter((r) => r.pid === middle[0] && !r.granted);
  const m = next[0];
  const chain =
    middle.length === 1 &&
    next.length === 1 &&
    m?.kind === "config" &&
    m.mode === "ExclusiveLock" &&
    m.blockers.some(
      (p) =>
        p !== pid && p !== m.pid && (holder === undefined || holder === p) && held(p, "config"),
    );
  return { wait: "install_shared" as const, chain };
}
const query = `
with keys(kind,k) as (values
 ('install',hashtext('capybara.plugin-install:object-store-s3')::bigint),
 ('config',hashtext('capybara.plugin-deployment-config:object-store-s3')::bigint))
select l.pid,l.mode,l.granted,
 case when l.granted then '{}'::int[] else pg_blocking_pids(l.pid) end as blockers,
 coalesce(keys.kind,case l.locktype when 'transactionid' then 'transaction'
 when 'tuple' then 'row' else 'other' end) as kind
from pg_locks l left join keys on l.locktype='advisory' and l.objsubid=1
 and l.classid=((k >> 32) & 4294967295)::oid and l.objid=(k & 4294967295)::oid
 and l.database=(select oid from pg_database where datname=current_database())
where (not l.granted and l.pid=any($1::int[])) or keys.kind is not null`;

export function pairedWait(
  rows: Lock[],
  live: [number, Active][],
  mode: "initial" | "pair",
  holder: number,
) {
  const captures = new Set(live.filter(([, v]) => v.phase === "revalidate").map(([pid]) => pid));
  const phase = mode === "initial" ? "initial" : "refresh";
  const readers = live.filter(([, v]) => v.phase === phase);
  if (readers.length !== 2 || new Set(readers.map(([, v]) => v.trace)).size !== 2) return false;
  const owners = rows.filter(
    (r) => r.granted && r.mode === "ExclusiveLock" && r.kind === "install",
  );
  if (owners.length !== 1) return false;
  if (mode === "pair") return readers.every(([pid]) => classify(rows, pid, captures, holder).chain);
  return (
    rows.some(
      (r) => r.pid === holder && r.granted && r.mode === "ExclusiveLock" && r.kind === "install",
    ) &&
    readers.every(
      ([pid]) =>
        classify(rows, pid, captures).wait === "install_shared" &&
        rows.some((r) => r.pid === pid && !r.granted && r.blockers.includes(holder)),
    )
  );
}

export class Sampler {
  control?: Control;
  private readonly active = new Map<number, Active>();
  private readonly deadlines = new Map<ProofTrace, number>();
  private timer?: NodeJS.Timeout;
  private db?: Client;
  private stopped = false;
  private chain = false;
  private fault: "sampler_lost" | "sampler_timeout" | undefined;
  async open(url: string) {
    const db = new Client({
      connectionString: url,
      connectionTimeoutMillis: 1500,
      query_timeout: 250,
      statement_timeout: 200,
    });
    this.db = db;
    db.on("error", () => this.lost("sampler_lost"));
    db.on("end", () => this.lost("sampler_lost"));
    try {
      await db.connect();
    } catch {
      this.lost("sampler_lost");
    }
  }
  private lost(reason: NonNullable<Sampler["fault"]>) {
    if (this.stopped) return;
    this.control?.fail();
    this.fault ??= reason;
    clearTimeout(this.timer);
    for (const t of this.deadlines.keys()) t.gap();
  }
  // Checkout events can run on another caller's async context. Bind on
  // the first actual query, and drop the binding at every pool release.
  attach(pool: Pool, current: () => Active | undefined) {
    const pid = (client: PoolClient) => Reflect.get(client, "processID") as number;
    pool.on("connect", (client) => {
      const original = client.query;
      client.query = new Proxy(original, {
        apply: (fn, self, args) => {
          const active = current();
          if (active && Number.isSafeInteger(pid(client)) && !this.active.has(pid(client))) {
            // A fresh checkout token, even if the very same operation gets
            // the backend again before an outstanding sample comes back.
            this.active.set(pid(client), { phase: active.phase, trace: active.trace });
          }
          return Reflect.apply(fn, self, args);
        },
      });
    });
    pool.on("release", (_, client) => {
      const id = pid(client);
      this.active.get(id)?.trace.gap();
      this.active.delete(id);
    });
  }
  start(trace: ProofTrace, at: number) {
    this.deadlines.set(trace, at + 5000);
    if (!this.timer) this.schedule();
  }
  end(trace: ProofTrace) {
    this.deadlines.delete(trace);
  }
  private schedule() {
    if (this.fault || this.stopped || !this.deadlines.size) return;
    this.timer = setTimeout(() => void this.poll(), 10);
  }
  private async poll() {
    const db = this.db;
    if (!db || this.stopped || this.fault) return;
    const now = performance.now();
    for (const [t, end] of this.deadlines) if (now >= end) this.end(t);
    const before = new Map([...this.active].filter(([, v]) => this.deadlines.has(v.trace)));
    try {
      if (before.size) {
        const { rows } = await db.query<Lock>(query, [[...before.keys()]]);
        const at = performance.now();
        if (this.stopped || this.fault) return;
        const live = [...before].filter(
          ([pid, v]) => v === this.active.get(pid) && at < (this.deadlines.get(v.trace) ?? 0),
        );
        const ctrl = this.control;
        if (
          ctrl?.pid !== undefined &&
          (ctrl.mode === "initial" || ctrl.mode === "pair") &&
          pairedWait(rows, live, ctrl.mode, ctrl.pid)
        )
          ctrl.sampled();
        const captures = new Set(
          live.filter(([, v]) => v.phase === "revalidate").map(([pid]) => pid),
        );
        for (const [pid, v] of live) {
          const sample = classify(rows, pid, captures);
          if (v.phase === "initial" || v.phase === "refresh") this.chain ||= sample.chain;
          v.trace.sample(v.phase, sample.wait, at);
        }
      }
    } catch {
      this.lost(performance.now() - now >= 200 ? "sampler_timeout" : "sampler_lost");
    } finally {
      if (!this.deadlines.size) delete this.timer;
      else this.schedule();
    }
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.db?.end().catch(() => {
      this.fault ??= "sampler_lost";
    });
    return {
      sampler: this.fault ?? "ok",
      chain: this.fault
        ? "unavailable"
        : this.chain
          ? "config_blocks_install_reader"
          : "not_observed",
    };
  }
}
