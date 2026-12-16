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
  expect(run(m, order(unsent)).data.send.omissions).toBe(5);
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
  expect(run(m, order(rows)).data.invalid).toContain("paired-admission");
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
  expect(counts[0] + counts[1]).toBe(22680);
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
