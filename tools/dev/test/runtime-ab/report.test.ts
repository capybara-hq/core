import { expect, it } from "vitest";
import { bind, main } from "../../src/runtime-ab/cli.ts";
import { punctuality } from "../../src/runtime-ab/report.ts";
import { compile, type Manifest } from "../../src/runtime-ab/trace.ts";

function manifest(arm: Manifest["arm"] = "paired"): Manifest {
  const burst = arm === "first" || arm === "paired";
  return {
    version: 1,
    candidateDigest: "a".repeat(64),
    fixtureDigest: "b".repeat(64),
    host: "host1",
    roles: ["worker"],
    layout: "split",
    window: "w1",
    clock: "client-monotonic-ms",
    horizonMs: 60000,
    limits: {
      sseSlots: 640,
      postSlots: 64,
      maxLateMs: 250,
      postCancelMs: 15000,
      postReleaseGraceMs: 2000,
      streamLingerMs: 2000,
    },
    roster: Array.from({ length: 64 }, (_, i) => ({ account: `member${i}`, route: "replica1" })),
    ...(burst ? { arm, batch: 5 } : { arm, rate: 2, durationMs: 360000, tickOriginMs: 0 }),
  };
}
type Row = Record<string, unknown> & { kind: string; producer: string; ms: number };
function run(
  m: Manifest,
  rows?: Row[],
  args = rows ? ["check", "m", "l"] : ["plan", "m"],
  raw?: string,
) {
  let output = "";
  const code = main(args, {
    check() {},
    read: (path) =>
      path === "m"
        ? JSON.stringify(m)
        : (raw ?? rows?.map((r) => JSON.stringify(r)).join("\n") ?? ""),
    write: (s) => {
      output += s;
    },
  });
  const data = JSON.parse(output);
  expect(output).toBe(`${JSON.stringify(data)}\n`);
  return { code, data, output };
}

function vector(m: Manifest) {
  const rows: Row[] = [];
  const add = (producer: string, ms: number, kind: string, fields: object) =>
    rows.push({ version: 1, window: m.window, producer, ms, kind, ...fields });
  const offers = compile(m);
  const b = "rate" in m;
  for (const [i, o] of offers.entries()) {
    const { conversation, turn, account, route: replica, marker, id } = o;
    const run = `run${i}`,
      socket = `post${i}`,
      userSeq = turn === 1 ? 1 : 5;
    const send = turn === 1 ? o.plannedMs : 4925;
    const receipt = send + 4700;
    const client = (ms: number, kind: string, fields: object) =>
      add("client", ms, kind, { conversation, turn, ...fields });
    const transport = (ms: number, kind: string, key: string, pool: string) =>
      add("transport", ms, kind, { account, replica, socket: key, pool });
    const reconnect = !b && account === "member0";
    const wire = (ms: number, kind: string, attempt: number, fields: object = {}) =>
      client(ms, kind, {
        connection: `sse${conversation.split("/").at(-1)}${attempt}`,
        attempt,
        ...fields,
      });
    const stream = (ms: number, kind: string, attempt: number) =>
      transport(ms, kind, `sse${conversation.split("/").at(-1)}${attempt}`, "sse");
    if (turn === 1) {
      stream(send - 1000, "acquire", 1);
      wire(send - 999, "connection-open", 1, { after: 0 });
    }
    transport(send, "acquire", socket, "post");
    client(send, "admission", { socket });
    client(send + 4900, "ack202", { userSeq });
    transport(send + 4901, "close", socket, "post");
    const event = (n: number, type: string, payload: object) =>
      `id: ${userSeq + n}\nevent: event\ndata: ${JSON.stringify({ seq: userSeq + n, conversationId: conversation, runId: n ? run : null, type, payload })}\n\n`;
    const user = event(0, "user_message", { text: marker });
    const answer = turn === 1 ? o.firstAnswer : o.secondAnswer;
    const bytes = (ms: number, s: string, attempt: number) =>
      wire(ms, "stream-bytes", attempt, { base64: Buffer.from(s).toString("base64") });
    if (reconnect && turn === 1) {
      bytes(10, `${user}id: 2\nevent: eve`, 1);
      wire(11, "connection-end", 1);
      stream(12, "close", 1);
      stream(20, "acquire", 2);
      wire(21, "connection-open", 2, { after: 1 });
    }
    const frames =
      user +
      event(1, "model_call", {
        step: 1,
        request: { fromSeq: userSeq, toSeq: userSeq, absorbedUpToSeq: userSeq },
      }) +
      event(2, "assistant_message", {
        step: 1,
        stopReason: "end_turn",
        content: [{ type: "text", text: answer }],
      }) +
      event(3, "run_finished", { reason: "completed", consumedUpToSeq: userSeq });
    bytes(receipt - 1, frames.slice(0, 17), reconnect ? 2 : 1);
    bytes(receipt, frames.slice(17), reconnect ? 2 : 1);
    if (!o.secondAnswer || turn === 2) {
      wire(receipt + 1, "connection-end", reconnect ? 2 : 1);
      stream(receipt + 2, "close", reconnect ? 2 : 1);
    }
    const key = { id, account, org: o.org, conversation, userSeq, run, job: `job${i}`, attempt: 1 };
    add("server", receipt, "result", { ...key, outcome: "success", answer });
    add("provider", receipt - 2, "script", {
      ...key,
      marker,
      digest: m.fixtureDigest,
      gapMs: 50,
      chunks: 40,
      initialMs: 0,
      actualMs: 3200,
    });
  }
  if (b) {
    for (const tickMs of [120000, 180000, 240000]) {
      const acquired = [];
      const invocationId = `scan${tickMs}`;
      for (let i = 0; i < 12; i++) {
        if (
          m.arm === "control" ||
          tickMs !== (m.arm === "spread" ? 120000 + 60000 * Math.floor(i / 4) : 180000)
        )
          continue;
        const id = String(i + 1).padStart(2, "0"),
          marker = `AB-S${id}`;
        const key = {
          id,
          taskId: `task${id}`,
          ownerId: `owner${id}`,
          scheduledFor: tickMs,
          taskRunId: `taskRun${id}`,
        };
        acquired.push({ ...key, acquiredMs: tickMs + 1, committedMs: tickMs + 2 });
        const conversationId = `scheduled${id}`,
          owningRunId = `scheduledRun${id}`,
          executionId = `exec${id}`;
        add("tracker", tickMs + 5000, "effect", {
          effect: {
            ...key,
            invocationId,
            taskRunLink: { taskRunId: key.taskRunId, conversationId, owningRunId },
            settlement: "completed",
            catchUp: false,
            fireMs: tickMs + 3,
            admissionMs: tickMs + 4,
            conversationId,
            messageSeq: 1,
            owningRunId,
            consumer: {
              conversationId,
              runId: owningRunId,
              executionId,
              consumedUpToSeq: 1,
              modelInput: [{ seq: 1, marker }],
              outcome: "success",
            },
            answers: [{ conversationId, executionId, text: marker.padEnd(160, "x") }],
          },
        });
      }
      add("scanner", tickMs + 2, "scan", {
        scan: {
          invocationId,
          tickMs,
          cutoffMs: tickMs,
          uncertaintyMs: 0,
          complete: true,
          acquired,
        },
      });
    }
  }
  const last = offers.at(-1)?.plannedMs ?? 0;
  for (let ms = 0; ms <= last + 120000; ms += 30000) add("queue", ms, "depth", { outstanding: 0 });
  if (last % 30000) add("queue", last + 120000, "depth", { outstanding: 0 });
  for (const producer of new Set([...rows.map((r) => r.producer), ...(b ? ["tracker"] : [])]))
    add(producer, last + 120000, "footer", { fromMs: -2000, drops: 0 });
  return order(rows);
}
function order(rows: Row[]) {
  const seq = new Map<string, number>();
  for (const row of rows.sort((a, b) => a.ms - b.ms)) {
    const n = (seq.get(row.producer) ?? 0) + 1;
    seq.set(row.producer, n);
    row.seq = n;
  }
  return rows;
}
it.each(["paired", "spread"] as const)("recomputes the %s ledger from plan IDs", (arm) => {
  const m = manifest(arm),
    rows = vector(m);
  const plan = run(m),
    check = run(m, rows);
  expect(check.code).toBe(0);
  expect(plan.code).toBe(0);
  expect(check.data.items.map((i: { id: string }) => i.id)).toEqual(
    plan.data.offers.map((i: { id: string }) => i.id),
  );
  expect(run(m, rows).output).toBe(check.output);
  if (arm === "paired") {
    expect(check.data.pairs[0]).toMatchObject({
      first: { terminalReceiptMs: 4700, firstVerifiedMs: 4900 },
      blockedMs: 2900,
      errorMs: 25,
      successfulPairs: 1,
    });
    expect(check.data.items[0]).toMatchObject({ answers: 1, replays: 1 });
  } else expect(check.data.scheduled).toMatchObject({ planned: 12, failed: 0 });
});

