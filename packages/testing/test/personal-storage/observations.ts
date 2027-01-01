import { z } from "zod";
import { MultipartEvidence } from "./diagnostics.ts";

const count = z.number().int().nonnegative();
const time = z.number().nonnegative();
const totals = z.strictObject({ begun: count, beginFailed: count, cleanupFailed: count });
export const createSteps = [
  "connect",
  "recheck",
  "register",
  "expired",
  "changed",
  "registered",
] as const;
const terminal = z.object({
  reason: z.enum([
    "not_sent",
    "abort_acknowledged",
    "id_unavailable",
    "route_refused",
    "deadline_expired",
    "abort_unconfirmed",
    "completion_unconfirmed",
    "release_unconfirmed",
    "connection_lost",
  ]),
  createDispatched: z.boolean(),
  createStep: z.enum(createSteps),
  registrations: count,
  registerMs: time.optional(),
  httpStatus: z.union([z.literal(0), z.number().int().min(100).max(599)]),
  idBound: z.boolean(),
  claimed: z.boolean(),
  handedOff: z.boolean(),
  acknowledged: z.boolean(),
  releaseConfirmed: z.boolean(),
  connectAttempts: count,
  cancelledAtMs: time,
  elapsedMs: time.optional(),
});
const upload = z.strictObject({
  begun: count,
  beginFailed: count,
  connects: count,
  reservedAt: time.optional(),
  responseAt: time.optional(),
  http11: z.boolean().optional(),
  keepAliveSeconds: count.nullable().optional(),
  cancelAt: time.optional(),
  inputCancelledAt: time.optional(),
  rejectedAt: time.optional(),
  terminalAt: time.optional(),
  terminal: terminal.strict().optional(),
  rejectionMs: time.optional(),
  cleanupMs: time.optional(),
});
type Upload = z.infer<typeof upload>;
const labels = z.enum(["known", "pending", "healthy", "lost"]);
const report = z.strictObject({
  invalid: z.boolean(),
  current: totals,
  atRevokeRequest: totals.optional(),
  markedAt: time.optional(),
  uploads: z.partialRecord(labels, upload),
});
export type Report = z.infer<typeof report>;

export function readReport(value: unknown) {
  const parsed = report.safeParse(value);
  if (!parsed.success) throw new Error("Malformed multipart evidence");
  return parsed.data;
}

// All stamps are local to the owning role. B's mark precedes A's revoke command.
export function checkTiming(report: Report, label: z.infer<typeof labels>) {
  const u = report.uploads[label];
  if (
    report.invalid ||
    !u ||
    report.markedAt === undefined ||
    u.cancelAt === undefined ||
    u.terminalAt === undefined ||
    u.rejectedAt === undefined ||
    u.inputCancelledAt === undefined
  )
    return false;
  return (
    u.http11 === true &&
    (u.keepAliveSeconds ?? 0) >= 70 &&
    u.connects === 1 &&
    u.terminal?.connectAttempts === 1 &&
    u.terminal.createDispatched &&
    u.terminal.httpStatus === (label === "lost" ? 0 : 204) &&
    u.terminal.cancelledAtMs === u.cancelAt &&
    u.rejectionMs !== undefined &&
    u.rejectionMs <= 5000 &&
    u.cleanupMs !== undefined &&
    u.cleanupMs <= 5000 &&
    u.cancelAt >= report.markedAt &&
    u.cancelAt <= u.inputCancelledAt &&
    u.cancelAt <= u.rejectedAt &&
    u.responseAt !== undefined &&
    u.reservedAt !== undefined &&
    u.reservedAt < report.markedAt &&
    u.responseAt >= u.reservedAt &&
    (label === "pending"
      ? u.responseAt > Math.max(u.inputCancelledAt, u.rejectedAt) && u.responseAt < u.terminalAt
      : u.responseAt < report.markedAt) &&
    u.rejectedAt - report.markedAt === u.rejectionMs &&
    u.terminalAt - u.cancelAt === u.cleanupMs
  );
}

// Reserve serially. Match later events by the role-local sequence even when
// the two callers settle out of order. Only allowlisted fields cross IPC.
export class RoleEvidence {
  private readonly totals = new MultipartEvidence();
  private readonly uploads: Report["uploads"] = {};
  private readonly sequences = new Map<number, Upload>();
  private next: Upload | undefined;
  private markedAt?: number;
  private atRevokeRequest?: Report["atRevokeRequest"];
  private invalid = false;
  start(label: z.infer<typeof labels>) {
    if (this.next || this.uploads[label]) throw new Error("Unexpected upload reservation");
    this.next = this.uploads[label] = { begun: 0, beginFailed: 0, connects: 0 };
  }
  revoke(at: number) {
    this.markedAt = at;
    this.atRevokeRequest = this.totals.snapshot();
  }
  log(record: Record<string, unknown>) {
    this.totals.log(record);
  }
  observe(label: z.infer<typeof labels>, kind: "cancel" | "reject", at: number) {
    const u = this.uploads[label];
    if (!u) return;
    if ((kind === "cancel" ? u.inputCancelledAt : u.rejectedAt) !== undefined) {
      this.invalid = true;
      return;
    }
    if (kind === "cancel") u.inputCancelledAt = at;
    else {
      u.rejectedAt = at;
      if (this.markedAt !== undefined) u.rejectionMs = at - this.markedAt;
    }
  }
  step(event: Record<string, unknown>) {
    const { action, phase, uploadSeq, atMs, ok } = event;
    if (action !== "multipartCleanup" && action !== "beginMultipart") return;
    if (typeof uploadSeq !== "number" || !Number.isSafeInteger(uploadSeq)) {
      this.invalid = true;
      return;
    }
    if (
      action === "multipartCleanup" &&
      phase === "reserved" &&
      this.next &&
      !this.sequences.has(uploadSeq)
    ) {
      this.sequences.set(uploadSeq, this.next);
      this.next = undefined;
    }
    const u = this.sequences.get(uploadSeq);
    if (!u) {
      this.invalid = true;
      return;
    }
    if (action === "beginMultipart" && typeof ok === "boolean") {
      this.totals.step({ action, ok });
      if (ok) u.begun++;
      else u.beginFailed++;
      return;
    }
    if (typeof atMs !== "number" || !Number.isFinite(atMs)) {
      this.invalid = true;
      return;
    }
    if (phase === "reserved" && u.reservedAt === undefined) u.reservedAt = atMs;
    else if (phase === "connect") u.connects++;
    else if (phase === "response" && u.responseAt === undefined) {
      u.responseAt = atMs;
      u.http11 = event.http11 === true;
      u.keepAliveSeconds =
        typeof event.keepAliveSeconds === "number" ? event.keepAliveSeconds : null;
    } else if (phase === "cancel" && u.cancelAt === undefined) u.cancelAt = atMs;
    else if (phase === "terminal" && u.terminalAt === undefined) {
      const result = terminal.safeParse(event);
      if (!result.success) {
        this.invalid = true;
        return;
      }
      u.terminal = result.data;
      u.terminalAt = atMs;
      if (u.cancelAt !== undefined) u.cleanupMs = atMs - u.cancelAt;
    } else this.invalid = true;
  }
  report(): Report {
    return readReport({
      invalid: this.invalid,
      current: this.totals.snapshot(),
      atRevokeRequest: this.atRevokeRequest,
      markedAt: this.markedAt,
      uploads: this.uploads,
    });
  }
}
