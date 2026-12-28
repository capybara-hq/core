import { budget } from "../budget.ts";
import type { Occurrence } from "../occurrence.ts";
import { compile, type Manifest } from "../trace.ts";
import { digest, id, list, number, one, positive, shape, valid } from "./schema.ts";

function occurrences(m: Manifest): Occurrence[] {
  if (!("rate" in m) || m.arm === "control") return [];
  return Array.from({ length: 12 }, (_, i) => {
    const num = String(i + 1).padStart(2, "0");
    const scheduledFor =
      m.tickOriginMs + (m.arm === "spread" ? 120000 + 60000 * Math.floor(i / 4) : 180000);
    const label = `AB-S${num}`;
    return {
      id: num,
      ownerId: `owner${num}`,
      taskId: `task${num}`,
      scheduledFor,
      dueMs: scheduledFor,
      marker: label,
      expectedAnswer: label.padEnd(160, "x"),
    };
  });
}

export function plan(m: Manifest) {
  const burst = "batch" in m;
  const common = {
    version: one(1),
    candidateDigest: digest,
    fixtureDigest: digest,
    host: id,
    roles: list(id),
    layout: one("single", "split"),
    window: id,
    roster: list(shape({ account: id, route: id })),
    clock: one("client-monotonic-ms"),
    horizonMs: one(60000),
    limits: shape({
      sseSlots: positive,
      postSlots: positive,
      maxLateMs: one(250),
      postCancelMs: one(15000),
      postReleaseGraceMs: one(2000),
      streamLingerMs: one(2000),
    }),
  };
  valid(
    shape(
      burst
        ? { ...common, arm: one("first", "paired"), batch: one(5, 10, 15, 20) }
        : {
            ...common,
            arm: one("control", "spread", "concentrated"),
            durationMs: one(360000),
            rate: (v) => typeof v === "number" && v > 0 && Math.ceil(v * 360) <= 100000,
            tickOriginMs: number(-30000, 30000),
          },
    )(m),
  );
  valid(m.roles.length && new Set(m.roles).size === m.roles.length);
  const scheduled = occurrences(m);
  valid(!scheduled.some((p) => m.roster.some((r) => r.account === p.ownerId)));
  const offers = compile(m);
  const peak = budget(offers, m.limits);
  const last = Math.max(offers.at(-1)?.plannedMs ?? 0, ...scheduled.map((s) => s.dueMs));
  const endMs = Math.max(last + 120000, burst ? 0 : 360000);
  return {
    exit: peak.sseShortfall ? 2 : 0,
    window: m.window,
    offers,
    scheduled,
    peak,
    last,
    endMs,
  };
}