function small(arm: "control" | "spread" | "concentrated" = "spread") {
  const m = manifest(arm);
  if ("rate" in m) m.rate = 0.2;
  return m;
}
function pick(rows: Row[], kind: string, producer?: string) {
  const r = rows.find((r) => r.kind === kind && (!producer || r.producer === producer));
  if (!r) throw Error("Missing fixture");
  return r;
}
it("preserves independently proven failures under evidence loss", () => {
  const m = small(),
    rows = vector(m);
  const e = pick(rows, "effect").effect as { consumer: { outcome: string } };
  e.consumer.outcome = "aborted";
  const failure = run(m, rows);
  expect(failure.code).toBe(1);
  expect(failure.data.scheduled.percent.toFixed(2)).toBe("8.33");
  expect(100 / 144).toBeLessThan(1);
  for (const producer of [
    "client",
    "server",
    "provider",
    "transport",
    "scanner",
    "tracker",
    "queue",
  ]) {
    const result = run(
      m,
      rows.filter((r) => r !== pick(rows, "footer", producer)),
    );
    expect(result.code).toBe(2);
    expect(result.data.stops).toContain("scheduled");
    expect(result.data.invalid).toContain(`coverage:${producer}`);
  }
});
it.each(["control", "spread", "concentrated"] as const)("rejects unassigned work in %s", (arm) => {
  const m = small(arm),
    rows = vector(m);
  expect(run(m, rows).code).toBe(0);
  const foreign = pick(vector(small()), "effect");
  Object.assign(foreign.effect as object, { taskId: "other" });
  const result = run(m, order([...rows, foreign]));
  expect(result.code).toBe(2);
  expect(result.data.invalid).toContain("unassigned");
  expect(result.data.scheduled.planned).toBe(arm === "control" ? 0 : 12);
});
it("separates missing scans from observer gaps and clock uncertainty", () => {
  const m = small("control"),
    rows = vector(m);
  const scan = pick(rows, "scan").scan as { uncertaintyMs: number };
  scan.uncertaintyMs = 101;
  expect(run(m, rows).data.invalid).toContain("scan-clock");
  const rest = order(rows.filter((r) => r !== pick(rows, "scan")));
  expect(run(m, rest).data.assessment.exposure).toBe("invalid");
  pick(rest, "footer", "scanner").drops = 1;
  expect(run(m, rest).data.assessment.exposure).toBe("unknown");
});
it("keeps raw producer gaps and time reversals visible across conversations", () => {
  const m = manifest();
  for (const patch of [{ seq: 999 }, { ms: -3000 }, { ms: 600000 }]) {
    const rows = vector(m);
    Object.assign(pick(rows, "stream-bytes"), patch);
    expect(run(m, rows).data.invalid).toContain("coverage:client");
  }
});
it("separates script drift from slow delivery and optional span loss", () => {
  const m = manifest(),
    rows = vector(m);
  const script = pick(rows, "script");
  script.actualMs = 4200;
  expect(run(m, rows).code).toBe(0);
  script.gapMs = 51;
  expect(run(m, rows).data.invalid).toContain("script");
  script.gapMs = 50;
  const { outcome, answer, ...key } = pick(rows, "result");
  rows.push({ ...key, kind: "span", name: "lock", startMs: 0, uncertaintyMs: 101 });
  const check = run(m, order(rows));
  expect(check.code).toBe(0);
  expect(check.data.items[0].spans[0].ms).toBeNull();
});
it("keeps acquired idle sockets distinct from cancelled requests", () => {
  const m = manifest("first"),
    rows = vector(m);
  const close = rows.find((r) => r.kind === "close" && r.socket === "post0");
  if (!close) throw Error();
  rows.push({ ...close, kind: "idle" });
  close.ms = 17001;
  expect(run(m, order(rows)).code).toBe(0);
  const stalled = order(rows.filter((r) => r.kind !== "idle" && r !== pick(rows, "ack202")));
  expect(run(m, stalled).data.stops).toContain("release");
});
it("retains witnessed loss with intact instrumentation", () => {
  const m = manifest("first"),
    rows = vector(m);
  const rest = order(rows.filter((r) => !(r.kind === "stream-bytes" && r.ms === 4700)));
  const result = run(m, rest);
  expect(result.code).toBe(1);
  expect(result.data.foreground.failed).toBe(5);
  expect(result.data.stops).toContain("chat");
});
it("separates locked pairs from eligible omissions", () => {
  const m = manifest(),
    rows = vector(m);
  const unsent = rows.filter(
    (r) =>
      r.kind === "connection-end" ||
      !(r.turn === 2 || String(r.id).endsWith("/2") || /^post[5-9]$/.test(String(r.socket))),
  );
  const omissions = run(m, order(unsent));
  expect(omissions.data.send.omissions).toBe(5);
  expect(omissions.data.foreground).toMatchObject({ failed: 0, censored: 0, omitted: 5 });
  expect(omissions.data.sessions.incomplete).toBe(5);
  const locked = run(m, order(unsent.filter((r) => r.kind !== "ack202")));
  expect(locked.data.send.omissions).toBe(0);
  expect(locked.data.pairs[0].censoredMs).toBe(58000);
});
it("tests actual admission order at equal times", () => {
  const m = manifest(),
    rows = vector(m);
  const second = rows.find((r) => r.kind === "admission" && r.turn === 2);
  if (!second) throw Error();
  second.ms = 4900;
  pick(
    rows.filter((r) => r.socket === second.socket),
    "acquire",
  ).ms = 4900;
  expect(run(m, order(rows)).code).toBe(0);
  const ack = pick(rows, "ack202");
  rows.splice(rows.indexOf(second), 1);
  rows.splice(rows.indexOf(ack), 0, second);
  const report = run(m, order(rows));
  expect(report.data.invalid).toContain("paired-admission");
  expect(report.data.stops).not.toContain("chat");
  expect(report.data.foreground).toMatchObject({ failed: 0, unknown: 1 });
  expect(report.data.sessions.incomplete).toBe(1);
  const result = rows.find((r) => r.kind === "result" && r.id === "w1/paired/000001/2");
  if (!result) throw Error();
  result.outcome = "failed";
  expect(run(m, rows).data.stops).toContain("chat");
});
it("uses absolute nearest bounds for opens and sends", () => {
  expect(punctuality([]).percent).toBeNull();
  for (const sign of [1, -1]) {
    const ok = Array(99).fill(50 * sign);
    expect(punctuality([...ok, 51 * sign]).valid).toBe(true);
    expect(punctuality([...ok, 250 * sign]).valid).toBe(true);
    expect(punctuality([...ok, 251 * sign]).valid).toBe(false);
    expect(punctuality([...ok.slice(1), 51 * sign, 51 * sign]).valid).toBe(false);
    expect(punctuality([...ok, null]).valid).toBe(false);
  }
});
it("stops on sustained growth and undrained work independently", () => {
  const m = manifest("first"),
    rows = vector(m);
  rows
    .filter((r) => r.kind === "depth")
    .forEach((r, i) => {
      r.outstanding = i * 5;
    });
  const result = run(m, rows);
  expect(result.code).toBe(1);
  expect(result.data.stops).toEqual(["growth", "backlog"]);
});
it("binds only the exact entry and refuses bad arguments before reads", () => {
  const outputs: string[] = [],
    codes: number[] = [];
  let reads = 0;
  const io = {
    check() {},
    read() {
      reads++;
      return JSON.stringify(manifest());
    },
    write: (s: string) => outputs.push(s),
  };
  for (const path of ["../m", "/tmp/m", "https://invalid", "--flag", "a/../../m"]) {
    expect(main(["check", "m", path], io)).toBe(2);
  }
  expect(main(["plan", "m", "extra"], io)).toBe(2);
  expect(reads).toBe(0);
  bind(["node", "x", "plan", "m"], io, (c) => codes.push(c));
  expect(codes).toEqual([]);
  bind(["node", "tools/dev/src/runtime-ab/cli.ts", "plan", "m"], io, (c) => codes.push(c));
  expect(codes).toEqual([0]);
});
it("redacts malformed, oversized and forbidden fields", () => {
  const m = manifest(),
    rows = vector(m);
  for (const raw of [
    "{",
    "x".repeat(262145),
    JSON.stringify({ ...rows[0], cookie: "SECRET" }),
    JSON.stringify({ ...rows[0], version: 2 }),
  ]) {
    expect(run(m, [], undefined, raw).output).toBe('{"exit":2,"invalid":["input"]}\n');
  }
  for (const patch of [
    { version: 2 },
    { authorization: "SECRET" },
    { host: "session" },
    { rate: 300 },
    { rate: -1 },
    { host: "x".repeat(1048577) },
  ]) {
    expect(run(Object.assign(manifest("control"), patch)).code).toBe(2);
  }
});
it("binds each producer to its own end and release deadlines", () => {
  const m = small(),
    rows = vector(m);
  for (const footer of rows.filter((r) => r.kind === "footer")) {
    footer.ms--;
    expect(run(m, rows).data.invalid).toContain(`coverage:${footer.producer}`);
    footer.ms++;
  }
  const e = pick(rows, "effect").effect as { fireMs: number };
  e.fireMs = 119999;
  expect(run(m, rows).data.invalid).toContain("effect-binding");
});
it("rejects a reconnect after the original horizon", () => {
  const m = manifest("first"),
    rows = vector(m);
  const reconnect = rows.find((r) => r.kind === "connection-open" && r.attempt === 2);
  if (!reconnect) throw Error();
  reconnect.ms = 60000;
  expect(run(m, order(rows)).data.invalid).toContain("open-horizon");
});
it("withholds conclusions on lost client coverage and retains independent server failure", () => {
  const m = manifest("first"),
    rows = vector(m);
  pick(rows, "footer", "client").drops = 1;
  pick(rows, "result").outcome = "failed";
  const result = run(m, rows);
  expect(result.code).toBe(2);
  expect(result.data.foreground).toMatchObject({ failed: 1, unknown: 4 });
  expect(result.data.stops).toContain("chat");
});
it("preserves a proven failure before a damaged suffix", () => {
  const m = small(),
    rows = vector(m);
  Object.assign(pick(rows, "effect").effect as object, { settlement: "failed" });
  pick(rows, "footer", "tracker").seq = 999;
  const result = run(m, rows);
  expect(result.code).toBe(2);
  expect(result.data.scheduled.failed).toBe(1);
  expect(result.data.stops).toContain("scheduled");
});
it("checks both timing channels against 100 eligible dispatches", () => {
  const m = small();
  if ("rate" in m) m.rate = 100 / 360;
  for (const type of ["open", "send"]) {
    const rows = vector(m);
    const starts = rows.filter(
      (r) => r.kind === "acquire" && r.pool === (type === "open" ? "sse" : "post"),
    );
    expect(starts).toHaveLength(100);
    for (const [index, error, pass] of [
      [0, 250, true],
      [0, 251, false],
      [0, 51, true],
      [1, 51, false],
    ] as const) {
      const start = starts[index];
      if (!start) throw Error();
      start.ms = index * 3600 + (type === "open" ? -1000 : 0) + error;
      const admission = rows.find((r) =>
        type === "open"
          ? r.kind === "connection-open" && r.connection === start.socket
          : r.kind === "admission" && r.socket === start.socket,
      );
      if (!admission) throw Error();
      admission.ms = start.ms;
      const result = run(m, order(rows));
      expect(result.data[type].valid).toBe(pass);
      expect(result.code).toBe(pass ? 0 : 2);
    }
  }
});
it("computes the mixed matrix and paired traversal volumes", () => {
  const counts = [2, 5].map(
    (rate) => run(Object.assign(manifest("spread"), { rate })).data.offers.length * 9,
  );
  expect(counts).toEqual([6480, 16200]);
  expect(counts.reduce((total, count) => total + count, 0)).toBe(22680);
  expect(run(manifest("spread")).data.scheduled.length * 12).toBe(144);
  expect(
    [5, 10, 15, 20]
      .flatMap((batch) =>
        ["single", "split"].map(
          (layout) => run(Object.assign(manifest(), { batch, layout })).data.offers.length,
        ),
      )
      .reduce((a, b) => a + b, 0),
  ).toBe(200);
});
it("keeps a witnessed abort when another producer has an invalid row", () => {
  const m = small(),
    rows = vector(m);
  Object.assign(pick(rows, "effect").effect as object, { settlement: "failed" });
  pick(rows, "script").cookie = "SECRET";
  const result = run(m, rows);
  expect(result.code).toBe(2);
  expect(result.output).not.toContain("SECRET");
  expect(result.data.stops).toContain("scheduled");
});
it("rejects transport reuse, mismatched attempts and duplicate acknowledgement", () => {
  const m = manifest();
  for (const [kind, patch] of [
    ["admission", { socket: "post1" }],
    ["script", { attempt: 2 }],
    ["result", { account: "member3" }],
    ["connection-open", { attempt: 2 }],
  ] as const) {
    const rows = vector(m);
    Object.assign(pick(rows, kind), patch);
    expect(run(m, rows).code).toBe(2);
  }
  const rows = vector(m);
  rows.push({ ...pick(rows, "ack202") });
  expect(run(m, order(rows)).data.invalid).toContain("client-order");
});
it("distinguishes a failed release from cancellation acknowledgement", () => {
  const m = manifest("first"),
    rows = vector(m);
  const close = rows.find((r) => r.kind === "close" && r.socket === "post0");
  if (!close) throw Error();
  const admission = pick(rows, "admission");
  const held = rows.filter((r) => r !== pick(rows, "ack202"));
  held.push(
    { ...admission, kind: "cancel", ms: 15000 },
    { ...admission, kind: "cancel-ack", ms: 15001 },
  );
  close.ms = 17000;
  expect(run(m, order(held)).code).toBe(1);
  close.ms = 17001;
  expect(run(m, order(held)).data.stops).toContain("release");
  close.ms = 17000;
  pick(held, "cancel").ms = 14999;
  expect(run(m, order(held)).data.invalid).toContain("cancel");
});
it("retains the verified prefix without claiming delivery after corrupt bytes", () => {
  const m = manifest(),
    rows = vector(m);
  const suffix = rows.find((r) => r.kind === "stream-bytes" && r.turn === 2 && r.ms === 9625);
  if (!suffix) throw Error();
  suffix.base64 = "SECRET!";
  const report = run(m, rows);
  expect(report.code).toBe(2);
  expect(report.output).not.toContain("SECRET!");
  expect(report.data.pairs[0].first?.firstVerifiedMs).toBe(4900);
  expect(report.data.items[5].useful).toBeNull();
});

