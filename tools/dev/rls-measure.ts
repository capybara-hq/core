/**
 * The RLS cost measurement of the Postgres RLS spec §8 (docs/superpowers/specs/
 * 2026-11-23-postgres-rls-design.md): run it against a running kernel once per `db.rls` value
 * (`off`, `scoped`, `enforce`) on the same commit and compare the JSON it prints.
 *
 *   KERNEL_URL=http://127.0.0.1:8080 TOKEN=cap_pat_... ORG_ID=... CONVERSATION_ID=... \
 *   DATABASE_URL=postgres://... pnpm exec tsx tools/dev/rls-measure.ts \
 *     [--vus 50] [--seconds 300] [--turns 20] [--label scoped]
 *
 * - statements per flow: with `pg_stat_statements` installed on the server, the statement count
 *   of one pass of each HTTP flow and of each measured turn;
 * - latency: `--vus` concurrent loops over the HTTP flows for `--seconds`, p50 / p95 / p99 per flow;
 * - a run turn: `--turns` sequential user messages to `TURN_CONVERSATION_ID` (defaults to
 *   `CONVERSATION_ID`), wall time from the post to its successful terminal event, polled every
 *   20 ms. Set `TURN_MESSAGE` to exercise deterministic model/tool behavior;
 * - database CPU proxy: `pg_stat_statements.total_exec_time` per HTTP flow or turn, plus query IDs
 *   and timings for the 20 statements with the greatest execution time in each phase.
 *
 * `TOKEN` is a personal access token of a member of `ORG_ID`. Seed the read conversation with 200
 * events. Use a dedicated database and a separate PostgreSQL monitoring login with permission to
 * read query text and reset that database's statistics. The observer's statements are excluded.
 * Background kernel queries in the same database still count. Execution time includes waits and
 * is a proxy for database CPU. Set BENCH_PG_CONTAINER to sample CPU time from a dedicated
 * PostgreSQL container through the cgroup v2 CPU counter. See §8 for the phase 5 baseline.
 */
import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import pg from "pg";

const { values: args } = parseArgs({
  options: {
    vus: { type: "string", default: "50" },
    seconds: { type: "string", default: "300" },
    turns: { type: "string", default: "20" },
    label: { type: "string", default: "" },
  },
});

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`set ${name}`);
  return v;
}

const base = env("KERNEL_URL").replace(/\/$/, "");
const token = env("TOKEN");
const org = env("ORG_ID");
const conversation = env("CONVERSATION_ID");
const turnConversation = process.env.TURN_CONVERSATION_ID || conversation;
const turnMessage = process.env.TURN_MESSAGE || "RLS measurement turn";
const db = new pg.Pool({ connectionString: env("DATABASE_URL"), max: 2 });

/** The HTTP flows of §8. A worker sweep is measured separately. */
const FLOWS: Record<string, string[]> = {
  "workspace home": [
    "/api/v1/me",
    `/api/v1/orgs/${org}/agents`,
    `/api/v1/orgs/${org}/conversations?limit=50`,
  ],
  "open a conversation": [
    `/api/v1/orgs/${org}/conversations/${conversation}`,
    `/api/v1/orgs/${org}/conversations/${conversation}/events?limit=200`,
  ],
};

