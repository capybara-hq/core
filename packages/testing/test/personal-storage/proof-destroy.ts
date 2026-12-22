import { z } from "zod";
import { encodeTrace, projectTrace, TraceReceiver } from "./proof-report.ts";
import { hasExactCounts, type TraceSlot } from "./proof-schema.ts";

const steps = [
  "confirmed",
  "denied",
  "consumed",
  "catch",
  "destroyEnter",
  "socketDestroy",
  "destroyReturn",
  "getterDisconnect",
  "outcome",
  "settle",
] as const;
type Step = (typeof steps)[number];
type Label = "known" | "pending";
const events = z
  .record(z.enum(steps), z.strictObject({ order: z.int(), ms: z.int().min(0).max(5000) }))
  .refine((e) =>
    steps.every((s, i) => e[s].order === i + 1 && (!i || e[s].ms >= e[steps[i - 1] ?? s].ms)),
  );
function slot<L extends Label>(label: L) {
  const common = { label: z.literal(label), socketClosed: z.boolean(), guardAborted: z.boolean() };
  return z.discriminatedUnion("result", [
    z.strictObject({
      ...common,
      result: z.literal("credential_destroy"),
      events,
      notificationMissingOnly: z.literal(true),
      revisionChanged: z.boolean(),
      refreshPending: z.boolean(),
    }),
    z.strictObject({ ...common, result: z.enum(["incomplete", "competing_cause"]) }),
  ]);
}
const pair = z.strictObject({ known: slot("known"), pending: slot("pending") });
const malformed = { error: "malformed" } as const;
export function projectLocal(data: unknown) {
  try {
    const parsed = pair.safeParse(data);
    if (parsed.success) return parsed.data;
  } catch {}
  return malformed;
}
export function encodeLocal(data: unknown) {
  return JSON.stringify(projectLocal(data));
}
export function readLocal(raw: string) {
  try {
    if (Buffer.byteLength(raw) <= 65536) return projectLocal(JSON.parse(raw));
  } catch {}
  return malformed;
}

// Tokens and raw readings never cross the role boundary. Every transition
// is single-use, including failures within the same clock tick.
export class Witness {
  private label: Label;
  private origin?: number;
  private last = -Infinity;
  private next = 0;
  private marks: Partial<z.infer<typeof events>> = {};
  private op?: object;
  private promise?: object;
  private error?: object;
  private propagated = false;
  private failed?: "incomplete" | "competing_cause";
  private revisionChanged = false;
  private refreshPending = false;
  private closed = false;
  private aborted = false;
  constructor(label: Label) {
    this.label = label;
  }
  cancel(at: number) {
    if (this.origin !== undefined || !Number.isFinite(at)) this.reject();
    this.origin = this.last = at;
  }
  reject() {
    this.failed ??= "incomplete";
  }
  loss(kind?: "close" | "abort") {
    if (kind === "close") this.closed = true;
    if (kind === "abort") this.aborted = true;
    if (!this.marks.outcome) this.failed ??= "competing_cause";
  }
  private record(step: Step, ok: boolean, at: number) {
    if (this.failed) return;
    if (
      !ok ||
      this.origin === undefined ||
      steps[this.next] !== step ||
      !Number.isFinite(at) ||
      at < this.last ||
      at - this.origin >= 5000
    )
      return this.reject();
    this.last = at;
    this.marks[step] = { order: ++this.next, ms: Math.round(at - this.origin) };
  }
  confirm(at: number) {
    this.record("confirmed", true, at);
  }
  start(op: object, promise: object) {
    if (!this.marks.confirmed || this.op) return this.reject();
    this.op = op;
    this.promise = promise;
  }
  deny(op: object, error: object, exact: boolean, at: number) {
    this.record("denied", exact && this.op === op && error instanceof Error, at);
    this.error = error;
  }
  propagate(op: object, error: object) {
    if (!this.marks.denied || op !== this.op || error !== this.error || this.propagated)
      this.reject();
    this.propagated = true;
  }
  consume(op: object, promise: object, error: object, live: boolean, at: number) {
    this.record(
      "consumed",
      live && this.propagated && this.op === op && this.promise === promise && error === this.error,
      at,
    );
  }
  caught(error: object, live: boolean, at: number) {
    this.record("catch", live && error === this.error, at);
  }
  enter(ok: boolean, at: number) {
    this.record("destroyEnter", ok, at);
  }
  socket(ok: boolean, at: number) {
    this.record("socketDestroy", ok, at);
  }
  returned(ok: boolean, at: number) {
    this.record("destroyReturn", ok, at);
  }
  disconnect(ok: boolean, at: number, changed = false, pending = false) {
    this.record("getterDisconnect", ok, at);
    this.revisionChanged = changed;
    this.refreshPending = pending;
  }
  outcome(ok: boolean, at: number) {
    this.record("outcome", ok, at);
  }
  settle(at: number) {
    this.record("settle", true, at);
  }
  report(only: boolean) {
    const common = { label: this.label, socketClosed: this.closed, guardAborted: this.aborted };
    if (this.failed || !only || this.next !== steps.length)
      return { ...common, result: this.failed ?? ("incomplete" as const) };
    return {
      ...common,
      result: "credential_destroy" as const,
      events: structuredClone(this.marks) as z.infer<typeof events>,
      notificationMissingOnly: true,
      revisionChanged: this.revisionChanged,
      refreshPending: this.refreshPending,
    };
  }
}