function member(rows: Row[], n: number) {
  return rows.filter((r) => r.conversation === `w1/first/${String(n + 1).padStart(6, "0")}`);
}
it.each(["foreign", "missing"] as const)(
  "withholds a %s result without manufacturing a failure",
  (kind) => {
    const m = manifest("first"),
      rows = vector(m),
      result = pick(rows, "result");
    if (kind === "foreign") Object.assign(result, { account: "member3", outcome: "failed" });
    else rows.splice(rows.indexOf(result), 1);
    const report = run(m, order(rows));
    expect(report.code).toBe(2);
    expect(report.data.foreground).toMatchObject({ failed: 0, unknown: 1 });
    expect(report.data.stops).not.toContain("chat");
  },
);
it("counts client loss independently of provider coverage and late backend completion", () => {
  const m = manifest("first"),
    rows = vector(m);
  pick(rows, "result").ms = 70000;
  const report = run(
    m,
    order(
      rows.filter(
        (r) =>
          !(r.kind === "stream-bytes" && r.ms === 4700) && r !== pick(rows, "footer", "provider"),
      ),
    ),
  );
  expect(report.code).toBe(2);
  expect(report.data.stops).toContain("chat");
  expect(report.data.foreground).toMatchObject({ failed: 5, lateDurable: 1, censored: 5 });
  expect(report.data.items[0].resultMs).toBe(70000);
});
it("rejects early first dispatch independently of jitter", () => {
  const m = manifest("first"),
    rows = vector(m);
  for (const r of rows) if (r.socket === "post1" && r.ms === 0) r.ms = -1;
  expect(run(m, order(rows)).code).toBe(2);
});
it("orders same-time frames relative to usable admission", () => {
  const m = manifest("first"),
    rows = vector(m),
    group = member(rows, 1);
  const bytes = group.filter((r) => r.kind === "stream-bytes");
  for (const r of [...bytes, pick(group, "script"), pick(group, "result")]) r.ms = 0;
  pick(group, "connection-end").ms = 1;
  pick(
    rows.filter((r) => r.socket === "sse0000021"),
    "close",
  ).ms = 2;
  const after = order(rows);
  expect(run(m, after).code).toBe(0);
  const before = after.filter((r) => !bytes.includes(r));
  before.splice(before.indexOf(pick(group, "admission")), 0, ...bytes);
  expect(run(m, order(before)).code).toBe(2);
});
it("rejects provider completion after the final answer", () => {
  const m = manifest("first"),
    rows = vector(m),
    group = member(rows, 1);
  pick(group, "script").ms = 10000;
  pick(group, "result").ms = 10001;
  expect(run(m, order(rows)).code).toBe(2);
});
it.each(["success", "aborted", "early"])(
  "withholds disputed scheduled consumption (%s) but keeps settlement",
  (outcome) => {
    const m = small(),
      rows = vector(m);
    const e = pick(rows, "effect").effect as import("../../src/runtime-ab/occurrence.ts").Effect;
    if (outcome === "early") e.fireMs = 119999;
    else if (e.consumer) {
      e.owningRunId = e.taskRunLink.owningRunId = e.consumer.runId = "run0";
      if (outcome === "aborted") e.consumer.outcome = "aborted";
    }
    const report = run(m, rows);
    expect(report.code).toBe(2);
    expect(report.data.scheduled).toMatchObject({ unknown: 1, failed: 0, successful: 11 });
    expect(report.data.scheduled.disputes).toEqual([
      {
        index: 0,
        trackerSeq: pick(rows, "effect").seq,
        reasons: [outcome === "early" ? "before-commit" : "foreground-run"],
      },
    ]);
    expect(report.data.assessment.unassigned).toEqual([{ index: 0, reason: "external-conflict" }]);
    expect(report.data.assessment.effects[0]).toEqual(e);
    expect(report.data.stops).not.toContain("scheduled");
    e.settlement = "failed";
    expect(run(m, rows).data.stops).toContain("scheduled");
  },
);
it("does not infer expiry from a lost acknowledgement or early close", () => {
  const m = manifest("first"),
    rows = vector(m);
  const without = rows.filter((r) => r !== pick(rows, "ack202"));
  const report = run(m, without);
  expect(report.data.foreground.timedOut).toBe(0);
  expect(report.data.items[0].useful).toBeNull();
  expect(run(m, order(without)).data.items[0].earlyLoss).toBe(true);
});
it("requires coverage or physical evidence for a release overrun", () => {
  const m = manifest("first"),
    rows = vector(m);
  const held = rows.filter(
    (r) => r !== pick(rows, "ack202") && !(r.socket === "post0" && r.kind === "close"),
  );
  held.push({ ...pick(rows, "admission"), kind: "cancel", ms: 15000 });
  expect(run(m, order(held)).data.stops).toContain("release");
  expect(
    run(
      m,
      held.filter((r) => r !== pick(held, "footer", "transport")),
    ).data.stops,
  ).not.toContain("release");
});
it("does not count an expired first turn as a successful session", () => {
  const m = manifest(),
    rows = vector(m);
  for (const r of rows)
    if (
      (r.conversation === "w1/paired/000001" && r.ms >= 4900) ||
      (r.socket === "post0" && r.kind === "close") ||
      r.socket === "post5" ||
      (r.socket === "sse0000012" && r.kind === "close")
    )
      r.ms += 10101;
  rows.push({ ...pick(rows, "admission"), ms: 15000, kind: "cancel" });
  const report = run(m, order(rows));
  expect(report.data.pairs[0].first.firstVerifiedMs).toBe(15001);
  expect(report.data.sessions.successful).toBe(4);
  expect(report.data.foreground.timedOut).toBe(1);
});
it("retains independent stops around malformed JSONL", () => {
  const m = small(),
    rows = vector(m);
  Object.assign(pick(rows, "effect").effect as object, { settlement: "failed" });
  const body = rows.map((r) => JSON.stringify(r)).join("\n");
  for (const raw of [`${body}\n{`, `{SECRET\n${body}`]) {
    const report = run(m, rows, undefined, raw);
    expect(report.code).toBe(2);
    expect(report.data.stops).toContain("scheduled");
    expect(report.data.scheduled.percent.toFixed(2)).toBe("8.33");
    expect(report.output).not.toContain("SECRET");
  }
});
it("bounds SSE linger from application, not a delayed logical close", () => {
  const m = manifest("first"),
    rows = vector(m);
  pick(member(rows, 1), "connection-end").ms = 59000;
  pick(
    rows.filter((r) => r.socket === "sse0000021"),
    "close",
  ).ms = 59001;
  expect(run(m, order(rows)).code).toBe(2);
});
it("attributes replay to the conversation once across turns", () => {
  const m = manifest(),
    rows = vector(m);
  const frames = rows.filter(
    (r) => r.kind === "stream-bytes" && r.conversation === "w1/paired/000002",
  );
  const [first, second] = [1, 2].map((turn) =>
    frames
      .filter((r) => r.turn === turn)
      .map((r) => Buffer.from(String(r.base64), "base64").toString())
      .join(""),
  );
  const user = first?.split("\n\n")[0];
  const row = pick(
    frames.filter((r) => r.turn === 2),
    "stream-bytes",
  );
  row.base64 = Buffer.from(`${user}\n\n${second?.slice(0, 17)}`).toString("base64");
  const report = run(m, rows);
  expect(report.code).toBe(0);
  expect(
    report.data.items.reduce((n: number, i: { replays?: number }) => n + (i.replays ?? 0), 0),
  ).toBe(2);
  row.base64 = Buffer.from(
    `${user?.replace("000002-1", "000002-2")}\n\n${second?.slice(0, 17)}`,
  ).toString("base64");
  expect(run(m, rows).code).toBe(2);
});
it.each(["foreign", "unfinished"])("rejects %s stream evidence", (kind) => {
  const m = manifest("first"),
    rows = vector(m);
  const text =
    kind === "foreign"
      ? 'event: delta\ndata: {"runId":"foreignRun","step":1,"offset":0,"delta":"text","text":"A"}\n\n'
      : "data: SECRET";
  rows.push({
    ...pick(member(rows, 1), "stream-bytes"),
    ms: kind === "foreign" ? 100 : 4700,
    base64: Buffer.from(text).toString("base64"),
  });
  const report = run(m, order(rows));
  expect(report.code).toBe(2);
  expect(report.output).not.toContain("SECRET");
});
it("retains separate pickup and lease intervals per attempt and org", () => {
  const m = manifest("first"),
    rows = vector(m);
  const { answer, outcome, ...key } = pick(rows, "result");
  for (const attempt of [1, 2])
    for (const name of ["pickup", "lease"])
      rows.push({
        ...key,
        attempt,
        kind: "span",
        name,
        startMs: 100 * attempt,
        ms: 150 * attempt,
        uncertaintyMs: 0,
      });
  const report = run(m, order(rows));
  expect(report.code).toBe(0);
  expect(report.data.items[0]).toMatchObject({ readyAtSend: true, retries: 1 });
  expect(report.data.items[0].spans[3]).toMatchObject({
    attempt: 2,
    startMs: 200,
    endMs: 300,
    ms: 100,
  });
  expect(report.data.orgs[0].chat).toMatchObject({ retries: 1, successful: 3 });
  expect(report.data.orgs[1].chat).toMatchObject({ retries: 0, successful: 2 });
});
it("keeps a foreign run out of failure counts and rejects unbound attempts", () => {
  const m = manifest("first"),
    rows = vector(m);
  const result = pick(rows, "result");
  const { answer, outcome, ...key } = result;
  rows.push({
    ...key,
    kind: "span",
    name: "pickup",
    startMs: 1,
    attempt: 2,
    job: "other",
    uncertaintyMs: 0,
  });
  Object.assign(result, { run: "foreign", outcome: "failed" });
  const report = run(m, order(rows));
  expect(report.code).toBe(2);
  expect(report.data.foreground).toMatchObject({ unknown: 1, failed: 0, retries: 0 });
  expect(report.data.stops).not.toContain("chat");
});
it("retains a positive server failure under unrelated wire noise", () => {
  const m = manifest("first"),
    rows = vector(m);
  pick(rows, "result").outcome = "failed";
  rows.push({
    ...pick(member(rows, 0), "stream-bytes"),
    attempt: 2,
    connection: "sse0000012",
    ms: 100,
    base64: Buffer.from(
      'event: delta\ndata: {"runId":"foreignRun","step":1,"offset":0,"delta":"text","text":"A"}\n\n',
    ).toString("base64"),
  });
  const report = run(m, order(rows));
  expect(report.code).toBe(2);
  expect(report.data.stops).toContain("chat");
});
it("accepts a truncated synthetic body only when it matches the resumed frame", () => {
  const m = manifest("first"),
    rows = vector(m);
  const fragment = pick(member(rows, 0), "stream-bytes");
  const truncated = `${Buffer.from(String(fragment.base64), "base64").toString()}nt\ndata: {"seq":2,"conversationId":"w1/`;
  fragment.base64 = Buffer.from(truncated).toString("base64");
  expect(run(m, rows).code).toBe(0);
  fragment.base64 = Buffer.from(`${truncated}SECRET`).toString("base64");
  expect(run(m, rows).code).toBe(2);
});
it("bounds linger on a contiguous failed terminal even without consumption", () => {
  const m = manifest("first"),
    rows = vector(m),
    group = member(rows, 1);
  const frame = pick(
    group.filter((r) => r.ms === 4700),
    "stream-bytes",
  );
  frame.base64 = Buffer.from(
    Buffer.from(String(frame.base64), "base64")
      .toString()
      .replace("run_finished", "run_failed")
      .replace('"reason":"completed","consumedUpToSeq":1', '"reason":"failed"'),
  ).toString("base64");
  pick(group, "result").outcome = "failed";
  expect(run(m, rows).code).toBe(1);
  pick(group, "connection-end").ms = 59000;
  pick(
    rows.filter((r) => r.socket === "sse0000021"),
    "close",
  ).ms = 59001;
  expect(run(m, order(rows)).data.invalid).toContain("linger");
});
it("rejects an unverified data suffix on a final first connection", () => {
  const m = manifest("first"),
    rows = vector(m);
  rows.push({
    ...pick(member(rows, 1), "stream-bytes"),
    ms: 4700,
    base64: Buffer.from("id: 5\nevent: event\ndata: SECRET").toString("base64"),
  });
  const report = run(m, order(rows));
  expect(report.code).toBe(2);
  expect(report.output).not.toContain("SECRET");
});

