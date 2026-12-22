import type { FailedControl } from "./acceptance.js";
import type { Report } from "./observations.ts";
import type { Injection } from "./proof-control.ts";
import type { inspectRoles } from "./proof-read.ts";
import type { TraceSlot } from "./proof-schema.ts";

type Evidence = Awaited<ReturnType<typeof inspectRoles>>;
export function checkGate(
  mode: Injection,
  { gate, wire, inspection, failures, create, heldOrder }: FailedControl,
) {
  const issues: string[] = [];
  const early = mode === "initial",
    sent = Number(mode === "held");
  if (
    mode === "held" &&
    (!heldOrder ||
      !(
        heldOrder.responseMs >= 0 &&
        heldOrder.responseMs < 5000 &&
        heldOrder.responseMs <= heldOrder.closeMs &&
        heldOrder.closeMs <= heldOrder.releaseMs &&
        Number.isFinite(heldOrder.releaseMs)
      ))
  )
    issues.push("held_order");
  const expected = ["abort replies", "gate", "residue", "terminal A", "wire"];
  if (failures.size !== expected.length || !expected.every((key) => failures.has(key)))
    issues.push("acceptance");
  if (
    gate?.stage !== (early ? "check pending Create" : "wait for both DELETE replies") ||
    gate.createHeld !== early ||
    gate.pendingHeld !== false ||
    gate.knownHeld !== Boolean(sent) ||
    gate.deletes !== sent ||
    gate.responses !== sent ||
    gate.released !== 1 ||
    gate.known.forwarded !== 0 ||
    gate.pending.forwarded !== 0 ||
    gate.known.deletes !== sent ||
    gate.known.responses !== sent ||
    gate.pending.deletes !== 0 ||
    gate.pending.responses !== 0 ||
    !create ||
    !("known" in create) ||
    create.invalid !== false ||
    !create.known ||
    !create.pending ||
    create.pending.responded !== undefined ||
    create.known.responded !== true ||
    Boolean(create.known.terminalSeen) !== early ||
    Boolean(create.pending.terminalSeen) !== early
  )
    issues.push("gate");
  if (
    wire.invalid !== false ||
    wire.gateInvalid !== false ||
    wire.initiated !== 2 ||
    wire.held !== 1 ||
    wire.released !== 1 ||
    wire.deletes !== sent ||
    wire.responses !== sent ||
    wire.matched !== sent ||
    wire.newConnections !== 0 ||
    wire.lostDeletes !== 0 ||
    wire.wrongSocket !== 0 ||
    wire.responseFailures !== 0
  )
    issues.push("wire");
  for (const label of ["known", "pending", "lost"] as const) {
    const count = label === "known" ? sent : 0;
    const event = wire[label],
      store = inspection?.[label];
    if (
      event.deletes !== count ||
      event.responses !== count ||
      (count
        ? event.status !== 204 || event.matched !== true || event.sameSocket !== true
        : event.status !== undefined || event.forwarded !== 0)
    )
      issues.push(`${label}.wire`);
    if (store?.objects !== 0 || store.active !== 1 - count || store.matched !== !count)
      issues.push(`${label}.residue`);
  }
  return issues;
}
function corroborates(r: Report | undefined, label: "known" | "pending" | "lost", s: TraceSlot) {
  const u = r?.uploads[label],
    t = u?.terminal;
  if (
    !r ||
    r.invalid ||
    !u ||
    !t ||
    r.markedAt === undefined ||
    u.cancelAt === undefined ||
    u.inputCancelledAt === undefined ||
    u.rejectedAt === undefined ||
    u.terminalAt === undefined ||
    u.reservedAt === undefined
  )
    return false;
  const held = s.terminal.reason === "release_unconfirmed";
  return (
    u.connects === 1 &&
    t.connectAttempts === 1 &&
    t.createDispatched &&
    u.reservedAt < r.markedAt &&
    t.cancelledAtMs === u.cancelAt &&
    r.markedAt <= u.cancelAt &&
    u.cancelAt <= Math.min(u.rejectedAt, u.inputCancelledAt) &&
    u.rejectionMs === u.rejectedAt - r.markedAt &&
    u.rejectionMs <= 5000 &&
    u.cleanupMs === u.terminalAt - u.cancelAt &&
    (held ? u.cleanupMs >= 5000 : u.cleanupMs <= 5000) &&
    Math.round(u.cleanupMs) === s.trace.phases.terminal.first?.start &&
    (s.terminal.idBound
      ? u.http11 === true &&
        (u.keepAliveSeconds ?? 0) >= 70 &&
        u.responseAt !== undefined &&
        u.responseAt >= u.reservedAt &&
        (label === "pending"
          ? u.responseAt > Math.max(u.rejectedAt, u.inputCancelledAt) && u.responseAt < u.terminalAt
          : u.responseAt < r.markedAt)
      : u.responseAt === undefined) &&
    (Object.keys(s.terminal) as (keyof TraceSlot["terminal"])[]).every(
      (k) => t[k] === s.terminal[k],
    )
  );
}
export function verdict(mode: Injection, original: FailedControl, evidence: Evidence) {
  const issues = checkGate(mode, original);
  for (const role of ["A", "B"] as const) {
    const { trace, issues: problems } = evidence[role];
    issues.push(...problems.map((issue) => `${role}.${issue}`));
    if ("error" in trace) continue;
    const report = original.reports[role];
    if (trace.role === "A") {
      if (
        report?.current.cleanupFailed !== 2 ||
        report.current.begun !== 1 ||
        report.current.beginFailed !== 1 ||
        report.atRevokeRequest?.begun !== 1 ||
        report.atRevokeRequest.beginFailed !== 0 ||
        report.atRevokeRequest.cleanupFailed !== 0 ||
        report.uploads.known?.begun !== 1 ||
        report.uploads.pending?.beginFailed !== 1
      )
        issues.push("A.counters");
      for (const label of ["known", "pending"] as const)
        if (!corroborates(report, label, trace.slots[label])) issues.push(`${label}.owner`);
    } else if (!corroborates(report, "lost", trace.slots.lost)) issues.push("lost.owner");
  }
  return issues;
}
