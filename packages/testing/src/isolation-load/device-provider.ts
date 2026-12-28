import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { summarize } from "./stats.js";

export type DeviceCohort = "baseline" | "forced" | "saturation";
export type StopMethod = "kill" | "stopService";
type Stop = { cohort: DeviceCohort; method: StopMethod; direct: boolean; delivered: boolean };

/** Count obligations once, even when a normal attempt hands off to direct delivery. */
export class DeviceLoad {
  private readonly stops = new Map<string, Stop>();
  private readonly aborts: number[] = [];
  private readonly peaks: Record<string, number> = {};
  private readonly active = new Map<string, number>();
  private readonly order: string[] = [];
  constructor(readonly replica: number) {}
  sample(name: string, n: number) {
    this.peaks[name] = Math.max(n, this.peaks[name] ?? 0);
  }
  event(name: string) {
    this.order.push(name);
  }
  capacity(work: string, event: string) {
    let delta = 0;
    if (event === "reserve") delta = 1;
    else if (event === "release") delta = -1;
    const count = (this.active.get(work) ?? 0) + delta;
    assert(count >= 0);
    this.active.set(work, count);
    this.sample(work, count);
    this.event(`${work}.${event}`);
  }
  obligation(id: string, cohort: DeviceCohort, method: StopMethod) {
    assert(!this.stops.has(id));
    const stop = { cohort, method, direct: false, delivered: false };
    this.stops.set(id, stop);
    return stop;
  }
  released(ms: number) {
    this.aborts.push(ms);
  }
  report() {
    const cohorts = (["baseline", "forced", "saturation"] as const).map((cohort) => {
      const stops = [...this.stops.values()].filter((s) => s.cohort === cohort);
      const escalated = stops.filter((s) => s.direct).length;
      return {
        cohort,
        escalated,
        owed: stops.length,
        ratio: stops.length ? escalated / stops.length : null,
        unsettled: stops.filter((s) => !s.delivered).length,
        methods: stops.map((s) => s.method),
      };
    });
    return {
      replica: this.replica,
      peaks: this.peaks,
      cohorts,
      abortToReleaseMs: summarize(this.aborts),
      controlsReleased: this.active.size > 0 && [...this.active.values()].every((n) => n === 0),
      slotReusedAfterFailure: this.order.includes("failure.slot-reused"),
      events: this.order,
    };
  }
}

export function writeDeviceReport(out: string, replicas: ReturnType<DeviceLoad["report"]>[]) {
  const revision =
    process.env.GITHUB_SHA?.trim() ||
    execFileSync("git", ["rev-parse", "--verify", "HEAD"], { encoding: "utf8" }).trim();
  assert.match(revision, /^[0-9a-f]{40}$/, "Expected a full device load revision");
  const samples = readFileSync(join(out, "pin.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(samples.map((s) => s.sample).sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
  const pinned = summarize(samples.map((s) => s.elapsed));
  const releaseLimitMs = samples[0].graceMs + samples[0].releaseMarginMs;
  const lines = [
    "# T16 device controls",
    "",
    `Revision ${revision}`,
    "",
    "The Linux fixture uses real isolated device-provider RPC with a simulated LocalGateway and device. Each replica runs separately.",
    "The kernel disposes the capture and owes a tagged kill because the device performs the work. revision.ts passes no cancel to runDeviceBroker and child-registration has no device-provider cancel callback.",
    "",
    "| Criterion | Evidence |",
    "|---|---|",
    "| Saturated unary, stream and callback budgets, early kill and stop, exec abort | Linux fixture |",
    "| Capture disposed, late step refused without a frame, exact tagged kill received | Linux fixture |",
    "| Direct-stop fractions, peaks and slot return after failure | Linux fixture |",
    "| Reserved cancel pin, stuck child termination and restart without crash backoff | T05 lanes and simulated RPC peer, virtual clock |",
    "| Discard deferred successful reply | T05 paired RPC peers |",
    "| Same-lane closure and in-flight exec outcome unknown | Local broker and RPC pipes |",
    "| No cross-org teardown and no start-token refund | T05 lanes and serving start budget |",
    "",
    `Virtual clock abort to release (ms), p99 ${pinned.p99}, maximum ${pinned.max}. Grace ${samples[0].graceMs} ms. Grace tears down the lane without crash backoff. The next call starts a fresh peer. A same-lane sibling fails closed and a different org keeps its own peer.`,
    "",
    "| Replica | Cohort | Direct / owed | Ratio | Unsettled |",
    "|---|---|---|---|---|",
  ];
  for (const r of replicas) {
    for (const c of r.cohorts)
      lines.push(
        `| ${r.replica} | ${c.cohort} | ${c.escalated}/${c.owed} | ${c.ratio} | ${c.unsettled} |`,
      );
  }
  for (const r of replicas)
    lines.push(
      "",
      `Replica ${r.replica} peaks ${JSON.stringify(r.peaks)}. Control slots released ${r.controlsReleased}. Slot reused after refusal ${r.slotReusedAfterFailure}. Real abort to release (ms), p99 ${r.abortToReleaseMs.p99}, maximum ${r.abortToReleaseMs.max}. Advisory limit ${releaseLimitMs} ms, within limit ${r.abortToReleaseMs.max === null ? "unmeasured" : r.abortToReleaseMs.max <= releaseLimitMs}.`,
    );
  writeFileSync(
    join(out, "device.json"),
    JSON.stringify(
      {
        revision,
        releaseLimitMs,
        replicas,
        simulatedPeer: { clock: "virtual", samples, pinned },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(out, "device.md"), `${lines.join("\n")}\n`);
}