function fragments(rows: Row[], n = 1) {
  const bytes = member(rows, n).filter((r) => r.kind === "stream-bytes");
  const first = bytes[0],
    last = bytes[1];
  if (!first || !last) throw Error("Missing fragments");
  const body = bytes.map((r) => Buffer.from(String(r.base64), "base64").toString()).join("");
  return {
    first,
    last,
    body,
    write(text: string, split = 17) {
      first.base64 = Buffer.from(text.slice(0, split)).toString("base64");
      last.base64 = Buffer.from(text.slice(split)).toString("base64");
    },
  };
}
it("R1 preserves client-proven wrong answers without a result", () => {
  const m = manifest("first"),
    rows = vector(m);
  const f = fragments(rows);
  f.write(f.body.replace("AB-000002-1".padEnd(160, "x"), "AB-000003-1".padEnd(160, "x")));
  const rest = order(rows.filter((r) => r !== pick(member(rows, 1), "result")));
  const report = run(m, rest);
  expect(report.code).toBe(2);
  expect(report.data.stops).toEqual(expect.arrayContaining(["chat", "integrity"]));
  expect(report.data.foreground.failed).toBe(1);
  expect(report.data.items[1].clientRun).toBe("run1");
  const other = rest.filter((r) => r !== pick(member(rows, 1), "ack202"));
  expect(run(m, other).data.stops).not.toContain("integrity");
});
it.each([17, -1])("R2 checks first-fragment admission for split %i", (split) => {
  const m = manifest("first"),
    rows = vector(m),
    f = fragments(rows);
  f.write(f.body, split === -1 ? f.body.indexOf("\n\n") + 1 : split);
  f.first.ms = -1;
  expect(run(m, order(rows)).code).toBe(2);
  f.first.ms = 0;
  rows.splice(rows.indexOf(f.first), 1);
  rows.splice(rows.indexOf(pick(member(rows, 1), "admission")) + 1, 0, f.first);
  const after = run(m, order(rows));
  expect(after.code).toBe(0);
  expect(after.data.items[1].receipt).toBe(4700);
  expect(after.data.items[1].frames[0].startSeq).toBe(f.first.seq);
});
it("R2 accepts early heartbeats but rejects the following fresh frame in the same fragment", () => {
  const m = manifest("first"),
    rows = vector(m),
    f = fragments(rows);
  f.first.ms = -1;
  const hb = ": heartbeat\n\n";
  f.write(hb + f.body, hb.length);
  expect(run(m, order(rows)).code).toBe(0);
  f.write(hb + f.body, hb.length + 1);
  expect(run(m, rows).code).toBe(2);
});
it("R3 reserves client-correlated identities when backend reconciliation is missing", () => {
  const m = small(),
    rows = vector(m);
  const e = pick(rows, "effect").effect as import("../../src/runtime-ab/occurrence.ts").Effect;
  if (!e.consumer) throw Error();
  e.owningRunId = e.taskRunLink.owningRunId = e.consumer.runId = "run0";
  e.consumer.outcome = "aborted";
  const rest = order(rows.filter((r) => r !== pick(rows, "result")));
  const report = run(m, rest);
  expect(report.code).toBe(2);
  expect(report.data.scheduled).toMatchObject({ unknown: 1, failed: 0 });
  expect(report.data.stops).not.toContain("scheduled");
  expect(report.data.scheduled.disputes[0]).toMatchObject({
    index: 0,
    reasons: ["foreground-run"],
  });
  e.settlement = "failed";
  expect(run(m, rest).data.stops).toContain("scheduled");
});
it("R3 does not reserve a run on transient noise alone", () => {
  const m = small(),
    rows = vector(m);
  const e = pick(rows, "effect").effect as import("../../src/runtime-ab/occurrence.ts").Effect;
  if (!e.consumer) throw Error();
  e.consumer.outcome = "aborted";
  rows.push({
    ...pick(rows, "stream-bytes"),
    ms: 100,
    base64: Buffer.from(
      `event: delta\ndata: {"runId":"${e.consumer.runId}","step":1,"offset":0,"delta":"text","text":"A"}\n\n`,
    ).toString("base64"),
  });
  const report = run(m, order(rows));
  expect(report.code).toBe(2);
  expect(report.data.stops).toEqual(["scheduled"]);
});
it.each([{ account: "member3" }, { pool: "sse" }, { replica: "other" }])(
  "R4 excludes a mismatched close %j from release proof",
  (patch) => {
    const m = manifest("first"),
      rows = vector(m);
    const held = rows.filter(
      (r) => r !== pick(rows, "ack202") && r !== pick(rows, "footer", "transport"),
    );
    const close = pick(
      held.filter((r) => r.socket === "post0"),
      "close",
    );
    const a = pick(rows, "admission");
    held.push({ ...a, ms: 15000, kind: "cancel" }, { ...a, ms: 15001, kind: "cancel-ack" });
    close.ms = 17001;
    expect(run(m, order(held)).data.stops).toContain("release");
    Object.assign(close, patch);
    const report = run(m, held);
    expect(report.code).toBe(2);
    expect(report.data.stops).toEqual(["chat"]);
    expect(report.data.foreground.timedOut).toBe(1);
  },
);
it("R5 withholds negative gate conclusions after lost client evidence", () => {
  const m = manifest(),
    rows = vector(m);
  const report = run(
    m,
    rows.filter((r) => r !== pick(rows, "ack202")),
  );
  expect(report.code).toBe(2);
  expect(report.data.sessions.locked).toBe(0);
  expect(report.data.pairs[0]).toMatchObject({
    status: "unknown",
    premature: 0,
    lockedTurns: 0,
    omissions: 0,
  });
  expect(report.data.invalid).not.toContain("paired-admission");
  expect(report.data.stops).not.toContain("chat");
  expect(report.data.pairs[0].rawGate.premature).toBe(1);
});
it("R5 keeps an earlier unlock but cannot infer omission from a lost admission", () => {
  const m = manifest(),
    rows = vector(m);
  const lost = rows.find((r) => r.kind === "admission" && r.turn === 2);
  const report = run(
    m,
    rows.filter((r) => r !== lost),
  );
  expect(report.data.pairs[0].first.firstVerifiedMs).toBe(4900);
  expect(report.data.pairs[0].omissions).toBe(0);
  expect(report.data.send.omissions).toBe(0);
});
it("R6 allows exact replay and rejects a new post-terminal model step", () => {
  const m = manifest("first"),
    rows = vector(m),
    f = fragments(rows);
  const call = f.body.split("\n\n")[1];
  if (!call) throw Error();
  f.write(`${f.body + call}\n\n`);
  expect(run(m, rows).code).toBe(0);
  f.write(`${f.body + call.replace("id: 2", "id: 5").replace('"seq":2', '"seq":5')}\n\n`);
  expect(run(m, rows).code).toBe(2);
});
it("R2 carries a proven interrupted user prefix across a reconnect", () => {
  const m = manifest("first"),
    rows = vector(m);
  const group = member(rows, 0),
    partial = pick(group, "stream-bytes");
  const text = Buffer.from(String(partial.base64), "base64").toString();
  partial.base64 = Buffer.from(text.slice(0, text.indexOf("\n\n"))).toString("base64");
  pick(
    group.filter((r) => r.attempt === 2),
    "connection-open",
  ).after = 0;
  expect(run(m, rows).code).toBe(0);
  partial.ms = -1;
  expect(run(m, order(rows)).code).toBe(2);
});
it("R5 keeps proven prefix violations but separates rejected sends from omissions", () => {
  const m = manifest(),
    rows = vector(m);
  const second = pick(
    rows.filter((r) => r.turn === 2),
    "admission",
  );
  const acquire = pick(
    rows.filter((r) => r.socket === second.socket),
    "acquire",
  );
  second.ms = acquire.ms = 4899;
  const report = run(
    m,
    order(rows).filter((r) => r !== pick(rows, "footer", "client")),
  );
  expect(report.data.pairs[0].premature).toBe(1);
  expect(report.data.send.omissions).toBe(0);
  expect(report.data.send.rejected).toBe(1);
  expect(report.data.stops).not.toContain("chat");
});
it("R6 rejects duplicate fresh calls while allowing out-of-order durable replay", () => {
  const m = manifest("first"),
    rows = vector(m),
    f = fragments(rows);
  const [user, call, answer, terminal] = f.body.split("\n\n");
  if (!user || !call || !answer || !terminal) throw Error();
  f.write([terminal, call, user, answer, call, ""].join("\n\n"));
  expect(run(m, rows).code).toBe(0);
  const next = (s: string, n: number) =>
    s.replace(/^id: \d/, `id: ${n}`).replace(/"seq":\d/, `"seq":${n}`);
  f.write([user, call, next(call, 3), next(answer, 4), next(terminal, 5), ""].join("\n\n"));
  expect(run(m, rows).code).toBe(2);
});
it("R1 excludes unconsumed text even if a successful result names the same run", () => {
  const m = manifest("first"),
    rows = vector(m),
    f = fragments(rows);
  f.write(
    f.body
      .replace("AB-000002-1".padEnd(160, "x"), "AB-000003-1".padEnd(160, "x"))
      .replace('"absorbedUpToSeq":1', '"absorbedUpToSeq":3'),
  );
  const report = run(m, rows);
  expect(report.data.stops).not.toContain("integrity");
});
it("R5 reports a proven locked attempt consistently at both levels", () => {
  const m = manifest(),
    rows = vector(m);
  const report = run(m, order(rows.filter((r) => r !== pick(rows, "ack202"))));
  expect(report.data.sessions.locked).toBe(1);
  expect(report.data.foreground.locked).toBe(1);
  expect(report.data.pairs[0].premature).toBe(1);
});
it("R2 accepts an exact prior-turn replay split across the next admission", () => {
  const m = manifest(),
    rows = vector(m);
  const bytes = rows.filter(
    (r) => r.conversation === "w1/paired/000002" && r.kind === "stream-bytes",
  );
  const body = bytes
    .filter((r) => r.turn === 1)
    .map((r) => Buffer.from(String(r.base64), "base64").toString())
    .join("");
  const replay = `${body.split("\n\n")[0]}\n\n`;
  const second = pick(
    bytes.filter((r) => r.turn === 2),
    "stream-bytes",
  );
  rows.push({ ...second, ms: 4910, base64: Buffer.from(replay.slice(0, 10)).toString("base64") });
  second.base64 = Buffer.from(
    replay.slice(10) + Buffer.from(String(second.base64), "base64").toString(),
  ).toString("base64");
  expect(run(m, order(rows)).code).toBe(0);
});

