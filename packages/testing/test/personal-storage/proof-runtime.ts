import { AsyncLocalStorage } from "node:async_hooks";
import type { Pool } from "pg";
import { encodeTrace, projectDrain } from "./proof-report.ts";
import { Sampler } from "./proof-sample.ts";
import type { TraceRole } from "./proof-schema.ts";
import { ProofTrace } from "./proof-trace.ts";

type Phase = Parameters<ProofTrace["start"]>[0];
type Mark = ReturnType<ProofTrace["start"]>;
type Operation = { trace: ProofTrace; phase: Phase; mark: Mark; body?: boolean; failed?: boolean };
type Guard = {
  reservation: object;
  owners: { active: Set<object>; size: number; drain: (ms: number) => Promise<boolean> };
};
type Intent = { epoch: string; present: () => Promise<boolean>; drain: () => Promise<unknown> };
type Label = "known" | "pending" | "lost";
type Observed = {
  guard: Guard;
  trace: ProofTrace;
  intent: Intent;
  started: boolean;
  verified?: boolean;
  awaiting?: Phase;
  ops: Partial<Record<Phase, Operation>>;
  terminal?: unknown;
  clean?: boolean;
  removed?: boolean;
  beforeRelease?: string;
  due?: number;
};
const now = () => performance.now();

// All associations are local to this disposable role. No upload or SQL
// identifier is part of the report. Only the three controlled owners bind.
export class PassiveProbe {
  private readonly drains = new WeakMap<Guard["owners"], () => Promise<boolean>>();
  private readonly listeners = new WeakMap<Guard, () => void>();
  profile(profile: { owners: Guard["owners"]; drainStorage(ms: number): Promise<boolean> }) {
    this.drains.set(profile.owners, () => profile.drainStorage(1000));
  }
  listen(guard: Guard, events: EventTarget) {
    const lost = () => this.fail(guard, "subscription_lost");
    this.listeners.set(guard, lost);
    events.addEventListener("lost", lost);
  }
  unlisten(guard: Guard, events: EventTarget) {
    const listener = this.listeners.get(guard);
    if (listener) events.removeEventListener("lost", listener);
    this.listeners.delete(guard);
  }
  private readonly sampler = new Sampler();
  private readonly scope = new AsyncLocalStorage<Operation>();
  private readonly reservations = new WeakMap<object, Intent>();
  private readonly guards = new WeakMap<Guard, Observed>();
  private readonly slots = new Map<Label, Observed>();
  private next: Label | undefined;
  private role: TraceRole | undefined;
  private invalid = false;
  async open(role: TraceRole, url: string) {
    this.role = role;
    await this.sampler.open(url);
  }
  pool(pool: Pool) {
    this.sampler.attach(pool, () => this.scope.getStore());
  }
  intent(reservation: object, value: Intent) {
    this.reservations.set(reservation, value);
    return reservation;
  }
  watch(label: string) {
    if (label === "healthy") return;
    if (
      (label !== "known" && label !== "pending" && label !== "lost") ||
      this.next ||
      this.slots.has(label) ||
      (label === "lost") !== (this.role === "B")
    ) {
      this.invalid = true;
      return;
    }
    this.next = label;
  }
  bind(guard: Guard) {
    if (!this.next) return;
    const intent = this.reservations.get(guard.reservation);
    if (!intent) {
      this.invalid = true;
      return;
    }
    const item: Observed = { guard, intent, trace: new ProofTrace(), started: false, ops: {} };
    this.slots.set(this.next, item);
    this.guards.set(guard, item);
    this.next = undefined;
  }
  cancel(guard: Guard, at: number) {
    const s = this.guards.get(guard);
    if (!s) return;
    s.trace.cancel(at);
    s.started = true;
    this.sampler.start(s.trace, at);
  }
  due(guard: Guard, delay: number) {
    const s = this.guards.get(guard);
    if (s) s.due = now() + delay;
    return delay;
  }
  private begin(
    s: Observed,
    phase: Phase,
    trigger?: Parameters<ProofTrace["start"]>[2],
    at = now(),
  ) {
    const mark = s.trace.start(phase, at, trigger, trigger === "periodic" ? s.due : undefined);
    const op: Operation = { trace: s.trace, phase, mark };
    s.ops[phase] = op;
    return op;
  }
  run<T>(
    guard: Guard,
    kind: Phase | "check",
    fn: () => T,
    trigger?: Parameters<ProofTrace["start"]>[2],
  ) {
    const s = this.guards.get(guard);
    if (!s?.started) return fn();
    const phase = kind === "check" ? (s.ops.initial ? "refresh" : "initial") : kind;
    const op = this.begin(s, phase, phase === "refresh" ? trigger : undefined);
    if (phase === "claim" || phase === "revalidate") s.awaiting = phase;
    return this.scope.run(op, fn);
  }
  // These taps execute in the original transaction and reservation continuations.
  edge(kind: "bodyOk" | "committed" | "returned" | "denied" | "closed" | "error") {
    const op = this.scope.getStore();
    if (!op || op.failed) return;
    if (kind === "bodyOk") op.body = true;
    if (kind === "error" || kind === "denied" || kind === "closed") op.failed = true;
    op.mark(kind === "error" && op.body ? "uncertain" : kind, now());
  }
  step(
    guard: Guard,
    phase: Phase | "check",
    edge: "consumed" | "accepted" | "invalidated" | "error",
  ) {
    const s = this.guards.get(guard);
    if (!s?.started) return;
    const op = phase === "check" ? (s.ops.refresh ?? s.ops.initial) : s.ops[phase];
    if (!op) {
      this.invalid = true;
      return;
    }
    if (phase === "check" && edge === "accepted") s.verified = true;
    if (s.awaiting === op.phase && (edge === "consumed" || edge === "error")) delete s.awaiting;
    if (edge === "error") {
      if (!op.failed) op.mark("error", now());
      op.mark("consumed", now());
    } else op.mark(edge, now());
  }
  fail(guard: Guard, reason: Parameters<ProofTrace["fail"]>[1]) {
    const s = this.guards.get(guard);
    if (!s?.started || s.ops.settle) return;
    // A rolling proof can expire concurrently with any transport phase.
    const proof = s.verified ? "refresh" : "initial";
    const stage =
      reason === "proof_expired"
        ? proof
        : reason === "claim_stale" || reason === "invalidated"
          ? "claim"
          : (s.awaiting ?? proof);
    s.trace.fail(stage, reason, now());
  }
  handoff(guard: Guard) {
    const s = this.guards.get(guard);
    if (s?.started) {
      this.begin(s, "handoff");
      s.awaiting = "reply";
    }
  }
  reply(guard: Guard) {
    const s = this.guards.get(guard);
    if (s?.started) this.begin(s, "reply").mark("returned", now());
  }
  outcome(guard: Guard, outcome: string) {
    const s = this.guards.get(guard);
    if (!s?.started) return;
    if (outcome === "connection_lost") this.fail(guard, "socket_lost");
    s.beforeRelease = outcome;
  }
  settle(guard: Guard) {
    const s = this.guards.get(guard);
    if (s?.started) this.begin(s, "settle");
  }
  removed(guard: Guard, clean: boolean) {
    const s = this.guards.get(guard);
    if (!s?.started) return;
    this.begin(s, "guard_finish");
    s.removed = !guard.owners.active.has(guard);
    s.clean = clean;
  }
  terminal(guard: Guard, at: number, terminal: unknown) {
    const s = this.guards.get(guard);
    if (!s?.started) return;
    this.begin(s, "terminal", undefined, at);
    s.terminal = terminal;
    this.sampler.end(s.trace);
  }

