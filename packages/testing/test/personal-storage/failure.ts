import type { Gateway } from "../storage-gateway.js";
import { createSteps, type Report } from "./observations.ts";

const stages = [
  "prepare",
  "mark B",
  "revoke A",
  "cancel callers",
  "reject A",
  "reject B",
  "release GET",
  "check pending Create",
  "wait for known DELETE reply",
  "check blocked known",
  "confirm known",
  "wait for pending DELETE reply",
  "check wire",
  "check blocked pending",
  "release pending",
  "released",
] as const;
export type GateStage = (typeof stages)[number];
export type MarkStage = (stage: GateStage, report?: Report) => void;
const reasons = new Set([
  "not_sent",
  "abort_acknowledged",
  "id_unavailable",
  "route_refused",
  "deadline_expired",
  "abort_unconfirmed",
  "completion_unconfirmed",
  "release_unconfirmed",
  "connection_lost",
]);

// The role report is also used for assertions. Project it again at the log
// boundary, without copying any raw events, clock origins or unknown values.
const seen = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? true : undefined;
const flag = (v: unknown) => (typeof v === "boolean" ? v : undefined);
const count = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 10000 ? v : undefined;
const status = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && (v === 0 || (v >= 100 && v <= 599))
    ? v
    : undefined;
const ms = (v: unknown) => (typeof v === "number" && v >= 0 && v <= 240000 ? v : undefined);
function delta(at?: number, base?: number) {
  if (typeof at === "number" && typeof base === "number") return ms(at - base);
}
function totals(t?: Report["current"]) {
  if (t)
    return {
      begun: count(t.begun),
      beginFailed: count(t.beginFailed),
      cleanupFailed: count(t.cleanupFailed),
    };
}
function operation(u: Report["uploads"]["known"], mark?: number) {
  if (!u) return;
  const t = u.terminal;
  return {
    reserved: seen(u.reservedAt),
    responded: seen(u.responseAt),
    cancelled: seen(u.cancelAt),
    rejected: seen(u.rejectedAt),
    terminalSeen: seen(u.terminalAt),
    terminalMs: delta(u.terminalAt, mark),
    connects: count(u.connects),
    responseMs: delta(u.responseAt, u.reservedAt),
    http11: flag(u.http11),
    keepAliveSeconds: count(u.keepAliveSeconds),
    begun: count(u.begun),
    beginFailed: count(u.beginFailed),
    cancelMs: delta(u.cancelAt, mark),
    inputCancelled: seen(u.inputCancelledAt),
    inputCancelMs: delta(u.inputCancelledAt, mark),
    rejectionMs: ms(u.rejectionMs),
    cleanupMs: ms(u.cleanupMs),
    terminal: t
      ? {
          reason: reasons.has(t.reason) ? t.reason : undefined,
          elapsedMs: ms(t.elapsedMs),
          createDispatched: flag(t.createDispatched),
          createStep: createSteps.find((step) => step === t.createStep),
          registrations: count(t.registrations),
          registerMs: ms(t.registerMs),
          httpStatus: status(t.httpStatus),
          idBound: flag(t.idBound),
          claimed: flag(t.claimed),
          handedOff: flag(t.handedOff),
          acknowledged: flag(t.acknowledged),
          releaseConfirmed: flag(t.releaseConfirmed),
          connectAttempts: count(t.connectAttempts),
        }
      : undefined,
  };
}
export function roleFailureEvidence(role: "A" | "B", r?: Report) {
  if (!r) return;
  const counters = {
    invalid: flag(r.invalid),
    atRevoke: totals(r.atRevokeRequest),
    current: totals(r.current),
  };
  return role === "A"
    ? {
        ...counters,
        known: operation(r.uploads?.known, r.markedAt),
        pending: operation(r.uploads?.pending, r.markedAt),
      }
    : {
        ...counters,
        markIsConservativeUpperBound: true,
        healthy: operation(r.uploads?.healthy, r.markedAt),
        lost: operation(r.uploads?.lost, r.markedAt),
      };
}
type Wire = Pick<Gateway, "gates" | "counts" | "traffic">;
function reply(gates: Wire["gates"], label: "known" | "pending" | "lost") {
  const e = gates.observed(label);
  return {
    deletes: count(e.deletes),
    matched: flag(e.matched),
    sameSocket: flag(e.sameSocket),
    responses: count(e.responses),
    status: status(e.status),
    forwarded: count(e.forwarded),
  };
}
export function gateEvidence(gw: Wire, stage: GateStage, elapsed: number) {
  const { gates, traffic } = gw;
  const wire = traffic.multipart();
  return {
    stage: stages.includes(stage) ? stage : undefined,
    elapsedMs: ms(elapsed),
    createHeld: flag(gates.pendingHeld),
    knownHeld: flag(gates.waiting("known")),
    pendingHeld: flag(gates.waiting("pending")),
    known: reply(gates, "known"),
    pending: reply(gates, "pending"),
    deletes: count(wire.deletes),
    responses: count(wire.responses),
    released: count(gw.counts.released),
  };
}
export function wireEvidence({ traffic, counts, gates }: Wire) {
  const w = traffic.multipart();
  return {
    known: reply(gates, "known"),
    pending: reply(gates, "pending"),
    lost: reply(gates, "lost"),
    held: count(counts.held),
    released: count(counts.released),
    initiated: count(w.initiated),
    deletes: count(w.deletes),
    responses: count(w.responses),
    lastStatus: status(w.lastStatus),
    matched: count(w.matched),
    wrongSocket: count(w.wrongSocket),
    responseFailures: count(w.responseFailures),
    invalid: flag(w.invalid),
    gateInvalid: flag(gates.invalid),
    newConnections: count(gates.newConnections),
    lostDeletes: count(gates.lostDeletes),
  };
}
export function residualEvidence(item?: { objects: number; active: number; matched: boolean }) {
  if (item)
    return {
      objects: count(item.objects),
      active: count(item.active),
      matched: flag(item.matched),
    };
}