// Keep the same durable history while varying physical arrival order and chunking.
it.each([false, true])("C1 checks known IDs across gaps, reversed=%s", (reverse) => {
  const m = manifest("first");
  for (const id of [2, 5, 6, 9]) {
    const rows = vector(m),
      f = fragments(rows);
    const call = f.body.split("\n\n")[1];
    if (!call) throw Error();
    const extra = `${call.replace("id: 2", `id: ${id}`).replace('"seq":2', `"seq":${id}`)}\n\n`;
    f.write(reverse ? extra + f.body : f.body + extra);
    const report = run(m, rows);
    expect(report.code).toBe(id === 2 ? 0 : 2);
    expect(report.data.stops).toEqual([]);
    if (id !== 2) {
      expect(report.data.invalid).toContain("wire-lifecycle");
      expect(report.data.items[1].useful).toBeNull();
    }
  }
});
function corruptAfterTerminal(rows: Row[], runId: string, split: boolean, reverse: boolean) {
  const result = pick(
    rows.filter((r) => r.run === runId),
    "result",
  );
  const group = rows.filter((r) => r.conversation === result.conversation);
  pick(group, "ack202").ms = 4600;
  const chunks = group.filter((r) => r.kind === "stream-bytes");
  const last = chunks.at(-1);
  if (!last) throw Error();
  const body = chunks.map((r) => Buffer.from(String(r.base64), "base64").toString()).join("");
  const frames = body.trimEnd().split("\n\n");
  const ordered = reverse ? frames.reverse() : frames;
  const prefix = `${ordered.join("\n\n")}\n\n`;
  const suffix = "bad\n\n";
  const rest = rows.filter((r) => r !== result && !chunks.includes(r));
  const event = (text: string) => ({ ...last, base64: Buffer.from(text).toString("base64") });
  rest.push(event(prefix + (split ? "" : suffix)));
  if (split) rest.push(event(suffix));
  return order(rest);
}
it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])("C2 retains bound evidence with split=%s reversed=%s", (split, reverse) => {
  const m = manifest("first"),
    rows = vector(m),
    f = fragments(rows);
  f.write(f.body.replace("AB-000002-1".padEnd(160, "x"), "AB-000003-1".padEnd(160, "x")));
  const report = run(m, corruptAfterTerminal(rows, "run1", split, reverse));
  expect(report.code).toBe(2);
  expect(report.data.invalid).toContain("wire");
  expect(report.data.stops).toEqual(["integrity", "chat"]);
  expect(report.data.foreground.failed).toBe(1);
  expect(report.data.items[1]).toMatchObject({ receipt: 4700, clientRun: "run1" });
  const b = small(),
    ledger = corruptAfterTerminal(vector(b), "run0", split, reverse);
  const e = pick(ledger, "effect").effect as import("../../src/runtime-ab/occurrence.ts").Effect;
  if (!e.consumer) throw Error();
  e.owningRunId = e.taskRunLink.owningRunId = e.consumer.runId = "run0";
  e.consumer.outcome = "aborted";
  const disputed = run(b, ledger);
  expect(disputed.data.scheduled).toMatchObject({ unknown: 1, failed: 0 });
  expect(disputed.data.stops).toEqual([]);
  e.settlement = "failed";
  expect(run(b, ledger).data.stops).toEqual(["scheduled"]);
});
it.each([null, 16000, 17002])("C3 attributes close only before reuse at %s", (reuse) => {
  const m = manifest("first"),
    rows = vector(m);
  const held = rows.filter(
    (r) => r !== pick(rows, "ack202") && r !== pick(rows, "footer", "transport"),
  );
  const post = held.filter((r) => r.socket === "post0"),
    a = pick(post, "admission");
  pick(post, "close").ms = 17001;
  held.push({ ...a, kind: "cancel", ms: 15000 }, { ...a, kind: "cancel-ack", ms: 15001 });
  if (reuse !== null) held.push({ ...pick(post, "acquire"), ms: reuse });
  const report = run(m, order(held));
  expect(report.code).toBe(2);
  if (reuse !== null) expect(report.data.invalid).toContain("transport");
  expect(report.data.foreground.timedOut).toBe(1);
  expect(report.data.stops).toEqual(reuse === 16000 ? ["chat"] : ["release", "chat"]);
});
it.each([0, 1])("C4 excludes post-gap rows despite sequence regression by %i", (offset) => {
  const m = manifest(),
    rows = vector(m),
    ack = pick(rows, "ack202");
  const previous = rows
    .slice(0, rows.indexOf(ack))
    .filter((r) => r.producer === "client")
    .at(-1);
  const second = pick(
    rows.filter((r) => r.turn === 2),
    "admission",
  );
  second.seq = Number(previous?.seq) - offset;
  const report = run(
    m,
    rows.filter((r) => r !== ack),
  );
  expect(report.code).toBe(2);
  expect(report.data.invalid).toContain("coverage:client");
  expect(report.data.invalid).not.toContain("paired-admission");
  expect(report.data.pairs[0]).toMatchObject({
    status: "unknown",
    premature: 0,
    omissions: 0,
    lockedTurns: 0,
  });
});
function pressure(rows: Row[]) {
  const depth = rows.filter((r) => r.kind === "depth");
  for (const [i, r] of depth.entries()) r.outstanding = i < 4 ? i * 5 : 0;
  const last = depth.at(-1);
  if (!last) throw Error();
  last.outstanding = 1;
  return depth;
}
it.each([90000, 120000])("C5 isolates contradictory depth at %i in either order", (ms) => {
  const m = manifest("first");
  for (const offset of [0, 1]) {
    const rows = vector(m),
      depth = pressure(rows);
    const row = pick(
      depth.filter((r) => r.ms === ms),
      "depth",
    );
    rows.splice(rows.indexOf(row) + offset, 0, { ...row, outstanding: ms === 90000 ? 10 : 0 });
    const report = run(m, order(rows));
    expect(report.code).toBe(2);
    expect(report.data.invalid).toContain("depth");
    expect(report.data.depth).toHaveLength(6);
    expect(report.data.stops).toEqual(ms === 90000 ? ["backlog"] : ["growth"]);
  }
});
it("retains all three independent stops across exit precedence", () => {
  const m = small(),
    rows = vector(m);
  expect(run(m, rows).code).toBe(0);
  pressure(rows);
  Object.assign(pick(rows, "effect").effect as object, { settlement: "failed" });
  for (const loss of [false, true]) {
    const report = run(m, loss ? rows.filter((r) => r !== pick(rows, "footer", "provider")) : rows);
    expect(report.code).toBe(loss ? 2 : 1);
    expect(report.data.stops).toEqual(["scheduled", "growth", "backlog"]);
    expect(report.data.scheduled).toMatchObject({ planned: 12, failed: 1 });
    if (loss) expect(report.data.invalid).toEqual(["coverage:provider"]);
  }
});
it.each(["\n", "\r\n"])("C2 preserves a terminal delimiter split at %j", (eol) => {
  const m = manifest("first"),
    rows = vector(m),
    f = fragments(rows);
  const group = member(rows, 1);
  pick(group, "ack202").ms = 4600;
  const body = f.body
    .replace("AB-000002-1".padEnd(160, "x"), "AB-000003-1".padEnd(160, "x"))
    .replaceAll("\n", eol);
  for (const split of [body.length - 1, body.length - eol.length, body.length - 2 * eol.length]) {
    f.write(`${body}bad\n\n`, split);
    const report = run(m, order(rows.filter((r) => r !== pick(group, "result"))));
    expect(report.data.items[1]).toMatchObject({ receipt: 4700, clientRun: "run1" });
    expect(report.data.stops).toEqual(["integrity", "chat"]);
  }
});
it.each([0, 1])("C3 respects tied release and acquisition order %i", (offset) => {
  const m = manifest("first"),
    rows = vector(m);
  const held = rows.filter(
    (r) => r !== pick(rows, "ack202") && r !== pick(rows, "footer", "transport"),
  );
  const post = held.filter((r) => r.socket === "post0"),
    a = pick(post, "admission"),
    close = pick(post, "close");
  held.push({ ...a, kind: "cancel", ms: 15000 });
  close.ms = 17001;
  held.splice(held.indexOf(close) + offset, 0, { ...pick(post, "acquire"), ms: 17001 });
  const report = run(m, order(held));
  expect(report.data.stops).toEqual(offset ? ["release", "chat"] : ["chat"]);
});
it("C5 retains earlier growth and leaves a disputed drain unresolved", () => {
  const m = small(),
    rows = vector(m),
    depth = pressure(rows);
  const last = depth.at(-1);
  if (!last) throw Error();
  rows.push({ ...last, outstanding: 0 }, { ...last });
  const report = run(m, order(rows));
  expect(report.code).toBe(2);
  expect(report.data.drain).toBeNull();
  expect(report.data.stops).toEqual(["growth"]);
});
it("C1 never fills a gap to apply a terminal", () => {
  const m = manifest("first"),
    rows = vector(m),
    f = fragments(rows);
  f.write(f.body.replace("id: 4", "id: 6").replace('"seq":4', '"seq":6'));
  const report = run(m, rows);
  expect(report.data.invalid).not.toContain("wire-lifecycle");
  expect(report.data.items[1]).toMatchObject({
    outcome: "success",
    receipt: 4700,
    verifiedMs: null,
    gaps: 1,
    clientRun: null,
  });
});