export function matchesLocal(s: TraceSlot, item: z.infer<typeof pair>[Label]) {
  if (item.result !== "credential_destroy") return false;
  const { terminal: t, trace: r } = s,
    { phases: p, failure: f } = r,
    e = item.events;
  return (
    r.incomplete &&
    // Missing notification evidence cannot excuse conflicting phase counts.
    hasExactCounts(r) &&
    !s.withdrawalLost &&
    r.withdrawalDisconnect === undefined &&
    r.withdrawalConsumedAtDisconnect === undefined &&
    r.withdrawalConfirmed === e.confirmed.ms &&
    !r.proofBroken &&
    f?.phase === "revalidate" &&
    f.reason === "denied" &&
    f.ms === e.denied.ms &&
    f.states.initial === "accepted" &&
    f.states.revalidate === "denied" &&
    p.initial.counts.accepted === 1 &&
    p.initial.counts.committed === 1 &&
    p.refresh.counts.invalidated === 0 &&
    p.revalidate.counts.start === 1 &&
    p.revalidate.counts.denied === 1 &&
    p.revalidate.counts.consumed === 1 &&
    p.revalidate.first?.failed === e.denied.ms &&
    p.revalidate.first.consumed === e.consumed.ms &&
    p.claim.counts.start === 0 &&
    p.handoff.counts.start === 0 &&
    p.reply.counts.start === 0 &&
    r.settlement?.ms === e.settle.ms &&
    p.settle.first?.start === e.settle.ms &&
    p.terminal.first !== undefined &&
    p.terminal.first.start >= e.settle.ms &&
    s.beforeRelease === "connection_lost" &&
    t.reason === "connection_lost" &&
    t.idBound &&
    !t.claimed &&
    !t.handedOff &&
    !t.acknowledged &&
    t.httpStatus === 0 &&
    t.releaseConfirmed &&
    s.clean &&
    s.removed &&
    s.present === false &&
    r.releaseBeforeRemoval
  );
}

const outer = z.strictObject({
  op: z.literal("credential_destroy"),
  original: z.string(),
  local: z.unknown(),
});
function linked(data: unknown, input: unknown) {
  const trace = projectTrace("A", input),
    local = projectLocal(data);
  if (
    "error" in trace ||
    trace.role !== "A" ||
    trace.injection?.mode !== "withdrawal" ||
    "error" in local
  )
    return malformed;
  for (const key of ["known", "pending"] as const) {
    const item = local[key];
    if (
      item.result === "credential_destroy" &&
      (!matchesLocal(trace.slots[key], item) || trace.injection.result !== "observed")
    )
      return malformed;
  }
  return local;
}
export function envelope(original: string, data: unknown) {
  const trace = new TraceReceiver("A").read(original);
  const local = linked(data, trace);
  const frame = JSON.stringify({
    op: "credential_destroy",
    original: encodeTrace("A", trace),
    local,
  });
  return Buffer.byteLength(frame) <= 65536 ? frame : JSON.stringify(malformed);
}
export function receiveLocal(frame: string) {
  if (Buffer.byteLength(frame) <= 65536) {
    try {
      const parsed = outer.safeParse(JSON.parse(frame));
      if (parsed.success) {
        const trace = new TraceReceiver("A").read(parsed.data.original);
        return { trace, local: linked(parsed.data.local, trace) };
      }
    } catch {}
  }
  return { trace: malformed, local: malformed };
}
export function localVerdict(issues: string[], input: unknown, trace: unknown) {
  const pair = linked(input, trace);
  if ("error" in pair) return "failed";
  const keys = ["known", "pending"] as const;
  const valid = keys.filter((k) => pair[k].result === "credential_destroy");
  if (valid.length === 1) return "mixed";
  const expected = keys.flatMap((k) =>
    ["proof", "incomplete", "terminal"].map((code) => `A.${k}.${code}`),
  );
  return valid.length === 2 &&
    issues.length === expected.length &&
    expected.every((key) => issues.includes(key))
    ? "paired"
    : "failed";
}