  // Called only once, after all normal acceptance commands and gate releases.
  async final() {
    const role = this.role;
    if (!role) throw Error("Missing trace role");
    const sampling = await this.sampler.stop();
    const first = this.slots.values().next().value;
    if (
      this.invalid ||
      !first ||
      this.next ||
      [...this.slots.values()].some(
        (s) =>
          !s.terminal ||
          s.guard.owners !== first.guard.owners ||
          s.intent.epoch !== first.intent.epoch,
      )
    )
      return { frame: encodeTrace(role, { error: "incomplete" }), drain: "unavailable" };
    const owners = first.guard.owners;
    const drainRole = this.drains.get(owners);
    const localDrain = owners.size === 0 && drainRole ? await drainRole().catch(() => null) : null;
    const slots: Partial<Record<Label, unknown>> = {};
    for (const [label, s] of this.slots) {
      const present = await s.intent.present().catch(() => null);
      slots[label] = {
        trace: s.trace.report(),
        terminal: s.terminal,
        clean: s.clean,
        removed: s.removed,
        beforeRelease: s.beforeRelease,
        withdrawalLost: false,
        present,
      };
    }
    const drain = projectDrain(await first.intent.drain().catch(() => undefined));
    return { frame: encodeTrace(role, { role, slots, ...sampling, localDrain }), drain };
  }
}
export const probe = new PassiveProbe();