// Keep producer sequence and timestamps fixed. Only physical file order changes.
function tiedOrders(rows: Row[], left: Row, right: Row) {
  order(rows);
  expect(left.producer).toBe(right.producer);
  expect(left.ms).toBe(right.ms);
  left.seq = right.seq = Math.min(Number(left.seq), Number(right.seq));
  return [rows, rows.map((r) => (r === left ? right : r === right ? left : r))];
}

it("C3 withholds release for tied reuse and close in either order", () => {
  const m = manifest("first"),
    rows = vector(m);
  const held = rows.filter(
    (r) => r !== pick(rows, "ack202") && r !== pick(rows, "footer", "transport"),
  );
  const post = held.filter((r) => r.socket === "post0"),
    close = pick(post, "close");
  close.ms = 17001;
  const reuse = { ...pick(post, "acquire"), ms: close.ms };
  held.push({ ...pick(post, "admission"), kind: "cancel", ms: 15000 }, reuse);
  let reasons: string[] | undefined;
  for (const permutation of tiedOrders(held, close, reuse)) {
    const report = run(m, permutation);
    reasons ??= report.data.invalid;
    expect(report.data.invalid).toEqual(reasons);
    expect(report.code).toBe(2);
    expect(report.data.invalid).toContain("transport");
    expect(report.data.foreground.timedOut).toBe(1);
    expect(report.data.stops).toEqual(["chat"]);
  }
});

