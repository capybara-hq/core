import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CapacityReport } from "./capacity.js";
import type { describeHost } from "./host.js";
import { orgLoad } from "./load-model.js";
import { scaleProfile } from "./profiles/scale.js";
import { type RampConfig, runRamp } from "./ramp.js";
import { aliases, type Peer, remoteAgent } from "./scale-agent.js";
import { rejectExternalServices, type ServiceTicket } from "./scale-services.js";
import type { Measurement } from "./scale-worker.js";

export async function scaleRamp<T extends { members: number; misses: string[] }>(
  count: number,
  baseline: number,
  config: RampConfig,
  measure: (members: number) => Promise<T[]>,
) {
  if (![2, 3].includes(count) || !Number.isSafeInteger(baseline) || baseline <= 0)
    throw new Error("Scale needs a sustainable reference result and two or three replicas");
  const ladder = await runRamp(config, async (members) => {
    const rows = await measure(members);
    if (
      rows.length !== count ||
      rows.some((row) => row.members !== members || !Array.isArray(row.misses))
    )
      throw new Error("Incomplete scale step");
    const misses = rows.flatMap((row, index) =>
      row.misses.map((id) => `replica ${index + 1} ${id}`),
    );
    return { members, pass: misses.length === 0, misses, detail: rows };
  });
  const perReplica = ladder.sustainable?.members ?? 0;
  const members = count * perReplica;
  const { steadyRuns, burstRuns } = orgLoad(perReplica);
  return {
    steps: ladder.steps,
    stop: ladder.stop,
    members,
    steadyRuns: count * steadyRuns,
    burstRuns: count * burstRuns,
    ratio: members / (count * baseline),
  };
}

export function checkout() {
  return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}
// `normal` and `overload` are the 4.3b reference round's steps (scale-reference.ts).
export type Task = "ramp" | "soak" | "fairness" | "normal" | "overload";
export interface Init {
  index: number;
  count: number;
  revision: string;
  ticket?: ServiceTicket;
}
export interface Ready {
  host: ReturnType<typeof describeHost>;
  identity: string;
  pgRttMs: number;
  ticket?: ServiceTicket;
}
export type Command =
  | { task: Task; members: number; evidence?: never }
  // The wiring smoke (scale-smoke.ts): one ramp step at the lower warm-sample floor, never evidence.
  | { task: "smoke"; members: number; evidence?: never }
  | { task: "ramp"; members: 400; evidence: "scale400-v1" };
export async function measureTogether(peers: Peer[], command: Command) {
  await Promise.all(peers.map((peer) => peer.write(command)));
  for (;;) {
    const responses = await Promise.all(
      peers.map((peer) => peer.read<{ stage: string; value: Measurement }>()),
    );
    const first = responses[0];
    if (!first || responses.some((response) => response.stage !== first.stage))
      // Stage names only: they tell which host left the barrier sequence, and carry no values.
      throw new Error(
        `Scale barriers diverged: ${responses.map((r, i) => `host ${i + 1} at ${String(r.stage).slice(0, 40)}`).join(", ")}`,
      );
    if (first.stage === "measured") return responses.map((response) => response.value);
    await Promise.all(peers.map((peer) => peer.write(first)));
  }
}

/** Bootstrap every agent, then initialize them in order: host 1 creates the shared services. */
export async function startAgents(targets: string[], revision: string) {
  const peers: Peer[] = [];
  const hosts: Omit<Ready, "ticket">[] = [];
  // Complete every bootstrap before asking the first agent to create shared services.
  try {
    for (const [index, target] of targets.entries())
      peers.push(await remoteAgent(target, index === 0));
  } catch (error) {
    for (const peer of peers) peer.close();
    throw error;
  }
  try {
    let ticket: ServiceTicket | undefined;
    const count = targets.length;
    for (const [index, peer] of peers.entries()) {
      await peer.write({ index, count, revision, ...(ticket && { ticket }) } satisfies Init);
      const ready = await peer.read<Ready>(300000);
      if (!index) ticket = ready.ticket;
      if (
        !ticket ||
        !ready.host.referenceClass ||
        !(ready.pgRttMs >= 0) ||
        !ready.identity ||
        hosts.some((h) => h.identity === ready.identity)
      )
        throw new Error("Invalid scale hosts");
      hosts.push({ identity: ready.identity, host: ready.host, pgRttMs: ready.pgRttMs });
    }
  } catch (error) {
    // A failed cleanup reports itself instead, as it did when this ran inside runScale's finally.
    await closeAgents([...peers]);
    throw error;
  }
  return { peers, hosts };
}

export async function runScale(out: string, baselineFile: string) {
  rejectExternalServices(process.env);
  const targets = aliases(process.env.CAPYBARA_SCALE_AGENTS ?? "");
  const baseline = JSON.parse(await readFile(baselineFile, "utf8")) as CapacityReport;
  const reference = baseline.mixes.find((m) => m.mix === "reference")?.sustainable;
  const revision = checkout();
  if (
    !reference ||
    baseline.kind !== "capacity" ||
    baseline.status !== "completed" ||
    baseline.replicas !== 1 ||
    !baseline.host.referenceClass ||
    baseline.host.source?.checkout !== revision ||
    baseline.capacity.laneClass !== "standard" ||
    Object.keys(baseline.capacity).length !== 1 ||
    !Number.isSafeInteger(reference.members) ||
    reference.members < 1
  )
    throw new Error("A matching single-node capacity report is required");
  const { peers, hosts } = await startAgents(targets, revision);
  try {
    const count = targets.length;
    const measure = (members: number, task: Task) => measureTogether(peers, { task, members });
    const ramp = scaleProfile.ramp;
    if (!ramp) throw new Error("Missing scale ramp");
    const result = await scaleRamp(count, reference.members, ramp, (m) => measure(m, "ramp"));
    const perReplica = result.members / count;
    const soak = perReplica ? await measure(perReplica, "soak") : [];
    const fairness = perReplica ? await measure(perReplica, "fairness") : [];
    const pass =
      result.ratio >= 0.8 &&
      soak.length === count &&
      fairness.length === count &&
      [...soak, ...fairness].every((x) => x.members === perReplica && !x.misses.length);
    const report = {
      kind: "scale",
      revision,
      profile: "reference",
      baseline: reference.members,
      count,
      hosts: hosts.map(({ host, pgRttMs }) => ({ host, pgRttMs })),
      services: "Shared PostgreSQL and Valkey on replica 1",
      interference:
        "Local load drivers and fake upstreams share each replica host. The first host also runs both data services.",
      ...result,
      soak,
      fairness,
      pass,
    };
    await mkdir(out, { recursive: true });
    await writeFile(join(out, "scale-report.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      "Scale",
      count,
      "replicas",
      result.members,
      "members, ratio",
      result.ratio,
      pass ? "PASS" : "MISS",
    );
    return pass;
  } finally {
    await closeAgents(peers);
  }
}
export async function closeAgents(peers: Peer[]) {
  const failures = [];
  for (const peer of peers.reverse()) {
    try {
      await peer.write({ task: "stop" });
      if ((await peer.read(120000)) !== "closed") throw new Error("Cleanup incomplete");
    } catch {
      failures.push(true);
    } finally {
      peer.close();
    }
  }
  if (failures.length) throw new Error("Check remote agent cleanup");
}