async function call(path: string, init: RequestInit = {}): Promise<ArrayBuffer> {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
  const body = await res.arrayBuffer();
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path}: HTTP ${res.status}`);
  return body;
}

async function runFlow(paths: string[]): Promise<void> {
  for (const p of paths) await call(p);
}

const databaseOid = "(select oid from pg_database where datname = current_database())";
const workloadStatements = `from pg_stat_statements where dbid = ${databaseOid}
  and userid <> (select oid from pg_roles where rolname = current_user)`;

async function resetStatements() {
  await db.query(`select pg_stat_statements_reset(0, ${databaseOid}, 0)`);
}

const execFileAsync = promisify(execFile);
const pgContainer = process.env.BENCH_PG_CONTAINER;

async function databaseCpuMs(): Promise<number | undefined> {
  if (!pgContainer) return undefined;
  const { stdout } = await execFileAsync("docker", [
    "exec",
    pgContainer,
    "cat",
    "/sys/fs/cgroup/cpu.stat",
  ]);
  const usage = stdout.match(/^usage_usec (\d+)$/m)?.[1];
  if (usage === undefined)
    throw new Error("The database container must expose cgroup v2 CPU usage");
  return Number(usage) / 1000;
}

function cpuPerItem(before: number | undefined, after: number | undefined, items: number) {
  return before === undefined || after === undefined
    ? {}
    : { containerCpuMsPerItem: (after - before) / items };
}

async function statementTotals() {
  const r = await db.query<{ calls: string; exec_ms: number }>(`
    select coalesce(sum(calls), 0) as calls, coalesce(sum(total_exec_time), 0) as exec_ms
    ${workloadStatements}`);
  return { calls: Number(r.rows[0]?.calls ?? 0), execMs: r.rows[0]?.exec_ms ?? 0 };
}

async function statementsPerFlow(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [name, paths] of Object.entries(FLOWS)) {
    await resetStatements();
    await runFlow(paths);
    out[name] = (await statementTotals()).calls;
  }
  return out;
}

function percentiles(ms: number[]): { n: number; p50: number; p95: number; p99: number } {
  const s = [...ms].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? Number.NaN;
  return { n: s.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

async function latency(vus: number, seconds: number) {
  const samples: Record<string, number[]> = Object.fromEntries(
    Object.keys(FLOWS).map((k) => [k, []]),
  );
  const end = performance.now() + seconds * 1000;
  const names = Object.keys(FLOWS);
  await Promise.all(
    Array.from({ length: vus }, async (_, v) => {
      for (let i = v; performance.now() < end; i++) {
        const name = names[i % names.length] as string;
        const t = performance.now();
        await runFlow(FLOWS[name] as string[]);
        samples[name]?.push(performance.now() - t);
      }
    }),
  );
  return Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, percentiles(v)]));
}

async function terminalType(triggerSeq: number): Promise<string | undefined> {
  const r = await db.query<{ type: string }>(
    `select e.type from capybara.conversation_events e
       join capybara.runs r on r.id = e.run_id
       where r.conversation_id = $1 and r.trigger_seq = $2 and e.conversation_id = $1
         and e.type in ('run_finished', 'run_failed', 'run_aborted')
       order by e.seq limit 1`,
    [turnConversation, triggerSeq],
  );
  return r.rows[0]?.type;
}

async function turns(n: number) {
  const ms: number[] = [];
  const statements: number[] = [];
  for (let i = 0; i < n; i++) {
    const before = await statementTotals();
    const t = performance.now();
    const body = await call(`/api/v1/orgs/${org}/conversations/${turnConversation}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: turnMessage }),
    });
    const { event } = JSON.parse(new TextDecoder().decode(body)) as { event: { seq: number } };
    const deadline = t + 120_000;
    let terminal = await terminalType(event.seq);
    while (terminal === undefined) {
      if (performance.now() > deadline) throw new Error(`turn ${i} did not finish in 120 s`);
      await new Promise((r) => setTimeout(r, 20));
      terminal = await terminalType(event.seq);
    }
    if (terminal !== "run_finished") throw new Error(`turn ${i} ended with ${terminal}`);
    ms.push(performance.now() - t);
    statements.push((await statementTotals()).calls - before.calls);
  }
  return { ...percentiles(ms), statements };
}

async function executionStats(workItems: number) {
  const totals = await statementTotals();
  const top = await db.query<{ query_id: string; query: string; calls: string; total_ms: number }>(
    `select queryid::text as query_id, left(query, 160) as query, calls, total_exec_time as total_ms
       ${workloadStatements} order by total_exec_time desc limit 20`,
  );
  return { ...totals, workItems, execMsPerItem: totals.execMs / workItems, top: top.rows };
}

try {
  const vus = Number(args.vus);
  const seconds = Number(args.seconds);
  const turnCount = Number(args.turns);
  if (!Number.isSafeInteger(vus) || vus < 1 || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Error("Use positive --vus and --seconds values. --vus must be an integer.");
  }
  if (!Number.isSafeInteger(turnCount) || turnCount < 0) {
    throw new Error("Use a nonnegative integer --turns value.");
  }
  for (const paths of Object.values(FLOWS)) await runFlow(paths);
  const statements = await statementsPerFlow();
  await resetStatements();
  const httpCpuStart = await databaseCpuMs();
  const http = await latency(vus, seconds);
  const httpCpuEnd = await databaseCpuMs();
  const httpItems = Object.values(http).reduce((n, flow) => n + flow.n, 0);
  const httpDb = {
    ...(await executionStats(httpItems)),
    ...cpuPerItem(httpCpuStart, httpCpuEnd, httpItems),
  };
  await resetStatements();
  const turnCpuStart = await databaseCpuMs();
  const turn = turnCount > 0 ? await turns(turnCount) : "skipped";
  const turnCpuEnd = await databaseCpuMs();
  const turnDb =
    turn === "skipped"
      ? turn
      : {
          ...(await executionStats(turn.n)),
          ...cpuPerItem(turnCpuStart, turnCpuEnd, turn.n),
        };
  console.log(
    JSON.stringify(
      {
        label: args.label,
        statements,
        http,
        httpDb,
        turn,
        turnDb,
      },
      null,
      2,
    ),
  );
} finally {
  await db.end();
}