it.each([false, true])(
  "C4 excludes both sides of a client tie with independent failure=%s",
  (failed) => {
    const m = manifest(),
      rows = vector(m);
    const ack = pick(rows, "ack202"),
      second = pick(
        rows.filter((r) => r.turn === 2),
        "admission",
      );
    second.ms = ack.ms;
    pick(
      rows.filter((r) => r.socket === second.socket),
      "acquire",
    ).ms = ack.ms;
    rows.splice(rows.indexOf(second), 1);
    rows.splice(rows.indexOf(ack) + 1, 0, second);
    if (failed)
      pick(
        rows.filter((r) => r.run === "run1"),
        "result",
      ).outcome = "failed";
    let reasons: string[] | undefined;
    for (const permutation of tiedOrders(rows, ack, second)) {
      const report = run(m, permutation);
      reasons ??= report.data.invalid;
      expect(report.data.invalid).toEqual(reasons);
      expect(report.code).toBe(2);
      expect(report.data.invalid).toContain("coverage:client");
      expect(report.data.invalid).not.toContain("paired-admission");
      expect(report.data.pairs[0]).toMatchObject({
        first: null,
        eligibleMs: null,
        status: "unknown",
        premature: 0,
        omissions: 0,
        lockedTurns: 0,
      });
      expect(report.data.pairs[0].rawGate).toBeDefined();
      expect(report.data.items[0].receipt).toBe(4700);
      expect(report.data.send.omissions).toBe(0);
      expect(report.data.stops).toEqual(failed ? ["chat"] : []);
    }
  },
);

it.each([false, true])(
  "rejects conflicting model input regardless of order (reversed=%s)",
  (reverse) => {
    const m = small(),
      rows = vector(m);
    const effect = pick(rows, "effect")
      .effect as import("../../src/runtime-ab/occurrence.ts").Effect;
    if (!effect.consumer) throw Error();
    effect.owningRunId = effect.taskRunLink.owningRunId = null;
    const clean = run(m, rows);
    expect(clean.code).toBe(0);
    expect(clean.data.assessment.items[0]).toMatchObject({
      consumed: true,
      absorbed: true,
      useful: true,
    });
    effect.consumer.modelInput.push({ seq: 1, marker: "AB-S02" });
    if (reverse) effect.consumer.modelInput.reverse();
    for (const outcome of ["success", "aborted"] as const) {
      effect.consumer.outcome = outcome;
      const conflict = run(m, rows);
      expect(conflict.code).toBe(2);
      expect(conflict.data.assessment.unassigned).toEqual([{ index: 0, reason: "input-conflict" }]);
      expect(conflict.data.assessment.items[0]).toMatchObject({
        consumed: false,
        absorbed: false,
        useful: null,
      });
      expect(conflict.data.scheduled).toMatchObject({ failed: 0, unknown: 1, successful: 11 });
      expect(conflict.data.stops).toEqual([]);
    }
    effect.settlement = "failed";
    const failed = run(m, rows);
    expect(failed.code).toBe(2);
    expect(failed.data.stops).toEqual(["scheduled"]);
    expect(failed.data.scheduled.failed).toBe(1);
  },
);

it("accepts readiness before replay application in the same millisecond", () => {
  const m = manifest("first"),
    rows = vector(m);
  const response = member(rows, 0).filter((r) => r.attempt === 2);
  pick(response, "connection-open").ms = 4700;
  pick(response, "stream-bytes").ms = 4700;
  const report = run(m, order(rows));
  expect(report.code).toBe(0);
  expect(report.data.items[0]).toMatchObject({ receipt: 4700, verifiedMs: 4900, replays: 1 });
});
it("rejects a reconnect ordered after application in the same millisecond", () => {
  const m = manifest("first"),
    rows = vector(m);
  const group = member(rows, 1),
    end = pick(group, "connection-end");
  end.ms = 4700;
  const connection = "another";
  const socket = pick(
    rows.filter((r) => r.socket === end.connection),
    "acquire",
  );
  rows.push(
    { ...socket, ms: 4700, socket: connection },
    { ...socket, ms: 4702, socket: connection, kind: "close" },
    { ...end, kind: "connection-open", connection, attempt: 2, after: 4 },
    { ...end, ms: 4701, connection, attempt: 2 },
  );
  const report = run(m, order(rows));
  expect(report.code).toBe(2);
  expect(report.data.invalid).toEqual(["open-horizon"]);
  expect(report.data.stops).toEqual([]);
});
it.each(["leading", "middle", "trailing"])(
  "retains independent stops around a %s oversized line",
  (position) => {
    const m = small(),
      rows = vector(m);
    pressure(rows);
    Object.assign(pick(rows, "effect").effect as object, { settlement: "failed" });
    const lines = rows.map((row) => JSON.stringify(row));
    const oversized = "SECRET".padEnd(262145, "x");
    lines.splice(
      position === "leading"
        ? 0
        : position === "trailing"
          ? lines.length
          : Math.floor(lines.length / 2),
      0,
      oversized,
    );
    const report = run(m, rows, undefined, lines.join("\n"));
    expect(report.code).toBe(2);
    expect(report.data.invalid).toContain("input");
    expect(report.data.stops).toEqual(["scheduled", "growth", "backlog"]);
    expect(report.data.scheduled).toMatchObject({ planned: 12, failed: 1 });
    expect(report.output).not.toContain("SECRET");
  },
);
it("uses the gap repair position when a terminal predates readiness", () => {
  const m = manifest("first"),
    rows = vector(m),
    group = member(rows, 0);
  const first = pick(group, "stream-bytes");
  const replacement = group.filter((r) => r.attempt === 2);
  const frames = replacement
    .filter((r) => r.kind === "stream-bytes")
    .map((r) => Buffer.from(String(r.base64), "base64").toString())
    .join("")
    .split("\n\n");
  first.base64 = Buffer.from(`${frames[0]}\n\n${frames[3]}\n\n`).toString("base64");
  first.ms = 4699;
  pick(group, "connection-end").ms = 4699;
  for (const r of rows)
    if (
      (r.socket === "sse0000011" && r.kind === "close") ||
      (r.socket === "sse0000012" && r.kind === "acquire")
    )
      r.ms = 4699;
  pick(replacement, "connection-open").ms = 4700;
  pick(replacement, "stream-bytes").ms = 4700;
  const report = run(m, order(rows));
  expect(report.code).toBe(0);
  expect(report.data.items[0]).toMatchObject({ receipt: 4699, verifiedMs: 4900, replays: 2 });
});
it("enforces the line byte limit even for otherwise valid JSON", () => {
  const m = manifest("first"),
    rows = vector(m);
  const lines = rows.map((r) => JSON.stringify(r));
  const first = lines.shift();
  if (!first) throw Error();
  const body = lines.join("\n");
  const atLimit = first.padEnd(262144);
  expect(run(m, rows, undefined, `${atLimit}\n${body}`).code).toBe(0);
  const report = run(m, rows, undefined, `${atLimit} \n${body}`);
  expect(report.code).toBe(2);
  expect(report.data.invalid).toContain("input");
  expect(report.data.coverage.every((s: { complete: boolean }) => !s.complete)).toBe(true);
});