// Differences only. Never combine the role clock with a parent or gateway stamp.
function stamp(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function interval(end?: number, start?: number, signed = false) {
  if (!stamp(end) || !stamp(start)) return "unknown";
  const diff = end - start;
  if ((!signed && diff < 0) || ms(Math.abs(diff)) === undefined) return "unknown";
  return Math.round(diff * 100) / 100;
}

function timing(report: Report, label: "known" | "pending") {
  const u = report.uploads[label];
  const m = report.markedAt;
  if (!u || !stamp(m)) return;
  const { reservedAt: s, responseAt: r, cancelAt: c, terminalAt: t } = u;
  const { inputCancelledAt: input, rejectedAt: rejected, terminal } = u;
  if (
    !stamp(c) ||
    c < m ||
    !stamp(input) ||
    input < c ||
    !stamp(rejected) ||
    rejected < c ||
    rejected - m !== u.rejectionMs ||
    terminal?.cancelledAtMs !== c
  )
    return;
  const end =
    stamp(t) && t >= c && t - c === u.cleanupMs && t - c === terminal.elapsedMs ? t : undefined;
  const start = stamp(s) && s < m ? s : undefined;
  const response =
    start !== undefined &&
    stamp(r) &&
    r >= start &&
    (label === "known" ? r < m : r > Math.max(input, rejected) && end !== undefined && r < end)
      ? r
      : undefined;
  return {
    cancel: c,
    end,
    fields: {
      reserveToMarkMs: interval(m, start),
      reserveToResponseMs: interval(response, start),
      markToCancelMs: interval(c, m),
      markToTerminalMs: interval(end, m),
      cancelToTerminalMs: interval(end, c),
      ...(label === "known"
        ? { responseToCancelMs: interval(c, response) }
        : { cancelToResponseMs: interval(response, c) }),
      responseToTerminalMs: interval(end, response),
    },
  };
}

// Only the successful final A read is eligible. Timing cannot replace the original failure.
export function finalATiming(report?: Report) {
  try {
    if (report?.invalid !== false) return "unknown";
    const known = timing(report, "known");
    const pending = timing(report, "pending");
    return {
      known: known?.fields ?? "unknown",
      pending: pending?.fields ?? "unknown",
      pendingMinusKnownCancelMs: interval(pending?.cancel, known?.cancel, true),
      pendingMinusKnownTerminalMs: interval(pending?.end, known?.end, true),
    };
  } catch {
    return "unknown";
  }
}