it.each([
  ["aborted", "none"],
  ["failed", "foreign"],
  ["success", "duplicate"],
  ["success", "foreign"],
  ["success", "wrong"],
  ["aborted", "duplicate"],
  ["success", "mixed"],
  ["success", "single"],
] as const)(
  "keeps only independently bound stops under conflicting input (%s, %s)",
  (outcome, answerKind) => {
    for (const binding of [
      "owned",
      "ownerless",
      "foreground",
      "shared",
      "wrong-run",
      "stale-link",
    ]) {
      const m = small(),
        rows = vector(m);
      const e = pick(rows, "effect").effect as import("../../src/runtime-ab/occurrence.ts").Effect;
      const c = e.consumer,
        a = e.answers[0];
      if (!c || !a) throw Error();
      if (binding === "ownerless") e.owningRunId = e.taskRunLink.owningRunId = null;
      if (binding === "foreground") e.owningRunId = e.taskRunLink.owningRunId = c.runId = "run0";
      if (binding === "shared") c.executionId = a.executionId = "exec02";
      if (binding === "wrong-run") c.runId = "other";
      if (binding === "stale-link") e.taskRunLink.taskRunId = "stale";
      c.outcome = outcome;
      if (answerKind === "none") e.answers = [];
      if (answerKind === "wrong") a.text = "AB-S02".padEnd(160, "x");
      if (answerKind === "duplicate" || answerKind === "mixed") e.answers.push({ ...a });
      if (answerKind === "foreign" || answerKind === "mixed")
        e.answers.push(
          { ...a, executionId: "foreign", text: "AB-S02".padEnd(160, "x") },
          { ...a, conversationId: "foreign", text: "AB-S02".padEnd(160, "x") },
        );
      const upstreamFailure = binding === "owned" && outcome !== "success";
      const incorrectAnswer = binding === "owned" && answerKind === "wrong";
      const duplicate =
        binding === "owned" && (answerKind === "duplicate" || answerKind === "mixed");
      const integrity = incorrectAnswer || duplicate;
      const failed = upstreamFailure || integrity;
      const stops = integrity ? ["integrity", "scheduled"] : failed ? ["scheduled"] : [];
      if (binding === "owned" && answerKind !== "mixed" && answerKind !== "foreign") {
        const control = run(m, rows);
        expect(control.code).toBe(failed ? 1 : 0);
        expect(control.data.stops).toEqual(stops);
      }
      c.modelInput.push({ seq: 1, marker: "AB-S02" });
      for (const reverse of [false, true]) {
        if (reverse) {
          c.modelInput.reverse();
          e.answers.reverse();
        }
        const result = run(m, rows);
        const label = [binding, outcome, answerKind, reverse].join("/");
        expect(result.code, label).toBe(2);
        const reason =
          binding === "wrong-run"
            ? "consumer-mismatch"
            : binding === "stale-link"
              ? "task-run-mismatch"
              : "input-conflict";
        expect(result.data.assessment.unassigned, label).toEqual([{ index: 0, reason }]);
        if (binding === "foreground")
          expect(result.data.scheduled.disputes, label).toEqual([
            { index: 0, trackerSeq: pick(rows, "effect").seq, reasons: ["foreground-run"] },
          ]);
        expect(result.data.assessment.items[0], label).toMatchObject({
          joined: false,
          effectIndices: [],
          consumed: false,
          absorbed: false,
          upstreamFailure,
          incorrectAnswer,
          useful: failed ? false : null,
        });
        expect(result.data.assessment.counts.duplicates, label).toBe(Number(duplicate));
        expect(result.data.scheduled, label).toMatchObject({
          failed: Number(failed),
          unknown: Number(!failed),
          successful: 11,
        });
        expect(result.data.stops, label).toEqual(stops);
      }
    }
  },
);

it.each([
  ["distinct", 1],
  ["same", 0],
  ["same-double", 1],
  ["distinct-double", 3],
  ["shared", 0],
  ["ownerless", 0],
  ["foreign", 0],
  ["no-answer", 0],
  ["mixed", 1],
  ["abort", 0],
  ["wrong", 0],
  ["settlement", 0],
] as const)("counts bound tracker executions across rows (%s)", (kind, duplicates) => {
  for (const bothPartial of [false, true]) {
    for (const reverse of [false, true]) {
      const m = small(),
        rows = vector(m);
      const first = pick(rows, "effect"),
        second = structuredClone(first);
      type Effect = import("../../src/runtime-ab/occurrence.ts").Effect;
      const a = first.effect as Effect,
        b = second.effect as Effect;
      const answer = b.answers[0];
      if (!a.consumer || !b.consumer || !answer) throw Error();
      if (kind !== "same" && kind !== "same-double" && kind !== "wrong")
        b.consumer.executionId = answer.executionId = kind === "shared" ? "exec02" : "exec01b";
      if (kind === "ownerless") b.owningRunId = b.taskRunLink.owningRunId = null;
      if (kind === "foreign") answer.executionId = "foreign";
      if (kind === "wrong") answer.text = "AB-S02".padEnd(160, "x");
      if (kind === "abort") b.consumer.outcome = "aborted";
      if (kind === "settlement") b.settlement = "failed";
      if (kind === "no-answer" || kind === "abort" || kind === "settlement") b.answers = [];
      if (kind.endsWith("-double")) {
        a.answers.push(...structuredClone(a.answers));
        b.answers.push({ ...answer });
      }
      rows.splice(rows.indexOf(first) + Number(!reverse), 0, second);
      order(rows);
      if (!bothPartial && (kind === "distinct" || kind === "same" || kind === "distinct-double")) {
        const clean = run(m, rows);
        expect(clean.code).toBe(1);
        expect(clean.data.assessment.counts.duplicates).toBe(kind === "distinct-double" ? 3 : 1);
      }
      if (bothPartial) a.consumer.modelInput.push({ seq: 1, marker: "AB-S02" });
      if (kind === "mixed") b.answers.push({ ...answer, executionId: "foreign" });
      else b.consumer.modelInput.push({ seq: 1, marker: "AB-S02" });
      const result = run(m, rows);
      const label = [kind, bothPartial, reverse].join("/");
      const integrity = duplicates > 0 || kind === "wrong";
      const upstreamFailure = kind === "abort" || kind === "settlement";
      const failed = integrity || upstreamFailure;
      expect(result.code, label).toBe(2);
      expect(result.data.assessment.counts.duplicates, label).toBe(duplicates);
      expect(result.data.assessment.items[0], label).toMatchObject({
        effectIndices: bothPartial ? [] : [Number(reverse)],
        useful: failed ? false : bothPartial ? null : true,
        upstreamFailure,
        incorrectAnswer: kind === "wrong",
      });
      expect(
        result.data.assessment.unassigned.map((r: { index: number }) => r.index),
        label,
      ).toEqual(bothPartial ? [0, 1] : [Number(!reverse)]);
      expect(result.data.scheduled, label).toMatchObject({
        failed: Number(failed),
        unknown: Number(!failed && bothPartial),
        successful: failed || bothPartial ? 11 : 12,
      });
      expect(result.data.stops, label).toEqual(
        integrity ? ["integrity", "scheduled"] : failed ? ["scheduled"] : [],
      );
    }
  }
});

it.each([false, true])(
  "isolates a shared execution from other partial observations (reverse=%s)",
  (reverse) => {
    const m = small(),
      rows = vector(m);
    const first = pick(rows, "effect");
    const observations = ["exec01", "exec01b", "exec01b", "exec01c", "exec02"].map((id, index) => {
      const row = structuredClone(first);
      const e = row.effect as import("../../src/runtime-ab/occurrence.ts").Effect;
      const answer = e.answers[0];
      if (!e.consumer || !answer) throw Error();
      e.consumer.executionId = answer.executionId = id;
      e.consumer.modelInput.push({ seq: 1, marker: "AB-S02" });
      if (index === 1) e.answers.push({ ...answer });
      if (index === 2) e.consumer.outcome = "aborted";
      if (id === "exec02") answer.text = "AB-S02".padEnd(160, "x");
      return row;
    });
    rows.splice(rows.indexOf(first), 1, ...(reverse ? observations.reverse() : observations));
    const result = run(m, order(rows));
    expect(result.code).toBe(2);
    expect(result.data.assessment.counts.duplicates).toBe(3);
    expect(result.data.assessment.items[0]).toMatchObject({
      upstreamFailure: true,
      incorrectAnswer: false,
      useful: false,
      joined: false,
    });
    expect(result.data.scheduled).toMatchObject({ failed: 1, successful: 11, unknown: 0 });
    expect(result.data.stops).toEqual(["integrity", "scheduled"]);
  },
);
